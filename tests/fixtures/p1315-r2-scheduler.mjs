import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash,randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { LocalHub } from '../../apps/zhiheng/server/modules/assets/local.ts';
import { schedulerSchemaV2 } from '../../packages/scheduler/src/sqlite-schema.ts';
import { upgradeControl } from '../../packages/scheduler/src/control-schema.ts';
import { upgradeConsistency } from '../../packages/scheduler/src/consistency-schema.ts';
import { upgradeCheckpoints } from '../../packages/scheduler/src/checkpoint-schema.ts';
import { upgradeSecurity } from '../../packages/scheduler/src/security-schema.ts';
import { upgradeEvents } from '../../packages/scheduler/src/event-schema.ts';
import { recoveryLedgerSchema,securityProjection } from '../../packages/scheduler/src/recovery-store.ts';
import { sqliteStore } from '../../packages/scheduler/src/stores.ts';

/** New synthetic database only; never points at APPDATA or a preexisting hub. */
export async function newSchedulerDatabase(root){
  await mkdir(root,{recursive:true});
  const master=randomBytes(32),hubRoot=join(root,'hub');
  const hub=new LocalHub(hubRoot,master);await hub.close();
  const path=join(hubRoot,'hub.db'),db=new DatabaseSync(path);
  if(db.prepare('PRAGMA user_version').get().user_version!==1)throw Error('NEW_SYNTHETIC_DATABASE_REQUIRED');
  db.exec('BEGIN IMMEDIATE');
  try{db.exec(schedulerSchemaV2);db.prepare('INSERT INTO schema_migrations VALUES(2,?)').run(createHash('sha256').update(schedulerSchemaV2).digest('hex'));db.exec('PRAGMA user_version=2;COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
  for(const upgrade of [upgradeControl,upgradeConsistency,upgradeCheckpoints,upgradeSecurity,upgradeEvents])upgrade(db);
  db.exec(recoveryLedgerSchema);
  const authority=db.prepare("SELECT v FROM meta WHERE k='owner'").get().v;
  const generation=db.prepare("SELECT v FROM meta WHERE k='recoveryGeneration'").get().v;
  const snapshot=await sqliteStore(db).transaction(tx=>securityProjection(tx,authority));
  return {db,path,master,authority,owner:authority,generation,snapshot,close:()=>db.close()};
}
