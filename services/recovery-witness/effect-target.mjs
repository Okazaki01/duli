import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { canonical,checked,digest,privateKey,publicKey,signed,safeCode,WitnessClient,WitnessError } from '../../packages/recovery-witness/protocol.mjs';
import { beforeAcceptance } from '../../packages/recovery-witness/before-acceptance.mjs';

/** Synthetic receiver. The anchored ACCEPT is the effect; this service projects its permanent receipt once.
 * It never forwards to a non-idempotent provider, never calls a paid API, and rejects the old raw /effects protocol.
 */
export async function startEffectTarget(config){
  const db=new DatabaseSync(config.database);
  db.exec(`PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS arrivals(id INTEGER PRIMARY KEY,at_ms INTEGER NOT NULL,principal TEXT NOT NULL,command_id TEXT NOT NULL,outcome TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS effects(operation_id TEXT PRIMARY KEY,receipt TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,at_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS nonces(principal TEXT NOT NULL,nonce TEXT NOT NULL,PRIMARY KEY(principal,nonce));`);
  const key=privateKey(config.privateKeyPath),witness=new WitnessClient(config.witness);
  const peers=new Map(config.identities.map(p=>[p.id,{...p,key:publicKey(p.publicKey)}]));
  const tls=config.pfxPath?{pfx:readFileSync(config.pfxPath),passphrase:readFileSync(config.pfxPassphrasePath,'utf8')}:{key:readFileSync(config.tlsKeyPath),cert:readFileSync(config.tlsCertPath)};
  const active=new Set();let closing=false,closePromise;
  const handler=async(q,r)=>{
    let req,p;
    const respond=(ok,body)=>{
      const text=canonical(signed({v:1,audience:p?.id??'',requestNonce:req?.nonce??'',commandId:req?.commandId??'',requestDigest:req?digest(req):'',ok,...(ok?{body}:{code:body})},key));
      if(r.destroyed||r.writableEnded)return;
      r.writeHead(ok?200:409,{'content-type':'application/json','cache-control':'no-store'});
      r.end(text);
    };
    try{
      if(q.method!=='POST'||q.url!=='/')throw new WitnessError('SIGNED_TARGET_PROTOCOL_REQUIRED');
      let bytes=0;const chunks=[];for await(const part of q){bytes+=part.length;if(bytes>65536)throw new WitnessError('TARGET_REQUEST_LIMIT');chunks.push(part);}
      const env=JSON.parse(Buffer.concat(chunks).toString('utf8'));p=peers.get(env?.value?.principal);
      if(!p&&typeof env?.value?.principal==='string'){
        const identity=await witness.call('identity.public',{id:env.value.principal});p={...identity,key:publicKey(identity.publicKey),discovered:true};
      }
      if(!p)throw new WitnessError('UNKNOWN_SIGNING_IDENTITY');req=checked(env,p.key);
      if(req.v!==1||req.audience!==config.audience||typeof req.nonce!=='string'||req.nonce.length>80||!Number.isSafeInteger(req.issuedMs)||Math.abs(Date.now()-req.issuedMs)>60000)throw new WitnessError('REQUEST_BINDING_OR_FRESHNESS');
      try{db.prepare('INSERT INTO nonces VALUES(?,?)').run(p.id,req.nonce);}catch{throw new WitnessError('REQUEST_REPLAY');}
      if(req.action==='effect.stats'){
        if(!p.roles.includes('control'))throw new WitnessError('CONTROL_IDENTITY_REQUIRED');
        respond(true,{requests:Number(db.prepare('SELECT count(*) n FROM arrivals').get().n),effects:Number(db.prepare('SELECT count(*) n FROM effects').get().n),arrivals:db.prepare('SELECT * FROM arrivals ORDER BY id').all().map(row=>({...row})),receipts:db.prepare('SELECT operation_id,receipt,payload_hash FROM effects').all().map(row=>({...row}))});return;
      }
      if(!p.roles.includes('coordinator')||(!p.discovered&&(req.body.authority!==p.authority||req.body.owner!==p.owner||req.body.device!==p.device)))throw new WitnessError('TARGET_SCOPE_DENIED');
      db.prepare('INSERT INTO arrivals(at_ms,principal,command_id,outcome) VALUES(?,?,?,?)').run(Date.now(),p.id,req.commandId,'RECEIVED');
      let op;
      if(req.action==='effect.accept')op=await beforeAcceptance(witness,'operation.accept',{...req.body,callerPrincipal:p.id},req.commandId);
      else if(req.action==='effect.lookup')op=await witness.call('operation.lookup',{...req.body,callerPrincipal:p.id},req.commandId);
      else throw new WitnessError('TARGET_ACTION_DENIED');
      if(op.state!=='CONFIRMED_SUCCESS')throw new WitnessError('TARGET_RESULT_UNKNOWN');
      db.prepare('INSERT INTO effects VALUES(?,?,?,?) ON CONFLICT(operation_id) DO NOTHING').run(op.operationId,op.receipt,op.requestHash,op.acceptedMs);
      db.prepare('UPDATE arrivals SET outcome=? WHERE command_id=? AND principal=?').run('CONFIRMED_SUCCESS',req.commandId,p.id);
      respond(true,{operationId:op.operationId,key:op.effectKey,state:op.state,receipt:op.receipt});
    }catch(e){if(req&&p)db.prepare('UPDATE arrivals SET outcome=? WHERE command_id=? AND principal=?').run(safeCode(e),req.commandId,p.id);respond(false,safeCode(e));}
  };
  const tracked=(q,r)=>{
    if(closing){q.resume();r.writeHead(503);r.end();return;}
    const job=handler(q,r);active.add(job);void job.catch(()=>r.destroy()).finally(()=>active.delete(job));
  };
  const options={...tls,minVersion:'TLSv1.3',maxEarlyData:0};
  const server=createServer(options,tracked);
  server.maxConnections=32;
  server.requestTimeout=10000;
  await new Promise((yes,no)=>{server.once('error',no);server.listen(config.port,config.bind??'127.0.0.1',yes);});
  const servers=[server];
  if(config.managementBind&&config.managementBind!==(config.bind??'127.0.0.1')){const extra=createServer(options,tracked);extra.maxConnections=32;await new Promise((yes,no)=>{extra.once('error',no);extra.listen(server.address().port,config.managementBind,yes);});servers.push(extra);}
  return {server,db,address:server.address(),close:()=>closePromise??=(async()=>{closing=true;await Promise.all(servers.map(s=>new Promise(yes=>{s.close(yes);s.closeIdleConnections();})));await Promise.allSettled([...active]);db.close();})()};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){const c=JSON.parse(readFileSync(process.argv[2],'utf8'));const s=await startEffectTarget(c);console.log(JSON.stringify({ready:true,port:s.address.port,synthetic:true}));for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>void s.close().then(()=>process.exit(0)));}
