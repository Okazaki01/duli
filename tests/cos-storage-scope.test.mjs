// Build the server first. DULI_COS_TEST_BUILD can select an isolated compiler output.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const require=createRequire(import.meta.url);
const build=resolve(process.env.DULI_COS_TEST_BUILD??'work/tasks/p1-implementation/cache/server');
const {S3ObjectStore,S3StoreError}=require(resolve(build,'services/api/src/hub/s3-store.js'));
const {inventoryPage}=require(resolve(build,'services/api/src/hub/reconcile.js'));
const {HubUploads}=require(resolve(build,'services/api/src/hub/uploads.js'));
const credentials={accessKeyId:'synthetic-access-id',secretAccessKey:'synthetic-secret-value',sessionToken:'synthetic-session-token'};
const prefix='duli-tests/unit/';
async function fixture(config={}){
 const requests=[];let foreign=false;
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  requests.push({method:req.method,url,headers:req.headers});
  req.resume();
  if(url.searchParams.has('versions')){
   res.setHeader('Content-Type','application/xml');
   const key=foreign?'unrelated/private-object':prefix+'object';
   res.end(`<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>${key}</Key><VersionId>unit-version</VersionId><Size>4</Size><LastModified>2020-01-01T00:00:00Z</LastModified></Version></ListVersionsResult>`);
  }else if(req.method==='HEAD'){
   res.writeHead(200,{'content-length':'4','x-amz-version-id':'unit-version','x-amz-server-side-encryption':'aws:kms','x-amz-server-side-encryption-aws-kms-key-id':'unit-kms-key'});res.end();
  }else{
   res.writeHead(200,{'content-length':'4','x-amz-version-id':'unit-version','x-amz-server-side-encryption':'aws:kms','x-amz-server-side-encryption-aws-kms-key-id':'unit-kms-key'});res.end('unit');
  }
 });
 await new Promise(done=>server.listen(0,'127.0.0.1',done));
 const store=new S3ObjectStore({endpoint:'http://127.0.0.1:'+server.address().port,region:'us-east-1',bucket:'synthetic-bucket',credentials,...config});
 return {store,requests,setForeign:()=>foreign=true,close:async()=>{store.close();await new Promise(done=>server.close(done))}};
}

test('complete static STS triple reaches the real AWS SDK HTTP signer',async()=>{
 const f=await fixture();try{
  await f.store.head({key:'object'});
  assert.equal(f.requests[0].headers['x-amz-security-token'],credentials.sessionToken);
  assert.match(f.requests[0].headers.authorization,/AWS4-HMAC-SHA256/);
 }finally{await f.close()}
});

test('SDK reloads a near-expiry provider and provider errors remain sanitized',async()=>{
 let token='synthetic-token-one';let expired=false;
 const f=await fixture({credentials:async()=>{
  if(expired)throw Error('private-provider-error-containing-a-secret');
  return {...credentials,sessionToken:token,expiration:new Date(Date.now()+10000)};
 }});
 try{
  await f.store.head({key:'object'});token='synthetic-token-two';await f.store.head({key:'object'});
  assert.equal(f.requests[0].headers['x-amz-security-token'],'synthetic-token-one');
  assert.equal(f.requests[1].headers['x-amz-security-token'],'synthetic-token-two');
  expired=true;
  await assert.rejects(f.store.head({key:'object'}),error=>error instanceof S3StoreError&&!JSON.stringify(error).includes('private-provider'));
  assert.equal(f.requests.length,2);
 }finally{await f.close()}
});

test('all object operations and pagination markers stay within the configured prefix',async()=>{
 const f=await fixture({keyPrefix:prefix});
 try{
  assert.equal(f.store.objectKey('owner/id'),prefix+'owner/id');
  assert.equal(f.store.inventoryScope,'synthetic-bucket#prefix='+encodeURIComponent(prefix));
  const bad='unrelated/private-object';
  const operations=[()=>f.store.head({key:bad}),()=>f.store.get({key:bad}),()=>f.store.put({key:bad,body:'unit',sha256:'0'.repeat(64)}),()=>f.store.createMultipart({key:bad,sha256:'0'.repeat(64)}),()=>f.store.uploadPart({key:bad,uploadId:'id',partNumber:1,body:'unit'}),()=>f.store.complete({key:bad,uploadId:'id',parts:[{partNumber:1,etag:'etag'}]}),()=>f.store.abort({key:bad,uploadId:'id'}),()=>f.store.deleteVersion({key:bad,versionId:'version'}),()=>f.store.listParts({key:bad,uploadId:'id'}),()=>f.store.findMultipart(bad),()=>f.store.inventory(bad),()=>f.store.head({key:prefix+'../outside'})];
  for(const action of operations)await assert.rejects(action,error=>error.code==='INVALID_REQUEST');
  assert.equal(f.requests.length,0);
 }finally{await f.close()}
});

