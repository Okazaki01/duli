import {createHash,createHmac,createPrivateKey,createPublicKey,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {z} from 'zod';
import type {createStore} from '../../storage';
import {seal} from '../model-gateway/security';
import {contentPackSchema,type ContentPack} from '../../../shared/p2-contracts';
import {contentCollectionSchema} from '../../../shared/content-collections';
import {contentSourceCardSchema,signedContentPacketSchema,collectionStatementSchema,withdrawalStatementSchema,withdrawalFileSchema,signedCollectionSchema} from '../../../shared/content-sources';
import {updateStatementSchema,type IssuerFile} from '../../../shared/content-issuer';
import {issuerRecoveryEnvelopeSchema,issuerRecoveryPasswordSchema,type IssuerRecoveryEnvelope,type IssuerRecoveryExportPreview,type IssuerRecoveryRestorePreview,type IssuerRecoveryResult} from '../../../shared/issuer-recovery';
import {contentHash,verifySourcePacket,type contentSourceService} from './content-sources';
import type {contentIssuerService,IssuerRecord,CollectionRecord,Receipt} from './content-issuer';
import type {p2Service} from './index';
import {encryptIssuerRecovery,decryptIssuerRecovery} from './issuer-recovery-crypto';

const hash=z.string().regex(/^[a-f0-9]{64}$/),uuid=z.string().uuid();
const exportInput=z.strictObject({issuerId:uuid,mode:z.enum(['backup','handover'])});
const version=z.strictObject({packKey:z.string().min(3).max(161),digest:hash,title:z.string().min(1).max(120),year:z.number().int(),issuedAt:z.string().datetime()});
const collection=z.strictObject({id:uuid,issuerId:uuid,header:contentCollectionSchema.omit({entries:true}),
  versions:z.array(z.strictObject({key:z.string().min(3).max(161),digest:hash})).min(1).max(20),statement:signedContentPacketSchema,createdAt:z.string().datetime()});
const receipt=z.strictObject({kind:z.enum(['create','collection','withdrawal','update']),requestHash:hash,issuerId:uuid,recordId:uuid,
  file:withdrawalFileSchema.optional(),update:z.strictObject({statement:signedContentPacketSchema,withdrawal:withdrawalFileSchema}).optional()});
const payloadSchema=z.strictObject({
  format:z.literal('DULI_ISSUER_ARCHIVE'),formatVersion:z.literal(1),bundleId:uuid,createdAt:z.string().datetime(),mode:z.enum(['backup','handover']),
  issuer:z.strictObject({id:uuid,card:contentSourceCardSchema,createdAt:z.string().datetime(),rightsStatement:z.string().min(4).max(4000),issued:z.array(version).max(100)}),
  privateKeyPkcs8:z.string().min(1).max(512),sourceActive:z.boolean(),packs:z.array(contentPackSchema).max(100),
  collections:z.array(collection).max(2000),operations:z.array(z.strictObject({id:uuid,value:receipt})).max(5000),withdrawal:withdrawalFileSchema,
});
type Payload=z.infer<typeof payloadSchema>;
type RecoveryFile={id:string;issuerId:string;createdAt:string;mode:'backup'|'handover';bundleId:string;requestHash:string;envelope:IssuerRecoveryEnvelope};
type RestoreReceipt=Omit<IssuerRecoveryResult,'reused'>&{digest:string};
type Ports={issuers:ReturnType<typeof contentIssuerService>;sources:ReturnType<typeof contentSourceService>;learning:ReturnType<typeof p2Service>;authorize():void};

export const issuerRecoveryMessages:Record<string,string>={
  ISSUER_RECOVERY_SECRET_INVALID:'恢复口令不正确，或恢复包已损坏，请核对原口令和文件。',
  ISSUER_RECOVERY_FORMAT_INVALID:'恢复包格式不受支持，请选择完整的独砺签发恢复包。',
  ISSUER_RECOVERY_CONTENT_INVALID:'恢复包的签名、资料或发行账本无法完整核对，请检查原档案。',
  ISSUER_RECOVERY_TOO_LARGE:'当前恢复包容量为6MB完整档案正文，请保留原签发档案及其文件。',
  ISSUER_RECOVERY_BUSY:'正在处理恢复口令，请稍候再试。',
  ISSUER_RECOVERY_CHANGED:'签发档案或目标资料已变化，请重新预览。',
  ISSUER_RECOVERY_EXISTS:'此身份已有本机签发档案，请使用空白签发环境恢复。',
  ISSUER_RECOVERY_OLD:'目标已经知道更新的撤回通知，请使用更新的签发恢复包。',
  ISSUER_RECOVERY_CONFLICT:'恢复包与目标已有的资料或操作记录冲突，原记录已保留。',
  ISSUER_RECOVERY_EXPIRED:'恢复预览已过期，请重新选择恢复包并输入口令。',
  ISSUER_RECOVERY_CLOSED:'当前恢复会话已结束，请重新打开应用。',
};

export function issuerRecoveryService(store:ReturnType<typeof createStore>,vaultKey:Buffer,ports:Ports){
  const issuers=store.scope<IssuerRecord>('learning.issuer_private');
  const collections=store.scope<CollectionRecord>('learning.issuer_collections');
  const operations=store.scope<Receipt>('learning.issuer_operations');
  const exports=store.scope<RecoveryFile>('learning.issuer_recovery_exports');
  const restored=store.scope<RestoreReceipt>('learning.issuer_recovery_receipts');
  const restoreOperations=store.scope<{bundleId:string;digest:string}>('learning.issuer_recovery_operations');
  const previews=new Map<string,{payload:Payload;digest:string;fingerprint:string;expiresAt:string;deadline:number}>();
  let closed=false;
  const requireOpen=()=>{if(closed)throw Error('ISSUER_RECOVERY_CLOSED');};
  const packKey=(pack:ContentPack)=>`${pack.id}@${pack.version}`;
  function sourceParts(id:string){
    const issuer=issuers.get(id);if(!issuer)throw Error('ISSUER_NOT_FOUND');
    if(issuer.issuanceState==='transferred')throw Error('ISSUER_TRANSFERRED');
    const source=ports.sources.snapshot().sources.find(item=>item.card.fingerprint===issuer.card.fingerprint);
    const withdrawal=ports.sources.currentWithdrawal(issuer.card.fingerprint);
    if(!source||!withdrawal||contentHash(source.card)!==contentHash(issuer.card))throw Error('ISSUER_STATE_INVALID');
    const ownedCollections=collections.all().filter(record=>record.issuerId===id);
    const ownedOperations=store.entries<Receipt>('learning.issuer_operations').filter(entry=>entry.value.issuerId===id);
    const packs=issuer.issued.map(issued=>{
      const found=ports.learning.snapshot().packs.find(item=>item.key===issued.packKey&&item.digest===issued.digest);
      if(!found)throw Error('ISSUER_STATE_INVALID');return found.pack;
    });
    return {issuer,sourceActive:source.active,withdrawal,packs,collections:ownedCollections,operations:ownedOperations};
  }
  function sourceFingerprint(parts:ReturnType<typeof sourceParts>){return contentHash(parts);}
  function checkedPayload(raw:unknown,envelope:IssuerRecoveryEnvelope):Payload{
    try{
      const payload=payloadSchema.parse(raw),card=ports.sources.validateCard(payload.issuer.card);
      if(payload.bundleId!==envelope.bundleId||payload.createdAt!==envelope.createdAt||payload.mode!==envelope.mode||card.fingerprint!==envelope.issuerFingerprint)throw Error();
      const privateBytes=Buffer.from(payload.privateKeyPkcs8,'base64');
      try{
        if(privateBytes.toString('base64')!==payload.privateKeyPkcs8)throw Error();
        const key=createPrivateKey({key:privateBytes,format:'der',type:'pkcs8'});
        if(key.asymmetricKeyType!=='ed25519'||Buffer.from(createPublicKey(key).export({format:'der',type:'spki'})).toString('base64url')!==card.publicKey)throw Error();
      }finally{privateBytes.fill(0);}
      const packs=new Map(payload.packs.map(pack=>[packKey(pack),pack]));
      const issued=new Map(payload.issuer.issued.map(item=>[item.packKey,item]));
      if(packs.size!==payload.packs.length||issued.size!==payload.issuer.issued.length||packs.size!==issued.size)throw Error();
      for(const [key,pack] of packs){const version=issued.get(key);
        if(!version||version.digest!==contentHash(pack)||version.title!==pack.title||version.year!==pack.year||!card.packIds.includes(pack.id))throw Error();}
      const collectionIds=new Set<string>(),signedHashes=new Set<string>(),provenVersions=new Set<string>();
      for(const record of payload.collections){
        if(record.issuerId!==payload.issuer.id||collectionIds.has(record.id))throw Error();collectionIds.add(record.id);
        if(new Set(record.versions.map(item=>item.key)).size!==record.versions.length)throw Error();
        const entries=record.versions.map(item=>{const pack=packs.get(item.key);if(!pack||contentHash(pack)!==item.digest)throw Error();
          return {key:item.key,sha256:item.digest,bytes:Buffer.byteLength(JSON.stringify(pack)),pack};});
        const content=contentCollectionSchema.parse({...record.header,entries});
        const statement=collectionStatementSchema.parse(verifySourcePacket(record.statement,card).value);
        if(statement.sourceFingerprint!==card.fingerprint||statement.collectionHash!==contentHash(content)||contentHash(statement.entries)!==contentHash(record.versions.map(item=>({packKey:item.key,digest:item.digest}))))throw Error();
        const file=signedCollectionSchema.parse({format:'DULI_SIGNED_COLLECTION',formatVersion:1,statement:record.statement,collection:content});
        signedHashes.add(contentHash(file));for(const item of record.versions)provenVersions.add(item.key);
      }
      if([...issued.keys()].some(key=>!provenVersions.has(key)))throw Error();
      function notice(raw:unknown){const file=withdrawalFileSchema.parse(raw),value=withdrawalStatementSchema.parse(verifySourcePacket(file.statement,card).value);
        if(value.sourceFingerprint!==card.fingerprint||new Set(value.entries.map(entry=>entry.packKey+'/'+entry.digest)).size!==value.entries.length||value.entries.some(entry=>issued.get(entry.packKey)?.digest!==entry.digest))throw Error();
        return {file,value};}
      const latest=notice(payload.withdrawal),ids=new Set<string>(),collectionReceipts=new Set<string>();let creates=0;
      const withdrawn=new Set(latest.value.entries.map(entry=>entry.packKey+'/'+entry.digest));
      function historical(raw:unknown){const checked=notice(raw);if(checked.value.sequence>latest.value.sequence||checked.value.entries.some(entry=>!withdrawn.has(entry.packKey+'/'+entry.digest)))throw Error();return checked;}
      for(const entry of payload.operations){
        if(ids.has(entry.id)||entry.value.issuerId!==payload.issuer.id)throw Error();ids.add(entry.id);
        const item=entry.value;
        if(item.kind==='create'){if(item.recordId!==payload.issuer.id||item.file||item.update)throw Error();creates++;}
        else if(item.kind==='collection'){if(!collectionIds.has(item.recordId)||item.file||item.update)throw Error();collectionReceipts.add(item.recordId);}
        else if(item.kind==='withdrawal'){if(!item.file||item.update||item.recordId!==entry.id)throw Error();historical(item.file);}
        else{
          if(!item.update||item.file)throw Error();
          const statement=updateStatementSchema.parse(verifySourcePacket(item.update.statement,card).value),withdrawal=historical(item.update.withdrawal);
          if(statement.sourceFingerprint!==card.fingerprint||statement.updateId!==item.recordId||statement.withdrawalHash!==contentHash(withdrawal.file)||statement.withdrawalSequence!==withdrawal.value.sequence||withdrawal.value.sequence>latest.value.sequence||statement.collectionHash&&!signedHashes.has(statement.collectionHash))throw Error();
        }
      }
      if(creates!==1||collectionReceipts.size!==collectionIds.size)throw Error();
      return payload;
    }catch{throw Error('ISSUER_RECOVERY_CONTENT_INVALID');}
  }
  function targetState(payload:Payload,digest:string){
    const previous=restored.get(payload.bundleId);
    if(previous){if(previous.digest!==digest||previous.issuerId!==payload.issuer.id)throw Error('ISSUER_RECOVERY_CONFLICT');return {previous,fingerprint:contentHash(previous)};}
    const existing=issuers.get(payload.issuer.id);
    if(existing?.issuanceState==='transferred')throw Error('ISSUER_TRANSFERRED');
    if(existing||issuers.all().some(item=>item.card.fingerprint===payload.issuer.card.fingerprint))throw Error('ISSUER_RECOVERY_EXISTS');
    ports.sources.previewCard(payload.issuer.card,ports.learning.snapshot().packs);
    const source=ports.sources.snapshot().sources.find(item=>item.card.fingerprint===payload.issuer.card.fingerprint);
    if(source){
      const current=ports.sources.currentWithdrawal(source.card.fingerprint);
      if(current){const old=withdrawalStatementSchema.parse(verifySourcePacket(current.statement,source.card).value);
        const incoming=withdrawalStatementSchema.parse(verifySourcePacket(payload.withdrawal.statement,source.card).value);
        if(old.sequence>incoming.sequence)throw Error('ISSUER_RECOVERY_OLD');
        if(old.sequence===incoming.sequence&&contentHash(current)!==contentHash(payload.withdrawal))throw Error('ISSUER_RECOVERY_CONFLICT');}
      ports.sources.previewWithdrawal(payload.withdrawal,ports.learning.snapshot().packs);
    }
    const currentPacks=ports.learning.snapshot().packs;
    for(const pack of payload.packs){const found=currentPacks.find(item=>item.key===packKey(pack));if(found&&found.digest!==contentHash(pack))throw Error('ISSUER_RECOVERY_CONFLICT');}
    if(currentPacks.length+payload.packs.filter(pack=>!currentPacks.some(item=>item.key===packKey(pack))).length>100)throw Error('CONTENT_LIMIT_REACHED');
    for(const record of payload.collections){const found=collections.get(record.id);if(found&&contentHash(found)!==contentHash(record))throw Error('ISSUER_RECOVERY_CONFLICT');}
    for(const entry of payload.operations){const found=operations.get(entry.id);if(found&&contentHash(found)!==contentHash(entry.value))throw Error('ISSUER_RECOVERY_CONFLICT');}
    return {previous:undefined,fingerprint:contentHash({sources:ports.sources.stateFingerprint(),packs:currentPacks.map(item=>[item.key,item.digest]),
      issuer:existing,collections:payload.collections.map(record=>collections.get(record.id)),operations:payload.operations.map(entry=>operations.get(entry.id))})};
  }
  function asFile(row:RecoveryFile,reused:boolean):IssuerFile{
    return {filename:`独砺签发恢复包-${row.envelope.issuerFingerprint.slice(0,12)}-${row.mode}-${row.bundleId.slice(0,8)}.json`,
      contents:JSON.stringify(row.envelope,null,2),recordId:row.id,reused};
  }
  function exportPreview(raw:unknown):IssuerRecoveryExportPreview{
    requireOpen();const input=exportInput.parse(raw),parts=sourceParts(input.issuerId);
    const notice=withdrawalStatementSchema.parse(verifySourcePacket(parts.withdrawal.statement,parts.issuer.card).value);
    return {...input,fingerprint:sourceFingerprint(parts),name:parts.issuer.card.name,sourceFingerprint:parts.issuer.card.fingerprint,
      versions:parts.packs.length,collections:parts.collections.length,operations:parts.operations.length,withdrawalSequence:notice.sequence,
      notices:input.mode==='handover'?['交接包提交后，本机档案停止新签发。下载中断可用原操作重取同一恢复包。']:['这是当前时点的加密备份，原档案继续工作。恢复后继续签发前，须确认旧档案已停止使用。']};
  }
  async function exportFile(raw:unknown):Promise<IssuerFile>{
    requireOpen();const request=z.strictObject({input:exportInput,fingerprint:hash,password:issuerRecoveryPasswordSchema,operationId:uuid,acknowledge:z.literal(true)}).parse(raw);
    const requestHash=createHmac('sha256',vaultKey).update('DULI_ISSUER_RECOVERY_EXPORT_V1\0').update(JSON.stringify(request)).digest('hex');
    const original=store.transaction(()=>{ports.authorize();const previous=exports.get(request.operationId);if(previous&&previous.requestHash!==requestHash)throw Error('IDEMPOTENCY_CONFLICT');return previous;});
    if(original)return asFile(original,true);
    const parts=store.transaction(()=>{ports.authorize();const current=sourceParts(request.input.issuerId);if(sourceFingerprint(current)!==request.fingerprint)throw Error('ISSUER_RECOVERY_CHANGED');return current;});
    const bundleId=randomUUID(),createdAt=new Date().toISOString();
    const privateBytes=Buffer.from(ports.issuers.recoveryKey(parts.issuer.id).export({format:'der',type:'pkcs8'}));
    let payload:Payload;
    try{payload=payloadSchema.parse({format:'DULI_ISSUER_ARCHIVE',formatVersion:1,bundleId,createdAt,mode:request.input.mode,
      issuer:{id:parts.issuer.id,card:parts.issuer.card,createdAt:parts.issuer.createdAt,rightsStatement:parts.issuer.rightsStatement,issued:parts.issuer.issued},
      privateKeyPkcs8:privateBytes.toString('base64'),sourceActive:parts.sourceActive,packs:parts.packs,collections:parts.collections,operations:parts.operations,withdrawal:parts.withdrawal});}
    finally{privateBytes.fill(0);}
    const envelope=await encryptIssuerRecovery(payload,request.password,{bundleId,createdAt,mode:request.input.mode,issuerFingerprint:parts.issuer.card.fingerprint});
    checkedPayload(payload,envelope);
    requireOpen();
    return store.transaction(()=>{
      requireOpen();ports.authorize();const previous=exports.get(request.operationId);
      if(previous){if(previous.requestHash!==requestHash)throw Error('IDEMPOTENCY_CONFLICT');return asFile(previous,true);}
      const current=sourceParts(request.input.issuerId);if(sourceFingerprint(current)!==request.fingerprint)throw Error('ISSUER_RECOVERY_CHANGED');
      const row:RecoveryFile={id:request.operationId,issuerId:parts.issuer.id,mode:request.input.mode,bundleId,createdAt,requestHash,envelope};
      exports.put(row.id,row);
      if(request.input.mode==='handover')issuers.put(current.issuer.id,{...current.issuer,encryptedPrivateKey:'',issuanceState:'transferred',handover:{bundleId,createdAt,digest:contentHash(envelope)}});
      return asFile(row,false);
    });
  }
  async function restorePreview(raw:unknown):Promise<IssuerRecoveryRestorePreview>{
    requireOpen();ports.authorize();const request=z.strictObject({file:issuerRecoveryEnvelopeSchema,password:issuerRecoveryPasswordSchema}).parse(raw);
    const payload=checkedPayload(await decryptIssuerRecovery(request.file,request.password),request.file);requireOpen();ports.authorize();
    const digest=contentHash(request.file),target=targetState(payload,digest),tokenId=randomUUID(),expiresAt=new Date(Date.now()+5*60000).toISOString();
    for(const [id,value] of previews)if(value.deadline<=performance.now()||Date.parse(value.expiresAt)<=Date.now())previews.delete(id);
    if(previews.size>=3)previews.delete(previews.keys().next().value!);
    const fingerprint=contentHash({digest,target:target.fingerprint});
    previews.set(tokenId,{payload,digest,fingerprint,expiresAt,deadline:performance.now()+5*60000});
    const notice=withdrawalStatementSchema.parse(verifySourcePacket(payload.withdrawal.statement,payload.issuer.card).value);
    return {tokenId,fingerprint,bundleId:payload.bundleId,createdAt:payload.createdAt,mode:payload.mode,issuerId:payload.issuer.id,
      name:payload.issuer.card.name,sourceFingerprint:payload.issuer.card.fingerprint,versions:payload.packs.length,collections:payload.collections.length,
      operations:payload.operations.length,withdrawalSequence:notice.sequence,expiresAt,alreadyRestored:!!target.previous,
      notices:['将重新封装此身份的私钥，保留原公钥、版本、撤回通知和操作编号。','已有笔记、学习进度和其他身份保留。',payload.mode==='handover'?'来源为正常交接包。':'来源为时点备份，请确认旧档案已停止签发；此包不证明全球最新状态。']};
  }
  function restore(raw:unknown):IssuerRecoveryResult{
    requireOpen();const request=z.strictObject({tokenId:uuid,fingerprint:hash,operationId:uuid,acknowledge:z.literal(true),oldProfileStopped:z.literal(true)}).parse(raw);
    const preview=previews.get(request.tokenId);
    if(!preview||preview.deadline<=performance.now()||Date.parse(preview.expiresAt)<=Date.now())throw Error('ISSUER_RECOVERY_EXPIRED');
    if(request.fingerprint!==preview.fingerprint)throw Error('ISSUER_RECOVERY_CHANGED');
    return store.transaction(()=>{
      ports.authorize();requireOpen();const payload=preview.payload,target=targetState(payload,preview.digest);
      const operation=restoreOperations.get(request.operationId);
      if(operation&&(operation.bundleId!==payload.bundleId||operation.digest!==preview.digest))throw Error('IDEMPOTENCY_CONFLICT');
      if(target.previous){restoreOperations.put(request.operationId,{bundleId:payload.bundleId,digest:preview.digest});
        return {bundleId:target.previous.bundleId,issuerId:target.previous.issuerId,mode:target.previous.mode,restoredAt:target.previous.restoredAt,reused:true};}
      if(request.fingerprint!==preview.fingerprint||preview.fingerprint!==contentHash({digest:preview.digest,target:target.fingerprint}))throw Error('ISSUER_RECOVERY_CHANGED');
      const source=ports.sources.snapshot().sources.find(item=>item.card.fingerprint===payload.issuer.card.fingerprint);
      if(!source){const card=ports.sources.previewCard(payload.issuer.card,ports.learning.snapshot().packs);
        const registered=ports.sources.register({card:payload.issuer.card,fingerprint:card.fingerprint,expectedFingerprint:payload.issuer.card.fingerprint,acknowledge:true},()=>ports.learning.snapshot().packs);
        if(!payload.sourceActive)ports.sources.setActive(registered.card.fingerprint,{active:false,revision:registered.revision,acknowledge:true});}
      ports.learning.restoreIssuerHistory(payload.packs);
      ports.sources.restoreFacts([...payload.collections.map(record=>record.statement),payload.withdrawal.statement],payload.packs.map(pack=>({key:packKey(pack),digest:contentHash(pack)})));
      const encryptedPrivateKey=seal(payload.privateKeyPkcs8,vaultKey,`DULI_ISSUER_V1/${payload.issuer.id}`);
      issuers.put(payload.issuer.id,{...payload.issuer,encryptedPrivateKey,issuanceState:'active'});
      for(const record of payload.collections)collections.put(record.id,record);
      for(const entry of payload.operations)operations.put(entry.id,entry.value);
      const receipt:RestoreReceipt={bundleId:payload.bundleId,issuerId:payload.issuer.id,mode:payload.mode,restoredAt:new Date().toISOString(),digest:preview.digest};
      restored.put(payload.bundleId,receipt);restoreOperations.put(request.operationId,{bundleId:payload.bundleId,digest:preview.digest});
      return {bundleId:receipt.bundleId,issuerId:receipt.issuerId,mode:receipt.mode,restoredAt:receipt.restoredAt,reused:false};
    });
  }
  return {exportPreview,exportFile,restorePreview,restore,
    files(){return exports.all().map(row=>({id:row.id,issuerId:row.issuerId,bundleId:row.bundleId,mode:row.mode,createdAt:row.createdAt}));},
    download(id:string){requireOpen();uuid.parse(id);ports.authorize();const row=exports.get(id);if(!row)throw Error('ISSUER_NOT_FOUND');return asFile(row,true);},
    close(){closed=true;previews.clear();}};
}
