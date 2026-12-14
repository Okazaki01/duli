import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { emptyState } from '../services/recovery-witness/model.mjs';
import { evolveAsset } from '../services/recovery-witness/asset-publication.mjs';

const require=createRequire(import.meta.url);
const build=resolve(process.env.DULI_SCOPE_ISSUER_BUILD ?? 'work/tasks/duli-server-s43-20261110/cache/scoped-server');
const { createScopedCosCredentials }=require(resolve(build,'services/api/src/hub/scoped-credentials.js'));
const code=expected=>error=>error instanceof Error && error.message===expected;

function fixture({ publicationWindow=2_000_000, keySuffix='content.bin' }={}) {
  let now=1_800_000_000_000,state=emptyState();
  const realm=randomUUID(),owner=randomUUID(),scope={realm,owner};
  const principals={decision:{id:'decision',owner,roles:['asset-decision']},business:{id:'business',owner,roles:['asset-business']},
    gateway:{id:'gateway',owner,roles:['asset-gateway']}};
  const storage={bucket:'test-1234567890',region:'ap-chengdu',keyPrefix:owner+'/'};
  const authorize={...scope,decisionId:randomUUID(),semanticSlot:randomUUID(),requestHash:'a'.repeat(64),contentHash:'b'.repeat(64),
    size:4,purpose:'new-private-asset',storage,publishNotAfterMs:now+publicationWindow};
  const reference={bucket:storage.bucket,region:storage.region,key:storage.keyPrefix+keySuffix,versionId:'version-one',
    sha256:authorize.contentHash,size:4,encryption:'AES256',keyId:null};
  function act(action,body,principal='business') {
    const next=evolveAsset(state,action,body,principals[principal],false,{nowMs:now});state=next.state;return next.result;
  }
  act('asset.authorize',authorize,'decision');
  const registered=act('asset.register',{...scope,decisionId:authorize.decisionId});
  const lookup={...scope,intentId:registered.intentId},calls=[];
  const port=principal=>({ async call(action,body){calls.push({principal,action,body});return act(action,body,principal);} });
  function bind() { return act('asset.bind',{...lookup,reference}); }
  function commit() {
    bind();
    const prepared=act('asset.prepare',lookup);
    return act('asset.decide',{...lookup,terminal:'COMMITTED',prepareId:prepared.prepareId,projectionDigest:prepared.projectionDigest});
  }
  function cancel() { return act('asset.decide',{...lookup,terminal:'CANCELLED',prepareId:null,projectionDigest:null}); }
  function admit(incarnation,until) { return act('asset.gateway.admit',{...scope,gatewayId:'gateway',incarnation,
    serviceEpoch:state.serviceEpoch,gatewayNotAfterMs:until},'decision'); }
  return { scope,lookup,storage,reference,authorize,calls,port,bind,commit,cancel,admit,
    get time(){return now;},set time(value){now=value;},clock:()=>now };
}
function issued(f, n=1) {
  return {accessKeyId:`synthetic-id-${n}`,secretAccessKey:`synthetic-secret-${n}`,sessionToken:`synthetic-token-${n}`,
    expiration:new Date(f.time+900_000)};
}

test('publication derives a least-privilege prefix, singleflights and rechecks cancellation on cached access', async () => {
  const f=fixture();let issueCount=0,issueArgs,issuedIdentity,allow,started;
  const issuedStart=new Promise(resolve=>{started=resolve;});
  const gate=new Promise(resolve=>{allow=resolve;});
  const broker=createScopedCosCredentials({witness:f.port('business'),clock:f.clock,issue:async args=>{
    issueCount++;issueArgs=args;started();await gate;issuedIdentity=issued(f);return issuedIdentity;
  }});
  assert.throws(()=>broker.forPublication({...f.lookup,action:'delete'}),code('SCOPED_CREDENTIALS_INPUT_INVALID'));
  const provider=broker.forPublication(f.lookup),provider2=broker.forPublication({...f.lookup});
  const pending=Array.from({length:8},(_,i)=>(i%2?provider2:provider)());
  await issuedStart;
  assert.equal(broker.status().scopes[0].state,'ISSUING');
  assert.throws(()=>broker.acknowledgeUnknown(broker.status().scopes[0].scopeId),code('SCOPED_CREDENTIALS_ACK_INVALID'));
  allow();const identities=await Promise.all(pending);
  assert.equal(issueCount,1);assert.equal(identities.length,8);
  assert.equal(issueArgs.scope.keyPrefix,f.storage.keyPrefix);
  assert.equal(issueArgs.durationSeconds,900);
  assert.ok(Object.isFrozen(issueArgs.policy.statement[0].action));
  const actions=issueArgs.policy.statement.flatMap(s=>s.action);
  assert.deepEqual(actions,['name/cos:PutObject','name/cos:GetObject','name/cos:HeadObject','name/cos:InitiateMultipartUpload',
    'name/cos:UploadPart','name/cos:ListParts','name/cos:CompleteMultipartUpload','name/cos:AbortMultipartUpload','name/cos:ListMultipartUploads']);
  assert.ok(issueArgs.policy.statement.every(s=>s.resource.every(r=>r.includes(f.storage.keyPrefix) && r.endsWith('*'))));
  const originalExpiry=identities[1].expiration.getTime();identities[0].expiration.setTime(1);issuedIdentity.expiration.setTime(1);
  assert.equal((await provider()).expiration.getTime(),originalExpiry);
  assert.equal(issueCount,1);
  const status=JSON.stringify(broker.status());
  for(const secret of ['synthetic-id','synthetic-secret','synthetic-token',f.scope.owner,f.lookup.intentId,f.storage.keyPrefix])assert.equal(status.includes(secret),false);
  assert.ok(f.calls.filter(c=>c.action==='asset.lookup').length>=9);
  f.cancel();
  await assert.rejects(()=>provider(),code('SCOPED_CREDENTIALS_SCOPE_DENIED'));
  assert.equal(issueCount,1);
});

