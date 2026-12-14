import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';

// At-least-once delivery with fenced leases; receipt and final status commit together.
export async function claimEvent(pool:Pool, leaseSeconds=30) {
 const token=randomUUID();
 const r=await pool.query(`UPDATE infrastructure.outbox SET state='running',attempts=attempts+1,lease_token=$1,lease_until=now()+($2*interval '1 second') WHERE id=(SELECT id FROM infrastructure.outbox WHERE (state='pending' AND available_at<=now()) OR (state='running' AND lease_until<now()) ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id,lease_token,attempts`,[token,leaseSeconds]);
 return r.rows[0] as {id:string;lease_token:string;attempts:number}|undefined;
}
export async function completeEvent(pool:Pool,event:{id:string;lease_token:string;attempts:number}) {
 const c=await pool.connect();
 try {
  await c.query('BEGIN');
  const r=await c.query("SELECT id FROM infrastructure.outbox WHERE id=$1 AND lease_token=$2 AND state='running' AND lease_until>now() FOR UPDATE",[event.id,event.lease_token]);
  if(!r.rowCount) {await c.query('ROLLBACK');return false;}
  // P1 consumer only acknowledges a durable event; no fictional analytics are generated.
  await c.query("INSERT INTO infrastructure.consumer_receipts(consumer,event_id) VALUES('p1-durable-audit',$1) ON CONFLICT DO NOTHING",[event.id]);
  await c.query("UPDATE infrastructure.outbox SET state='done',completed_at=now(),lease_until=NULL WHERE id=$1 AND lease_token=$2",[event.id,event.lease_token]);
  await c.query('COMMIT');return true;
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
export function startWorker(pool:Pool) {
 let busy=false; let stopped=false;
 const timer=setInterval(async()=>{
  if(busy||stopped)return;busy=true;
  try {const event=await claimEvent(pool);if(event){if(event.attempts>5)await pool.query("UPDATE infrastructure.outbox SET state='dead',lease_until=NULL WHERE id=$1 AND lease_token=$2",[event.id,event.lease_token]);else await completeEvent(pool,event);}}
  catch { console.error(JSON.stringify({component:'worker',code:'WORKER_RETRY'})); }
  finally {busy=false;}
 },400);
 return async()=>{stopped=true;clearInterval(timer);while(busy)await new Promise(r=>setTimeout(r,25));};
}
