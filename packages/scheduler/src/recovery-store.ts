import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { WitnessClient, digest, WitnessError, safeCode } from '../../recovery-witness/protocol.mjs';
import type { Store, Tx } from './stores';
import {metadataReadSql,metadataDerivedSql,metadataMutationTables,metadataAllowedTriggers} from './metadata-sql';
import { assertAccountTasksOpen } from './convergence-policy';

type Row = Record<string, string | number | null>;
type CommandContext = {action:string;commandId:string;requestHash:string;target?:string;artifactId?:string;effectKey?:string;effectOutcome?:string;effectReceipt?:string;kind?:string;workerProof?:{sessionHash:string};proof?:{taskId:string;executionId:string;epoch:number;token:string}};
const commandContext=new AsyncLocalStorage<CommandContext>();
/** Bind the actual public business command before entering any nested short transaction. */
export function recoveryCommands<T extends object>(target:T,path='scheduler',config?:RecoveryConfig):T {
  return new Proxy(target,{get(object,key,receiver){
    if(key==='recoveryManaged')return true;
    const value=Reflect.get(object,key,receiver);
    if(typeof value==='function')return (...args:unknown[])=>{
      if(path==='scheduler.security' && ['invoke','registerRoot'].includes(String(key)))
        throw new WitnessError('MANAGED_FILE_RELEASE_UNAVAILABLE');
      if(commandContext.getStore())return value.apply(object,args);
      const commandId=randomUUID();
      const ticket=args.find(a=>a&&typeof a==='object'&&'taskId' in a&&'executionId' in a&&'token' in a) as {taskId:string;executionId:string;epoch:number;token:string}|undefined;
      const proof=ticket?{taskId:ticket.taskId,executionId:ticket.executionId,epoch:ticket.epoch,token:ticket.token}:undefined;
      const workerProof=path==='scheduler'&&['beat','unregister','claim','validate','renew','complete'].includes(String(key))&&typeof args[0]==='string'&&/^[a-f0-9]{64}$/.test(args[0])?
        {sessionHash:createHash('sha256').update(args[0]).digest('hex')}:undefined;
      const resource=path==='scheduler'&&['enqueue','setPolicy','grantTask','control','resume','inspect','controlInfo'].includes(String(key))?args[1]:
        path==='scheduler'&&['authorize','revoke','register'].includes(String(key))?args[0]:undefined;
      const artifactId=path==='scheduler.consistency'&&['artifact','preview','approve','reject','bindUpload'].includes(String(key))&&typeof args[1]==='string'?args[1]:undefined;
      const effectKey=path==='scheduler'&&['markSent','settleEffect','effectInfo'].includes(String(key))&&typeof args[1]==='string'?args[1]:undefined;
      return commandContext.run({action:path+'.'+String(key),commandId,requestHash:digest(args.map(a=>a===undefined?null:a)),proof,workerProof,
        ...(artifactId?{artifactId}:{}),
        ...(effectKey?{effectKey}:{}),
        ...(path==='scheduler'&&key==='settleEffect'?{effectOutcome:String(args[2]),effectReceipt:String(args[3])}:{}),
        ...(typeof resource==='string'?{target:resource}:{}),...(key==='control'&&typeof args[2]==='string'?{kind:args[2]}:{})},async()=>{
        const cancellation=path==='scheduler'&&key==='control'&&args[2]==='cancel';
        const revocation=path==='scheduler'&&key==='grantTask'&&args[2]===false;
        if((cancellation||revocation)&&config){
          if(args[0]!==config.owner)throw new WitnessError('RECOVERY_ACTOR_SCOPE');
          await new WitnessClient(config).call('deny',{authority:config.authority,owner:config.owner,device:config.device,
            recoveryEpoch:config.recoveryEpoch,taskId:args[1],kind:cancellation?'cancel':'revoke'},commandId);
        }
        return value.apply(object,args);
      });
    };
    if(value && typeof value==='object' && ['security','checkpoints','consistency','events','center','observability'].includes(String(key)))
      return recoveryCommands(value,path+'.'+String(key),config);
    return value;
  }});
}
export type SecurityProjection = Record<string, Row[]>;
export const recoveryLedgerSchema = `CREATE TABLE sched_recovery_commits(
prepare_id TEXT PRIMARY KEY,command_id TEXT NOT NULL UNIQUE,before_hash TEXT NOT NULL,
after_hash TEXT NOT NULL,authority_id TEXT NOT NULL,committed_ms BIGINT NOT NULL);`;
const selections: Record<string,string> = {
  tasks:'SELECT id,owner_id,cap,status,enabled,epoch,revision,current_id,request_hash,grant_rev,result_hash,deadline_ms FROM sched_tasks ORDER BY id',
  workers:'SELECT id,owner_id,caps,auth_rev,enabled,session_hash,session_gen,heartbeat_until FROM sched_workers ORDER BY id',
  executions:'SELECT id,task_id,worker_id,epoch,attempt,generation,auth_rev,grant_rev,session_hash,token_hash,status,lease_until FROM sched_executions ORDER BY id',
  effects:'SELECT effect_key,owner_id,task_id,execution_id,provider,business_root,payload_hash,state,receipt FROM sched_effects ORDER BY effect_key',
  policies:'SELECT task_id,asset_id,version_id,business_root,provider,approval_hash,approval_until,approval_grant,approval_generation,budget,revision FROM sched_policies ORDER BY task_id',
  artifacts:'SELECT id,owner_id,task_id,execution_id,result_hash,content_hash,grant_rev,generation,upload_id,approval_id,approval_hash,approval_until,approval_revision FROM sched_artifacts ORDER BY id',
  archives:'SELECT artifact_id,receipt_id,asset_id,version_id FROM sched_archives ORDER BY artifact_id',
  grants:'SELECT id,owner_id,task_id,grant_rev,generation,snapshot_hash,expires_ms,revoked,revision,decision_id,request_hash FROM sched_tool_grants ORDER BY id',
  roots:'SELECT id,owner_id,identity,revision,revoked FROM sched_file_roots ORDER BY id',
};
const numbers = new Set(['enabled','epoch','revision','grant_rev','auth_rev','heartbeat_until','lease_until','attempt',
  'approval_until','approval_grant','budget','approval_revision','expires_ms','revoked','deadline_ms']);
