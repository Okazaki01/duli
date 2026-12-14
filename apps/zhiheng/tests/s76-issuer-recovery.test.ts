import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {issuerFixture} from './content-issuer-fixtures';
import {course} from './content-source-fixtures';
import {issuerRecoveryService} from '../server/modules/p2/issuer-recovery';
import {encryptIssuerRecovery,decryptIssuerRecovery} from '../server/modules/p2/issuer-recovery-crypto';
import {contentIssuerService,type IssuerRecord} from '../server/modules/p2/content-issuer';
import {contentHash} from '../server/modules/p2/content-sources';
import {unseal} from '../server/modules/model-gateway/security';
import {createApp} from '../server/app';
import {issuerRecoveryFileLimit,type IssuerRecoveryEnvelope} from '../shared/issuer-recovery';

const password='S76 synthetic recovery password 2026!';
type Fixture=ReturnType<typeof issuerFixture>;
function recovery(f:Fixture){return issuerRecoveryService(f.store,f.key,{issuers:f.issuer,sources:f.sources,learning:f.p2,authorize:f.ports.authorize});}
function seeded(){const f=issuerFixture(),created=f.create(),first=f.signVersion(created.value.id),second=f.signVersion(created.value.id,'v2');f.withdraw(created.value.id);const update=f.update(created.value.id,second.result.recordId);return {f,created,first,second,update};}
async function archive(f:Fixture,id:string,mode:'backup'|'handover'='backup'){
  const service=recovery(f),preview=service.exportPreview({issuerId:id,mode});
  const request={input:{issuerId:id,mode},fingerprint:preview.fingerprint,password,operationId:randomUUID(),acknowledge:true as const};
  const file=await service.exportFile(request);
  return {service,preview,request,file,envelope:JSON.parse(file.contents) as IssuerRecoveryEnvelope};
}
async function preview(service:ReturnType<typeof recovery>,file:IssuerRecoveryEnvelope){return service.restorePreview({file,password});}
function confirm(value:Awaited<ReturnType<typeof preview>>,operationId=randomUUID()){return {tokenId:value.tokenId,fingerprint:value.fingerprint,operationId,acknowledge:true as const,oldProfileStopped:true as const};}

test('S7.6 independent archive preserves exact signing history and reseals the key under a different vault',async()=>{
  const source=seeded(),target=issuerFixture(),targetRecovery=recovery(target);
  const saved=await archive(source.f,source.created.value.id);
  try{
    assert.equal(source.f.issuer.snapshot().issuers[0].issuanceState,'active');
    assert.equal((await saved.service.exportFile(saved.request)).contents,saved.file.contents);
    assert.equal(saved.service.download(saved.request.operationId).contents,saved.file.contents);
    const old=source.f.store.scope<IssuerRecord>('learning.issuer_private').get(source.created.value.id)!;
    target.store.scope('learning.notes').put('unrelated',{title:'原笔记'});
    const value=await preview(targetRecovery,saved.envelope);
    assert.equal(value.versions,2);assert.equal(value.withdrawalSequence,2);assert.equal(value.operations,5);
    assert.equal(JSON.stringify(value).includes('privateKeyPkcs8'),false);
    const request=confirm(value),result=targetRecovery.restore(request);
    assert.equal(targetRecovery.restore(request).reused,true);
    assert.equal(result.issuerId,source.created.value.id);
    assert.equal(target.issuer.snapshot().issuers[0].card.fingerprint,source.created.value.card.fingerprint);
    const imported=target.store.scope<IssuerRecord>('learning.issuer_private').get(result.issuerId)!;
    assert.throws(()=>unseal(old.encryptedPrivateKey,target.key,`DULI_ISSUER_V1/${result.issuerId}`));
    assert.ok(unseal(old.encryptedPrivateKey,source.f.key,`DULI_ISSUER_V1/${result.issuerId}`)===unseal(imported.encryptedPrivateKey,target.key,`DULI_ISSUER_V1/${result.issuerId}`));
    assert.equal(target.issuer.create(source.created.request).id,result.issuerId);
    assert.equal(target.issuer.signCollection(source.second.request).contents,source.second.result.contents);
    assert.equal(target.issuer.signUpdate(source.update.request).contents,source.update.result.contents);
    assert.equal(target.store.scope<{title:string}>('learning.notes').get('unrelated')?.title,'原笔记');
    assert.equal(target.sources.status(source.first.pack).status,'withdrawn');
    assert.throws(()=>target.p2.assertContentUse('publisher-course@v1'),/SOURCE_CONTENT_WITHDRAWN/);
    assert.equal(target.sources.status(source.second.pack).status,'verified');
    assert.equal(target.signVersion(result.issuerId,'v3').result.reused,false);
    const withdrawn=target.withdraw(result.issuerId,['publisher-course@v2']);
    const parsed=JSON.parse(Buffer.from(JSON.parse(withdrawn.result.contents).statement.payloadBase64,'base64url').toString());
    assert.equal(parsed.sequence,3);
    assert.equal(JSON.stringify(target.p2.exportData()).includes('privateKeyPkcs8'),false);
  }finally{saved.service.close();targetRecovery.close();source.f.store.close();target.store.close();}
});

