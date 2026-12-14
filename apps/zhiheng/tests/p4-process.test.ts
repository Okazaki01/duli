import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {readFixture} from './p4-fixture';

test('P4 actual process termination invalidates the old capability and leaves an interrupted non-resuming receipt',{timeout:15000},async()=>{
 const root=fileURLToPath(new URL('../../../',import.meta.url)),task=join(root,'work/tasks/duli-p4-readtools-20261107/tmp/process');mkdirSync(task,{recursive:true});const dir=mkdtempSync(join(task,'crash-')),path=join(dir,'study.db'),key=randomBytes(32);
 const child=spawn(process.execPath,['--import','tsx','tests/fixtures/p4-crash-child.mjs',path],{cwd:root,env:{...process.env,P4_SYNTHETIC_KEY:key.toString('base64')},stdio:['ignore','ignore','pipe','ipc'],windowsHide:true});
 let diagnostic='';child.stderr?.on('data',b=>diagnostic+=String(b));
 try{
  const message=await new Promise<any>((yes,no)=>{const timer=setTimeout(()=>no(Error('Child readiness timeout: '+diagnostic)),8000);child.once('message',m=>{clearTimeout(timer);yes(m);});child.once('error',e=>{clearTimeout(timer);no(e);});child.once('exit',code=>{clearTimeout(timer);no(Error('Child exited '+code+': '+diagnostic));});});
  const exited=new Promise<void>(r=>child.once('exit',()=>r()));child.kill();await exited;
  const recovered=readFixture({path,key});try{const state=recovered.service.snapshot();assert.equal(state.grants.find(g=>g.id===message.grantId)!.status,'closed');assert.equal(state.calls[0].status,'interrupted');assert.equal(state.grants[0].outputCharsReserved,0);await assert.rejects(()=>recovered.service.invoke(message.request,message.capability),/READ_GRANT_SESSION_CHANGED|READ_GRANT_INACTIVE/);assert.equal(recovered.source.controls.searchCalls,0);}finally{await recovered.close();}
 }finally{if(child.exitCode===null)child.kill();key.fill(0);}
});
