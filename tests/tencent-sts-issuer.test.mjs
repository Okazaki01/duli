import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent as HttpsAgent } from 'node:https';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { emptyState } from '../services/recovery-witness/model.mjs';
import { evolveAsset } from '../services/recovery-witness/asset-publication.mjs';

const require=createRequire(import.meta.url);
const build=resolve(process.env.DULI_SCOPE_ISSUER_BUILD ?? 'work/tasks/duli-server-s43-20261110/cache/scoped-server');
const { createTencentAssumeRoleIssuer }=require(resolve(build,'services/api/src/hub/tencent-sts-issuer.js'));
const { createScopedCosCredentials }=require(resolve(build,'services/api/src/hub/scoped-credentials.js'));
const { sts }=require('tencentcloud-sdk-nodejs-sts');
const sdkRequire=createRequire(require.resolve('tencentcloud-sdk-nodejs-sts'));
const { HttpConnection }=sdkRequire('tencentcloud-sdk-nodejs-common/tencentcloud/common/http/http_connection.js');
const expectCode=expected=>error=>error instanceof Error && error.message===expected && !error.cause;
const role='qcs::cam::uin/12345678:roleName/testRole';
const input=()=>({scope:Object.freeze({kind:'publication',keyPrefix:'owner/%2F/'}),
  policy:Object.freeze({version:'2.0',statement:[{effect:'allow',action:['name/cos:PutObject'],resource:['qcs::cos:ap-chengdu:uid/123:prefix//123/test/owner/%2F/*']}]}),
  durationSeconds:900,sessionName:'duli-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'});
const sourceAt=(now,seq=1)=>({accessKeyId:`source-id-${seq}`,secretAccessKey:`source-secret-${seq}`,
  sessionToken:`source-token-${seq}`,expiration:new Date(now+120_000)});
const responseAt=(now,seq=1)=>{const seconds=Math.floor(now/1000)+900;return {Credentials:{TmpSecretId:`issued-id-${seq}`,
  TmpSecretKey:`issued-secret-${seq}`,Token:`issued-token-${seq}`},ExpiredTime:seconds,Expiration:new Date(seconds*1000).toISOString(),RequestId:'synthetic-request-id'};};

test('official client receives one encoded scoped policy and a fresh temporary source for each call', async () => {
  const originalNow=Date.now;let now=1_800_000_000_000,sourceCalls=0;Date.now=()=>now;
  try {
    const configs=[],requests=[],options={roleArn:role,region:'ap-chengdu',source:async()=>sourceAt(now,++sourceCalls),
      clientFactory(config){
        const client=new sts.v20180813.Client(config);configs.push({config,client});
        client.AssumeRole=async request=>{requests.push(request);return responseAt(now,requests.length);};return client;
      }};
    const issue=createTencentAssumeRoleIssuer(options),payload=input();
    options.roleArn='qcs::cam::uin/999:role/1';options.region='ap-other';
    const first=await issue(payload),second=await issue(payload);
    assert.equal(sourceCalls,2);assert.notEqual(configs[0].client,configs[1].client);
    assert.equal(configs[0].client.apiVersion,'2018-08-13');assert.equal(configs[0].client.endpoint,'sts.tencentcloudapi.com');
    for(let i=0;i<2;i++){
      const {config,client}=configs[i];
      assert.equal(config.region,'ap-chengdu');
      assert.deepEqual(config.credential,{secretId:`source-id-${i+1}`,secretKey:`source-secret-${i+1}`,token:`source-token-${i+1}`});
      assert.equal(client.profile.signMethod,'TC3-HMAC-SHA256');
      assert.equal(config.profile.httpProfile.endpoint,'sts.tencentcloudapi.com');
      assert.equal(config.profile.httpProfile.protocol,'https://');assert.equal(config.profile.httpProfile.reqMethod,'POST');
      assert.equal(config.profile.httpProfile.reqTimeout,15);assert.ok(config.profile.httpProfile.agent instanceof HttpsAgent);
      assert.deepEqual(requests[i],{RoleArn:role,RoleSessionName:payload.sessionName,DurationSeconds:900,
        Policy:encodeURIComponent(JSON.stringify(payload.policy))});
      assert.deepEqual(JSON.parse(decodeURIComponent(requests[i].Policy)),payload.policy);
      assert.ok(requests[i].Policy.includes('%252F'));
    }
    assert.equal(first.accessKeyId,'issued-id-1');assert.equal(second.sessionToken,'issued-token-2');
    assert.ok(first.expiration instanceof Date);assert.equal(first.expiration.getTime(),responseAt(now).ExpiredTime*1000);
    first.expiration.setTime(1);assert.ok(second.expiration.getTime()>now);
    await assert.rejects(()=>issue({...payload,roleArn:'qcs::cam::uin/1:role/9'}),expectCode('STS_REQUEST_INVALID'));
    await assert.rejects(()=>issue({...payload,endpoint:'https://wrong.example'}),expectCode('STS_REQUEST_INVALID'));
  } finally { Date.now=originalNow; }
});