test('STS expiry and business deadline are separate, with refresh exactly at the one-minute margin', async () => {
  const f=fixture();let issues=0;
  const broker=createScopedCosCredentials({witness:f.port('business'),clock:f.clock,issue:async()=>issued(f,++issues)});
  const provider=broker.forPublication(f.lookup),first=await provider();
  const status=broker.status().scopes[0];
  assert.equal(status.businessNotAfterMs,f.authorize.publishNotAfterMs);
  assert.equal(status.stsExpirationMs,first.expiration.getTime());
  f.time=first.expiration.getTime()-60_001;await provider();assert.equal(issues,1);
  assert.equal(broker.status().scopes[0].state,'CACHED');
  f.time++;await provider();assert.equal(issues,2);
  assert.equal(broker.status().scopes[0].businessNotAfterMs,f.authorize.publishNotAfterMs);
  f.time=f.authorize.publishNotAfterMs;
  await assert.rejects(()=>provider(),code('SCOPED_CREDENTIALS_SCOPE_EXPIRED'));assert.equal(issues,2);

  const short=fixture({publicationWindow:10_000});let shortIssues=0;
  const shortBroker=createScopedCosCredentials({witness:short.port('business'),clock:short.clock,issue:async()=>issued(short,++shortIssues)});
  const shortProvider=shortBroker.forPublication(short.lookup),identity=await shortProvider();
  assert.ok(identity.expiration.getTime()>short.authorize.publishNotAfterMs);
  assert.equal(shortBroker.status().scopes[0].businessNotAfterMs,short.authorize.publishNotAfterMs);
  assert.equal(shortBroker.status().scopes[0].stsExpirationMs,identity.expiration.getTime());
  short.time=short.authorize.publishNotAfterMs;
  await assert.rejects(()=>shortProvider(),code('SCOPED_CREDENTIALS_SCOPE_EXPIRED'));assert.equal(shortIssues,1);
  assert.equal(shortBroker.status().scopes[0].state,'BUSINESS_EXPIRED');
});

test('committed reads require the current gateway lease and only the exact AES256 object', async () => {
  const f=fixture({publicationWindow:10_000}),incarnation=randomUUID();f.commit();
  const lease=f.time+100_000;f.admit(incarnation,lease);f.time=f.authorize.publishNotAfterMs+1;
  let args,issues=0;
  const broker=createScopedCosCredentials({witness:f.port('gateway'),clock:f.clock,issue:async input=>{args=input;return issued(f,++issues);}});
  const provider=broker.forRead({...f.lookup,incarnation});await provider();await provider();
  assert.equal(issues,1);
  assert.deepEqual(args.policy.statement.map(s=>s.action),[['name/cos:GetObject','name/cos:HeadObject']]);
  const resource=args.policy.statement[0].resource[0];
  assert.ok(resource.endsWith('/'+f.reference.key));assert.equal(/[*?]/.test(resource),false);
  assert.equal(broker.status().scopes[0].businessNotAfterMs,lease);
  assert.ok(f.calls.filter(c=>c.action==='asset.gateway.open').length>=3);
  f.admit(randomUUID(),lease);
  await assert.rejects(()=>provider(),code('SCOPED_CREDENTIALS_SCOPE_UNAVAILABLE'));assert.equal(issues,1);

  const bad=fixture({keySuffix:'injected*'}),otherIncarnation=randomUUID();bad.commit();bad.admit(otherIncarnation,bad.time+100_000);
  const badBroker=createScopedCosCredentials({witness:bad.port('gateway'),clock:bad.clock,issue:async()=>issued(bad)});
  await assert.rejects(()=>badBroker.forRead({...bad.lookup,incarnation:otherIncarnation})(),code('SCOPED_CREDENTIALS_SCOPE_INVALID'));
  const kms=fixture();kms.reference.encryption='aws:kms';kms.reference.keyId='test-only-key-id';kms.bind();
  const kmsBroker=createScopedCosCredentials({witness:kms.port('business'),clock:kms.clock,issue:async()=>issued(kms)});
  await assert.rejects(()=>kmsBroker.forPublication(kms.lookup)(),code('SCOPED_CREDENTIALS_SCOPE_DENIED'));
});