test('S7.6 handover durably disables every new signature and keeps the exact encrypted file retrievable',async()=>{
  const source=seeded(),before=await archive(source.f,source.created.value.id),moved=await archive(source.f,source.created.value.id,'handover');
  const target=issuerFixture(),receiver=recovery(target);
  try{
    const row=source.f.store.scope<IssuerRecord>('learning.issuer_private').get(source.created.value.id)!;
    assert.equal(row.encryptedPrivateKey,'');assert.equal(row.issuanceState,'transferred');
    assert.equal((await moved.service.exportFile(moved.request)).contents,moved.file.contents);
    const restarted=contentIssuerService(source.f.store,source.f.key,source.f.ports);
    assert.equal(restarted.snapshot().issuers[0].issuanceState,'transferred');
    const collection=restarted.collectionPreview({mode:'file',issuerId:row.id,draft:course('v3','publisher-course')});
    assert.throws(()=>restarted.signCollection({issuerId:row.id,collection:collection.collection,fingerprint:collection.fingerprint,operationId:randomUUID(),acknowledge:true}),/ISSUER_TRANSFERRED/);
    const withdrawal=restarted.withdrawalPreview({issuerId:row.id,packKeys:['publisher-course@v2'],reason:'交接后拒绝新签名'});
    assert.throws(()=>restarted.signWithdrawal({input:withdrawal.input,fingerprint:withdrawal.fingerprint,operationId:randomUUID(),acknowledge:true}),/ISSUER_TRANSFERRED/);
    const update=restarted.updatePreview({issuerId:row.id,collectionRecordId:source.second.result.recordId});
    assert.throws(()=>restarted.signUpdate({input:update.input,updateId:update.updateId,createdAt:update.createdAt,fingerprint:update.fingerprint,operationId:randomUUID(),acknowledge:true}),/ISSUER_TRANSFERRED/);
    await assert.rejects(before.service.restorePreview({file:before.envelope,password}),/ISSUER_TRANSFERRED/);
    const value=await preview(receiver,moved.envelope);receiver.restore(confirm(value));
    assert.equal(target.signVersion(row.id,'v3').result.reused,false);
  }finally{before.service.close();moved.service.close();receiver.close();source.f.store.close();target.store.close();}
});

test('S7.6 writes content, source facts, issuer key and operation IDs in one rollback-safe transaction',async()=>{
  const source=seeded(),saved=await archive(source.f,source.created.value.id),target=issuerFixture(),receiver=recovery(target);
  try{
    const value=await preview(receiver,saved.envelope),request=confirm(value),original=target.sources.restoreFacts;
    target.sources.restoreFacts=()=>{throw Error('SYNTHETIC_RECOVERY_FAILURE');};
    assert.throws(()=>receiver.restore(request),/SYNTHETIC_RECOVERY_FAILURE/);
    assert.equal(target.issuer.snapshot().issuers.length,0);assert.equal(target.sources.snapshot().sources.length,0);
    assert.equal(target.p2.snapshot().packs.length,2);
    assert.equal(target.store.entries('learning.issuer_recovery_operations').length,0);
    target.sources.restoreFacts=original;
    assert.equal(receiver.restore(request).reused,false);
    assert.deepEqual(target.store.entries('learning.issuer_operations').map(entry=>entry.id),source.f.store.entries('learning.issuer_operations').map(entry=>entry.id));
  }finally{saved.service.close();receiver.close();source.f.store.close();target.store.close();}
});

