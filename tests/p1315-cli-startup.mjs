import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {LocalHub} from '../apps/zhiheng/server/modules/assets/local.ts';
const task=resolve('work/tasks/duli-p1516');
assert.equal(JSON.parse(await readFile(join(task,'evidence/environment-admission.json'),'utf8')).status,'GRANTED');
const root=join(task,'tmp','cli-startup-'+randomUUID());await mkdir(root,{recursive:true});
const sourcePath=resolve('scripts/duli-scheduler.mjs'),original=await readFile(sourcePath,'utf8');
const sourceUrl=pathToFileURL(sourcePath).href;
const master=randomBytes(32),cases=[];
const envBase=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(SystemRoot|WINDIR|PATH|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE|COMSPEC)$/i.test(k)));
const cli=async(file,data,...args)=>new Promise((yes,no)=>{
 const p=spawn(process.execPath,['--import','tsx',file,'local',...args],{cwd:resolve('.'),env:{...envBase,DULI_SCHED_DATA:data,CPA_VAULT_KEY:master.toString('base64')},windowsHide:true,stdio:['ignore','pipe','pipe']});
 let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);p.once('error',no);
 const limit=setTimeout(()=>{p.kill();no(Error('CLI_STARTUP_NOT_BOUNDED'))},30000);
 p.once('close',code=>{clearTimeout(limit);yes({pid:p.pid,code,records:out.split(/\r?\n/).filter(x=>x.trim().startsWith('{')).map(x=>JSON.parse(x)),errors:err.split(/\r?\n/).filter(x=>x.trim().startsWith('{')).map(x=>JSON.parse(x))})});
});
function copySource(text){return text.replace(/\bfrom\s*(["'])(\.\.?\/[^"']+)\1/g,(_a,_q,s)=>'from '+JSON.stringify(new URL(s,sourceUrl).href)).replaceAll('import.meta.url',JSON.stringify(sourceUrl))}
try{
 for(const variant of ['missing-helper','snapshot-after-fork','async-start-send','delivered-before-register']){
  const data=join(root,variant);await mkdir(data,{recursive:true});const hub=new LocalHub(join(data,'hub'),master);await hub.close();
  for(const command of ['enable-checkpoints','enable-security'])assert.equal((await cli(sourcePath,data,command)).code,0);
  const id=randomUUID();assert.equal((await cli(sourcePath,data,'enqueue',id,'verify','P15 startup only',randomUUID())).code,0);
  let text=original;
  if(variant==='missing-helper'){
    const old="await nativeProcess('snapshot',process.pid)";assert.equal(text.split(old).length,2);
    text=text.replace(old,"await nativeProcess('snapshot',process.pid,'',"+JSON.stringify(join(data,'does-not-exist.exe'))+")");
  }else if(variant==='snapshot-after-fork'){
    const old='await nativeProcess("snapshot", child.pid)';assert.equal(text.split(old).length,2);
    text=text.replace(old,'(()=>{throw Error("SYNTHETIC_SNAPSHOT_FAILURE")})()');
  }else if(variant==='async-start-send'){
    const old='const startMessage={';assert.equal(text.split(old).length,2);
    text=text.replace(old,"const realSend=child.send.bind(child);child.send=(m,...a)=>{if(m.start)child.disconnect();return realSend(m,...a)};\n"+old);
  }else{
    const old='if(!(await startDelivered))return;';assert.equal(text.split(old).length,2);
    text=text.replace(old,old+'\nif(m.op==="register"){child.kill();return;}');
  }
  const file=join(root,variant+'.mjs');await writeFile(file,copySource(text));
  const started=Date.now(),result=await cli(file,data,'run','verify','--once');assert.notEqual(result.code,0);
  const cleanup=result.errors.find(e=>e.code==='WORKER_STARTUP_CLEANED');
  if(['snapshot-after-fork','async-start-send'].includes(variant)){assert.ok(cleanup,JSON.stringify(result.errors));assert.equal(cleanup.processStopped,true);assert.equal(cleanup.enrollmentInvalidated,true)}
  const db=new DatabaseSync(join(data,'hub/hub.db'),{readOnly:true});
  const active=Number(db.prepare("SELECT count(*) n FROM sched_executions WHERE status='ACTIVE'").get().n);
  const valid=Number(db.prepare('SELECT count(*) n FROM sched_workers WHERE enabled=1 AND (session_hash IS NOT NULL OR enrol_hash IS NOT NULL)').get().n);
  const status=db.prepare('SELECT status FROM sched_tasks WHERE id=?').get(id).status;db.close();
  assert.equal(active,0);assert.equal(valid,0);assert.equal(status,'QUEUED');
  cases.push({variant,elapsedMs:Date.now()-started,cliPid:result.pid,exitCode:result.code,cleanup:cleanup??null,errors:result.errors,active,valid,status,copySha256:createHash('sha256').update(await readFile(file)).digest('hex'),passed:true});
 }
}finally{await writeFile(join(root,'result.json'),JSON.stringify({root,cases,sourceSha256:createHash('sha256').update(original).digest('hex'),status:cases.length===4?'PASS':'FAIL'},null,2))}
console.log(JSON.stringify({root,cases:cases.length,status:'PASS'}));