export async function securityProjection(tx: Tx,owner?:string): Promise<SecurityProjection> {
  const result: SecurityProjection={};
  for(const [name,sql] of Object.entries(selections)) {
    result[name]=(await tx.query<Row>(sql)).map(row=>({...row}));
    for(const row of result[name])for(const key of Object.keys(row))if(row[key]!==null&&numbers.has(key)) {
      const value=Number(row[key]);if(!Number.isSafeInteger(value))throw new WitnessError('SECURITY_COUNTER_RANGE');row[key]=value;
    }
  }
  if(owner){
    for(const k of ['tasks','workers','artifacts','grants','roots'])result[k]=result[k].filter(r=>r.owner_id===owner);
    const tasks=new Set(result.tasks.map(r=>r.id)),artifacts=new Set(result.artifacts.map(r=>r.id));
    for(const k of ['executions','effects','policies'])result[k]=result[k].filter(r=>tasks.has(r.task_id));
    result.archives=result.archives.filter(r=>artifacts.has(r.artifact_id));
  }
  return result;
}
export type RecoveryConfig = ConstructorParameters<typeof WitnessClient>[0] & {
  authority: string; owner: string; mode: 'local'|'cloud'; device: string; recoveryEpoch: number;
};
export function recoveryClientConfig(authority: string,mode:'local'|'cloud'): RecoveryConfig | undefined {
  const path=process.env.DULI_RECOVERY_CLIENT_CONFIG;
  if(!path)return undefined;
  const value=JSON.parse(readFileSync(path,'utf8')) as RecoveryConfig;
  if(value.authority!==authority||value.mode!==mode||!value.owner||!value.device||!Number.isSafeInteger(value.recoveryEpoch))
    throw new WitnessError('RECOVERY_CONFIG_SCOPE');
  return value;
}