test('S7.6 asynchronous encryption rechecks source changes and management revocation before handover',async()=>{
  for(const change of ['version','permission'] as const){
    const source=seeded(),service=recovery(source.f);
    try{
      const value=service.exportPreview({issuerId:source.created.value.id,mode:'handover'});
      const pending=service.exportFile({input:{issuerId:source.created.value.id,mode:'handover'},fingerprint:value.fingerprint,password,operationId:randomUUID(),acknowledge:true});
      if(change==='version')source.f.signVersion(source.created.value.id,'v3');else source.f.controls.allowed=false;
      await assert.rejects(pending,change==='version'?/ISSUER_RECOVERY_CHANGED/:/FOUNDER_SESSION_REQUIRED/);
      const row=source.f.store.scope<IssuerRecord>('learning.issuer_private').get(source.created.value.id)!;
      assert.ok(row.encryptedPrivateKey.length>0);assert.notEqual(row.issuanceState,'transferred');assert.equal(service.files().length,0);
    }finally{service.close();source.f.store.close();}
  }
});

test('S7.6 restore rejects incomplete encrypted archives, wrong secrets and authenticated header mismatch',async()=>{
  const source=seeded(),saved=await archive(source.f,source.created.value.id),target=issuerFixture(),receiver=recovery(target);
  try{
    await assert.rejects(receiver.restorePreview({file:saved.envelope,password:password+'wrong'}),/ISSUER_RECOVERY_SECRET_INVALID/);
    const raw=await decryptIssuerRecovery(saved.envelope,password) as any;
    for(const mutate of [(value:any)=>{value.operations.shift();},(value:any)=>{value.packs.pop();},(value:any)=>{value.bundleId=randomUUID();}]){
      const changed=structuredClone(raw);mutate(changed);
      const file=await encryptIssuerRecovery(changed,password,{bundleId:saved.envelope.bundleId,createdAt:saved.envelope.createdAt,mode:saved.envelope.mode,issuerFingerprint:saved.envelope.issuerFingerprint});
      await assert.rejects(receiver.restorePreview({file,password}),/ISSUER_RECOVERY_CONTENT_INVALID/);
    }
    assert.equal(target.issuer.snapshot().issuers.length,0);assert.equal(target.sources.snapshot().sources.length,0);
  }finally{saved.service.close();receiver.close();source.f.store.close();target.store.close();}
});

test('S7.6 preserves newer withdrawals and rejects scope, version and existing issuer conflicts',async()=>{
  const source=issuerFixture(),created=source.create(),signed=source.signVersion(created.value.id),saved=await archive(source,created.value.id);
  const target=issuerFixture(),receiver=recovery(target);
  try{
    target.trust(created.value.card);const withdrawn=source.withdraw(created.value.id);
    const notice=JSON.parse(withdrawn.result.contents),checked=target.sources.previewWithdrawal(notice,target.p2.snapshot().packs);
    target.sources.importWithdrawal({file:notice,fingerprint:checked.fingerprint,acknowledge:true});
    await assert.rejects(preview(receiver,saved.envelope),/ISSUER_RECOVERY_OLD/);
    assert.equal(target.sources.snapshot().withdrawals[0].sequence,2);
    const other=issuerFixture(),otherRecovery=recovery(other);
    try{other.create();await assert.rejects(preview(otherRecovery,saved.envelope),/SOURCE_SCOPE_CONFLICT/);}
    finally{otherRecovery.close();other.store.close();}
    const conflict=issuerFixture(),conflictRecovery=recovery(conflict);
    try{const pack=structuredClone(signed.pack);pack.lessons[0].body+='冲突';const p=conflict.p2.previewImport(pack);conflict.p2.importPack({pack,digest:p.digest,acknowledge:true});
      await assert.rejects(preview(conflictRecovery,saved.envelope),/ISSUER_RECOVERY_CONFLICT/);}
    finally{conflictRecovery.close();conflict.store.close();}
  }finally{saved.service.close();receiver.close();source.store.close();target.store.close();}
});