test('inventory sends Prefix, rejects foreign responses and uses an independent cursor scope',async()=>{
 const f=await fixture({keyPrefix:prefix});
 try{
  const page=await f.store.inventory();assert.equal(page.objects[0].key,prefix+'object');
  assert.equal(f.requests[0].url.searchParams.get('prefix'),prefix);
  const queries=[];
  const guard={query:async(sql,values)=>{
   queries.push({sql,values});
   if(sql.includes('pg_try_advisory_lock'))return {rows:[{ok:true}]};
   if(sql.includes('SELECT * FROM hub.inventory_cursor'))return {rows:[]};
   if(sql.includes('SELECT id FROM hub.versions'))return {rows:[],rowCount:0};
   return {rows:[]};
  },release(){}};
  await inventoryPage({worker:{connect:async()=>guard}},f.store);
  const cursor=queries.filter(x=>x.sql.includes('hub.inventory_cursor'));
  assert.ok(cursor.length===2&&cursor.every(x=>x.values[0]===f.store.inventoryScope));
  assert.equal(queries.find(x=>x.sql.includes('INSERT INTO hub.storage_observations')).values[0],f.store.bucket);
  f.setForeign();const before=queries.length;
  await assert.rejects(inventoryPage({worker:{connect:async()=>guard}},f.store),error=>error.code==='INVALID_RESPONSE');
  assert.equal(queries.slice(before).some(x=>x.sql.includes('INSERT INTO')),false);
 }finally{await f.close()}
});

test('Head and GET preserve the configured KMS identity for completion verification',async()=>{
 const f=await fixture({encryption:'aws:kms',kmsKeyId:'unit-kms-key'});
 try{
  const head=await f.store.head({key:'object'});assert.equal(head.kmsKeyId,'unit-kms-key');
  const object=await f.store.get({key:'object'});assert.equal(object.kmsKeyId,'unit-kms-key');assert.equal(object.encryption,'aws:kms');object.body.destroy();
 }finally{await f.close()}
});

test('COS default-domain requests use virtual-hosted addressing and keep the full bucket hostname',async()=>{
 const bucket='duli-storage-1250000000';
 for(const endpoint of ['https://'+bucket+'.cos.ap-chengdu.myqcloud.com','https://cos.ap-chengdu.myqcloud.com']){
  const store=new S3ObjectStore({endpoint,region:'ap-chengdu',bucket,credentials});
  let request;
  const handler={handle:async value=>{request=value;return {response:{statusCode:200,headers:{'content-length':'0'},body:Readable.from([])}}},destroy(){}};
  store.client.config.requestHandler=handler;
  try{await store.head({key:'duli-tests/unit/object'});assert.equal(request.hostname,bucket+'.cos.ap-chengdu.myqcloud.com');assert.equal(request.path,'/duli-tests/unit/object')}
  finally{store.close()}
 }
 assert.throws(()=>new S3ObjectStore({endpoint:'https://cos.ap-chengdu.myqcloud.com',region:'ap-chengdu',bucket,credentials,forcePathStyle:true}),error=>error.code==='INVALID_REQUEST');
});

test('COS strong conditional writes fail closed before HTTP while explicit low-level writes remain explicit',async()=>{
 const store=new S3ObjectStore({endpoint:'https://duli-storage-1250000000.cos.ap-chengdu.myqcloud.com',region:'ap-chengdu',bucket:'duli-storage-1250000000',credentials});
 const requests=[];
 store.client.config.requestHandler={handle:async request=>{requests.push(request);return {response:{statusCode:200,headers:{etag:'"unit"'},body:Readable.from([])}}},destroy(){}};
 try{
  const input={key:'duli-tests/unit/object',body:'unit',sha256:'0'.repeat(64)};
  await assert.rejects(store.put(input),error=>error.code==='CONDITIONAL_WRITE_UNSUPPORTED');
  await assert.rejects(store.complete({key:input.key,uploadId:'unit',parts:[{partNumber:1,etag:'unit'}]}),error=>error.code==='CONDITIONAL_WRITE_UNSUPPORTED');
  assert.equal(requests.length,0);
  await store.put({...input,ifAbsent:false});assert.equal(requests.length,1);
  assert.equal(requests[0].headers['if-none-match'],undefined);
 }finally{store.close()}
});

