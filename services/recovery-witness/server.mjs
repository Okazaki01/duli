import { createServer } from 'node:https';
import { readFileSync, existsSync,chmodSync,writeFileSync } from 'node:fs';
import { dirname,join } from 'node:path';
import { createHash,createPublicKey,randomUUID } from 'node:crypto';
import { DatabaseSync,backup } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { canonical, checked, digest, privateKey, publicKey, safeCode, signed, WitnessClient, WitnessError } from '../../packages/recovery-witness/protocol.mjs';
import { ASSET_ACCEPTANCE_POLICY, requiresAssetAcceptance, verifyAssetAcceptance } from '../../packages/recovery-witness/asset-acceptance.mjs';
import { emptyState, evolve } from './model.mjs';
import { ZERO,storedBatch,verifyBatch,verifyChain,fullHistory } from './ledger.mjs';

const fail = code => { throw new WitnessError(code); };
export async function startWitnessService(config, initialize = false, extension) {
  if (!['anchor','witness'].includes(config.kind) || !config.realmId || !config.audience) fail('SERVICE_CONFIG_INVALID');
  if (!existsSync(config.database) && !initialize) fail('EXISTING_SECURITY_DATABASE_REQUIRED');
  if (existsSync(config.database) && initialize) fail('SECURITY_DATABASE_ALREADY_EXISTS');
  if (initialize && !config.newRealmInitialization) fail('INDEPENDENT_NEW_REALM_PERMIT_REQUIRED');
  if(initialize){
    const upstream=config.kind==='witness'?config.anchor:config.floor;
    if(upstream){const h=await new WitnessClient(upstream).call('anchor.head',{realm:config.realmId});if(h.seq!==0||h.hash!==ZERO)fail('TRUSTED_HISTORY_REQUIRES_REBUILD');}
    if(config.initializationMarkerPath){
      if(existsSync(config.initializationMarkerPath))fail('ROOT_REALM_REINITIALIZATION_FORBIDDEN');
      writeFileSync(config.initializationMarkerPath,canonical({realm:config.realmId,createdMs:Date.now()}),{flag:'wx',mode:0o600});
    }
  }
  const db = new DatabaseSync(config.database);
  db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  if (initialize) {
    db.prepare('INSERT INTO service_meta VALUES(?,?)').run('realm',config.realmId);
    db.prepare('INSERT INTO service_meta VALUES(?,?)').run('initialization','TEST_NEW_REALM_NOT_PRODUCTION');
  }
  if (db.prepare("SELECT v FROM service_meta WHERE k='realm'").get()?.v!==config.realmId) fail('SECURITY_REALM_MISMATCH');
  const signer=privateKey(config.privateKeyPath);
  const isRoot=config.kind==='anchor'&&!config.floor;
  const signingPublic=createPublicKey(signer);
  const signingPem=signingPublic.export({type:'spki',format:'pem'});
  let rootTrust=config.rootTrust??(isRoot?{rootId:config.audience,publicKey:signingPem}:null),rootKey,rootKeyHash;
  if(rootTrust){
    try{
      if(typeof rootTrust.rootId!=='string'||!rootTrust.rootId||typeof rootTrust.publicKey!=='string')throw Error();
      rootKey=publicKey(rootTrust.publicKey);
      if(rootKey.asymmetricKeyType!=='ed25519')throw Error();
      const der=rootKey.export({type:'spki',format:'der'});
      rootKeyHash=createHash('sha256').update(der).digest('hex');
      if(isRoot&&!der.equals(signingPublic.export({type:'spki',format:'der'})))fail('ROOT_TRUST_MISMATCH');
      rootTrust=Object.freeze({rootId:rootTrust.rootId,publicKey:rootKey.export({type:'spki',format:'pem'})});
    }catch(e){db.close();if(e instanceof WitnessError)throw e;fail('ROOT_TRUST_INVALID');}
  }
  const peers=new Map(config.identities.map(i=>[i.id,{...i,key:publicKey(i.publicKey)}]));
  const anchor=config.kind==='witness'?new WitnessClient(config.anchor):null;
  const floor=config.kind==='anchor'&&config.floor?new WitnessClient(config.floor):null;
  const allBatches=()=>db.prepare('SELECT * FROM batches ORDER BY seq').all().map(row=>storedBatch(row,config.realmId));
  const hasPolicy=batch=>batch.payload.acceptancePolicy!==undefined;
  const validPolicy=batch=>canonical(batch.payload.acceptancePolicy??null)===canonical(ASSET_ACCEPTANCE_POLICY);
  const localPolicy=()=>{
    if(!rootTrust)fail('ROOT_TRUST_REQUIRED');
    const guard=extension?.anchorPolicy;
    if(guard?.name!==ASSET_ACCEPTANCE_POLICY.name||guard?.version!==ASSET_ACCEPTANCE_POLICY.version||typeof guard.validate!=='function')fail('ASSET_ACCEPTANCE_GUARD_REQUIRED');
    return {...ASSET_ACCEPTANCE_POLICY,rootId:rootTrust.rootId,publicKeyHash:rootKeyHash};
  };
  const requirePolicy=batch=>{
    if(!validPolicy(batch))fail('ASSET_ACCEPTANCE_POLICY_REQUIRED');
    localPolicy();
  };
  const verifyReceipt=(row,batch)=>{
    if(!row||row.batch_hash!==batch.hash||!rootTrust)fail('ASSET_ACCEPTANCE_INVALID');
    let envelope;try{envelope=JSON.parse(row.envelopeJSON);}catch{fail('ASSET_ACCEPTANCE_INVALID');}
    const value=verifyAssetAcceptance(envelope,batch,rootTrust);
    if(!Number.isSafeInteger(Number(row.accepted_ms))||Number(row.accepted_ms)!==value.acceptedAtMs)fail('ASSET_ACCEPTANCE_INVALID');
    return envelope;
  };
  const storedReceipt=batch=>verifyReceipt(db.prepare('SELECT * FROM anchor_acceptances WHERE seq=?').get(batch.seq),batch);
  const verifyReceipts=batches=>{
    const rows=db.prepare('SELECT * FROM anchor_acceptances ORDER BY seq').all(),bySeq=new Map(rows.map(row=>[Number(row.seq),row]));
    let count=0,watermark=-1;
    for(const batch of batches){
      const row=bySeq.get(batch.seq);
      if(hasPolicy(batch)){
        if(!validPolicy(batch))fail('ASSET_ACCEPTANCE_POLICY_REQUIRED');
        const receipt=verifyReceipt(row,batch);count++;
        if(receipt.value.acceptedAtMs<watermark)fail('ASSET_ACCEPTANCE_TIME_ROLLBACK');
        watermark=receipt.value.acceptedAtMs;
      }else if(row)fail('ASSET_ACCEPTANCE_INVALID');
    }
    if(count!==rows.length)fail('ASSET_ACCEPTANCE_INVALID');
    return watermark;
  };
  const saveReceipt=(batch,envelope)=>{
    const value=verifyAssetAcceptance(envelope,batch,rootTrust);
    db.prepare('INSERT INTO anchor_acceptances(seq,batch_hash,envelopeJSON,accepted_ms) VALUES(?,?,?,?)').run(batch.seq,batch.hash,canonical(envelope),value.acceptedAtMs);
  };
  const dataVersion=()=>Number(db.prepare('PRAGMA data_version').get().data_version);
  let verified;
  const integrity=(force=false)=>{
    if(!force&&verified?.dataVersion===dataVersion())return verified;
    verified=undefined;
    for(let attempt=0;attempt<3;attempt++){
      const before=dataVersion();let batches;
      db.exec('BEGIN');
      try{batches=allBatches();verifyChain(batches,config.realmId);verifyReceipts(batches);db.exec('COMMIT');}
      catch(e){db.exec('ROLLBACK');throw e;}
      if(before!==dataVersion())continue;
      const h=batches.length?{seq:batches.at(-1).seq,hash:batches.at(-1).hash}:{seq:0,hash:ZERO};
      verified={dataVersion:before,head:h,state:batches.length?batches.at(-1).payload.state:emptyState()};return verified;
    }
    fail('LEDGER_CHANGED_DURING_VERIFICATION');
  };
  try{integrity(true);}catch(e){db.close();throw e;}
  const head=()=>({...integrity().head});
  const lastState=()=>integrity().state;
  const committed=(batch)=>{
    // A local COMMIT cannot claim a newly observed external data_version as verified.
    if(!verified||verified.dataVersion!==dataVersion()||verified.head.seq+1!==batch.seq||verified.head.hash!==batch.previousHash){integrity(true);return;}
    verified={...verified,head:{seq:batch.seq,hash:batch.hash},state:batch.payload.state};
  };
  const resolvePeer=(id)=>{
    if(peers.has(id))return peers.get(id);
    const registered=lastState().identities?.[id];
    return registered?.enabled?{...registered,key:publicKey(registered.publicKey)}:undefined;
  };
  const verifyAppend=(batch)=>{
    verifyBatch(batch,config.realmId);
    // Read the transaction's own head, including unpublished rows during a controlled rebuild.
    const row=db.prepare('SELECT seq,row_hash FROM batches ORDER BY seq DESC LIMIT 1').get();
    const h=row?{seq:Number(row.seq),hash:row.row_hash}:{seq:0,hash:ZERO};
    if(batch.seq!==h.seq+1 || batch.previousHash!==h.hash || batch.hash!==digest(batch.payload))fail('LEDGER_ORDER_OR_HASH');
  };
  const append=(batch)=>{
    verifyAppend(batch);
    db.prepare('INSERT INTO batches VALUES(?,?,?,?,?,?)').run(batch.seq,batch.previousHash,batch.hash,batch.commandKey,batch.requestHash,canonical(batch.payload));
  };
  const requireUpstreamPolicy=async client=>{
    const local=localPolicy();
    const remote=await client.call('anchor.policy',{realm:config.realmId});
    if(canonical(remote)!==canonical(local))fail('ASSET_ACCEPTANCE_POLICY_MISMATCH');
  };
  const syncFloor=async()=>{
    if(!floor)return;
    const trusted=await floor.call('anchor.head',{realm:config.realmId});
    integrity();
    if(canonical(trusted)!==canonical(head()))fail('ANCHOR_BEHIND_TRUSTED_FLOOR');
  };
  const replaceFromTrusted=async(client)=>{
    const history=await fullHistory(client,config.realmId);
    const latest=verifyChain(history,config.realmId),local=db.prepare('SELECT seq FROM batches ORDER BY seq DESC LIMIT 1').get();
    if(local&&Number(local.seq)>latest.seq)fail('TRUSTED_HISTORY_BEHIND_LOCAL_RECORDS');
    // Historic batches without the policy marker predate signed acceptance and remain facts.
    const receipts=new Map();let watermark=-1;
    const protectedBatches=history.filter(hasPolicy);
    for(let offset=0;offset<protectedBatches.length;offset+=100){
      const page=protectedBatches.slice(offset,offset+100);
      const envelopes=await client.call('anchor.acceptances',{realm:config.realmId,
        requests:page.map(batch=>({seq:batch.seq,hash:batch.hash}))});
      if(!Array.isArray(envelopes)||envelopes.length!==page.length)fail('ASSET_ACCEPTANCE_INVALID');
      for(let index=0;index<page.length;index++){
        const batch=page[index],envelope=envelopes[index];
        if(!validPolicy(batch)||!rootTrust)fail('ASSET_ACCEPTANCE_INVALID');
        const value=verifyAssetAcceptance(envelope,batch,rootTrust);
        if(value.acceptedAtMs<watermark)fail('ASSET_ACCEPTANCE_TIME_ROLLBACK');
        watermark=value.acceptedAtMs;receipts.set(batch.seq,envelope);
      }
    }
    const archive=join(config.recoveryArchiveDirectory??dirname(config.database),'before-recovery-'+randomUUID()+'.sqlite');
    await backup(db,archive);chmodSync(archive,0o600);
    db.exec('BEGIN IMMEDIATE');
    verified=undefined;
    try{
      db.exec('DELETE FROM anchor_acceptances');db.exec('DELETE FROM batches');
      for(const batch of history){append(batch);if(receipts.has(batch.seq))saveReceipt(batch,receipts.get(batch.seq));}
      db.exec('COMMIT');
    }
    catch(e){db.exec('ROLLBACK');throw e;}
    integrity(true);
    return {head:latest,archive};
  };
  const syncHead=async()=>{
    const remote=await anchor.call('anchor.head',{realm:config.realmId});
    integrity();
    if(canonical(remote)!==canonical(head()))fail('WITNESS_BEHIND_TRUSTED_ANCHOR');
    return remote;
  };
  let tail=Promise.resolve();
  let bootFenced=config.kind!=='witness';
  const handle=async(req,p)=>{
    if(!['recover-witness','anchor.recover'].includes(req.action))integrity();
    const b=req.body;
    const extended=config.kind==='witness'&&extension?.handles(req.action);
    if(extended)extension.validate(req.action,b,p);
    if(config.kind==='anchor') {
      if(b.realm!==config.realmId)fail('SECURITY_REALM_MISMATCH');
      if(req.action==='anchor.recover'){
        if(!p.roles.includes('anchor-control'))fail('ANCHOR_CONTROL_REQUIRED');
        if(!floor)fail('ROOT_FLOOR_RECOVERY_REQUIRES_INDEPENDENT_PROOF');
        const recovered=await replaceFromTrusted(floor);await syncFloor();return {recovered:true,head:recovered.head};
      }
      if(!p.roles.includes('anchor-writer')&&!(p.roles.includes('anchor-reader')&&['anchor.head','anchor.history','anchor.policy','anchor.acceptance','anchor.acceptances'].includes(req.action)))fail('ANCHOR_WRITER_REQUIRED');
      await syncFloor();
      if(req.action==='anchor.head')return head();
      if(req.action==='anchor.policy'){
        const policy=localPolicy();if(floor)await requireUpstreamPolicy(floor);return policy;
      }
      const receiptFor=request=>{
        if(!request||!Number.isSafeInteger(request.seq)||request.seq<1||typeof request.hash!=='string'||
          !/^[a-f0-9]{64}$/.test(request.hash))fail('ASSET_ACCEPTANCE_NOT_FOUND');
        const row=db.prepare('SELECT * FROM batches WHERE seq=?').get(request.seq);
        if(!row||row.row_hash!==request.hash)fail('ASSET_ACCEPTANCE_NOT_FOUND');
        const batch=storedBatch(row,config.realmId);
        if(!hasPolicy(batch))fail('ASSET_ACCEPTANCE_NOT_FOUND');
        return storedReceipt(batch);
      };
      if(req.action==='anchor.acceptance')return receiptFor(b);
      if(req.action==='anchor.acceptances'){
        if(!Array.isArray(b.requests)||b.requests.length<1||b.requests.length>100)fail('ASSET_ACCEPTANCE_PAGE_ARGUMENT');
        return b.requests.map(receiptFor);
      }
      if(req.action==='anchor.history'){
        if(b.afterSeq===undefined)return allBatches();
        if(!Number.isSafeInteger(b.afterSeq)||b.afterSeq<0||!Number.isSafeInteger(b.limit??32)||(b.limit??32)<1||(b.limit??32)>100)fail('HISTORY_PAGE_ARGUMENT');
        const h=head(),rows=db.prepare('SELECT * FROM batches WHERE seq>? ORDER BY seq LIMIT ?').all(b.afterSeq,b.limit??32),batches=[];
        for(const row of rows){const batch=storedBatch(row,config.realmId);if(batches.length&&Buffer.byteLength(canonical([...batches,batch]))>3*1024*1024)break;batches.push(batch);}
        const end=batches.length?batches.at(-1).seq:b.afterSeq;
        if(!batches.length&&b.afterSeq<h.seq)fail('LEDGER_INTEGRITY');
        return {batches,head:h,nextAfter:end<h.seq?end:null};
      }
      if(req.action!=='anchor.commit')fail('UNKNOWN_ANCHOR_ACTION');
      verifyBatch(b.batch,config.realmId);
      const replay=old=>{
        const batch=storedBatch(old,config.realmId);
        if(old.request_hash!==b.batch.requestHash || old.row_hash!==b.batch.hash)fail('ANCHOR_COMMAND_CONFLICT');
        return hasPolicy(batch)?{seq:batch.seq,hash:batch.hash,acceptance:storedReceipt(batch)}:{seq:batch.seq,hash:batch.hash};
      };
      if(!floor){
        let result,appended=false;
        db.exec('BEGIN IMMEDIATE');
        try{
          // Re-read and verify the entire chain in this write transaction before deciding.
          const batches=allBatches();verifyChain(batches,config.realmId);const watermark=verifyReceipts(batches);
          const old=db.prepare('SELECT * FROM batches WHERE command_key=?').get(b.batch.commandKey);
          if(old)result=replay(old);
          else{
            verifyAppend(b.batch);
            const beforeState=batches.length?batches.at(-1).payload.state:emptyState();
            const protect=requiresAssetAcceptance(beforeState,b.batch)||hasPolicy(b.batch);
            let acceptance;
            if(protect){
              requirePolicy(b.batch);
              const clock=extension.anchorPolicy.clock;
              if(clock!==undefined&&typeof clock!=='function')fail('ASSET_ACCEPTANCE_CLOCK_INVALID');
              const acceptedAtMs=clock?clock():Date.now();
              if(!Number.isSafeInteger(acceptedAtMs)||acceptedAtMs<0)fail('ASSET_ACCEPTANCE_CLOCK_INVALID');
              if(acceptedAtMs<watermark)fail('ASSET_ACCEPTANCE_TIME_ROLLBACK');
              const validation=extension.anchorPolicy.validate({beforeState,batch:b.batch,acceptedAtMs});
              if(validation&&typeof validation.then==='function'){
                Promise.resolve(validation).catch(()=>{});fail('ASSET_ACCEPTANCE_GUARD_ASYNC');
              }
              acceptance=signed({version:1,realm:config.realmId,rootId:rootTrust.rootId,seq:b.batch.seq,hash:b.batch.hash,
                commandKey:b.batch.commandKey,requestHash:b.batch.requestHash,policy:ASSET_ACCEPTANCE_POLICY.name,acceptedAtMs},signer);
            }
            append(b.batch);if(acceptance)saveReceipt(b.batch,acceptance);appended=true;
            result=acceptance?{seq:b.batch.seq,hash:b.batch.hash,acceptance}:{seq:b.batch.seq,hash:b.batch.hash};
          }
          db.exec('COMMIT');
        }catch(e){db.exec('ROLLBACK');verified=undefined;throw e;}
        if(appended)committed(b.batch);
        return result;
      }
      const old=db.prepare('SELECT * FROM batches WHERE command_key=?').get(b.batch.commandKey);
      if(old)return replay(old);
      verifyAppend(b.batch);
      const protect=requiresAssetAcceptance(lastState(),b.batch)||hasPolicy(b.batch);
      if(protect){requirePolicy(b.batch);await requireUpstreamPolicy(floor);}
      const upstream=await floor.call('anchor.commit',b,req.commandId);
      if(upstream?.seq!==b.batch.seq||upstream?.hash!==b.batch.hash)fail('ANCHOR_COMMIT_BINDING');
      const acceptance=protect?upstream.acceptance:undefined;
      if(protect)verifyAssetAcceptance(acceptance,b.batch,rootTrust);
      integrity();
      db.exec('BEGIN IMMEDIATE');
      try{append(b.batch);if(protect)saveReceipt(b.batch,acceptance);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');verified=undefined;throw e;}
      committed(b.batch);
      return protect?{seq:b.batch.seq,hash:b.batch.hash,acceptance}:head();
    }
    if(req.action==='recover-witness') {
      if(!p.roles.includes('control'))fail('CONTROL_IDENTITY_REQUIRED');
      await replaceFromTrusted(anchor);
      await syncHead();
      req={...req,action:'service.recovered'};
    }
    await syncHead();
    if(!bootFenced&&!['recover-witness','service.lock','service.recovered'].includes(req.action)&&
      !(req.action==='inspect'&&p.roles.includes('control')))fail('SERVICE_BOOT_FENCE_REQUIRED');
    const caller=p.roles.includes('target')&&['operation.accept','operation.lookup'].includes(req.action)?resolvePeer(b.callerPrincipal):p;
    if(!caller)fail('CALLER_IDENTITY_REQUIRED');
    if(p.roles.includes('target')&&['operation.accept','operation.lookup'].includes(req.action)){
      const a=lastState().authorities[digest([b.authority,caller.owner])];
      if(!caller.roles.includes('coordinator')||caller.authority!==b.authority||caller.owner!==b.owner)fail('TARGET_CALLER_SCOPE');
      if(!a||a.closed||a.device!==caller.device||b.device!==a.device||b.recoveryEpoch!==a.recoveryEpoch)fail('RECOVERY_FENCED');
    }
    const commandKey=digest([config.realmId,p.id,req.action,req.commandId]);
    const requestHash=digest({action:req.action,body:b});
    const old=db.prepare('SELECT * FROM batches WHERE command_key=?').get(commandKey);
    if(old) {
      const historic=storedBatch(old,config.realmId);
      if(old.request_hash!==requestHash)fail('COMMAND_CONFLICT');
      if(extended){
        const result=extension.replay(lastState(),req.action,b,p);
        return hasPolicy(historic)?{...result,acceptance:storedReceipt(historic)}:result;
      }
      if(req.action==='metadata.verify')return evolve(lastState(),req.action,b,p).result;
      // A historic command receipt is not a new permission. Revalidate current authority/device.
      if(!caller.roles.includes('control'))evolve(lastState(),'inspect',{authority:b.authority,owner:b.owner},caller);
      const state=lastState(),a=state.authorities[digest([b.authority,caller.owner??b.owner])];
      if(a && !caller.roles.includes('control') && (a.closed||a.device!==b.device || a.recoveryEpoch!==b.recoveryEpoch || caller.device!==a.device))fail('RECOVERY_FENCED');
      if(req.action==='prepare'&&(!a?.pending||a.pending.id!==b.prepareId||a.pending.actor!==p.id||a.pending.beforeHash!==b.beforeHash||digest(a.snapshot)!==b.beforeHash))fail('STALE_PREPARE_RECEIPT');
      if(req.action==='finalize' && (a?.pending || a?.revision!==JSON.parse(old.payload).result.revision || digest(a?.snapshot??null)!==b.commit?.afterHash))fail('STALE_COMMIT_RECEIPT');
      return JSON.parse(old.payload).result;
    }
    const next=extended?extension.evolve(lastState(),req.action,b,p):evolve(lastState(),req.action,b,p);
    if(next.readOnly)return next.result;
    const h=head();
    const payload={version:1,realm:config.realmId,sequence:h.seq+1,previousHash:h.hash,
      principal:p.id,action:req.action,commandId:req.commandId,requestHash,atMs:Date.now(),state:next.state,result:next.result};
    if(extended&&req.action.startsWith('asset.')){
      payload.acceptancePolicy=ASSET_ACCEPTANCE_POLICY;
      payload.assetRequest=b;
      payload.assetActor={id:p.id,owner:p.owner,roles:p.roles};
    }
    const batch={seq:h.seq+1,previousHash:h.hash,hash:digest(payload),commandKey,requestHash,payload};
    const protect=requiresAssetAcceptance(lastState(),batch)||hasPolicy(batch);
    if(protect){requirePolicy(batch);await requireUpstreamPolicy(anchor);}
    // Anchor's transaction is the sole irreversible acceptance point. No success before it.
    const accepted=await anchor.call('anchor.commit',{realm:config.realmId,batch},req.commandId);
    if(accepted?.seq!==batch.seq||accepted?.hash!==batch.hash)fail('ANCHOR_COMMIT_BINDING');
    const acceptance=protect?accepted.acceptance:undefined;
    if(protect)verifyAssetAcceptance(acceptance,batch,rootTrust);
    integrity();
    db.exec('BEGIN IMMEDIATE');
    try{append(batch);if(protect)saveReceipt(batch,acceptance);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');verified=undefined;throw e;}
    committed(batch);
    if(['service.recovered','service.lock'].includes(req.action))bootFenced=true;
    return protect?{...next.result,acceptance}:next.result;
  };
  if(config.kind==='witness'){
    try{
      await syncHead();
      if(Object.keys(lastState().authorities).length||extension?.hasState(lastState())){
        await handle({v:1,principal:'witness-lifecycle',action:'service.lock',commandId:randomUUID(),body:{}},
          {id:'witness-lifecycle',roles:['service-lock']});
      }
      bootFenced=true;
    }catch{bootFenced=false;}
  }
  const tls=config.pfxPath?{pfx:readFileSync(config.pfxPath),passphrase:readFileSync(config.pfxPassphrasePath,'utf8')}:
    {key:readFileSync(config.tlsKeyPath),cert:readFileSync(config.tlsCertPath)};
  const active=new Set();let closing=false,closePromise;
  const handler=async(q,r)=>{
    let req,principal;
    try {
      if(q.method!=='POST' || q.url!=='/')fail('RPC_ONLY');
      const chunks=[];let count=0;
      for await(const part of q){count+=part.length;if(count>2*1024*1024)fail('WITNESS_REQUEST_TOO_LARGE');chunks.push(part);}
      let env;try{env=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{fail('WITNESS_REQUEST_INVALID');}
      principal=config.kind==='witness'?resolvePeer(env?.value?.principal):peers.get(env?.value?.principal);
      if(!principal)fail('UNKNOWN_SIGNING_IDENTITY');
      req=checked(env,principal.key);
      if(req.v!==1 || req.audience!==config.audience || typeof req.nonce!=='string' || req.nonce.length>80 ||
        typeof req.commandId!=='string' || req.commandId.length>80 || !Number.isSafeInteger(req.issuedMs) || Math.abs(Date.now()-req.issuedMs)>60000)fail('REQUEST_BINDING_OR_FRESHNESS');
      try{db.prepare('INSERT INTO nonces VALUES(?,?,?)').run(principal.id,req.nonce,req.issuedMs);}catch{fail('REQUEST_REPLAY');}
      const task=()=>handle(req,principal);
      const result=tail.then(task,task);tail=result.catch(()=>{});
      const body=await result;
      // Recheck the actual complete chain before signing success, including externally modified non-head rows.
      integrity();
      db.prepare('INSERT INTO security_audit(at_ms,principal,action,command_id,outcome,reason) VALUES(?,?,?,?,?,?)').run(Date.now(),principal.id,req.action,req.commandId,'ACCEPT','');
      const response=canonical(signed({v:1,audience:principal.id,requestNonce:req.nonce,commandId:req.commandId,requestDigest:digest(req),ok:true,body},signer));
      if(r.destroyed||r.writableEnded)return;
      r.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});r.end(response);
    } catch(e) {
      const code=safeCode(e);
      db.prepare('INSERT INTO security_audit(at_ms,principal,action,command_id,outcome,reason) VALUES(?,?,?,?,?,?)').run(Date.now(),principal?.id??'unknown',req?.action??'unverified',req?.commandId??'', 'DENY',code);
      const body={v:1,audience:principal?.id??'unknown',requestNonce:req?.nonce??'',commandId:req?.commandId??'',requestDigest:req?digest(req):'',ok:false,code};
      const response=canonical(signed(body,signer));
      if(r.destroyed||r.writableEnded)return;
      r.writeHead(409,{'content-type':'application/json','cache-control':'no-store'});r.end(response);
    }
  };
  const tracked=(q,r)=>{
    if(closing){q.resume();r.writeHead(503);r.end();return;}
    const job=handler(q,r);active.add(job);void job.catch(()=>r.destroy()).finally(()=>active.delete(job));
  };
  const options={...tls,minVersion:'TLSv1.3',maxEarlyData:0};
  const server=createServer(options,tracked);
  server.maxConnections=32;
  server.requestTimeout=10000;server.headersTimeout=10000;
  await new Promise((yes,no)=>{server.once('error',no);server.listen(config.port,config.bind??'127.0.0.1',yes);});
  const servers=[server];
  if(config.managementBind&&config.managementBind!==(config.bind??'127.0.0.1')){const extra=createServer(options,tracked);extra.maxConnections=32;await new Promise((yes,no)=>{extra.once('error',no);extra.listen(server.address().port,config.managementBind,yes);});servers.push(extra);}
  return {server,db,address:server.address(),close:()=>closePromise??=(async()=>{closing=true;await Promise.all(servers.map(s=>new Promise(yes=>{s.close(yes);s.closeIdleConnections();})));await Promise.allSettled([...active]);await tail.catch(()=>{});db.close();})()};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const config=JSON.parse(readFileSync(process.argv[2],'utf8'));
  const service=await startWitnessService(config,process.argv.includes('--initialize-new'));
  process.stdout.write(JSON.stringify({ready:true,kind:config.kind,port:service.address.port,productionReady:false})+'\n');
  for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>{void service.close().then(()=>process.exit(0));});
}
