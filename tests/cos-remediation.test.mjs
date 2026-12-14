import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve,join} from 'node:path';
import {mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
const require=createRequire(import.meta.url);
const build=resolve(process.env.DULI_COS_TEST_BUILD??'work/tasks/p1-implementation/cache/server');
const {cosObjectSessionPolicy,encodeCosFederationPolicy}=require(resolve(build,'services/api/src/hub/cos-policy.js'));
const {storageCredentialsFromEnv}=require(resolve(build,'services/api/src/hub/storage-credentials.js'));
const base={bucket:'duli-storage-1250000000',region:'ap-chengdu',prefix:'duli-tests/cos-20261109-01/'};

test('STS scope uses official prefix resources and a separately encoded complete Policy',()=>{
 const policy=cosObjectSessionPolicy(base);
 assert.equal(policy.statement[1].resource[0],'qcs::cos:ap-chengdu:uid/1250000000:prefix//1250000000/duli-storage/duli-tests/cos-20261109-01/');
 assert.equal(policy.statement[0].resource[0],policy.statement[1].resource[0]+'*');
 assert.equal(policy.statement[2].resource[0],policy.statement[1].resource[0]+'*');
 assert.equal(decodeURIComponent(encodeCosFederationPolicy(policy)),JSON.stringify(policy));
 assert.equal(policy.statement[1].condition,undefined);
 assert.ok(policy.statement.every(row=>row.action.every(action=>!action.includes('*'))));
 assert.ok(policy.statement.every(row=>row.resource.every(resource=>resource!=='*')));
});
test('Unicode and literal percent signs are encoded as raw prefix data',()=>{
 const prefix='资料/第 1 章/%2F/';
 const policy=cosObjectSessionPolicy({...base,prefix});
 assert.ok(policy.statement[1].resource[0].endsWith(prefix));
 const wire=encodeCosFederationPolicy(policy);assert.ok(wire.includes('%252F'));
 assert.equal(JSON.parse(decodeURIComponent(wire)).statement[1].resource[0],policy.statement[1].resource[0]);
});

test('version inventory is an explicit capability limited to the same exact prefix',()=>{
 const original=cosObjectSessionPolicy(base);
 assert.equal(original.statement.length,3);
 assert.ok(!original.statement.some(row=>row.action.includes('name/cos:GetBucketObjectVersions')));
 const versioned=cosObjectSessionPolicy({...base,versionInventory:true});
 assert.deepEqual(versioned.statement.slice(0,3),original.statement);
 assert.deepEqual(versioned.statement[3],{effect:'allow',action:['name/cos:GetBucketObjectVersions'],resource:original.statement[1].resource});
 assert.throws(()=>cosObjectSessionPolicy({...base,versionInventory:'true'}),/COS_SESSION_SCOPE_INVALID/);
});
test('root, wildcard, traversal, malformed bucket and region scopes are rejected',()=>{
 for(const change of [{prefix:''},{prefix:'/'},{prefix:'x/*/'},{prefix:'x/?/'},{prefix:'x/../'},{prefix:'x//y/'},{prefix:'x\\y/'},{bucket:'*'},{region:'ap-chengdu:*'}])assert.throws(()=>cosObjectSessionPolicy({...base,...change}),/COS_SESSION_SCOPE_INVALID/);
});
test('dual STS expiry fields must agree in UTC and remain independently validated',async()=>{
 const root=resolve(process.env.DULI_COS_REMEDIATION_TMP??'work/tasks/duli-cos-remediation-20261109/tmp/expiry-field-tests');await mkdir(root,{recursive:true});
 const directory=await mkdtemp(join(root,'case-'));const path=join(directory,'sts.json');
 try{
  const seconds=Math.floor(Date.now()/1000)+3600;
  const response={Response:{Credentials:{TmpSecretId:'synthetic-id',TmpSecretKey:'synthetic-key',Token:'synthetic-token'},ExpiredTime:seconds,Expiration:new Date(seconds*1000).toISOString()}};
  await writeFile(path,JSON.stringify(response));const provider=storageCredentialsFromEnv({DULI_S3_STS_FILE:path});assert.equal((await provider()).expiration.valueOf(),seconds*1000);
  response.Response.Expiration=new Date((seconds+60)*1000).toISOString();await writeFile(path,JSON.stringify(response));await assert.rejects(provider(),/STORAGE_CREDENTIALS_EXPIRATION_MISMATCH/);
 }finally{assert.equal(resolve(directory).startsWith(root+require('node:path').sep),true);await rm(directory,{recursive:true,force:true})}
});