test('invalid identities or lost issuer responses latch UNKNOWN until an explicit matching acknowledgement', async () => {
  const invalid=[f=>({...issued(f),sessionToken:''}),f=>({...issued(f),accessKeyId:' '}),
    f=>({...issued(f),expiration:new Date(NaN)}),f=>({...issued(f),expiration:new Date(f.time+60_000)}),
    f=>({...issued(f),expiration:new Date(f.time+1_020_001)}),f=>({...issued(f),expiration:'not-a-date'})];
  for(const makeInvalid of invalid){
    const f=fixture();let calls=0;
    const broker=createScopedCosCredentials({witness:f.port('business'),clock:f.clock,issue:async()=>{calls++;return makeInvalid(f);}});
    const provider=broker.forPublication(f.lookup);
    await assert.rejects(()=>provider(),code('SCOPED_CREDENTIALS_UNKNOWN'));
    await assert.rejects(()=>provider(),code('SCOPED_CREDENTIALS_UNKNOWN'));
    assert.equal(calls,1);assert.equal(broker.status().scopes[0].state,'UNKNOWN');
  }
  const f=fixture();let calls=0;
  const broker=createScopedCosCredentials({witness:f.port('business'),clock:f.clock,issue:async()=>{
    if(++calls===1)throw new Error('synthetic-secret-never-echo');return issued(f,calls);
  }});
  const provider=broker.forPublication(f.lookup);
  await assert.rejects(()=>provider(),code('SCOPED_CREDENTIALS_UNKNOWN'));
  const status=broker.status().scopes[0];
  assert.equal(JSON.stringify(status).includes('synthetic-secret-never-echo'),false);
  assert.throws(()=>broker.acknowledgeUnknown(randomUUID()),code('SCOPED_CREDENTIALS_ACK_INVALID'));
  await assert.rejects(()=>provider(),code('SCOPED_CREDENTIALS_UNKNOWN'));assert.equal(calls,1);
  broker.acknowledgeUnknown(status.issueId);await provider();assert.equal(calls,2);
  assert.throws(()=>broker.acknowledgeUnknown(status.issueId),code('SCOPED_CREDENTIALS_ACK_INVALID'));
  const byScope=fixture();let scopeCalls=0;
  const scopeBroker=createScopedCosCredentials({witness:byScope.port('business'),clock:byScope.clock,issue:async()=>{
    if(++scopeCalls===1)throw Error('synthetic-private-error');return issued(byScope,scopeCalls);
  }});
  const scopeProvider=scopeBroker.forPublication(byScope.lookup);
  await assert.rejects(()=>scopeProvider(),code('SCOPED_CREDENTIALS_UNKNOWN'));
  scopeBroker.acknowledgeUnknown(scopeBroker.status().scopes[0].scopeId);
  await scopeProvider();assert.equal(scopeCalls,2);
});

