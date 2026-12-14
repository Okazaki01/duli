import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ASSET_ACCEPTANCE_POLICY, requiresAssetAcceptance, verifyAssetAcceptance, verifyAssetRequestAcceptance } from '../packages/recovery-witness/asset-acceptance.mjs';
import { canonical, digest, signed, WitnessClient, WitnessError } from '../packages/recovery-witness/protocol.mjs';
import { emptyState } from '../services/recovery-witness/model.mjs';
import { ZERO } from '../services/recovery-witness/ledger.mjs';
import { startWitnessService } from '../services/recovery-witness/server.mjs';
import { createR2Environment } from './fixtures/p1315-r2-environment.mjs';

function batchAt(realm, head, action, state, { policy, notAfterMs = 1000 } = {}) {
  const principal='test-writer',commandId=randomUUID(),body={notAfterMs};
  const requestHash=digest({action,body});
  const payload={version:1,realm,sequence:head.seq+1,previousHash:head.hash,principal,action,commandId,
    requestHash,atMs:1,state,result:{ok:true}};
  if(policy!==undefined)payload.acceptancePolicy=policy;
  if(action.startsWith('asset.')){payload.assetRequest=body;payload.assetActor={id:principal,owner:'owner',roles:['asset-business']};}
  return {seq:head.seq+1,previousHash:head.hash,hash:digest(payload),commandKey:digest([realm,principal,action,commandId]),requestHash,payload};
}
const isCode=code=>error=>error?.code===code;

test('receipt signatures and every root, batch and policy binding are mandatory', () => {
  const key=generateKeyPairSync('ed25519'),other=generateKeyPairSync('ed25519');
  const trust={rootId:'root-1',publicKey:key.publicKey.export({type:'spki',format:'pem'})};
  const batch=batchAt('realm-1',{seq:0,hash:ZERO},'asset.write',{assets:{}},{policy:ASSET_ACCEPTANCE_POLICY});
  const value={version:1,realm:'realm-1',rootId:'root-1',seq:batch.seq,hash:batch.hash,
    commandKey:batch.commandKey,requestHash:batch.requestHash,policy:ASSET_ACCEPTANCE_POLICY.name,acceptedAtMs:10};
  const receipt=signed(value,key.privateKey);
  assert.deepEqual(verifyAssetAcceptance(receipt,batch,trust),value);
  const invalid=[undefined,{value},{...receipt,signature:'bad'},signed(value,other.privateKey),
    ...Object.entries({version:2,realm:'other',rootId:'other',seq:2,hash:'0'.repeat(64),commandKey:'other',requestHash:'other',policy:'other',acceptedAtMs:-1})
      .map(([field,replacement])=>signed({...value,[field]:replacement},key.privateKey)),
    signed(Object.fromEntries(Object.entries(value).filter(([k])=>k!=='policy')),key.privateKey)];
  for(const bad of invalid)assert.throws(()=>verifyAssetAcceptance(bad,batch,trust),isCode('ASSET_ACCEPTANCE_INVALID'));
  assert.throws(()=>verifyAssetAcceptance(receipt,{...batch,hash:'f'.repeat(64)},trust),isCode('ASSET_ACCEPTANCE_INVALID'));
  const noPolicy={...batch.payload};delete noPolicy.acceptancePolicy;
  assert.throws(()=>verifyAssetAcceptance(receipt,{...batch,payload:noPolicy,hash:digest(noPolicy)},trust),isCode('ASSET_ACCEPTANCE_INVALID'));
  assert.throws(()=>verifyAssetAcceptance(receipt,batch,{...trust,rootId:'other'}),isCode('ASSET_ACCEPTANCE_INVALID'));
  const expected={realm:batch.payload.realm,commandKey:batch.commandKey,requestHash:batch.requestHash,notAfterMs:11};
  assert.deepEqual(verifyAssetRequestAcceptance(receipt,expected,trust),value);
  for(const change of [{realm:'other'},{commandKey:'0'.repeat(64)},{requestHash:'0'.repeat(64)},{notAfterMs:10}, {notAfterMs:undefined}])
    assert.throws(()=>verifyAssetRequestAcceptance(receipt,{...expected,...change},trust),isCode('ASSET_ACCEPTANCE_INVALID'));
  assert.equal(requiresAssetAcceptance({},batch),true);
  assert.equal(requiresAssetAcceptance({}, {payload:{action:'service.lock',state:{}}}),false);
  assert.equal(requiresAssetAcceptance({assets:null}, {payload:{action:'service.lock',state:{}}}),false);
  assert.equal(requiresAssetAcceptance({}, {payload:{action:'service.lock',state:{assets:{}}}}),true);
});

