import {fork} from 'node:child_process';import {once} from 'node:events';import {fileURLToPath} from 'node:url';import {join,resolve} from 'node:path';
import {mkdir,readdir,writeFile} from 'node:fs/promises';import assert from 'node:assert/strict';import {randomUUID,createHash} from 'node:crypto';import {LocalCoordinator} from '../apps/zhiheng/server/modules/assets/coordinator.ts';import {loadVaultKey} from '../apps/zhiheng/server/vault.ts';
if(process.argv[2]==='--child'){
 const dir=process.argv[3],key=loadVaultKey(dir),co=new LocalCoordinator(join(dir,'hub'),key);
 process.on('message',async msg=>{if(msg==='bye'){await co.close();process.exit(0)}else try{const r=await co.call({...msg,bytes:msg.payload?Buffer.from(msg.payload):undefined});process.send({json:r.json,bytes:r.bytes?.toString('hex')})}catch(e){process.send({error:e.message})}});process.send({ready:true});
}else{
 const dir=resolve('work/tasks/duli-p12/tmp/cold-'+randomUUID());await mkdir(dir,{recursive:true});const kids=[];
 try{
 const boot=()=>{const child=fork(fileURLToPath(import.meta.url),['--child',dir],{windowsHide:true,stdio:['ignore','ignore','inherit','ipc'],env:{...process.env,CPA_VAULT_KEY:''}});kids.push(child);return once(child,'message').then(([m])=>{assert.ok(m.ready);return child})};
 const [a,b]=await Promise.all([boot(),boot()]);async function rpc(c,msg){const wait=once(c,'message');c.send(msg);const [r]=await wait;assert.ok(!r.error,r.error);return r}
 // Both child processes generated/loaded DPAPI material in the same fresh directory.
 await rpc(a,{method:'GET',url:'/formats'});await rpc(b,{method:'GET',url:'/formats'});const data=Buffer.from('恢复同一笔上传'),s={operationId:randomUUID(),name:'恢复',filename:'恢复.txt',category:'document',size:data.length,sha256:createHash('sha256').update(data).digest('hex'),sourceType:'private'};
 const {json:{id}}=await rpc(b,{method:'POST',url:'/imports',json:s});
 // Emulate a torn staging file under the exact owned staging name, then kill the process that owns the pipe.
 await writeFile(join(dir,'hub','objects',id+'-1.bin.pending'),Buffer.from('partial'));const dead=once(a,'exit');a.kill();await dead;
 const u=await rpc(b,{method:'POST',url:'/imports',json:s});assert.equal(u.json.id,id);await rpc(b,{method:'PUT',url:'/imports/'+id+'/parts/1',payload:[...data]});const v=await rpc(b,{method:'POST',url:'/imports/'+id+'/finish',json:{}});
 assert.equal((await rpc(b,{method:'GET',url:'/versions/'+v.json.versionId+'/read?part=1'})).bytes,data.toString('hex'));
 console.log('PASS independent cold-start DPAPI, single authority, forced process exit and recovery from synthesized torn staging chunk');
 }finally{for(const k of kids)if(k.exitCode===null&&!k.killed){const done=once(k,'exit');k.send('bye');await done}}
}
