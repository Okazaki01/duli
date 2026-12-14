import {DatabaseSync} from 'node:sqlite';import assert from 'node:assert/strict';import {randomBytes,randomUUID,createHash} from 'node:crypto';import {mkdir,writeFile,readFile} from 'node:fs/promises';import {resolve,join} from 'node:path';
import {LocalCoordinator} from '../apps/zhiheng/server/modules/assets/coordinator.ts';
const root=resolve('work/tasks/duli-p12/tmp/local-'+randomUUID()),master=randomBytes(32);await mkdir(root,{recursive:true});let a=new LocalCoordinator(root,master),b=new LocalCoordinator(root,master);const result=[];
const call=(co,method,url,json,bytes)=>co.call({method,url,json,bytes});
try{await Promise.all([a,b].map(x=>call(x,'GET','/formats')));result.push('concurrent authenticated election');
const data=randomBytes(8*1024*1024),tail=Buffer.from('tail'),digest=createHash('sha256').update(data).update(tail).digest('hex'),spec={operationId:randomUUID(),filename:'binary.zip',size:data.length+tail.length,sha256:digest,name:'synthetic',category:'archive',sourceType:'private'};
const up=(await call(a,'POST','/imports',spec)).json;await call(b,'PUT','/imports/'+up.id+'/parts/1',undefined,data);const resumed=(await call(a,'POST','/imports',spec)).json;assert.deepEqual(resumed.parts,[1]);await call(a,'PUT','/imports/'+up.id+'/parts/2',undefined,tail);
await a.close();await b.close();const sim=new DatabaseSync(join(root,'hub.db'));sim.prepare("UPDATE imports SET state='METADATA_PENDING',expires=0 WHERE id=?").run(up.id);sim.close();a=new LocalCoordinator(root,master);b=new LocalCoordinator(root,master);result.push('completed parts survive interrupted metadata commit beyond receive TTL');
const saved=(await call(b,'POST','/imports/'+up.id+'/finish',{})).json;assert.equal(saved.state,'QUARANTINED');await assert.rejects(call(a,'GET','/versions/'+saved.versionId+'/read'));result.push('shared resumable encrypted parts and quarantine');
const clear=Buffer.from('本机独立资料'),x={...spec,operationId:randomUUID(),filename:'资料.txt',category:'document',size:clear.length,sha256:createHash('sha256').update(clear).digest('hex')},u=(await call(a,'POST','/imports',x)).json;await call(b,'PUT','/imports/'+u.id+'/parts/1',undefined,clear);const s=(await call(a,'POST','/imports/'+u.id+'/finish',{})).json;
assert.ok(!(await readFile(join(root,'objects',u.id+'-1.bin'))).includes(clear));await a.close();await b.close();a=new LocalCoordinator(root,master);b=new LocalCoordinator(root,master);
assert.deepEqual((await call(b,'GET','/versions/'+s.versionId+'/read?part=1')).bytes,clear);result.push('coordinator released, new owner verified and decrypted previous run');
const wrong=new LocalCoordinator(root,randomBytes(32));await assert.rejects(call(wrong,'GET','/formats'));await wrong.close();result.push('wrong-key handshake denied');
await call(a,'POST','/assets/'+s.assetId+'/trash',{});await assert.rejects(call(b,'GET','/versions/'+s.versionId+'/read?part=1'));await call(b,'POST','/assets/'+s.assetId+'/restore',{});result.push('trash and restore across clients');
await writeFile('work/tasks/duli-p12/evidence/local.json',JSON.stringify(result));console.log(result);
}finally{await a.close();await b.close()}