test('Root transaction enforces deadline, durable watermark and receipts across Anchor recovery', async () => {
  const env=await createR2Environment({temporaryBase:resolve(process.env.DULI_PUBLICATION_TEST_TASK ?? 'work/tasks/duli-server-s43-20261110', 'tmp/acceptance')});
  let root,middle,witness,now=100;
  const guard={anchorPolicy:{...ASSET_ACCEPTANCE_POLICY,clock:()=>now,validate({batch,acceptedAtMs}){
    if(!batch.payload.action.startsWith('asset.'))throw new WitnessError('TEST_ASSET_ACTION');
    if(acceptedAtMs>=batch.payload.assetRequest.notAfterMs)throw new WitnessError('TEST_DEADLINE');
  }}};
  const passThrough={anchorPolicy:{...ASSET_ACCEPTANCE_POLICY,clock:()=>{throw Error('intermediate clock must not run');},validate(){throw Error('intermediate guard must not run');}}};
  try {
    await env.stopWitness();await env.stopAnchor();
    const trust={rootId:env.audience.anchor,publicKey:env.keys.anchor.publicKey};
    root=await startWitnessService(env.configs.anchor,false,guard);
    const middleConfig={kind:'anchor',realmId:env.realmId,audience:'middle-'+randomUUID(),database:join(env.root,'middle.sqlite'),
      privateKeyPath:env.keys.witness.privateKeyPath,tlsKeyPath:env.paths.witnessTlsKey,tlsCertPath:env.paths.witnessTlsCert,
      identities:[{id:'middle-writer',publicKey:env.keys.anchorWriter.publicKey,roles:['anchor-writer','anchor-control']}],
      floor:env.configs.anchorClient,rootTrust:trust,newRealmInitialization:true,port:0,bind:'127.0.0.1'};
    middle=await startWitnessService(middleConfig,true);
    middleConfig.port=middle.address.port;
    const midClient=new WitnessClient({endpoint:`https://127.0.0.1:${middleConfig.port}/`,audience:middleConfig.audience,
      principal:'middle-writer',privateKeyPath:env.keys.anchorWriter.privateKeyPath,serverPublicKey:env.keys.witness.publicKey,caPath:env.paths.witnessCa});
    const rootClient=env.clients.anchor,realm=env.realmId,zero={seq:0,hash:ZERO},state=emptyState();
    const call=(client,batch)=>client.call('anchor.commit',{realm,batch});
    const probe=batchAt(realm,zero,'asset.write',{...state,assets:{}},{policy:ASSET_ACCEPTANCE_POLICY});
    await assert.rejects(()=>midClient.call('anchor.policy',{realm}),isCode('ASSET_ACCEPTANCE_GUARD_REQUIRED'));
    await assert.rejects(()=>call(midClient,probe),isCode('ASSET_ACCEPTANCE_GUARD_REQUIRED'));
    assert.deepEqual(await rootClient.call('anchor.head',{realm}),zero);

    await middle.close();middleConfig.rootTrust={...trust,rootId:'wrong-root'};
    middle=await startWitnessService(middleConfig,false,passThrough);
    await assert.rejects(()=>call(midClient,probe),isCode('ASSET_ACCEPTANCE_POLICY_MISMATCH'));
    assert.deepEqual(await rootClient.call('anchor.head',{realm}),zero);
    await middle.close();middleConfig.rootTrust=trust;
    middle=await startWitnessService(middleConfig,false,passThrough);
    assert.equal((await midClient.call('anchor.policy',{realm})).rootId,trust.rootId);
    await root.close();
    root=await startWitnessService(env.configs.anchor,false,{anchorPolicy:{name:'unknown-policy',version:1,validate(){}}});
    await assert.rejects(()=>call(midClient,probe),isCode('ASSET_ACCEPTANCE_GUARD_REQUIRED'));
    assert.deepEqual(await rootClient.call('anchor.head',{realm}),zero);
    await root.close();root=await startWitnessService(env.configs.anchor,false,guard);

    // Install a pre-S4.3 asset record as an existing historic fact, then reopen both stores.
    const legacyState={...state,assets:{legacy:true}},legacy=batchAt(realm,zero,'asset.legacy',legacyState);
    for(const service of [root,middle])service.db.prepare('INSERT INTO batches VALUES(?,?,?,?,?,?)')
      .run(legacy.seq,legacy.previousHash,legacy.hash,legacy.commandKey,legacy.requestHash,canonical(legacy.payload));
    await middle.close();await root.close();
    root=await startWitnessService(env.configs.anchor,false,guard);
    middle=await startWitnessService(middleConfig,false,passThrough);
    assert.deepEqual(await call(midClient,legacy),{seq:legacy.seq,hash:legacy.hash});
    await assert.rejects(()=>midClient.call('anchor.acceptance',{realm,seq:legacy.seq,hash:legacy.hash}),isCode('ASSET_ACCEPTANCE_NOT_FOUND'));
    const legacyHead={seq:legacy.seq,hash:legacy.hash};
    const unmarked=batchAt(realm,legacyHead,'asset.write',legacyState);
    await assert.rejects(()=>call(midClient,unmarked),isCode('ASSET_ACCEPTANCE_POLICY_REQUIRED'));
    const unmarkedRenamed=batchAt(realm,legacyHead,'service.renamed',{...legacyState,assets:{legacy:false}});
    await assert.rejects(()=>call(midClient,unmarkedRenamed),isCode('ASSET_ACCEPTANCE_POLICY_REQUIRED'));
    const renamed=batchAt(realm,legacyHead,'service.renamed',{...legacyState,assets:{legacy:false}},{policy:ASSET_ACCEPTANCE_POLICY});
    await assert.rejects(()=>call(midClient,renamed),isCode('TEST_ASSET_ACTION'));
    assert.deepEqual(await rootClient.call('anchor.head',{realm}),legacyHead);

    const ordinary=batchAt(realm,legacyHead,'service.ordinary',legacyState);
    assert.deepEqual(await call(midClient,ordinary),{seq:ordinary.seq,hash:ordinary.hash});
    assert.deepEqual(await rootClient.call('anchor.head',{realm}),{seq:ordinary.seq,hash:ordinary.hash});
    let head={seq:ordinary.seq,hash:ordinary.hash};
    const accepted=batchAt(realm,head,'asset.write',{...legacyState,assets:{legacy:true,n:1}},
      {policy:ASSET_ACCEPTANCE_POLICY,notAfterMs:101});
    await root.close();
    root=await startWitnessService(env.configs.anchor,false,{anchorPolicy:{...guard.anchorPolicy,validate:async()=>{}}});
    await assert.rejects(()=>call(midClient,accepted),isCode('ASSET_ACCEPTANCE_GUARD_ASYNC'));
    assert.deepEqual(await rootClient.call('anchor.head',{realm}),head);
    await root.close();root=await startWitnessService(env.configs.anchor,false,guard);
    const first=await call(midClient,accepted);
    assert.equal(first.acceptance.value.acceptedAtMs,100);
    assert.deepEqual(verifyAssetAcceptance(first.acceptance,accepted,trust),first.acceptance.value);
    assert.deepEqual(await midClient.call('anchor.acceptance',{realm,seq:accepted.seq,hash:accepted.hash}),first.acceptance);
    assert.deepEqual(await rootClient.call('anchor.acceptance',{realm,seq:accepted.seq,hash:accepted.hash}),first.acceptance);
    now=500;assert.deepEqual(await call(midClient,accepted),first);assert.deepEqual(await call(rootClient,accepted),first);
    head={seq:accepted.seq,hash:accepted.hash};
    const later=batchAt(realm,head,'asset.write',{...legacyState,assets:{legacy:true,n:2}},
      {policy:ASSET_ACCEPTANCE_POLICY,notAfterMs:200});
    await root.close();root=await startWitnessService(env.configs.anchor,false,guard);
    now=99;await assert.rejects(()=>call(midClient,later),isCode('ASSET_ACCEPTANCE_TIME_ROLLBACK'));
    now=200;await assert.rejects(()=>call(midClient,later),isCode('TEST_DEADLINE'));
    assert.deepEqual(await rootClient.call('anchor.head',{realm}),head);
    now=150;const second=await call(midClient,later);assert.equal(second.acceptance.value.acceptedAtMs,150);
    const receiptRequests=[{seq:accepted.seq,hash:accepted.hash},{seq:later.seq,hash:later.hash}];
    assert.deepEqual(await midClient.call('anchor.acceptances',{realm,requests:receiptRequests}),[first.acceptance,second.acceptance]);
    assert.deepEqual(await rootClient.call('anchor.acceptances',{realm,requests:[...receiptRequests].reverse()}),[second.acceptance,first.acceptance]);
    await assert.rejects(()=>midClient.call('anchor.acceptances',{realm,requests:[]}),isCode('ASSET_ACCEPTANCE_PAGE_ARGUMENT'));
    await assert.rejects(()=>midClient.call('anchor.acceptances',{realm,requests:Array(101).fill(receiptRequests[0])}),isCode('ASSET_ACCEPTANCE_PAGE_ARGUMENT'));
    await assert.rejects(()=>midClient.call('anchor.acceptances',{realm,requests:[receiptRequests[0],{seq:later.seq,hash:ZERO}]}),isCode('ASSET_ACCEPTANCE_NOT_FOUND'));
    await assert.rejects(()=>midClient.call('anchor.acceptances',{realm,requests:[{seq:legacy.seq,hash:legacy.hash}]}),isCode('ASSET_ACCEPTANCE_NOT_FOUND'));
    assert.deepEqual(await midClient.call('anchor.head',{realm}),{seq:later.seq,hash:later.hash});
    assert.deepEqual(Object.keys(await midClient.call('anchor.head',{realm})).sort(),['hash','seq']);
    assert.deepEqual((await midClient.call('anchor.history',{realm})).map(x=>x.hash),[legacy,ordinary,accepted,later].map(x=>x.hash));

    // A missing or altered receipt is not silently replaced or re-signed.
    await middle.close();
    let db=new DatabaseSync(middleConfig.database);
    db.exec('PRAGMA foreign_keys=ON');
    db.prepare('UPDATE anchor_acceptances SET envelopeJSON=? WHERE seq=?').run(canonical({...second.acceptance,signature:'bad'}),later.seq);
    db.close();
    await assert.rejects(()=>startWitnessService(middleConfig,false,passThrough),isCode('ASSET_ACCEPTANCE_INVALID'));
    db=new DatabaseSync(middleConfig.database);
    db.prepare('DELETE FROM anchor_acceptances WHERE seq=?').run(later.seq);
    db.close();
    await assert.rejects(()=>startWitnessService(middleConfig,false,passThrough),isCode('ASSET_ACCEPTANCE_INVALID'));
    // Losing an intermediate copy is repaired from Root receipts, without replaying expired decisions.
    db=new DatabaseSync(middleConfig.database);
    db.exec('PRAGMA foreign_keys=ON');
    db.prepare('DELETE FROM batches WHERE seq=?').run(later.seq);db.close();
    middle=await startWitnessService(middleConfig,false,passThrough);
    now=10000;
    await midClient.call('anchor.recover',{realm});
    assert.deepEqual(await midClient.call('anchor.acceptance',{realm,seq:later.seq,hash:later.hash}),second.acceptance);

    env.configs.witness.rootTrust=trust;
    env.configs.witness.identities.find(identity=>identity.id==='control').owner='owner';
    const witnessExtension={...guard,handles:action=>action==='asset.test',hasState:()=>false,
      validate(action,body,actor){assert.equal(body.realm,realm);assert.equal(actor.owner,'owner');},
      evolve(before,action,body,actor){
        const next=structuredClone(before);next.assets={...next.assets,witnessWrite:true};
        return {state:next,result:{release:true}};
      },
      replay(){return {release:false};}};
    witness=await startWitnessService(env.configs.witness,false,witnessExtension);
    await env.clients.admin.call('recover-witness',{});
    const restored=witness.db.prepare('SELECT seq,envelopeJSON FROM anchor_acceptances ORDER BY seq').all();
    assert.deepEqual(restored.map(row=>Number(row.seq)),[accepted.seq,later.seq]);
    assert.deepEqual(JSON.parse(restored[0].envelopeJSON),first.acceptance);
    assert.deepEqual(JSON.parse(restored[1].envelopeJSON),second.acceptance);
    assert.equal(witness.db.prepare('SELECT COUNT(*) AS n FROM anchor_acceptances WHERE seq=?').get(legacy.seq).n,0);
    const scope={authority:'authority-test',owner:'owner-test',device:'device-test',recoveryEpoch:1};
    assert.deepEqual(await env.clients.admin.call('bootstrap',{...scope,mode:'cloud',snapshot:{tasks:[],effects:[],executions:[]}}),{recoveryEpoch:1});
    const action='asset.test',body={realm,owner:'owner',notAfterMs:10001},commandId=randomUUID();
    const response=await env.clients.admin.call(action,body,commandId);
    assert.equal(response.release,true);
    const requestHash=digest({action,body}),commandKey=digest([realm,'control',action,commandId]);
    assert.equal(verifyAssetRequestAcceptance(response.acceptance,{realm,commandKey,requestHash,notAfterMs:body.notAfterMs},trust).acceptedAtMs,10000);
    const stored=witness.db.prepare('SELECT payload FROM batches WHERE command_key=?').get(commandKey);
    const storedPayload=JSON.parse(stored.payload);
    assert.deepEqual(storedPayload.assetRequest,body);
    assert.deepEqual(storedPayload.assetActor,{id:'control',owner:'owner',roles:['control']});
    assert.deepEqual(storedPayload.acceptancePolicy,ASSET_ACCEPTANCE_POLICY);
    now=20000;const replay=await env.clients.admin.call(action,body,commandId);
    assert.equal(replay.release,false);assert.deepEqual(replay.acceptance,response.acceptance);
  } finally {
    if(witness)await witness.close();if(middle)await middle.close();if(root)await root.close();
    await env.dispose();
  }
});