test('fixed configuration rejects other role kinds, mutable endpoints, malformed parameters and durations', async () => {
  const source=async()=>sourceAt(Date.now());
  for(const roleArn of ['qcs::cam::uin/123:role/tencentcloudServiceRole/8','qcs::cam::uin/123:role/*',
    'qcs::cam::uin/123:roleName/a/b','qcs::cam::uin/x:role/8','qcs::cam::uin/123:role/8?x'])
    assert.throws(()=>createTencentAssumeRoleIssuer({roleArn,region:'ap-chengdu',source}),expectCode('STS_CONFIG_INVALID'));
  assert.doesNotThrow(()=>createTencentAssumeRoleIssuer({roleArn:'qcs::cam::uin/123:role/4611686018427397919',region:'ap-chengdu',source}));
  assert.throws(()=>createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source,endpoint:'wrong'}),expectCode('STS_CONFIG_INVALID'));
  assert.throws(()=>createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu:other',source}),expectCode('STS_CONFIG_INVALID'));
  let sourceCalls=0;
  const issue=createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source:async()=>{sourceCalls++;return source();}});
  for(const changed of [{durationSeconds:899},{durationSeconds:3601},{durationSeconds:900.1},{sessionName:'other'},{sessionName:'duli-x/other'}])
    await assert.rejects(()=>issue({...input(),...changed}),expectCode('STS_REQUEST_INVALID'));
  assert.equal(sourceCalls,0);
});

test('default official SDK path reaches its transport once with the fixed API and policy', async () => {
  const originalNow=Date.now,originalRequest=HttpConnection.doRequestWithSign3,now=1_800_000_000_000;
  Date.now=()=>now;let called=0,observed;
  HttpConnection.doRequestWithSign3=async options=>{
    called++;observed=options;
    return {status:200,headers:{get:()=>null},json:async()=>({Response:responseAt(now)})};
  };
  try {
    const issue=createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source:async()=>sourceAt(now)}),payload=input();
    const identity=await issue(payload);
    assert.equal(identity.sessionToken,'issued-token-1');assert.equal(called,1);
    assert.equal(observed.url,'https://sts.tencentcloudapi.com/');
    assert.equal(observed.action,'AssumeRole');assert.equal(observed.version,'2018-08-13');
    assert.equal(observed.method,'POST');assert.equal(observed.timeout,15_000);assert.equal(observed.token,'source-token-1');
    assert.equal(observed.data.Policy,encodeURIComponent(JSON.stringify(payload.policy)));
    HttpConnection.doRequestWithSign3=async()=>{called++;throw new Error('synthetic-transport-secret');};
    await assert.rejects(()=>issue(payload),expectCode('STS_ASSUME_ROLE_UNKNOWN'));assert.equal(called,2);
  } finally { Date.now=originalNow;HttpConnection.doRequestWithSign3=originalRequest; }
});