test('S7.6 two previews reuse one restore receipt and conflicting operation identities cannot restore another bundle',async()=>{
  const source=seeded(),saved=await archive(source.f,source.created.value.id),target=issuerFixture(),receiver=recovery(target),other=issuerFixture();
  let second:Awaited<ReturnType<typeof archive>>|undefined;
  try{
    const a=await preview(receiver,saved.envelope),b=await preview(receiver,saved.envelope),operationId=randomUUID();
    receiver.restore(confirm(a,operationId));assert.equal(receiver.restore(confirm(b)).reused,true);
    assert.equal(target.issuer.snapshot().issuers.length,1);
    const another=other.create(['another-course']);second=await archive(other,another.value.id);
    const p=await preview(receiver,second.envelope);
    assert.throws(()=>receiver.restore(confirm(p,operationId)),/IDEMPOTENCY_CONFLICT/);
    assert.equal(target.issuer.snapshot().issuers.length,1);
  }finally{saved.service.close();second?.service.close();receiver.close();source.f.store.close();target.store.close();other.store.close();}
});

test('S7.6 restoring a source never re-enables the target existing disabled trust decision',async()=>{
  const source=seeded(),saved=await archive(source.f,source.created.value.id),target=issuerFixture(),receiver=recovery(target);
  try{
    target.trust(source.created.value.card);target.sources.setActive(source.created.value.card.fingerprint,{active:false,revision:1,acknowledge:true});
    const p=await preview(receiver,saved.envelope);receiver.restore(confirm(p));
    assert.equal(target.sources.snapshot().sources[0].active,false);
    assert.equal(target.sources.status(source.second.pack).status,'source_disabled');
  }finally{saved.service.close();receiver.close();source.f.store.close();target.store.close();}
});

test('S7.6 HTTP recovery enforces desktop, origin, management and raw file-size boundaries',async()=>{
  const token='SYNTHETIC_S76_DESKTOP',app=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:54399,desktopToken:token});
  const headers:Record<string,string>={host:'127.0.0.1:54399',origin:'http://127.0.0.1:54399','x-desktop-session':token,'x-duli-management-client':randomUUID()};
  try{
    assert.equal((await app.inject('/api/learning/issuers/recovery/files')).statusCode,401);
    const initial=await app.inject({url:'/api/founder/state',headers});headers.cookie=String(initial.headers['set-cookie']).split(';')[0];
    const p=(await app.inject({method:'POST',url:'/api/learning/issuers/create/preview',headers,payload:{name:'S76合成身份',packIds:['s76-http'],rightsStatement:'合成验收资料的签发权利。'}})).json();
    const created=(await app.inject({method:'POST',url:'/api/learning/issuers/create',headers,payload:{input:p.input,fingerprint:p.fingerprint,operationId:randomUUID(),acknowledge:true}})).json();
    const prepared=(await app.inject({method:'POST',url:'/api/learning/issuers/recovery/export/preview',headers,payload:{issuerId:created.id,mode:'backup'}})).json();
    const setup=(await app.inject({method:'POST',url:'/api/founder/setup',headers,payload:{revision:0,password:'S76 synthetic management',acknowledge:true}})).json();
    const body={input:{issuerId:created.id,mode:'backup'},fingerprint:prepared.fingerprint,password,operationId:randomUUID(),acknowledge:true};
    assert.equal((await app.inject({method:'POST',url:'/api/learning/issuers/recovery/export',headers,payload:body})).statusCode,401);
    headers['x-duli-management-token']=setup.token;
    assert.equal((await app.inject({method:'POST',url:'/api/learning/issuers/recovery/export',headers:{...headers,origin:'https://untrusted.example'},payload:body})).statusCode,403);
    const response=await app.inject({method:'POST',url:'/api/learning/issuers/recovery/export',headers,payload:body});
    assert.equal(response.statusCode,200,response.json().error);assert.ok(!response.body.includes('privateKeyPkcs8'));
    const tooLarge=await app.inject({method:'POST',url:'/api/learning/issuers/recovery/restore/preview',headers:{...headers,'content-type':'application/json'},payload:' '.repeat(issuerRecoveryFileLimit+1)+'{}'});
    assert.equal(tooLarge.statusCode,413);
  }finally{await app.close();}
});
