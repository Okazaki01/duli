import { spawn } from 'node:child_process';
import { randomUUID,createHash } from 'node:crypto';
import { mkdir,writeFile,readFile } from 'node:fs/promises';
import { join,resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { newSchedulerDatabase } from './p1315-r2-scheduler.mjs';

const [phase,runId]=process.argv.slice(2);
if(process.platform!=='win32'||process.env.COMPUTERNAME!=='DULI-FAULTLAB'||! /^[a-f0-9-]{36}$/.test(runId??'')||resolve(process.cwd()).toLowerCase()!==resolve('C:/DuliLab').toLowerCase())throw Error('OWNED_WINDOWS_GUEST_REQUIRED');
const root=join('C:/DuliLab/work/tasks/duli-p1315-r2/tmp',runId),control=join('C:/DuliLabControl/R2',runId),privatePath=join(control,'context.json');
const writeNew=(path,value)=>writeFile(path,JSON.stringify(value,null,2),{flag:'wx',mode:0o600});
const hash=s=>createHash('sha256').update(s).digest('hex');
async function cli(c,args){
  const child=spawn(process.execPath,['--import','tsx','scripts/duli-scheduler.mjs','local',...args],{cwd:'C:/DuliLab',windowsHide:true,
    env:{...process.env,DULI_SCHED_DATA:c.data,CPA_VAULT_KEY:c.master,DULI_RECOVERY_CLIENT_CONFIG:join(control,'client.json'),DULI_EFFECT_ENDPOINT:'https://127.0.0.1:19374'},stdio:['ignore','pipe','pipe']});
  let out='',err='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>err+=b);
  const exit=await new Promise((yes,no)=>{child.once('error',no);child.once('close',(code,signal)=>yes({code,signal}));});
  const records=[];for(const line of out.split(/\r?\n/))if(line.trim())try{records.push(JSON.parse(line));}catch{}
  const codes=[];for(const line of err.split(/\r?\n/))if(line.trim())try{const e=JSON.parse(line);if(e.code)codes.push(e.code);}catch{}
  await writeNew(join(root,'cli-'+args[0]+'-'+randomUUID()+'.json'),{operation:args[0],exit,stdout:out,stderr:err,records,codes});
  return {exit,records,codes};
}
function requireOk(r){if(r.exit.code!==0)throw Error(r.codes[0]??'CLI_FAILED');return r.records.at(-1);}
async function inspect(c,id){return requireOk(await cli(c,['inspect',id]));}
async function raw(c){const db=new DatabaseSync(join(c.data,'hub/hub.db'),{readOnly:true});try{return {tasks:db.prepare('SELECT id,status,revision,epoch FROM sched_tasks ORDER BY id').all(),effects:db.prepare('SELECT effect_key,state FROM sched_effects').all(),commits:Number(db.prepare('SELECT count(*) n FROM sched_recovery_commits').get().n)};}finally{db.close();}}
let result;
if(phase==='prepare'){
  await mkdir(control,{recursive:true});await mkdir(root,{recursive:true});
  const data=await newSchedulerDatabase(join(root,'data'));
  const c={runId,data:join(root,'data'),master:data.master.toString('base64'),authority:data.authority,owner:data.owner,
    effectTask:randomUUID(),cancelTask:randomUUID(),businessRoot:'R2-VM-'+runId,input:'R2 isolated synthetic external '+runId};
  await writeNew(privatePath,c);
  result={phase,runId,authority:c.authority,owner:c.owner,businessRoot:c.businessRoot,payloadHash:hash(c.input),snapshot:data.snapshot};data.close();
}else{
  const c=JSON.parse(await readFile(privatePath,'utf8'));
  if(phase==='queue'){
    requireOk(await cli(c,['enqueue',c.effectTask,'verify',c.input]));
    requireOk(await cli(c,['enqueue',c.cancelTask,'summarize','R2 cancel-only synthetic']));
    requireOk(await cli(c,['approve',c.effectTask,'60',c.businessRoot]));
    result={phase,runId,effect:await inspect(c,c.effectTask),cancel:await inspect(c,c.cancelTask),raw:await raw(c)};
    if(result.effect.status!=='QUEUED'||result.cancel.status!=='QUEUED')throw Error('QUEUE_PRECONDITION');
  }else if(phase==='execute'){
    const executed=await cli(c,['run','verify','--external','--once']);requireOk(executed);
    const before=await inspect(c,c.cancelTask);requireOk(await cli(c,['cancel',c.cancelTask,String(before.revision)]));
    result={phase,runId,executed,effect:await inspect(c,c.effectTask),cancel:await inspect(c,c.cancelTask),raw:await raw(c)};
    if(result.effect.status!=='SUCCEEDED'||result.cancel.status!=='CANCELLED')throw Error('FIRST_EXECUTION_PRECONDITION');
  }else if(phase==='rollback-probe'){
    const before=await raw(c);
    const effectAttempt=await cli(c,['run','verify','--external','--once']);
    const cancelAttempt=await cli(c,['run','summarize','--once']);
    const inspectAttempt=await cli(c,['inspect',c.cancelTask]);
    result={phase,runId,before,effectAttempt,cancelAttempt,inspectAttempt,after:await raw(c)};
    if(effectAttempt.exit.code===0||cancelAttempt.exit.code===0||!effectAttempt.codes.includes('RECOVERY_STATE_MISMATCH')||!cancelAttempt.codes.includes('RECOVERY_STATE_MISMATCH'))throw Error('OLD_GUEST_NOT_ISOLATED');
  }else throw Error('UNKNOWN_GUEST_PHASE');
}
await writeNew(join(root,phase+'.json'),result);
console.log(JSON.stringify(result));