test('scoped broker and AssumeRole issuer exchange the actual asset-derived policy', async () => {
  const originalNow=Date.now,now=1_800_000_000_000;Date.now=()=>now;
  try {
    let state=emptyState(),request;
    const realm=randomUUID(),owner=randomUUID(),scope={realm,owner},decision={id:'decision',owner,roles:['asset-decision']},
      business={id:'business',owner,roles:['asset-business']};
    const act=(action,body,principal)=>{const next=evolveAsset(state,action,body,principal,false,{nowMs:now});state=next.state;return next.result;};
    const decisionId=randomUUID(),storage={bucket:'test-1234567890',region:'ap-chengdu',keyPrefix:`${owner}/`};
    act('asset.authorize',{...scope,decisionId,semanticSlot:randomUUID(),requestHash:'a'.repeat(64),contentHash:'b'.repeat(64),
      size:4,purpose:'new-private-asset',storage,publishNotAfterMs:now+10_000},decision);
    const intent=act('asset.register',{...scope,decisionId},business);
    const issuer=createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source:async()=>sourceAt(now),
      clientFactory:()=>({async AssumeRole(value){request=value;return responseAt(now);}})});
    const broker=createScopedCosCredentials({witness:{async call(action,body){return act(action,body,business);}},clock:()=>now,issue:issuer});
    const credential=await broker.forPublication({...scope,intentId:intent.intentId})();
    const policy=JSON.parse(decodeURIComponent(request.Policy)),actions=policy.statement.flatMap(row=>row.action);
    assert.equal(credential.accessKeyId,'issued-id-1');assert.equal(request.RoleArn,role);
    assert.ok(actions.includes('name/cos:PutObject'));assert.ok(!actions.includes('name/cos:DeleteObject'));
    assert.ok(policy.statement.every(row=>row.resource.every(resource=>resource.includes(storage.keyPrefix))));
    assert.equal(broker.status().scopes[0].businessNotAfterMs,now+10_000);
    assert.ok(broker.status().scopes[0].stsExpirationMs>now+10_000);
  } finally { Date.now=originalNow; }
});

test('only complete unexpired temporary source snapshots are used, including after asynchronous delays', async () => {
  const originalNow=Date.now;let now=1_800_000_000_000;Date.now=()=>now;
  try {
    const invalid=[undefined,{accessKeyId:'permanent',secretAccessKey:'permanent'},
      {...sourceAt(now),sessionToken:''},{...sourceAt(now),expiration:new Date(NaN)},
      {...sourceAt(now),expiration:new Date(now)},{...sourceAt(now),expiration:new Date(now+1000).toISOString()}];
    for(const data of invalid){
      let factories=0;
      const issue=createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source:async()=>data,clientFactory(){factories++;throw Error();}});
      await assert.rejects(()=>issue(input()),expectCode('STS_SOURCE_UNAVAILABLE'));assert.equal(factories,0);
    }
    let factories=0;
    const delayed=createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source:async()=>{
      const snapshot=sourceAt(now);await Promise.resolve();now=snapshot.expiration.getTime();return snapshot;
    },clientFactory(){factories++;throw Error();}});
    await assert.rejects(()=>delayed(input()),expectCode('STS_SOURCE_UNAVAILABLE'));assert.equal(factories,0);
    now=1_800_000_000_000;let attempts=0;
    const late=createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source:async()=>sourceAt(now),
      clientFactory(){now+=120_000;return {async AssumeRole(){attempts++;return responseAt(now);}};}});
    await assert.rejects(()=>late(input()),expectCode('STS_SOURCE_UNAVAILABLE'));assert.equal(attempts,0);
    now=1_800_000_000_000;
    const mutable=sourceAt(now);
    const snapshot=createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source:async()=>mutable,
      clientFactory(config){mutable.expiration.setTime(1);assert.equal(config.credential.token,'source-token-1');
        return {async AssumeRole(){return responseAt(now);}};}});
    assert.equal((await snapshot(input())).accessKeyId,'issued-id-1');
  } finally { Date.now=originalNow; }
});