/** One owner/authority, serialized PREPARE -> short DB transaction -> FINAL. Never holds DB lock over network. */
export function recoveryStore(base: Store,authority:string,config?:RecoveryConfig): Store {
  if(config&&base.mode==='local'&&config.owner!==authority)throw new WitnessError('RECOVERY_CONFIG_SCOPE');
  const client=config?new WitnessClient(config):undefined;
  let tail:Promise<unknown>=Promise.resolve();
  return {mode:base.mode,recoveryManaged:true,
    preflight<T>(work:(tx:Tx)=>Promise<T>):Promise<T>{
      // This supplies only an early rejection. The real transaction repeats every guard after PREPARE.
      return base.transaction(tx=>work(new Proxy(tx,{get(object,key){
        if(['bindApproval','bindOrigin','retainAsset'].includes(String(key)))return ()=>{throw new WitnessError('PREFLIGHT_MUTATION_FORBIDDEN');};
        if(key==='query')return (sql:string,...args:(string|number|null)[])=>{
          if(!/^\s*SELECT\b/i.test(sql)||/[;]/.test(sql))throw new WitnessError('PREFLIGHT_MUTATION_FORBIDDEN');
          return object.query(sql,...args);
        };
        const value=Reflect.get(object,key);return typeof value==='function'?value.bind(object):value;
      }})));
    },transaction<T>(work:(tx:Tx)=>Promise<T>):Promise<T>{
    const execute=async()=>{
      if(base.mode==='cloud')assertAccountTasksOpen();
      if(!client||!config)throw new WitnessError('INDEPENDENT_RECOVERY_WITNESS_REQUIRED');
      const command=commandContext.getStore();
      if(!command)throw new WitnessError('RECOVERY_COMMAND_CONTEXT_REQUIRED');
      const scope={authority,owner:config.owner,device:config.device,recoveryEpoch:config.recoveryEpoch};
      const before=await base.transaction(async tx=>{await tx.scope(config.owner);return securityProjection(tx,config.owner);});
      const metadataRead=base.mode==='local'&&['scheduler.controlInfo','scheduler.inspect','scheduler.hasCheckpoints','scheduler.hasConsistency'].includes(command.action);
      const metadataDerived=base.mode==='local'&&command.action==='scheduler.events.dispatch';
      if(metadataRead||metadataDerived){
        const viewId=randomUUID(),beforeHash=digest(before),scopeBody={...scope,viewId,action:command.action,...(command.target?{target:command.target}:{})};
        const permission=await client.call<{binding:string}>('metadata.verify',{...scopeBody,phase:'begin',beforeHash},viewId+':begin');
        const catalog=metadataDerived?metadataDerivedSql:metadataReadSql;
        const value=await base.transaction(async tx=>{
          await tx.scope(config.owner);
          if(digest(await securityProjection(tx,config.owner))!==beforeHash)throw new WitnessError('BUSINESS_COMPARE_AND_SET');
          const triggers=await tx.query<{name:string;tbl_name:string;sql:string}>("SELECT name,tbl_name,sql FROM sqlite_master WHERE type='trigger'");
          if(triggers.some(t=>metadataMutationTables.has(t.tbl_name)&&!metadataAllowedTriggers.some(a=>a.name===t.name&&a.table===t.tbl_name&&a.sql===t.sql.trim().replace(/;$/,''))))
            throw new WitnessError('METADATA_UNREVIEWED_TRIGGER');
          const restricted=new Proxy(tx,{get(object,key){
            if(key==='query')return async(sql:string,...args:(string|number|null)[])=>{
              if(!catalog.has(sql))throw new WitnessError('METADATA_SQL_NOT_ALLOWED');
              const rows=await object.query<Record<string,unknown>>(sql,...args);
              if(rows.some(r=>r.owner_id!=null&&r.owner_id!==config.owner))throw new WitnessError('METADATA_OWNER_SCOPE');
              return rows;
            };
            if(key==='scope')return async(owner:string)=>{if(owner!==config.owner&&owner!=='*')throw new WitnessError('METADATA_OWNER_SCOPE');await object.scope(config.owner);};
            if(!['identity','clock','events','controls','consistency','checkpoints','security','requireActor','actor','originValid'].includes(String(key)))
              return ()=>{throw new WitnessError('METADATA_TX_OPERATION_NOT_ALLOWED');};
            const v=Reflect.get(object,key);return typeof v==='function'?v.bind(object):v;
          }});
          const result=await work(restricted);
          if(digest(await securityProjection(tx,config.owner))!==beforeHash)throw new WitnessError('METADATA_CHANGED_SECURITY_FACTS');
          return result;
        });
        const final=await client.call<{binding:string;flags:{workerOnline:boolean;leaseTimeValid:boolean;authorized:boolean}}>('metadata.verify',
          {...scopeBody,phase:'end',binding:permission.binding,resultDigest:digest(value===undefined?null:value)},viewId+':end');
        if(command.action==='scheduler.inspect'&&value&&typeof value==='object'){
          const row=value as Record<string,unknown>;
          for(const key of ['workerOnline','leaseTimeValid','authorized'] as const)row[key]=row[key]===true&&final.flags[key];
        }
        return value;
      }
      const prepareId=randomUUID(), commandId=randomUUID(),beforeHash=digest(before);
      await client.call('prepare',{...scope,prepareId,beforeHash,action:command.action,commandDigest:command.requestHash,
        ...(command.target?{target:command.target}:{}),...(command.artifactId?{artifactId:command.artifactId}:{}),...(command.effectKey?{effectKey:command.effectKey}:{}),
        ...(command.effectOutcome?{effectOutcome:command.effectOutcome,effectReceipt:command.effectReceipt}:{}),
        ...(command.kind?{kind:command.kind}:{}),...(command.proof?{proof:command.proof}:{}),...(command.workerProof?{workerProof:command.workerProof}:{})},commandId);
      let result:T,after:SecurityProjection|undefined;
      try {
        result=await base.transaction(async tx=>{
          await tx.scope(config.owner);
          if(digest(await securityProjection(tx,config.owner))!==beforeHash)throw new WitnessError('BUSINESS_COMPARE_AND_SET');
          result=await work(tx);
          after=await securityProjection(tx,config.owner);
          await tx.query('INSERT INTO sched_recovery_commits(prepare_id,command_id,before_hash,after_hash,authority_id,committed_ms) VALUES(?,?,?,?,?,@now)',
            prepareId,commandId,beforeHash,digest(after),authority);
          return result;
        });
      } catch(e) {
        // Another live clone may have committed this PREPARED. One branch's rollback cannot release it.
        console.warn(JSON.stringify({component:'recovery-store',action:command.action,prepareId,phase:'business-transaction',code:safeCode(e)}));
        throw e;
      }
      if(!after)throw new WitnessError('BUSINESS_COMMIT_UNKNOWN');
      const value=result as unknown;
      const issuedTicket=value&&typeof value==='object'&&'taskId' in value&&'executionId' in value&&'token' in value?
        value as {taskId:string;executionId:string;token:string}:undefined;
      await client.call('finalize',{...scope,prepareId,snapshot:after,commit:{prepareId,beforeHash,afterHash:digest(after)},
        ...(issuedTicket?{resultTicket:{taskId:issuedTicket.taskId,executionId:issuedTicket.executionId,token:issuedTicket.token}}:{})},commandId);
      return result!;
    };
    const result=tail.then(execute,execute);tail=result.catch(()=>{});return result;
  }};
}
