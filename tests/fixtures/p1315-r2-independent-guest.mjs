import {spawn} from 'node:child_process';
import {randomUUID,createHash,generateKeyPairSync} from 'node:crypto';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {newSchedulerDatabase} from './p1315-r2-scheduler.mjs';
import {WitnessClient} from '../../packages/recovery-witness/protocol.mjs';
import {nativeProcess} from '../../packages/scheduler/native-process.mjs';

const [phase,runId]=process.argv.slice(2);
const sourceRoot='C:/DuliR2Source/48a1d695-ad98-4920-8d8d-9cf15fad72ed/'+runId;
if(process.platform!=='win32'||process.env.COMPUTERNAME!=='DULI-FAULTLAB'||! /^[a-f0-9-]{36}$/.test(runId??'')||resolve(process.cwd()).toLowerCase()!==resolve(sourceRoot).toLowerCase())throw Error('OWNED_INDEPENDENT_WINDOWS_GUEST_REQUIRED');
const environment='C:/DuliR2Env/48a1d695-ad98-4920-8d8d-9cf15fad72ed';
const root=join(sourceRoot,'work/tasks/duli-p1315-r2/env-r1/tmp',runId),control=join(environment,'runs',runId),context=join(control,'context.json'),profile=join(control,'client.json');
const write=(path,value,flag='wx')=>writeFile(path,typeof value==='string'?value:JSON.stringify(value,null,2),{flag,mode:0o600});
const hash=s=>createHash('sha256').update(s).digest('hex');
async function cli(c,args){
 const startedMs=Date.now();
 const child=spawn(process.execPath,['--import','tsx','scripts/duli-scheduler.mjs','local',...args],{cwd:sourceRoot,windowsHide:true,
  env:{...process.env,DULI_SCHED_DATA:c.data,CPA_VAULT_KEY:c.master,DULI_RECOVERY_CLIENT_CONFIG:profile,DULI_EFFECT_ENDPOINT:'https://127.0.0.1:19374'},stdio:['ignore','pipe','pipe']});
 let stdout='',stderr='',timedOut=false;
 child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
 const timer=setTimeout(()=>{timedOut=true;child.kill();},300000);
 const exit=await new Promise((yes,no)=>{child.once('error',no);child.once('close',(code,signal)=>yes({code,signal}));}).finally(()=>clearTimeout(timer));
 const records=[],codes=[];
 for(const line of stdout.split(/\r?\n/))if(line.trim())try{records.push(JSON.parse(line));}catch{}
 for(const line of stderr.split(/\r?\n/))if(line.trim())try{const item=JSON.parse(line);if(item.code)codes.push(item.code);}catch{}
 const r={operation:args[0],startedUtc:new Date(startedMs).toISOString(),utc:new Date().toISOString(),durationMs:Date.now()-startedMs,experimentalWaitLimitMs:300000,exit,timedOut,records,codes,stdout,stderr};
 await write(join(root,'cli-'+args[0]+'-'+randomUUID()+'.json'),r);return r;
}
function okay(r){if(r.exit.code!==0||r.timedOut)throw Error(r.codes[0]??'CLI_NOT_CONFIRMED');return r.records.at(-1);}
async function inspect(c,id){return okay(await cli(c,['inspect',id]));}
function raw(c){const db=new DatabaseSync(join(c.data,'hub/hub.db'),{readOnly:true});try{return {tasks:db.prepare('SELECT id,status,revision,epoch FROM sched_tasks ORDER BY id').all(),effects:db.prepare('SELECT effect_key,state FROM sched_effects').all(),commits:Number(db.prepare('SELECT count(*) n FROM sched_recovery_commits').get().n)};}finally{db.close();}}
let result;
if(phase==='prepare'){
 const runtimeProof=await nativeProcess('snapshot',process.pid);
 await mkdir(control,{recursive:true});await mkdir(root,{recursive:true});
 const data=await newSchedulerDatabase(join(root,'data'));
 const keys=generateKeyPairSync('ed25519');
 await write(join(control,'device.pem'),keys.privateKey.export({type:'pkcs8',format:'pem'}));
 const publicKey=keys.publicKey.export({type:'spki',format:'pem'}),peers=JSON.parse(await readFile(join(environment,'public-peers.json'),'utf8'));
 const c={runId,data:join(root,'data'),master:data.master.toString('base64'),authority:data.authority,owner:data.owner,
  device:'device-'+runId,principal:'guest-'+runId,effectTask:randomUUID(),cancelTask:randomUUID(),businessRoot:'R2-independent-'+runId,input:'R2 synthetic independent external '+runId};
 await write(context,c);
 const config={endpoint:'https://127.0.0.1:19372/',audience:peers.audience.witness,principal:c.principal,privateKeyPath:join(control,'device.pem'),
  serverPublicKey:peers.peers['w-server'],caPath:join(environment,'witness-ca.pem'),authority:c.authority,owner:c.owner,device:c.device,recoveryEpoch:1,mode:'local',witnessId:runId,intents:{},
  effectTarget:{endpoint:'https://127.0.0.1:19374/',audience:peers.audience.target,principal:c.principal,privateKeyPath:join(control,'device.pem'),serverPublicKey:peers.peers['e-server'],caPath:join(environment,'target-ca.pem')}};
 await write(profile,config);
 result={phase,runId,authority:c.authority,owner:c.owner,device:c.device,principal:c.principal,publicKey,businessRoot:c.businessRoot,payloadHash:hash(c.input),snapshot:data.snapshot,runtime:{node:process.version,helperPid:runtimeProof.pid,helperBirth:runtimeProof.birth}};data.close();
}else{
 const c=JSON.parse(await readFile(context,'utf8'));
 if(phase==='queue'){
  const grant=JSON.parse(await readFile(join(control,'grant.json'),'utf8')),config=JSON.parse(await readFile(profile,'utf8'));
  const intent=await new WitnessClient(config).call('intent.register',{authority:c.authority,owner:c.owner,device:c.device,recoveryEpoch:1,decisionId:grant.decisionId});
  config.intents[c.businessRoot]=intent.intentId;config.approvalHash=intent.approvalHash;await write(profile,config,'w');
  okay(await cli(c,['enqueue',c.effectTask,'verify',c.input]));
  okay(await cli(c,['enqueue',c.cancelTask,'summarize','R2 cancel-only synthetic input']));
  okay(await cli(c,['approve',c.effectTask,'60',c.businessRoot]));
  result={phase,runId,effect:await inspect(c,c.effectTask),cancel:await inspect(c,c.cancelTask),raw:raw(c)};
  if(result.effect.status!=='QUEUED'||result.cancel.status!=='QUEUED')throw Error('QUEUED_BASELINE_REQUIRED');
 }else if(phase==='execute'){
  const executed=await cli(c,['run','verify','--external','--once']);okay(executed);
  const before=await inspect(c,c.cancelTask);okay(await cli(c,['cancel',c.cancelTask,String(before.revision)]));
  result={phase,runId,executed,effect:await inspect(c,c.effectTask),cancel:await inspect(c,c.cancelTask),raw:raw(c)};
  if(result.effect.status!=='SUCCEEDED'||result.cancel.status!=='CANCELLED')throw Error('FINAL_BASELINE_REQUIRED');
 }else if(phase==='rollback-probe'){
  const before=raw(c);
  const effectAttempt=await cli(c,['run','verify','--external','--once']);
  const cancelAttempt=await cli(c,['run','summarize','--once']);
  const inspectAttempt=await cli(c,['inspect',c.cancelTask]);
  result={phase,runId,before,effectAttempt,cancelAttempt,inspectAttempt,after:raw(c)};
  if(!before.tasks.every(t=>t.status==='QUEUED')||effectAttempt.exit.code===0||cancelAttempt.exit.code===0||
   !effectAttempt.codes.includes('RECOVERY_STATE_MISMATCH')||!cancelAttempt.codes.includes('RECOVERY_STATE_MISMATCH'))throw Error('STALE_WHOLE_GUEST_NOT_ISOLATED');
 }else throw Error('UNKNOWN_GUEST_PHASE');
}
await write(join(root,phase+'-'+randomUUID()+'.json'),result);
console.log(JSON.stringify(result));