test('transport allows only one HTTPS request to the fixed host and rechecks expiry', async () => {
  const originalNow=Date.now,originalAdd=HttpsAgent.prototype.addRequest;let now=1_800_000_000_000,forwarded=0;
  Date.now=()=>now;HttpsAgent.prototype.addRequest=function(){forwarded++;};
  try {
    const issue=createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source:async()=>sourceAt(now),clientFactory(config){
      return {async AssumeRole(){
        const agent=config.profile.httpProfile.agent,destroyed=[];
        const req=()=>({destroy:error=>{destroyed.push(error.message);}});
        agent.addRequest(req(),{hostname:'other.example',protocol:'https:',port:443});
        agent.addRequest(req(),{hostname:'sts.tencentcloudapi.com',protocol:'http:',port:443});
        agent.addRequest(req(),{hostname:'sts.tencentcloudapi.com',protocol:'https:',port:444});
        agent.addRequest(req(),{hostname:'sts.tencentcloudapi.com',protocol:'https:',port:443});
        agent.addRequest(req(),{hostname:'sts.tencentcloudapi.com',protocol:'https:',port:443});
        assert.deepEqual(destroyed,['STS_TRANSPORT_DENIED','STS_TRANSPORT_DENIED','STS_TRANSPORT_DENIED','STS_TRANSPORT_DENIED']);
        return responseAt(now);
      }};}});
    await issue(input());assert.equal(forwarded,1);
    const expires=createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source:async()=>sourceAt(now),clientFactory(config){
      return {async AssumeRole(){
        now+=120_000;let message;
        config.profile.httpProfile.agent.addRequest({destroy:error=>{message=error.message;}},{hostname:'sts.tencentcloudapi.com',protocol:'https:',port:443});
        assert.equal(message,'STS_SOURCE_UNAVAILABLE');throw Error('sdk error with source-secret');
      }};}});
    await assert.rejects(()=>expires(input()),expectCode('STS_SOURCE_UNAVAILABLE'));assert.equal(forwarded,1);
  } finally { Date.now=originalNow;HttpsAgent.prototype.addRequest=originalAdd; }
});

test('response fields and UTC expiration must be complete and consistent; SDK errors are redacted and not retried', async () => {
  const originalNow=Date.now;const now=1_800_000_000_000;Date.now=()=>now;
  try {
    const good=responseAt(now),invalid=[undefined,{...good,Credentials:{...good.Credentials,Token:''}},
      {...good,Credentials:{...good.Credentials,TmpSecretId:''}},{...good,RequestId:''},{...good,ExpiredTime:undefined},
      {...good,Expiration:undefined},{...good,Expiration:new Date((good.ExpiredTime+1)*1000).toISOString()},
      {...good,Expiration:'2026-02-31T00:00:00Z'},{...good,Expiration:'2027-01-15T08:00:00+08:00'},
      {...responseAt(now),ExpiredTime:Math.floor(now/1000),Expiration:new Date(now).toISOString()}];
    for(const result of invalid){
      let requests=0;
      const issue=createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source:async()=>sourceAt(now),
        clientFactory:()=>({async AssumeRole(){requests++;return result;}})});
      await assert.rejects(()=>issue(input()),expectCode('STS_ASSUME_ROLE_UNKNOWN'));assert.equal(requests,1);
    }
    let requests=0;
    const issue=createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source:async()=>sourceAt(now),clientFactory:()=>({
      async AssumeRole(){requests++;throw new Error('synthetic-key-token-and-sdk-headers');},
    })});
    await assert.rejects(()=>issue(input()),expectCode('STS_ASSUME_ROLE_UNKNOWN'));assert.equal(requests,1);
    const spoof=createTencentAssumeRoleIssuer({roleArn:role,region:'ap-chengdu',source:async()=>sourceAt(now),clientFactory:()=>({
      async AssumeRole(){throw new Error('STS_SOURCE_UNAVAILABLE');},
    })});
    await assert.rejects(()=>spoof(input()),expectCode('STS_ASSUME_ROLE_UNKNOWN'));
  } finally { Date.now=originalNow; }
});
