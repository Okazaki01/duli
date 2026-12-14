import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {GetBucketVersioningCommand,ListObjectVersionsCommand,S3Client} from '@aws-sdk/client-s3';
import {startDatabase} from '../scripts/database-runtime.mjs';
import {Database} from '../services/api/src/database.ts';
import {HubUploads} from '../services/api/src/hub/uploads.ts';
import {S3ObjectStore,S3StoreError} from '../services/api/src/hub/s3-store.ts';

// node --import tsx tests/p12-storage-faults.mjs
// Faults are injected only into wrappers. PostgreSQL and S3 operations themselves are real.
const evidence=resolve('work/tasks/duli-p12/fault-evidence','run-'+Date.now()+'-'+randomUUID().slice(0,8));
await mkdir(evidence,{recursive:true});
const sourceFiles=['services/api/src/hub/uploads.ts','services/api/src/hub/s3-store.ts','services/api/src/database.ts'];
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const sourceHashes=async()=>Object.fromEntries(await Promise.all(sourceFiles.map(async path=>[path,hash(await readFile(path))])));
const report={startedAt:new Date().toISOString(),scope:'fresh private PostgreSQL; loopback S3 test fixture; synthetic owner and content',injection:'method wrappers; real mutations complete before response-loss injection where stated',sourceAtStart:await sourceHashes(),tests:[]};
let runtime,db,store,s3;
const fixture=JSON.parse(await readFile(resolve('work/tasks/duli-p12/.private/service.json'),'utf8'));
assert.equal(new URL(fixture.endpoint).hostname,'127.0.0.1','S3 test fixture must be loopback');
const config={endpoint:fixture.endpoint,region:'us-east-1',bucket:fixture.bucket,credentials:{accessKeyId:fixture.key,secretAccessKey:fixture.secret}};
const owner=randomUUID();
const detail={};
function trace(key,value){detail[key]=value;}
function safeMessage(e){return String(e?.message??e).replace(/postgres(?:ql)?:\/\/\S+/gi,'[database URL redacted]').slice(0,1800);}
async function rejected(fn){try{await fn();}catch(e){return e;}throw new Error('Expected the injected failure or conflict');}
function hasCode(error,code){assert.equal(error?.getResponse?.()?.code,code);}
async function test(name,fn){
 for(const key of Object.keys(detail))delete detail[key];
 try{await fn();report.tests.push({name,status:'passed',evidence:{...detail}});console.log('PASS '+name);}
 catch(e){report.tests.push({name,status:'failed',error:safeMessage(e),evidence:{...detail}});console.error('FAIL '+name+': '+safeMessage(e));process.exitCode=1;}
}
function dbFault(predicate){
 let triggered=0;
 return {db:{worker:db.worker,asUser:(who,fn)=>db.asUser(who,client=>fn(new Proxy(client,{get(target,property){
  if(property==='query')return (...args)=>{if(!triggered&&predicate(args)){triggered++;throw Error('INJECTED_DB_RECEIPT_LOSS');}return target.query(...args);};
  const value=target[property];return typeof value==='function'?value.bind(target):value;
 }})))},get triggered(){return triggered;}};
}
function wrapStore(overrides={}){return new Proxy(store,{get(target,property){if(property in overrides)return overrides[property];const value=target[property];return typeof value==='function'?value.bind(target):value;}});}
const specFor=(tag,content,extra={})=>({operationId:randomUUID(),filename:tag+'.txt',name:tag,category:'document',space:'private',size:content.length,sha256:hash(content),mime:'text/plain',sourceType:'private',sourceRef:'synthetic fault test',rights:'private-use',...extra});
const content=tag=>Buffer.from('synthetic '+tag+' '+randomUUID()+'\n');
const uploader=(database=db,objectStore=store)=>new HubUploads(database,objectStore);
async function row(id){return (await runtime.admin.query('SELECT id,state,object_key,backend_id,result_id,parts,redundant_version FROM hub.uploads WHERE id=$1',[id])).rows[0];}
async function versions(key){const result=await s3.send(new ListObjectVersionsCommand({Bucket:fixture.bucket,Prefix:key}));return (result.Versions??[]).filter(v=>v.Key===key);}
async function bytes(key,versionId){const obj=await store.get({key,versionId});const chunks=[];for await(const chunk of obj.body)chunks.push(Buffer.from(chunk));return Buffer.concat(chunks);}
async function prepared(tag,extra={}){const body=content(tag),spec=specFor(tag,body,extra),up=await uploader().begin(owner,spec);await uploader().part(owner,up.id,1,body);return {body,spec,id:up.id};}
async function committed(tag,extra={}){const p=await prepared(tag,extra);const result=await uploader().finish(owner,p.id);const r=await row(p.id);const v=(await runtime.admin.query('SELECT storage_key,store_version FROM hub.versions WHERE id=$1',[result.versionId])).rows[0];assert.ok(v);return {...p,...result,row:r,version:v};}
async function conflictPair(tag){
 const base=await committed(tag+'-base');
 const loser=await prepared(tag+'-loser',{assetId:base.assetId,expectedRevision:1});
 const winner=await prepared(tag+'-winner',{assetId:base.assetId,expectedRevision:1});
 const win=await uploader().finish(owner,winner.id);const error=await rejected(()=>uploader().finish(owner,loser.id));hasCode(error,'VERSION_CONFLICT');
 const loserRow=await row(loser.id);assert.equal(loserRow.state,'CONFLICT_STORED');
 const winVersion=(await runtime.admin.query('SELECT storage_key,store_version FROM hub.versions WHERE id=$1',[win.versionId])).rows[0];
 assert.deepEqual(await bytes(winVersion.storage_key,winVersion.store_version),winner.body);
 return {base,loser,loserRow,winner,win,winVersion};
}
try{
 runtime=await startDatabase({directory:join(evidence,'postgres')});
 Object.assign(process.env,runtime.env,{NODE_ENV:'test'});
 db=new Database();store=new S3ObjectStore(config);
 s3=new S3Client({...config,forcePathStyle:true,maxAttempts:1});
 const versioning=await s3.send(new GetBucketVersioningCommand({Bucket:fixture.bucket}));assert.equal(versioning.Status,'Enabled');
 await runtime.admin.query('INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)',[owner,'fault-'+owner+'@example.test','合成故障测试','unused-synthetic']);

 await test('MPU creation succeeds but DB backend receipt is lost; retry adopts it',async()=>{
  const body=content('mpu-receipt'),spec=specFor('mpu-receipt',body);
  const fault=dbFault(args=>String(args[0]).startsWith('UPDATE hub.uploads SET backend_id='));
  const error=await rejected(()=>uploader(fault.db).begin(owner,spec));assert.match(error.message,/INJECTED_DB_RECEIPT_LOSS/);assert.equal(fault.triggered,1);
  const pending=(await runtime.admin.query('SELECT id,state,object_key,backend_id FROM hub.uploads WHERE owner_id=$1 AND op=$2',[owner,spec.operationId])).rows[0];
  assert.equal(pending.state,'UPLOAD_PENDING');assert.equal(pending.backend_id,null);
  const before=await store.findMultipart(pending.object_key);trace('multipartCountAfterInjectedFailure',before.length);assert.equal(before.length,1);
  const retry=await uploader().begin(owner,spec);assert.equal(retry.id,pending.id);
  const after=await store.findMultipart(pending.object_key);assert.deepEqual(after,before);assert.equal((await row(pending.id)).backend_id,before[0]);
  await uploader().part(owner,pending.id,1,body);const result=await uploader().finish(owner,pending.id);
  assert.equal((await row(pending.id)).state,'ACTIVE');assert.ok(result.versionId);trace('retriedState','ACTIVE');
 });

 await test('part written but DB part receipt is lost; different bytes conflict and same bytes retry',async()=>{
  const body=content('part-receipt'),spec=specFor('part-receipt',body),up=await uploader().begin(owner,spec);
  const fault=dbFault(args=>{if(!String(args[0]).startsWith('UPDATE hub.uploads SET parts=parts'))return false;const p=JSON.parse(args[1][1]);return Boolean(p['1']?.etag);});
  const error=await rejected(()=>uploader(fault.db).part(owner,up.id,1,body));assert.match(error.message,/INJECTED_DB_RECEIPT_LOSS/);assert.equal(fault.triggered,1);
  const pending=await row(up.id),physical=await store.listAllParts({key:pending.object_key,uploadId:pending.backend_id});
  trace('partsOnS3AfterInjectedFailure',physical.length);assert.equal(physical.length,1);assert.equal(pending.parts['1'].etag,'');
  const different=Buffer.from(body);different[0]=different[0]===65?66:65;
  hasCode(await rejected(()=>uploader().part(owner,up.id,1,different)),'PART_CONFLICT');
  const changed={...spec,sha256:hash(different)};hasCode(await rejected(()=>uploader().begin(owner,changed)),'IDEMPOTENCY_CONFLICT');
  await uploader().part(owner,up.id,1,body);assert.ok((await row(up.id)).parts['1'].etag);
  const done=await uploader().finish(owner,up.id);const v=(await runtime.admin.query('SELECT storage_key,store_version FROM hub.versions WHERE id=$1',[done.versionId])).rows[0];
  assert.deepEqual(await bytes(v.storage_key,v.store_version),body);trace('differentContent','PART_CONFLICT and IDEMPOTENCY_CONFLICT');
 });

 await test('S3 complete followed by PG metadata failure recovers even after TTL',async()=>{
  const pending=await prepared('after-complete');
  const fault=dbFault(args=>String(args[0]).startsWith('INSERT INTO hub.versions'));
  const error=await rejected(()=>uploader(fault.db).finish(owner,pending.id));assert.match(error.message,/INJECTED_DB_RECEIPT_LOSS/);assert.equal(fault.triggered,1);
  const before=await row(pending.id);assert.equal(before.state,'METADATA_PENDING');assert.equal(before.result_id,null);
  const head=await store.head({key:before.object_key});assert.ok(head.versionId);assert.deepEqual(await bytes(before.object_key,head.versionId),pending.body);
  assert.equal((await versions(before.object_key)).length,1);trace('afterFailureState',before.state);trace('s3VersionCountBeforeRetry',1);
  await runtime.admin.query("UPDATE hub.uploads SET expires_at=now()-interval '2 days' WHERE id=$1",[pending.id]);
  const recovered=await uploader().finish(owner,pending.id),after=await row(pending.id);assert.equal(after.state,'ACTIVE');assert.equal(after.result_id,recovered.versionId);
  const v=(await runtime.admin.query('SELECT storage_key,store_version FROM hub.versions WHERE id=$1',[recovered.versionId])).rows[0];
  assert.equal(v.storage_key,before.object_key);assert.equal(v.store_version,head.versionId);assert.equal((await versions(before.object_key)).length,1);
  assert.deepEqual(await bytes(v.storage_key,v.store_version),pending.body);trace('afterExpiredRetryState',after.state);
 });

 await test('two concurrent new versions: loser can be cancelled without touching committed data',async()=>{
  const base=await committed('race-base');
  const a=await prepared('race-a',{assetId:base.assetId,expectedRevision:1});const b=await prepared('race-b',{assetId:base.assetId,expectedRevision:1});
  const outcomes=await Promise.allSettled([uploader().finish(owner,a.id),uploader().finish(owner,b.id)]);
  assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);assert.equal(outcomes.filter(x=>x.status==='rejected').length,1);
  const loserIndex=outcomes.findIndex(x=>x.status==='rejected'),loser=[a,b][loserIndex],winner=[a,b][1-loserIndex];hasCode(outcomes[loserIndex].reason,'VERSION_CONFLICT');
  const lost=await row(loser.id);assert.equal(lost.state,'CONFLICT_STORED');assert.equal((await versions(lost.object_key)).length,1);
  await uploader().cancel(owner,loser.id);assert.equal((await row(loser.id)).state,'CANCELLED');assert.equal((await versions(lost.object_key)).length,0);
  const won=outcomes[1-loserIndex].value,v=(await runtime.admin.query('SELECT storage_key,store_version FROM hub.versions WHERE id=$1',[won.versionId])).rows[0];
  assert.deepEqual(await bytes(v.storage_key,v.store_version),winner.body);assert.deepEqual(await bytes(base.version.storage_key,base.version.store_version),base.body);
  trace('competition','one commit, one VERSION_CONFLICT');trace('loserVersionsAfterCancel',0);
 });

 await test('object version delete succeeds but its response is lost; cancellation retry converges',async()=>{
  const pair=await conflictPair('delete-response');let injections=0;const otherBytes=Buffer.from('unrelated sibling version');const other=await store.put({key:pair.loserRow.object_key,sha256:hash(otherBytes),body:otherBytes,ifAbsent:false});
  const faulty=wrapStore({deleteVersion:async args=>{await store.deleteVersion(args);injections++;throw new S3StoreError('UNAVAILABLE');}});
  const error=await rejected(()=>uploader(db,faulty).cancel(owner,pair.loser.id));assert.equal(error.code,'UNAVAILABLE');assert.equal(injections,1);
  assert.equal((await row(pair.loser.id)).state,'DELETE_PENDING');assert.equal((await versions(pair.loserRow.object_key)).length,1);
  await uploader().cancel(owner,pair.loser.id);assert.equal((await row(pair.loser.id)).state,'CANCELLED');
  assert.deepEqual(await bytes(pair.loserRow.object_key,other.versionId),otherBytes);assert.deepEqual(await bytes(pair.winVersion.storage_key,pair.winVersion.store_version),pair.winner.body);
  trace('afterLostResponse','DELETE_PENDING');trace('afterRetry','CANCELLED');trace('committedWinner','readable');
 });

 await test('injected S3 outage during cancellation cannot delete committed version',async()=>{
  const pair=await conflictPair('s3-offline');let heads=0,deletes=0;
  const offline=wrapStore({head:async()=>{heads++;throw new S3StoreError('UNAVAILABLE');},deleteVersion:async()=>{deletes++;throw new S3StoreError('UNAVAILABLE');}});
  hasCode(await rejected(()=>uploader(db,offline).cancel(owner,pair.winner.id)),'UPLOAD_CLOSED');assert.equal(heads,0);assert.equal(deletes,0);
  const error=await rejected(()=>uploader(db,offline).cancel(owner,pair.loser.id));assert.equal(error.code,'UNAVAILABLE');assert.equal(heads,0);assert.equal(deletes,1);
  assert.equal((await row(pair.loser.id)).state,'DELETE_PENDING');assert.deepEqual(await bytes(pair.winVersion.storage_key,pair.winVersion.store_version),pair.winner.body);
  await uploader().cancel(owner,pair.loser.id);assert.deepEqual(await bytes(pair.winVersion.storage_key,pair.winVersion.store_version),pair.winner.body);
  trace('fault','injected S3 UNAVAILABLE on head');trace('committedWinner','readable before and after recovery');
 });

 await test('injected database outage prevents storage deletion of committed version',async()=>{
  const pair=await conflictPair('db-offline');let deleteCalls=0,headCalls=0,connectionAttempts=0;
  const unavailable={worker:{connect:async()=>{connectionAttempts++;throw Error('INJECTED_DATABASE_UNAVAILABLE');}},asUser:async()=>{throw Error('INJECTED_DATABASE_UNAVAILABLE');}};
  const observed=wrapStore({head:async args=>{headCalls++;return store.head(args);},deleteVersion:async args=>{deleteCalls++;return store.deleteVersion(args);}});
  const activeError=await rejected(()=>uploader(unavailable,observed).cancel(owner,pair.winner.id));assert.match(activeError.message,/INJECTED_DATABASE_UNAVAILABLE/);
  const error=await rejected(()=>uploader(unavailable,observed).cancel(owner,pair.loser.id));assert.match(error.message,/INJECTED_DATABASE_UNAVAILABLE/);assert.equal(connectionAttempts,2);
  assert.equal(headCalls,0);assert.equal(deleteCalls,0);assert.equal((await row(pair.loser.id)).state,'CONFLICT_STORED');
  assert.deepEqual(await bytes(pair.winVersion.storage_key,pair.winVersion.store_version),pair.winner.body);
  await uploader().cancel(owner,pair.loser.id);assert.deepEqual(await bytes(pair.winVersion.storage_key,pair.winVersion.store_version),pair.winner.body);
  trace('fault','injected database connection failure');trace('storageCallsDuringFault',0);trace('committedWinner','readable before and after recovery');
 });
}catch(e){report.setupError=safeMessage(e);console.error('FAIL setup: '+safeMessage(e));process.exitCode=1;}
finally{
 report.sourceAtEnd=await sourceHashes();report.sourceUnchanged=JSON.stringify(report.sourceAtStart)===JSON.stringify(report.sourceAtEnd);
 if(!report.sourceUnchanged){report.setupError='Source changed while the tests ran; results need rerunning against a stable version';process.exitCode=1;}
 if(store)store.close();if(s3)s3.destroy();if(db)await db.close().catch(()=>{});if(runtime)await runtime.stop().catch(()=>{});
 report.finishedAt=new Date().toISOString();await writeFile(join(evidence,'results.json'),JSON.stringify(report,null,2));console.log('Evidence: '+evidence);
}
