// Regression for a rights revision between user preview and final activation.
// Only seeds synthetic REGISTERED deliveries. It does not simulate task execution.
import assert from "node:assert/strict";
import { constants, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import {createRequire} from "node:module";
import { resolve, join } from "node:path";
import pg from "pg";
import { startDatabase, freePort, migrate } from "../scripts/database-runtime.mjs";
import { ProtectedAuthority } from "../services/api/src/protected/authority.ts";
import { WitnessClient, startTestWitness } from "../packages/revocable/witness.ts";
import { sha, encode } from "../packages/revocable/crypto.ts";

const root = resolve("work/tasks/duli-p1311-r4/tmp", "activation-" + randomUUID());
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
  async function registered(){
    const d=randomUUID(),version=randomUUID(),local=randomUUID(),manifest=sha(randomUUID());
    await admin.query("INSERT INTO hub.protected_deliveries(id,owner_id,version_id,key_record,policy_id,source_ids,state,local_authority,manifest_digest,source_digest) VALUES($1,$2,$3,$4,$5,$6,'REGISTERED',$7,$8,$9)",[d,p.id,version,randomUUID(),randomUUID(),encode([source]),local,manifest,sha(encode([[source,"1","restricted"]]))]);
    if(!process.argv.includes("--legacy-upgrade"))
      await admin.query("INSERT INTO hub.protected_archive_origins(id,local_authority,device_id,key_digest) VALUES($1,$2,$3,$4)",[d,local,device,sha(keys.publicKey.export({type:"spki",format:"pem"}))]);
    const commit=encode(["DULI-RA-COMMIT",d,version,manifest,local,randomUUID(),randomUUID()]);
    const sig=sign("sha256",Buffer.from(commit),{key:keys.privateKey,padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:32}).toString("base64");
    return {d,version,activate:()=>authority.activate(p,device,d,commit,sig)};
  }
  const first=await registered(), second=await registered();
  if(process.argv.includes("--legacy-upgrade")){
    // Disposable private cluster only. Produce a nonempty witness using the
    // actual frozen R3 binary against the pre-022 schema.
    const binary="work/tasks/p1-implementation/cache/server/services/api/src/protected/authority.js";
    const frozen=JSON.parse(await readFile("work/tasks/duli-p1311-r3/evidence/reboot-prepared.json","utf8"));
    assert.equal(sha(await readFile(binary)),frozen.hashes[binary]);
    const Legacy=createRequire(import.meta.url)(resolve(binary)).ProtectedAuthority;
    const client=new WitnessClient("http://127.0.0.1:"+port,token,true);
    await admin.query("DROP TABLE hub.protected_archive_origins, hub.protected_delivery_edges");
    await admin.query("DELETE FROM public.schema_migrations WHERE version IN('022_protected_delivery_lineage.sql','023_protected_archive_origins.sql')");
    await new Legacy(pool,client,realm).invitation(p);
    const old=await client.head();
    assert.ok(old.seq>0 && !("protected_delivery_edges" in JSON.parse(old.state).records));
    await migrate(admin);
    assert.equal((await authority.status(p,first.d)).effective,"REGISTERED");
    await authority.recoverFromWitness();
    assert.ok((await client.head()).seq>old.seq);
    console.log(JSON.stringify({at:new Date().toISOString(),legacyFrozenRuntimeVerified:true,pg021WitnessSeq:old.seq,upgradedSchema:23,readAndRecoveryPassed:true}));
  }else{
  const ancestor=await registered(), middle=await registered(), leaf=await registered();
  const standalone=await registered(), reviewed=randomUUID(), review=randomUUID(), slot=randomUUID();
  await admin.query("INSERT INTO hub.protected_rights_reviews(id,source_id,beneficiary,evidence_id,first_reviewer,state,permissions,approval_snapshot) VALUES($1,$2,$3,$4,$3,'APPROVED',$5,'{}')",
    [review,source,p.id,randomUUID(),encode(["view","retain","export","derive"])]);
  await admin.query("INSERT INTO hub.protected_sources(id,owner_id,rights,review_receipt) VALUES($1,$2,'independent-reviewed',$3)",[reviewed,p.id,review]);
  // Isolate the authorization decision. The synthetic wrapper is never sent to KMS.
  for(const candidate of [leaf,standalone]) await admin.query(
    "UPDATE hub.protected_deliveries SET source_ids=$1,source_digest=$2,manifest=$3,root_wrapper=$4 WHERE id=$5",
    [encode([reviewed]),sha(encode([[reviewed,"1","independent-reviewed"]])),encode({representation:"txt",chunks:[{slot}]}),encode({mode:"SYNTHETIC_AUTHORIZATION_FIXTURE"}),candidate.d]);
  for(const [child,parent] of [[middle,ancestor],[leaf,middle]]) {
    await admin.query("INSERT INTO hub.protected_delivery_edges(delivery_id,parent_id,parent_version,parent_policy,parent_revision) SELECT $1,id,version_id,policy_id,revision FROM hub.protected_deliveries WHERE id=$2",[child.d,parent.d]);
  }
  assert.equal((await first.activate()).active,true);
  assert.equal((await first.activate()).active,true);
  const receipt=(await admin.query("SELECT receipt_id FROM hub.protected_deliveries WHERE id=$1",[first.d])).rows[0].receipt_id;
  assert.ok(receipt);
  for(const asset of [ancestor,middle,leaf]) await asset.activate();
  await standalone.activate();
  const exportRequest=delivery=>authority.challenge(p,[delivery,device,randomUUID(),"txt",0,"EXPORT_ORDINARY",slot,keys.publicKey.export({type:"spki",format:"pem"}),randomUUID(),1]);
  assert.ok((await exportRequest(standalone.d)).challenge);
  await assert.rejects(()=>exportRequest(leaf.d),/PROTECTED_EXPORT_NOT_LICENSED/);
  await authority.revoke(p,"delivery",ancestor.d);
  assert.equal((await authority.status(p,leaf.d)).effective,"LOCKED");
  await assert.rejects(leaf.activate,/PROTECTED_PARENT_DELIVERY_CHANGED/);
  assert.equal((await authority.status(p,first.d)).effective,"ACTIVE");
  await authority.reviseSource(p,source);
  await assert.rejects(first.activate,/PROTECTED_SOURCE_REVISION_CHANGED/);
  await assert.rejects(second.activate,/PROTECTED_SOURCE_REVISION_CHANGED/);
  const unchanged=(await admin.query("SELECT state,receipt_id FROM hub.protected_deliveries WHERE id=$1",[second.d])).rows[0];
  assert.deepEqual(unchanged,{state:"REGISTERED",receipt_id:null});
  assert.equal((await admin.query("SELECT receipt_id FROM hub.protected_deliveries WHERE id=$1",[first.d])).rows[0].receipt_id,receipt);
  // Restore a pre-edge snapshot of the relationship table in this test DB.
  await admin.query("DELETE FROM hub.protected_delivery_edges");
  await assert.rejects(()=>authority.status(p,leaf.d),/PROTECTED_STATE_ROLLBACK/);
  await authority.recoverFromWitness();
  assert.equal(Number((await admin.query("SELECT count(*) n FROM hub.protected_delivery_edges")).rows[0].n),2);
  console.log(JSON.stringify({at:new Date().toISOString(),currentRevisionActivates:true,replayBeforeRevisionAccepted:true,replayAfterRevisionDenied:true,firstActivationAfterRevisionDenied:true,receiptPreserved:true,transitiveParentRevocationDenied:true,unrelatedDeliveryAvailable:true,parentRestrictsExport:true,standaloneReviewedExportChallengeAllowed:true,missingEdgesFailClosed:true,edgesRecoveredFromWitness:true}));
  }
}finally{
  await pool?.end();
  await witness.close();
  await runtime.stop();
}
