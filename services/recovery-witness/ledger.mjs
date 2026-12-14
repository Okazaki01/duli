import { canonical,digest,WitnessError } from '../../packages/recovery-witness/protocol.mjs';
export const ZERO='0'.repeat(64);
const fail=()=>{throw new WitnessError('LEDGER_INTEGRITY');};
export function storedBatch(row,realm){
  let payload;try{payload=JSON.parse(row.payload);}catch{fail();}
  const batch={seq:Number(row.seq),previousHash:row.previous_hash,hash:row.row_hash,
    commandKey:row.command_key,requestHash:row.request_hash,payload};
  verifyBatch(batch,realm);return batch;
}
export function verifyBatch(b,realm){
  if(!Number.isSafeInteger(b.seq)||b.seq<1||b.hash!==digest(b.payload)||b.payload.version!==1||
    b.payload.realm!==realm||b.payload.sequence!==b.seq||b.payload.previousHash!==b.previousHash||
    b.payload.requestHash!==b.requestHash||b.commandKey!==digest([realm,b.payload.principal,b.payload.action,b.payload.commandId]))fail();
}
export function verifyChain(batches,realm){
  let seq=0,hash=ZERO;
  for(const b of batches){verifyBatch(b,realm);if(b.seq!==seq+1||b.previousHash!==hash)fail();seq=b.seq;hash=b.hash;}
  return {seq,hash};
}
export async function fullHistory(client,realm){
  const all=[];let after=0,head;
  for(let page=0;page<100000;page++){
    const r=await client.call('anchor.history',{realm,afterSeq:after,limit:32});
    if(!r||!Array.isArray(r.batches)||!r.head)fail();
    if(head&&canonical(head)!==canonical(r.head))throw new WitnessError('HISTORY_CHANGED_DURING_RECOVERY');
    head=r.head;all.push(...r.batches);
    if(r.nextAfter===null){if(canonical(verifyChain(all,realm))!==canonical(head))fail();return all;}
    if(!Number.isSafeInteger(r.nextAfter)||r.nextAfter<=after||!r.batches.length||r.nextAfter!==r.batches.at(-1).seq)fail();
    after=r.nextAfter;
  }
  throw new WitnessError('RECOVERY_HISTORY_LIMIT');
}