test('the asset upload entry rejects COS before allocating a database intent or multipart upload',async()=>{
 const store=new S3ObjectStore({endpoint:'https://duli-storage-1250000000.cos.ap-chengdu.myqcloud.com',region:'ap-chengdu',bucket:'duli-storage-1250000000',credentials});
 let databaseCalls=0;
 const db={asUser:async()=>{databaseCalls++;throw Error('UNEXPECTED_DATABASE_ACCESS')}};
 try{
  assert.equal(store.supportsConditionalWrites,false);
  await assert.rejects(new HubUploads(db,store).begin(randomUUID(),{}),error=>error.getResponse().code==='STORAGE_CONDITIONAL_WRITE_UNSUPPORTED');
  assert.equal(databaseCalls,0);
 }finally{store.close()}
});

function completionFixture(options={}){
 const body=Buffer.from('Synthetic import completion bytes');
 const digest=createHash('sha256').update(body).digest('hex');
 const owner=randomUUID(),id=randomUUID();const queries=[];
 const key=(options.keyPrefix??'')+owner+'/'+id;
 const upload={id,state:'METADATA_PENDING',object_key:key,backend_id:'synthetic-upload',result_id:null,completed_store_version:'new-version',expired:false,parts:{1:{partNumber:1,etag:'unit-etag'}},
  spec:{space:'private',size:body.length,sha256:digest,filename:'synthetic.txt',mime:'text/plain',name:'Synthetic',category:'document',expectedRevision:0,tags:[],knowledgeRefs:[],sourceVersions:[],sourceType:'private',sourceRef:'',rights:'private-use',stage:'unverified'}};
 const client={query:async(sql,values)=>{
  queries.push({sql,values});
  if(sql.includes('pg_try_advisory_lock'))return {rows:[{ok:true}],rowCount:1};
  if(sql.includes('SELECT *,expires_at'))return {rows:[upload],rowCount:1};
  if(sql.includes('SELECT CASE WHEN to_regprocedure'))return {rows:[{x:null}],rowCount:1};
  if(sql.includes('SELECT v.storage_key,v.store_version'))return {rows:[{storage_key:'old-scope/object',store_version:'old-version'}],rowCount:1};
  return {rows:[],rowCount:1};
 },release(){}};
 const db={worker:{connect:async()=>client},asUser:async(_owner,fn)=>fn(client)};
 let lastBody;
 const store={bucket:'synthetic-bucket',keyPrefix:options.keyPrefix??'',kmsKeyId:options.kmsKeyId,encryption:options.kmsKeyId?'aws:kms':undefined,
  head:async()=>({versionId:'new-version',sha256:digest,contentLength:body.length,encryption:options.kmsKeyId?'aws:kms':undefined,kmsKeyId:options.headKey??options.kmsKeyId}),
  get:async()=>{lastBody=Readable.from([body]);return {body:lastBody,versionId:'new-version',encryption:options.kmsKeyId?'aws:kms':undefined,kmsKeyId:options.getKey??options.kmsKeyId}}
 };
 return {service:new HubUploads(db,store),owner,id,key,queries,getBody:()=>lastBody};
}

test('completion keeps the newly verified object when prefix or KMS changes, while legacy dedup remains',async()=>{
 for(const options of [{keyPrefix:prefix},{kmsKeyId:'new-kms-key'},{}]){
  const f=completionFixture(options);const result=await f.service.finish(f.owner,f.id);
  const constrained=Boolean(options.keyPrefix||options.kmsKeyId);
  assert.equal(result.duplicate,!constrained);
  const insert=f.queries.find(row=>row.sql.startsWith('INSERT INTO hub.versions'));
  assert.equal(insert.values[7],constrained?f.key:'old-scope/object');
  assert.equal(insert.values[8],constrained?'new-version':'old-version');
  assert.equal(f.queries.some(row=>row.sql.includes('SELECT v.storage_key,v.store_version')),!constrained);
  const active=f.queries.find(row=>row.sql.startsWith("UPDATE hub.uploads SET result_id="));
  assert.equal(active.values[2],constrained?null:'new-version');
 }
});

test('completion rejects a mismatching HEAD or GET KMS identity before asset registration',async()=>{
 for(const options of [{kmsKeyId:'required-key',headKey:'wrong-key'},{kmsKeyId:'required-key',getKey:'wrong-key'}]){
  const f=completionFixture(options);
  await assert.rejects(f.service.finish(f.owner,f.id),error=>error.getResponse().code==='STORAGE_KMS_KEY_UNVERIFIED');
  assert.equal(f.queries.some(row=>row.sql.startsWith('INSERT INTO hub.versions')),false);
  if(options.getKey)assert.equal(f.getBody().destroyed,true);
 }
});