test('fresh lookup and lease are rechecked after in-flight issuance; invalid clocks and identities fail closed', async () => {
  const f=fixture();let allow,start,calls=0;
  const started=new Promise(resolve=>{start=resolve;}),gate=new Promise(resolve=>{allow=resolve;});
  const broker=createScopedCosCredentials({witness:f.port('business'),clock:f.clock,issue:async()=>{calls++;start();await gate;return issued(f);}});
  const provider=broker.forPublication(f.lookup),pending=provider();await started;f.cancel();allow();
  await assert.rejects(()=>pending,code('SCOPED_CREDENTIALS_SCOPE_DENIED'));assert.equal(calls,1);
  const current=fixture();let count=0;
  const currentBroker=createScopedCosCredentials({witness:current.port('business'),clock:current.clock,issue:async()=>issued(current,++count)});
  const get=currentBroker.forPublication(current.lookup);await get();current.time--;
  await assert.rejects(()=>get(),code('SCOPED_CREDENTIALS_CLOCK_INVALID'));assert.equal(count,1);
  for(const durationSeconds of [899,3601,900.1])assert.throws(()=>createScopedCosCredentials({witness:current.port('business'),issue:async()=>issued(current),durationSeconds}),code('SCOPED_CREDENTIALS_CONFIG_INVALID'));
  const wrong=createScopedCosCredentials({witness:{call:async()=>({realm:current.scope.realm,owner:randomUUID(),intentId:current.lookup.intentId})},clock:current.clock,issue:async()=>issued(current)});
  await assert.rejects(()=>wrong.forPublication(current.lookup)(),code('SCOPED_CREDENTIALS_SCOPE_INVALID'));
  const unavailable=createScopedCosCredentials({witness:{call:async()=>{throw Error('sensitive-upstream');}},issue:async()=>issued(current)});
  await assert.rejects(()=>unavailable.forPublication(current.lookup)(),code('SCOPED_CREDENTIALS_SCOPE_UNAVAILABLE'));
  const snapshot=fixture();let reads=0;
  const snapshotBroker=createScopedCosCredentials({witness:snapshot.port('business'),clock:snapshot.clock,issue:async()=>({
    get accessKeyId(){return ++reads===1?'one-snapshot':' ';},secretAccessKey:'synthetic-secret',sessionToken:'synthetic-token',expiration:new Date(snapshot.time+900_000),
  })});
  assert.equal((await snapshotBroker.forPublication(snapshot.lookup)()).accessKeyId,'one-snapshot');assert.equal(reads,1);
});

test('business cutoff is rechecked after async scope lookup on cached and newly issued identities', async () => {
  for (const cached of [true, false]) {
    const f = fixture({ publicationWindow: 10_000 });
    let armed = false, samples = 0, issues = 0;
    const clock = () => {
      if (!armed) return f.time;
      samples++;
      // Cached path samples in fresh() then just before return.
      // New issuance additionally samples the start, response, and final fresh().
      return samples < (cached ? 2 : 6) ? f.time : f.authorize.publishNotAfterMs;
    };
    const broker = createScopedCosCredentials({ witness: f.port('business'), clock,
      issue: async () => { issues++; return issued(f); } });
    const provider = broker.forPublication(f.lookup);
    if (cached) await provider();
    armed = true;
    await assert.rejects(() => provider(), code('SCOPED_CREDENTIALS_SCOPE_EXPIRED'));
    assert.equal(issues, 1);
  }
});

test('guarded credentials reject an old pending stamp while a current session can read an old committed version', async () => {
  const f = fixture();
  const committed = f.commit(), incarnation = randomUUID();
  const original = { accountRevision: 1, generation: randomUUID(), credentialRevision: 1 };
  const access = { accountRevision: 2, generation: randomUUID(), credentialRevision: 1,
    sessionId: randomUUID(), permissionRevision: 1 };
  let observed = { ...committed, authorization: original, lifecycle: { revision: 1, deleted: false }, state: 'REGISTERED', reference: null };
  let issues = 0;
  const witness = { async call(action, body) {
    assert.deepEqual(body.access, access);
    if (action === 'asset.lookup') return structuredClone(observed);
    assert.equal(action, 'asset.gateway.open');
    return { incarnation, serviceEpoch: committed.serviceEpoch, gatewayNotAfterMs: f.time + 100_000, release: false };
  } };
  const broker = createScopedCosCredentials({ witness, access, clock: f.clock, issue: async () => { issues++; return issued(f); } });
  await assert.rejects(() => broker.forPublication(f.lookup)(), code('SCOPED_CREDENTIALS_SCOPE_DENIED'));
  assert.equal(issues, 0);
  observed = { ...committed, authorization: original, lifecycle: { revision: 1, deleted: false } };
  await broker.forRead({ ...f.lookup, incarnation })();
  assert.equal(issues, 1);
  observed.lifecycle = { revision: 2, deleted: true };
  await assert.rejects(() => broker.forRead({ ...f.lookup, incarnation })(), code('SCOPED_CREDENTIALS_SCOPE_DENIED'));
  assert.equal(issues, 1);
  delete observed.authorization;
  observed.lifecycle = { revision: 3, deleted: false };
  await assert.rejects(() => broker.forRead({ ...f.lookup, incarnation })(), code('SCOPED_CREDENTIALS_SCOPE_DENIED'));
  assert.equal(issues, 1);
});
