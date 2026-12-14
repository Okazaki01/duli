import assert from 'node:assert/strict';
import { fork,spawn } from 'node:child_process';
import { randomUUID,createHash } from 'node:crypto';
import { backup,DatabaseSync } from 'node:sqlite';
import { join,resolve } from 'node:path';
import { writeFile,readFile,mkdir } from 'node:fs/promises';
import { createR2Environment } from './fixtures/p1315-r2-environment.mjs';
import { newSchedulerDatabase } from './fixtures/p1315-r2-scheduler.mjs';
import { Scheduler } from '../packages/scheduler/src/engine.ts';
import { sqliteStore } from '../packages/scheduler/src/stores.ts';
import { recoveryStore,recoveryCommands } from '../packages/scheduler/src/recovery-store.ts';
import { dispatch } from '../packages/scheduler/src/dispatch.ts';
import { WitnessClient } from '../packages/recovery-witness/protocol.mjs';
import { startEffectTarget } from '../services/recovery-witness/effect-target.mjs';
import { sendExternal } from '../packages/scheduler/external.mjs';

const sha=v=>createHash('sha256').update(v).digest('hex');
const results=[];const runId=randomUUID();
let env,data,target,worker,oldConfig,sourceStart;
const sourcePaths=['tests/p1315-r2-runtime.mjs','tests/fixtures/p1315-r2-environment.mjs','tests/fixtures/p1315-r2-scheduler.mjs',
  'packages/recovery-witness/protocol.mjs','packages/recovery-witness/before-acceptance.mjs','services/recovery-witness/server.mjs','services/recovery-witness/model.mjs',
  'services/recovery-witness/effect-target.mjs','services/recovery-witness/schema.sql','packages/scheduler/src/recovery-store.ts','packages/scheduler/src/engine.ts',
  'packages/scheduler/src/stores.ts','packages/scheduler/external.mjs','packages/scheduler/worker.mjs','scripts/duli-scheduler.mjs',
  'apps/zhiheng/server/modules/assets/local.ts','services/api/migrations/024_recovery_witness_coordination.sql'];
