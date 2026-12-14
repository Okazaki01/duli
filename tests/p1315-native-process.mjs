import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,readFile,writeFile,copyFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {resolve,join} from 'node:path';
import {nativeProcess,windowsSystemEnvironment} from '../packages/scheduler/native-process.mjs';
const task=resolve('work/tasks/duli-p1516');
assert.equal(JSON.parse(await readFile(join(task,'evidence/environment-admission.json'),'utf8')).status,'GRANTED');
const root=join(task,'tmp','native-process-'+randomUUID());await mkdir(root,{recursive:true});
const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});
const closed=new Promise(done=>child.once('close',code=>done(code)));
const facts=[];
try{
 const birth=await nativeProcess('snapshot',child.pid);
 const legacy=await nativeProcess('snapshot',child.pid,'',resolve('packages/scheduler/windows-process.ps1'));
 assert.equal(birth.birth,legacy.birth);assert.equal(typeof birth.birth,'string');
 facts.push({name:'native/legacy raw FILETIME compatibility',pid:child.pid,birth:birth.birth,passed:true});
 const mismatch=await nativeProcess('stop',child.pid,(BigInt(birth.birth)+1n).toString());
 assert.equal(mismatch.action,'pid-reused-left-alone');assert.equal(child.exitCode,null);
 assert.equal((await nativeProcess('snapshot',child.pid)).birth,birth.birth);
 facts.push({name:'wrong birth leaves target alive',proof:mismatch,passed:true});
 const copy=join(root,'tampered.exe');await copyFile(resolve('packages/scheduler/native/runtime/windows-process.exe'),copy);
 const bytes=await readFile(copy);bytes[bytes.length-1]^=1;await writeFile(copy,bytes);
 await assert.rejects(nativeProcess('snapshot',child.pid,'',copy),/NATIVE_PROCESS_CODE_MISMATCH/);
 facts.push({name:'tampered helper rejected before launch',passed:true});
 const goodCopy=join(root,'sidecar.exe');await copyFile(resolve('packages/scheduler/native/runtime/windows-process.exe'),goodCopy);await writeFile(goodCopy+'.config','<configuration/>');
 await assert.rejects(nativeProcess('snapshot',child.pid,'',goodCopy),/NATIVE_PROCESS_SIDECAR_REJECTED/);
 facts.push({name:'unapproved CLR sidecar rejected',passed:true});
 const saved={COR_ENABLE_PROFILING:process.env.COR_ENABLE_PROFILING,COR_PROFILER:process.env.COR_PROFILER,DULI_SYNTHETIC_SECRET:process.env.DULI_SYNTHETIC_SECRET};
 try{
  process.env.COR_ENABLE_PROFILING='1';process.env.COR_PROFILER='{11111111-1111-1111-1111-111111111111}';process.env.DULI_SYNTHETIC_SECRET='p15-only-no-real-key';
  assert(!('COR_PROFILER'in windowsSystemEnvironment()));assert(!('DULI_SYNTHETIC_SECRET'in windowsSystemEnvironment()));
  assert.equal((await nativeProcess('snapshot',child.pid)).birth,birth.birth);
 }finally{for(const [k,v]of Object.entries(saved)){if(v===undefined)delete process.env[k];else process.env[k]=v}}
 facts.push({name:'profiler and secret environment excluded',passed:true});
 const stopped=await nativeProcess('stop',child.pid,birth.birth);assert.equal(stopped.status,'stopped');assert.equal(stopped.waitResult,0);
 const code=await closed;assert.notEqual(code,null);
 facts.push({name:'correct birth terminates retained process identity',proof:stopped,exitCode:code,passed:true});
 const absent=await nativeProcess('stop',child.pid,birth.birth);assert.equal(absent.status,'stopped');
 facts.push({name:'already absent original identity',proof:absent,passed:true});
 await assert.rejects(promisify(execFile)(resolve('packages/scheduler/native/runtime/windows-process.exe'),['--action','invalid','--pid',String(process.pid)],{windowsHide:true,env:windowsSystemEnvironment()}),e=>e.code===2&&JSON.parse(e.stdout).error==='INVALID_ARGUMENTS');
 facts.push({name:'invalid command refused',passed:true});
}finally{
 if(child.exitCode===null&&child.signalCode===null){child.kill();await closed}
 await writeFile(join(root,'result.json'),JSON.stringify({root,facts,status:facts.length===8?'PASS':'FAIL'},null,2));
}
console.log(JSON.stringify({root,facts:facts.length,status:'PASS'}));
