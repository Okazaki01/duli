// Two independently signed device identities against the real PostgreSQL PDP.
// Synthetic REGISTERED rows isolate activation from preview and task execution.
import assert from "node:assert/strict";
import { constants, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import pg from "pg";
import { startDatabase, freePort } from "../scripts/database-runtime.mjs";
import { ProtectedAuthority } from "../services/api/src/protected/authority.ts";
import { WitnessClient, startTestWitness } from "../packages/revocable/witness.ts";
import { sha, encode } from "../packages/revocable/crypto.ts";

const root = resolve("work/tasks/duli-p1311-r4c/tmp", "activation-" + randomUUID());
await mkdir(root, { recursive:true });
const runtime = await startDatabase({directory:join(root,"db")});
const token = randomBytes(32).toString("hex");
const witness = startTestWitness(join(root,"witness.sqlite"),token);
let pool;
try {
  const port = await freePort();
  await new Promise(done => witness.server.listen(port,"127.0.0.1",done));
  const admin = runtime.admin;
  const role = "r4_" + randomBytes(6).toString("hex"), password=randomBytes(24).toString("hex");
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' IN ROLE cpa_protected`);
  const url=new URL(runtime.env.SCHEDULER_DATABASE_URL);
  url.username=role;
  url.password=password;
  pool=new pg.Pool({connectionString:url.toString()});
  const realm=(await admin.query("SELECT id FROM hub.instance")).rows[0].id;
  const authority=new ProtectedAuthority(pool,new WitnessClient("http://127.0.0.1:"+port,token,true),realm);
  const p={id:randomUUID(),sessionId:randomUUID(),permissionRevision:1};
  const device=randomUUID(), source=randomUUID();
  const keys=generateKeyPairSync("rsa",{modulusLength:3072});
  await admin.query("INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,'synthetic','unused')",[p.id,p.id+"@r4.invalid"]);
  await admin.query("INSERT INTO identity.sessions(id,owner_id,token_hash,csrf_token,device_label,expires_at) VALUES($1,$2,$3,$4,'test',now()+ interval '1 hour')",[p.sessionId,p.id,sha(randomUUID()),sha(randomUUID())]);
  await admin.query("INSERT INTO hub.protected_devices(id,owner_id,session_id,session_revision,public_key) VALUES($1,$2,$3,1,$4)",[device,p.id,p.sessionId,keys.publicKey.export({type:"spki",format:"pem"})]);
  await admin.query("INSERT INTO hub.protected_sources(id,owner_id,rights) VALUES($1,$2,'restricted')",[source,p.id]);
  async function registered(origin="pinned"){
    const d=randomUUID(),version=randomUUID(),local=randomUUID(),manifest=sha(randomUUID());
    await admin.query("INSERT INTO hub.protected_deliveries(id,owner_id,version_id,key_record,policy_id,source_ids,state,local_authority,manifest_digest,source_digest) VALUES($1,$2,$3,$4,$5,$6,'REGISTERED',$7,$8,$9)",[d,p.id,version,randomUUID(),randomUUID(),encode([source]),local,manifest,sha(encode([[source,"1","restricted"]]))]);
    if(origin==="pinned")
      await admin.query("INSERT INTO hub.protected_archive_origins(id,local_authority,device_id,key_digest) VALUES($1,$2,$3,$4)",[d,local,device,sha(keys.publicKey.export({type:"spki",format:"pem"}))]);
    if(origin==="legacy-proof"){
      // Already outside ordinary creation-challenge retention. An unrelated
      // write must retain the sole witnessed proof until the origin is pinned.
      const creation=randomUUID(), deadline=Date.now()-120000;
      const binding=encode(["DULI-RA-CREATE",creation,p.id,p.sessionId,device,[source],60,local,deadline,"txt"]);
      await admin.query("INSERT INTO hub.protected_creation_challenges(id,owner_id,device_id,binding,deadline,consumed,delivery_id) VALUES($1,$2,$3,$4,$5,true,$6)",[creation,p.id,device,binding,deadline,d]);
    }
    const commit=encode(["DULI-RA-COMMIT",d,version,manifest,local,randomUUID(),randomUUID()]);
    const sig=sign("sha256",Buffer.from(commit),{key:keys.privateKey,padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:32}).toString("base64");
    return {d,version,commit,activate:()=>authority.activate(p,device,d,commit,sig)};
  }
  const first=await registered(), provable=await registered("legacy-proof"), ambiguous=await registered("orphaned");
  const legacyActive=await registered("orphaned"), originalReceipt=randomUUID();
  await admin.query("UPDATE hub.protected_deliveries SET state='ACTIVE',local_commit=$1,receipt_id=$2 WHERE id=$3",[legacyActive.commit,originalReceipt,legacyActive.d]);
  const otherKeys=generateKeyPairSync("rsa",{modulusLength:3072});
  const deviceB=randomUUID(), sessionB=randomUUID();
  await admin.query("INSERT INTO identity.sessions(id,owner_id,token_hash,csrf_token,device_label,expires_at) VALUES($1,$2,$3,$4,'other test device',now()+interval '1 hour')",[sessionB,p.id,sha(randomUUID()),sha(randomUUID())]);
  await admin.query("INSERT INTO hub.protected_devices(id,owner_id,session_id,session_revision,public_key) VALUES($1,$2,$3,1,$4)",[deviceB,p.id,sessionB,otherKeys.publicKey.export({type:"spki",format:"pem"})]);
  const d=(await admin.query("SELECT * FROM hub.protected_deliveries WHERE id=$1",[first.d])).rows[0];
  const inventedReceipt=randomUUID();
  const body=encode(["DULI-RA-COMMIT",d.id,d.version_id,d.manifest_digest,d.local_authority,inventedReceipt,randomUUID()]);
  const sig=sign("sha256",Buffer.from(body),{key:otherKeys.privateKey,padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:32}).toString("base64");
  await assert.rejects(()=>authority.activate({...p,sessionId:sessionB},deviceB,d.id,body,sig),/PROTECTED_ARCHIVE_ORIGIN_REQUIRED/);
  const denied=(await admin.query("SELECT state,receipt_id FROM hub.protected_deliveries WHERE id=$1",[d.id])).rows[0];
  assert.deepEqual(denied,{state:"REGISTERED",receipt_id:null});
  assert.equal((await legacyActive.activate()).active,true);
  const altered=JSON.parse(legacyActive.commit);altered[5]=randomUUID();
  const alteredText=encode(altered), alteredSig=sign("sha256",Buffer.from(alteredText),{key:keys.privateKey,padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:32}).toString("base64");
  await assert.rejects(()=>authority.activate(p,device,legacyActive.d,alteredText,alteredSig),/PROTECTED_ARCHIVE_ORIGIN_REQUIRED/);
  assert.equal((await admin.query("SELECT receipt_id FROM hub.protected_deliveries WHERE id=$1",[legacyActive.d])).rows[0].receipt_id,originalReceipt);
  assert.equal((await admin.query("SELECT id FROM hub.protected_archive_origins WHERE id=$1",[legacyActive.d])).rowCount,0);
  assert.equal((await first.activate()).active,true);
  await authority.invitation(p);
  assert.equal((await admin.query("SELECT id FROM hub.protected_creation_challenges WHERE delivery_id=$1",[provable.d])).rowCount,1);
  assert.equal((await provable.activate()).active,true);
  await assert.rejects(ambiguous.activate,/PROTECTED_ARCHIVE_ORIGIN_REQUIRED/);
  const receipt=(await admin.query("SELECT receipt_id FROM hub.protected_deliveries WHERE id=$1",[d.id])).rows[0].receipt_id;
  await assert.rejects(()=>authority.activate({...p,sessionId:sessionB},deviceB,d.id,body,sig),/PROTECTED_ARCHIVE_ORIGIN_REQUIRED/);
  assert.equal((await first.activate()).active,true);
  assert.equal((await admin.query("SELECT receipt_id FROM hub.protected_deliveries WHERE id=$1",[d.id])).rows[0].receipt_id,receipt);
  await admin.query("DELETE FROM hub.protected_archive_origins");
  await assert.rejects(()=>authority.status(p,first.d),/PROTECTED_STATE_ROLLBACK/);
  await authority.recoverFromWitness();
  assert.equal((await admin.query("SELECT device_id FROM hub.protected_archive_origins WHERE id=$1",[d.id])).rows[0].device_id,device);
  console.log(JSON.stringify({at:new Date().toISOString(),logicalDevices:2,physicalHosts:1,secondDeviceCannotInventReceipt:true,originActivates:true,retrySameReceipt:true,oldDatabaseCannotDropOrigin:true,witnessRestoresOrigin:true,legacyCreationProofRecovered:true,ambiguousLegacyDenied:true,unboundLegacyActiveExactReplayOnly:true,approvalFlowTested:false}));
}finally{await pool?.end();await witness.close();await runtime.stop();}