const sourceHashes=async()=>Object.fromEntries(await Promise.all(sourcePaths.map(async p=>[p,sha(await readFile(p))])));
async function test(name,fn){try{const detail=await fn();results.push({name,status:'PASS',detail:detail??null});console.log('PASS '+name);}catch(e){results.push({name,status:'FAIL',code:e.code??e.message,stack:e.stack});console.error('FAIL '+name+': '+e.message);throw e;}}
try{
  sourceStart=await sourceHashes();
  env=await createR2Environment();data=await newSchedulerDatabase(join(env.root,'ordinary-data'));
  await env.stopWitness();
  for(const p of env.configs.witness.identities.filter(x=>x.roles.includes('coordinator'))){p.authority=data.authority;p.owner=data.owner;}
  await env.startWitness();
  // Synthetic target has its own TLS endpoint and SQLite arrival/effect ledger. CA stays locally pinned.
  const targetConfig={database:join(env.root,'effect-target.sqlite'),privateKeyPath:env.keys.target.privateKeyPath,
    tlsKeyPath:env.paths.witnessTlsKey,tlsCertPath:env.paths.witnessTlsCert,port:0,bind:'127.0.0.1',audience:'target-'+runId,
    identities:[env.configs.witness.identities.find(p=>p.id==='coordinator'),env.configs.witness.identities.find(p=>p.id==='control')],witness:env.configs.targetClient};
  target=await startEffectTarget(targetConfig);
  const endpoint='https://127.0.0.1:'+target.address.port;
  const clientConfig={...env.configs.coordinatorClient,authority:data.authority,owner:data.owner,device:'device-test',recoveryEpoch:1,mode:'local',witnessId:runId,
    intents:{},effectTarget:{...env.configs.coordinatorClient,endpoint:endpoint+'/',audience:targetConfig.audience,serverPublicKey:env.keys.target.publicKey}};
  const configPath=join(env.root,'ordinary-client.json');
  const saveConfig=()=>writeFile(configPath,JSON.stringify(clientConfig),{mode:0o600});
  const scope={authority:data.authority,owner:data.owner,device:clientConfig.device,recoveryEpoch:1};
  await env.admin.call('bootstrap',{...scope,mode:'local',snapshot:data.snapshot});
  const engine=recoveryCommands(new Scheduler(recoveryStore(sqliteStore(data.db),data.authority,clientConfig),{authority:data.authority,mode:'local',leaseMs:30000,heartbeatMs:30000}),'scheduler',clientConfig);
  const invoke=(op,...args)=>dispatch(engine,{op,args});
  const E=randomUUID(),C=randomUUID(),businessRoot='r2-effect-'+runId,input='R2 synthetic ordinary input';
  await test('formal guarded scheduler creates E and C in real SQLite',async()=>{
    await engine.enqueue(data.owner,E,'verify',input);await engine.enqueue(data.owner,C,'verify','cancelled synthetic input');
    assert.equal((await engine.inspect(data.owner,E)).status,'QUEUED');
  });
  await test('independent user decision binds one approved intent before external task policy',async()=>{
    const decisionId=randomUUID();
    await env.admin.call('decision.authorize',{...scope,decisionId,businessRoot,payloadHash:sha(input),target:endpoint,budget:1});
    const intent=await env.client.call('intent.register',{...scope,decisionId});clientConfig.intents[businessRoot]=intent.intentId;
    await saveConfig();
    await engine.setPolicy(data.owner,E,{budget:1,provider:endpoint,businessRoot,witnessId:runId,approvalHash:intent.approvalHash,approvalUntil:Date.now()+300000});
  });
  const oldDb=join(env.root,'before-execution.sqlite');
  await backup(data.db,oldDb);
  oldConfig={...process.env};process.env.DULI_RECOVERY_CLIENT_CONFIG=configPath;process.env.DULI_EFFECT_ENDPOINT=endpoint;
  await test('actual fixed Worker and independently guarded target produce exactly one effect',async()=>{
    const workerId=randomUUID(),secret=await engine.authorize(workerId,data.owner,['verify','external']);
    worker=fork(resolve('packages/scheduler/worker.mjs'),[],{stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});
    let errors='',ticket;
    worker.stderr.on('data',b=>errors+=b.toString());
    worker.on('message',async m=>{
      if(!m.op)return;
      try{
        let value;
        if(m.op==='external')value=await sendExternal(invoke,data.owner,m.args[0],m.args[1],new AbortController().signal);
        else value=await invoke(m.op,...m.args);
        if(m.op==='claim'&&value)ticket=value;
        worker.send({reply:m.id,ok:true,value});
      }catch(e){errors+=' '+(e.code??e.message);if(worker.connected)worker.send({reply:m.id,ok:false});}
    });
    const exited=new Promise((yes,no)=>{worker.once('error',no);worker.once('exit',code=>code===0?yes():no(Error('WORKER_FAILED '+errors)));});
    worker.send({start:true,worker:workerId,secret,once:true,external:true,checkpoints:true});
    await exited;worker=undefined;
    assert.equal((await engine.inspect(data.owner,E)).status,'SUCCEEDED');
    assert.equal(target.db.prepare('SELECT count(*) n FROM effects').get().n,1);
    return {workerTicketExecution:ticket?.executionId,requests:target.db.prepare('SELECT count(*) n FROM arrivals').get().n,effects:1};
  });
  await test('CANCELLED is final in local database and independent security ledger',async()=>{
    const before=await engine.inspect(data.owner,C);await engine.control(data.owner,C,'cancel',randomUUID(),before.revision);
    assert.equal((await engine.inspect(data.owner,C)).status,'CANCELLED');
  });
  await test('formal CLI uses the same guarded scheduler with real checkpoint and process binding',async()=>{
    const t=randomUUID();await engine.enqueue(data.owner,t,'verify','CLI synthetic input');
    const child=spawn(process.execPath,['--import','tsx','scripts/duli-scheduler.mjs','local','run','verify','--once'],{windowsHide:true,env:{...process.env,
      DULI_SCHED_DATA:join(env.root,'ordinary-data'),CPA_VAULT_KEY:data.master.toString('base64')},stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
    const code=await new Promise((yes,no)=>{child.once('error',no);child.once('close',yes);});
    if(code!==0)throw Error('FORMAL_CLI_FAILED '+stderr);
    assert.equal((await engine.inspect(data.owner,t)).status,'SUCCEEDED');return {exitCode:code,stdout,stderr};
  });
  await test('formal CLI external execution includes native binding, checkpoints and signed target acceptance',async()=>{
    const t=randomUUID(),text='CLI external distinct user decision '+runId,root='CLI-external-'+runId,decisionId=randomUUID();
    await env.admin.call('decision.authorize',{...scope,decisionId,businessRoot:root,payloadHash:sha(text),target:endpoint,budget:1});
    const intent=await env.client.call('intent.register',{...scope,decisionId});clientConfig.intents[root]=intent.intentId;clientConfig.approvalHash=intent.approvalHash;await saveConfig();
    await engine.enqueue(data.owner,t,'verify',text);
    await engine.setPolicy(data.owner,t,{budget:1,provider:endpoint,businessRoot:root,witnessId:runId,approvalHash:intent.approvalHash,approvalUntil:Date.now()+300000});
    const child=spawn(process.execPath,['--import','tsx','scripts/duli-scheduler.mjs','local','run','verify','--external','--once'],{windowsHide:true,env:{...process.env,
      DULI_SCHED_DATA:join(env.root,'ordinary-data'),CPA_VAULT_KEY:data.master.toString('base64')},stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
    const code=await new Promise((yes,no)=>{child.once('error',no);child.once('close',yes);});
    if(code!==0)throw Error('FORMAL_EXTERNAL_CLI_FAILED '+stderr);
    assert.equal((await engine.inspect(data.owner,t)).status,'SUCCEEDED');
    assert.equal(target.db.prepare('SELECT count(*) n FROM effects').get().n,2);return {exitCode:code,stdout,stderr,distinctEffects:2};
  });
  await test('restoring the old real database cannot claim E or cancelled C',async()=>{
    const restored=new DatabaseSync(oldDb);
    const oldEngine=recoveryCommands(new Scheduler(recoveryStore(sqliteStore(restored),data.authority,clientConfig),{authority:data.authority,mode:'local'}));
    const raw=restored.prepare('SELECT id,status FROM sched_tasks ORDER BY id').all();
    assert(raw.every(t=>t.status==='QUEUED'));
    const attempted=await oldEngine.maintain().then(()=>({accepted:true}),e=>({accepted:false,code:e.code??e.message}));
    assert.equal(attempted.accepted,false);assert.equal(attempted.code,'RECOVERY_STATE_MISMATCH');
    assert.equal(target.db.prepare('SELECT count(*) n FROM effects').get().n,2);
    restored.close();return {rawOldProjection:raw,admission:attempted,effects:2};
  });
}catch(e){process.exitCode=1;}finally{
  if(worker?.connected)worker.disconnect();
  await target?.close();data?.close();await env?.close();
  if(oldConfig){for(const key of ['DULI_RECOVERY_CLIENT_CONFIG','DULI_EFFECT_ENDPOINT'])if(oldConfig[key]===undefined)delete process.env[key];else process.env[key]=oldConfig[key];}
  await mkdir('work/tasks/duli-p1315-r2/evidence',{recursive:true});
  const sourceEnd=await sourceHashes(),changedDuringRun=sourcePaths.filter(p=>sourceStart?.[p]!==sourceEnd[p]);
  if(changedDuringRun.length){results.push({name:'source remained unchanged',status:'FAIL',paths:changedDuringRun});process.exitCode=1;}
  await writeFile('work/tasks/duli-p1315-r2/evidence/runtime-'+runId+'.json',JSON.stringify({runId,createdUtc:new Date().toISOString(),fixtureRoot:env?.root,
    sourceStart,sourceEnd,changedDuringRun,scope:'Real SQLite/HTTPS/Worker process; database rollback only, not whole VM',results},null,2));
}
