import { createHash, randomUUID } from 'node:crypto';
import { canonical, digest, publicKey, WitnessError } from '../../packages/recovery-witness/protocol.mjs';

const fail = code => { throw new WitnessError(code); };
const terminal = new Set(['CANCELLED','SUCCEEDED','FAILED','EXPIRED']);
const eq = (a,b) => canonical(a) === canonical(b);
const requireText = v => { if (typeof v !== 'string' || !v || v.length > 250) fail('INVALID_IDENTIFIER'); return v; };
function denied(a,t){const d=a.denies[t.id];return !!d&&(d.cancelled||Number(t.grant_rev)<=Number(d.grantRevision));}
function authority(state, id, principal, owner) {
  if(principal.owner && owner!==undefined && owner!==principal.owner)fail('AUTHORITY_NOT_ADMITTED');
  const a = state.authorities[digest([id,principal.owner??owner])];
  if (!a || (!principal.roles.includes('control') && (principal.authority !== id || principal.owner !== a.owner))) fail('AUTHORITY_NOT_ADMITTED');
  return a;
}
function current(a, b, p) {
  if (a.closed || a.device !== b.device || a.recoveryEpoch !== b.recoveryEpoch ||
      (!p.roles.includes('target') && !p.roles.includes('control') && p.device!==a.device)) fail('RECOVERY_FENCED');
}
export function emptyState() { return { version:1,serviceEpoch:1,closed:false,authorities:{},identities:{},decisions:{},intents:{},operations:{},commands:{} }; }
export function evolve(original, action, b, p) {
  const s = structuredClone(original);
  s.identities??={};
  for(const a of Object.values(s.authorities))a.executionEpochs??=Object.fromEntries((a.snapshot.executions??[]).map(x=>[x.id,a.recoveryEpoch]));
  if (s.closed && action !== 'inspect') fail('REALM_CLOSED');
  const admin = () => { if (!p.roles.includes('control')) fail('CONTROL_IDENTITY_REQUIRED'); };
  if(action==='identity.register'){
    admin();const id=requireText(b.id);
    if(!/^[a-zA-Z0-9._:-]{1,160}$/.test(id)||['__proto__','constructor','prototype'].includes(id))fail('IDENTITY_NAME_INVALID');
    requireText(b.authority);requireText(b.owner);requireText(b.device);
    let key;try{key=publicKey(b.publicKey);}catch{fail('IDENTITY_PUBLIC_KEY_INVALID');}
    if(key.asymmetricKeyType!=='ed25519')fail('IDENTITY_KEY_ALGORITHM');
    const record={id,authority:b.authority,owner:b.owner,device:b.device,publicKey:key.export({type:'spki',format:'pem'}),roles:['coordinator'],enabled:true};
    const old=s.identities[id];if(old){if(!old.enabled||!eq(old,record))fail('IDENTITY_BINDING_CONFLICT');return {state:s,result:{registered:true,id}};}
    if(Object.values(s.identities).some(i=>i.publicKey===record.publicKey))fail('SIGNING_KEY_ALREADY_BOUND');
    s.identities[id]=record;return {state:s,result:{registered:true,id}};
  }
  if(action==='identity.revoke'){
    admin();const old=s.identities[b.id];if(!old)fail('IDENTITY_NOT_REGISTERED');old.enabled=false;
    for(const a of Object.values(s.authorities))if(a.owner===old.owner&&a.authority===old.authority&&a.device===old.device){a.closed=true;a.revision++;}
    return {state:s,result:{revoked:true,id:b.id}};
  }
  if(action==='identity.public'){
    if(!p.roles.includes('target')&&!p.roles.includes('control'))fail('IDENTITY_DISCOVERY_DENIED');
    const identity=s.identities[b.id];if(!identity?.enabled)fail('UNKNOWN_SIGNING_IDENTITY');
    return {state:s,result:{id:identity.id,publicKey:identity.publicKey,roles:identity.roles},readOnly:true};
  }
  if (action === 'inspect') {
    if (p.roles.includes('control')) return { state: s, result: s, readOnly:true };
    const a = authority(s, b.authority, p,b.owner);
    if(a.closed || p.device!==a.device)fail('RECOVERY_FENCED');
    return {state:s,result:{authority:a,serviceEpoch:s.serviceEpoch},readOnly:true};
  }
  if (action === 'bootstrap') {
    admin(); requireText(b.authority); requireText(b.owner); requireText(b.device);
    const authorityKey=digest([b.authority,b.owner]);
    if (s.authorities[authorityKey]) fail('AUTHORITY_EXISTS');
    if (b.snapshot?.tasks?.length || b.snapshot?.effects?.length) fail('NEW_EMPTY_AUTHORITY_REQUIRED');
    if(b.mode==='local'&&b.owner!==b.authority)fail('LOCAL_AUTHORITY_OWNER_BINDING');
    s.authorities[authorityKey] = {authority:b.authority,owner:b.owner,mode:b.mode,device:b.device,recoveryEpoch:1,revision:0,closed:false,
      snapshot:b.snapshot,pending:null,denies:{},receipts:{},executionEpochs:{}};
    return {state:s,result:{recoveryEpoch:1}};
  }
  if (action === 'decision.authorize') {
    admin(); const a = authority(s,b.authority,p,b.owner); requireText(b.decisionId); requireText(b.businessRoot);
    if(!Number.isSafeInteger(b.budget)||b.budget<1)fail('DECISION_BUDGET_REQUIRED');
    const binding = {authority:b.authority,owner:a.owner,businessRoot:b.businessRoot,payloadHash:b.payloadHash,target:b.target,budget:b.budget,
      approvalHash:b.approvalHash??digest([b.decisionId,b.businessRoot,b.payloadHash,b.target])};
    const old = s.decisions[b.decisionId];
    if (old) { if (!eq(old.binding,binding)) fail('DECISION_CONFLICT'); return {state:s,result:old}; }
    if (Object.values(s.decisions).some(d => d.binding.businessRoot === b.businessRoot && d.binding.owner === a.owner)) fail('BUSINESS_SLOT_ALREADY_RESERVED');
    s.decisions[b.decisionId] = {binding,state:'AUTHORIZED',intentId:null};
    return {state:s,result:s.decisions[b.decisionId]};
  }
  if (action === 'intent.register') {
    const a=authority(s,b.authority,p,b.owner); current(a,b,p);
    const d=s.decisions[b.decisionId];
    if (!d || d.binding.authority!==b.authority || d.binding.owner!==a.owner) fail('INDEPENDENT_DECISION_REQUIRED');
    if (d.state==='AUTHORIZED') {d.intentId=randomUUID();d.state='CONSUMED';s.intents[d.intentId]={...d.binding,remainingBudget:d.binding.budget,decisionId:b.decisionId};}
    return {state:s,result:{intentId:d.intentId,approvalHash:d.binding.approvalHash}};
  }
  if (action === 'authority.recover') {
    admin(); const a=authority(s,b.authority,p,b.owner);
    if (a.pending) fail('COMMIT_RECONCILIATION_REQUIRED');
    if (a.recoveryEpoch!==b.expectedEpoch) fail('RECOVERY_EPOCH_CONFLICT');
    a.recoveryEpoch++; a.device=requireText(b.device); a.revision++;a.closed=false;
    return {state:s,result:{recoveryEpoch:a.recoveryEpoch,snapshot:a.snapshot}};
  }
  if(action==='service.recovered'||action==='service.lock'){
    if(action==='service.recovered')admin();else if(!p.roles.includes('service-lock'))fail('SERVICE_LOCK_IDENTITY_REQUIRED');
    s.serviceEpoch++;
    for(const a of Object.values(s.authorities)){a.closed=true;a.revision++;}
    return {state:s,result:{recovered:true,serviceEpoch:s.serviceEpoch,requiresIndependentReadmission:true}};
  }
  if (action === 'deny') {
    const a=authority(s,b.authority,p,b.owner); if (!p.roles.includes('control')) current(a,b,p);
    requireText(b.taskId);
    const task=a.snapshot.tasks.find(t=>t.id===b.taskId);if(!task)fail('TASK_NOT_REGISTERED');
    if(!['cancel','revoke'].includes(b.kind))fail('INVALID_DENY_KIND');
    const old=a.denies[b.taskId];
    a.denies[b.taskId] = {cancelled:!!old?.cancelled||b.kind==='cancel',revoked:!!old?.revoked||b.kind==='revoke',grantRevision:Math.max(Number(old?.grantRevision??0),Number(task.grant_rev)),revision:++a.revision};
    return {state:s,result:a.denies[b.taskId]};
  }
  if(action==='metadata.verify'){
    const a=authority(s,b.authority,p,b.owner);current(a,b,p);
    if(a.mode!=='local')fail('LOCAL_METADATA_ONLY');
    if(a.pending)fail('COMMIT_RECONCILIATION_REQUIRED');
    if(!['scheduler.controlInfo','scheduler.inspect','scheduler.hasCheckpoints','scheduler.hasConsistency','scheduler.events.dispatch'].includes(b.action))fail('METADATA_ACTION_NOT_ALLOWED');
    if(!['begin','end'].includes(b.phase)||typeof b.viewId!=='string')fail('METADATA_BINDING_REQUIRED');
    if(b.phase==='begin'&&digest(a.snapshot)!==b.beforeHash)fail('RECOVERY_STATE_MISMATCH');
    if(b.phase==='end'&&(!/^[a-f0-9]{64}$/.test(b.resultDigest??'')))fail('METADATA_RESULT_BINDING');
    if(unsettledRevocation(a)&&b.action!=='scheduler.controlInfo')fail('REVOCATION_PROJECTION_PENDING');
    const task=['scheduler.controlInfo','scheduler.inspect'].includes(b.action)?a.snapshot.tasks.find(t=>t.id===b.target):undefined;
    if(['scheduler.controlInfo','scheduler.inspect'].includes(b.action)&&!task)fail('TASK_NOT_REGISTERED');
    if(b.action==='scheduler.inspect'&&denied(a,task)&&!terminal.has(task.status))fail('TASK_DENIED');
    const execution=task&&a.snapshot.executions.find(e=>e.id===task.current_id),worker=execution&&a.snapshot.workers.find(w=>w.id===execution.worker_id);
    const without=(r,key)=>r?Object.fromEntries(Object.entries(r).filter(([k])=>k!==key)):null;
    const binding=digest({purpose:'local-metadata-not-execution-grant',viewId:b.viewId,action:b.action,target:b.target??null,authority:a.authority,owner:a.owner,
      device:a.device,recoveryEpoch:a.recoveryEpoch,serviceEpoch:s.serviceEpoch,principal:p.id,task:task??null,
      execution:without(execution,'lease_until'),worker:without(worker,'heartbeat_until'),deny:task?a.denies[task.id]??null:null});
    if(b.phase==='end'&&b.binding!==binding)fail('METADATA_AUTHORIZATION_CHANGED');
    const now=Date.now(),online=!!worker?.enabled&&!!worker.session_hash&&worker.session_gen===execution?.generation&&Number(worker.heartbeat_until)>now;
    const leased=!!execution&&Number(execution.lease_until)>now;
    const authorized=!!task&&online&&leased&&!!task.enabled&&!denied(a,task)&&task.status==='RUNNING'&&execution.status==='ACTIVE'&&
      execution.epoch===task.epoch&&execution.grant_rev===task.grant_rev&&execution.auth_rev===worker.auth_rev&&execution.session_hash===worker.session_hash&&
      a.executionEpochs[execution.id]===a.recoveryEpoch&&Number(task.deadline_ms)>now;
    // Accepted metadata access is auditable in H/F, but never reserves a business PREPARED.
    return {state:s,result:{binding,purpose:'metadata-only',flags:{workerOnline:online,leaseTimeValid:leased,authorized}},auditOnly:true};
  }
  if (action === 'prepare') {
    const a=authority(s,b.authority,p,b.owner); current(a,b,p);
    if (a.pending) fail('COMMIT_RECONCILIATION_REQUIRED');
    if (digest(a.snapshot)!==b.beforeHash) fail('RECOVERY_STATE_MISMATCH');
    if(unsettledRevocation(a)&&(/^(scheduler\.(center|observability)\.|scheduler\.events\.(list|detail|replay|push)$)/.test(b.action)))fail('REVOCATION_PROJECTION_PENDING');
    const blocked=t=>t&&denied(a,t);
    let artifactBinding,effectBinding;
    if(['scheduler.consistency.artifact','scheduler.consistency.preview','scheduler.consistency.approve','scheduler.consistency.reject','scheduler.consistency.bindUpload'].includes(b.action)){
      const artifact=a.snapshot.artifacts.find(r=>r.id===b.artifactId);
      if(!artifact)fail('ARTIFACT_REFERENCE_REQUIRED');
      const task=a.snapshot.tasks.find(t=>t.id===artifact.task_id);
      if(!task||artifact.owner_id!==a.owner)fail('ARTIFACT_REFERENCE_REQUIRED');
      if(blocked(task)&&b.action!=='scheduler.consistency.reject')fail('TASK_DENIED');
      if(b.action!=='scheduler.consistency.reject'&&Number(artifact.grant_rev)!==Number(task.grant_rev))fail('ARTIFACT_STALE');
      artifactBinding={id:artifact.id,taskId:task.id};
    }
    if(['scheduler.markSent','scheduler.settleEffect','scheduler.effectInfo'].includes(b.action)){
      const effect=a.snapshot.effects.find(f=>f.effect_key===b.effectKey);
      if(!effect||effect.owner_id!==a.owner)fail('EFFECT_REFERENCE_REQUIRED');
      effectBinding={key:effect.effect_key,taskId:effect.task_id};
      if(b.action==='scheduler.settleEffect'){
        if(!['UNKNOWN','CONFIRMED_SUCCESS','CONFIRMED_FAILURE'].includes(b.effectOutcome)||typeof b.effectReceipt!=='string'||!b.effectReceipt||b.effectReceipt.length>256)fail('INVALID_RECONCILIATION');
        if(b.effectOutcome!=='UNKNOWN'&&!Object.values(s.operations).some(op=>op.authority===a.authority&&op.owner===a.owner&&op.taskId===effect.task_id&&op.effectKey===effect.effect_key&&op.state===b.effectOutcome&&
          op.receipt&&createHash('sha256').update(op.receipt).digest('hex')===b.effectReceipt))fail('AUTHENTICATED_EFFECT_RECEIPT_REQUIRED');
      }
    }
    if(b.action==='scheduler.inspect'){
      const target=a.snapshot.tasks.find(t=>t.id===b.target);
      if(blocked(target)&&!terminal.has(target.status))fail('TASK_DENIED');
    }
    if(b.action==='scheduler.claim'){
      const worker=a.snapshot.workers.find(w=>w.session_hash===b.workerProof?.sessionHash);
      if(worker&&a.snapshot.tasks.some(t=>['PENDING','QUEUED'].includes(t.status)&&blocked(t)&&JSON.parse(worker.caps).includes(t.cap)))fail('TASK_DENIED');
    }
    if(b.workerProof){
      const worker=a.snapshot.workers.find(w=>w.session_hash===b.workerProof.sessionHash);
      if(!worker||!worker.enabled||Number(worker.heartbeat_until)<=Date.now())fail('WORKER_SESSION_INVALID');
    }
    if(['scheduler.complete','scheduler.renew','scheduler.validate','scheduler.beginEffect','scheduler.checkpoints.write','scheduler.checkpoints.load'].includes(b.action)&&!b.proof)fail('EXECUTION_PROOF_REQUIRED');
    if(b.proof){
      const x=a.snapshot.executions.find(x=>x.id===b.proof.executionId),t=a.snapshot.tasks.find(t=>t.id===b.proof.taskId);
      const worker=x&&a.snapshot.workers?.find(w=>w.id===x.worker_id);
      const replay=b.action==='scheduler.complete'&&x?.status==='SUCCEEDED'&&t?.status==='SUCCEEDED';
      if(typeof b.proof.token!=='string'||!/^[a-f0-9]{64}$/.test(b.proof.token))fail('EXECUTION_PROOF_REQUIRED');
      const tokenHash=createHash('sha256').update(b.proof.token).digest('hex');
      if(!x||!t||a.executionEpochs[x.id]!==a.recoveryEpoch||x.task_id!==t.id||x.token_hash!==tokenHash||Number(x.epoch)!==b.proof.epoch||t.current_id!==x.id||
        x.grant_rev!==t.grant_rev||denied(a,t)||(!replay&&(x.status!=='ACTIVE'||t.status!=='RUNNING'||Number(x.lease_until)<=Date.now())))fail('EXECUTION_FENCED');
      if(!replay&&(!worker||!worker.enabled||worker.auth_rev!==x.auth_rev||worker.session_hash!==x.session_hash||worker.session_gen!==x.generation||Number(worker.heartbeat_until)<=Date.now()))fail('WORKER_REVOKED');
    }
    if(typeof b.action!=='string'||!/^scheduler\.[a-zA-Z.]+$/.test(b.action))fail('BUSINESS_ACTION_REQUIRED');
    a.pending={id:requireText(b.prepareId),beforeHash:b.beforeHash,actor:p.id,epoch:a.recoveryEpoch,revision:a.revision,action:b.action,
      target:b.target??null,kind:b.kind??null,artifactId:artifactBinding?.id??null,artifactTaskId:artifactBinding?.taskId??null,
      effectKey:effectBinding?.key??null,effectTaskId:effectBinding?.taskId??null,
      effectOutcome:b.effectOutcome??null,effectReceipt:b.effectReceipt??null,
      proof:b.proof?{taskId:b.proof.taskId,executionId:b.proof.executionId,epoch:b.proof.epoch,tokenHash:createHash('sha256').update(b.proof.token).digest('hex')}:null,commandDigest:b.commandDigest};
    return {state:s,result:{prepareId:a.pending.id,revision:a.revision}};
  }
  if (action === 'finalize') {
    const a=authority(s,b.authority,p,b.owner); current(a,b,p);
    const t=a.pending;
    if (!t || t.id!==b.prepareId || t.actor!==p.id || t.epoch!==a.recoveryEpoch) fail('PREPARE_NOT_CURRENT');
    if (b.commit?.prepareId!==t.id || b.commit.beforeHash!==t.beforeHash || b.commit.afterHash!==digest(b.snapshot)) fail('BUSINESS_COMMIT_PROOF_REQUIRED');
    validateProjection(a.snapshot,b.snapshot,a,s,t.action,t);
    for(const x of b.snapshot.executions)if(!a.executionEpochs[x.id])a.executionEpochs[x.id]=a.recoveryEpoch;
    if(b.resultTicket){const x=b.snapshot.executions.find(x=>x.id===b.resultTicket.executionId);
      if(!x||a.executionEpochs[x.id]!==a.recoveryEpoch||x.task_id!==b.resultTicket.taskId||x.status!=='ACTIVE'||typeof b.resultTicket.token!=='string'||
        x.token_hash!==createHash('sha256').update(b.resultTicket.token).digest('hex'))fail('RESULT_TICKET_FENCED');}
    a.snapshot=b.snapshot; a.receipts[t.id]={before:t.beforeHash,after:b.commit.afterHash}; a.pending=null;a.revision++;
    return {state:s,result:{revision:a.revision,afterHash:b.commit.afterHash}};
  }
  if (action === 'abort-known-rollback') {
    fail('INDEPENDENT_GLOBAL_ROLLBACK_PROOF_REQUIRED');
  }
  if (action === 'operation.prepare' || action === 'operation.accept') {
    const accepting=action==='operation.accept';
    if (accepting&&!p.roles.includes('target')) fail('TARGET_IDENTITY_REQUIRED');
    if(!accepting&&!p.roles.includes('coordinator'))fail('COORDINATOR_IDENTITY_REQUIRED');
    const a=authority(s,b.authority,accepting?{...p,roles:['control']}:p,b.owner); current(a,b,p);
    const t=a.snapshot.tasks.find(t=>t.id===b.taskId);
    if(a.pending)fail('AUTHORITY_BUSY');
    if (!t || t.owner_id!==a.owner || t.enabled!==1 || t.status!=='RUNNING' || denied(a,t)) fail('EFFECT_NOT_AUTHORIZED');
    const e=a.snapshot.executions.find(e=>e.id===b.executionId);
    const worker=e&&a.snapshot.workers?.find(w=>w.id===e.worker_id);
    if(typeof b.token!=='string'||!/^[a-f0-9]{64}$/.test(b.token))fail('EXECUTION_PROOF_REQUIRED');
    if (!e || a.executionEpochs[e.id]!==a.recoveryEpoch || e.task_id!==t.id || t.current_id!==e.id || e.status!=='ACTIVE' || String(e.epoch)!==String(b.epoch) || e.token_hash!==createHash('sha256').update(b.token).digest('hex') ||
        e.grant_rev!==t.grant_rev || Number(e.lease_until)<=Date.now()) fail('EXECUTION_FENCED');
    if(!worker||!worker.enabled||worker.auth_rev!==e.auth_rev||worker.session_hash!==e.session_hash||worker.session_gen!==e.generation||Number(worker.heartbeat_until)<=Date.now()||
      !JSON.parse(worker.caps).includes('external'))fail('WORKER_REVOKED');
    const policy=a.snapshot.policies.find(p=>p.task_id===t.id);
    const intent=s.intents[b.intentId];
    const effect=a.snapshot.effects.find(f=>f.effect_key===b.effectKey);
    if(!effect || effect.task_id!==t.id || effect.execution_id!==e.id || effect.payload_hash!==b.payloadHash ||
       effect.state!=='DISPATCHING')fail('EFFECT_PREPARATION_REQUIRED');
    if (!intent || intent.owner!==a.owner || intent.authority!==b.authority || intent.businessRoot!==policy?.business_root ||
        intent.payloadHash!==b.payloadHash || intent.target!==b.target || intent.remainingBudget<(accepting?0:1) || policy.budget!==intent.budget-1 ||
        policy.approval_hash!==intent.approvalHash||policy.approval_grant!==t.grant_rev||policy.approval_generation!==e.generation||policy.approval_until<=Date.now()) fail('INTENT_BINDING_CONFLICT');
    if(a.snapshot.effects.some(f=>f.business_root===intent.businessRoot && f.state==='UNKNOWN'))fail('UNKNOWN_REQUIRES_RECONCILIATION');
    const opId=digest({intentId:b.intentId,step:'primary'});
    const old=s.operations[opId];
    if(!accepting){
      if(old)fail('OPERATION_ALREADY_PREPARED');
      intent.remainingBudget--;
      s.operations[opId]={operationId:opId,authority:b.authority,owner:a.owner,taskId:t.id,intentId:b.intentId,effectKey:b.effectKey,requestHash:b.payloadHash,
        state:'DISPATCHING',receipt:null,costStatus:'RESERVED',preparedMs:Date.now()};
      return {state:s,result:{operationId:opId,state:'DISPATCHING'}};
    }
    if(!old)fail('OPERATION_NOT_REGISTERED');
    if(old.state!=='DISPATCHING'||old.authority!==b.authority||old.owner!==a.owner||old.taskId!==t.id||old.effectKey!==b.effectKey||old.requestHash!==b.payloadHash)
      fail('OPERATION_ALREADY_CONSUMED');
    s.operations[opId]={...old,state:'CONFIRMED_SUCCESS',receipt:digest({opId,accepted:true}),costStatus:'SYNTHETIC_NO_CHARGE',acceptedMs:Date.now()};
    return {state:s,result:s.operations[opId]};
  }
  if (action === 'operation.lookup') {
    const a=authority(s,b.authority,p.roles.includes('target')?{...p,roles:['control']}:p,b.owner); current(a,b,p);
    const op=s.operations[b.operationId];
    if (!op || op.authority!==b.authority || op.owner!==a.owner) fail('OPERATION_UNKNOWN');
    return {state:s,result:op,readOnly:true};
  }
  if (action === 'close') { admin();s.closed=true;return {state:s,result:{closed:true}}; }
  fail('UNKNOWN_WITNESS_ACTION');
}

function validateProjection(before, after, authority, state, action, proposal) {
  const suffix=action.slice('scheduler.'.length);
  const writers=new Set(['enqueue','authorize','revoke','register','unregister','beat','claim','renew','complete','maintain','control','stopped','resume','setPolicy','grantTask','beginEffect','markSent','settleEffect','bindRuntime','acknowledge',
    'consistency.approve','consistency.reject','consistency.bindUpload','checkpoints.write','checkpoints.clean','checkpoints.initiate','checkpoints.resume','checkpoints.afterBoot','checkpoints.afterNativeStop','security.revoke','security.revokeRoot']);
  if(!writers.has(suffix)&&!eq(before,after))fail('READ_COMMAND_MUTATION');
  const collectionWriters={
    tasks:['enqueue','claim','maintain','complete','control','stopped','resume','grantTask','setPolicy','beginEffect','markSent','settleEffect','acknowledge','bindRuntime','consistency.approve','consistency.reject','consistency.bindUpload','checkpoints.write','checkpoints.clean','checkpoints.initiate','checkpoints.resume','checkpoints.afterBoot','checkpoints.afterNativeStop'],
    workers:['authorize','revoke','register','unregister','beat'],
    executions:['claim','renew','complete','control','stopped','maintain','resume','checkpoints.resume','checkpoints.afterBoot','checkpoints.afterNativeStop'],
    policies:['setPolicy','beginEffect'],effects:['beginEffect','markSent','settleEffect','control','stopped','maintain','claim'],
    artifacts:['complete','consistency.approve','consistency.reject','consistency.bindUpload'],archives:[],grants:['security.revoke'],roots:['security.revokeRoot'],
  };
  for(const [collection,allowed] of Object.entries(collectionWriters))if(!eq(before[collection]??[],after[collection]??[])&&!allowed.includes(suffix))fail('COMMAND_COLLECTION_MISMATCH');
  for (const k of Object.keys(before)) if (!Array.isArray(after[k])) fail('PROJECTION_SCHEMA_MISMATCH');
  for (const old of before.tasks) {
    const n=after.tasks.find(x=>x.id===old.id);
    if (!n || n.owner_id!==old.owner_id || n.request_hash!==old.request_hash || n.cap!==old.cap || n.deadline_ms!==old.deadline_ms || n.revision<old.revision || n.epoch<old.epoch || n.grant_rev<old.grant_rev)
      fail('SECURITY_FACT_REGRESSION');
    if (terminal.has(old.status) && n.status!==old.status) fail('TERMINAL_REGRESSION');
    if(terminal.has(old.status)&&(n.result_hash!==old.result_hash||n.epoch!==old.epoch||n.current_id!==old.current_id))fail('TERMINAL_FACT_REGRESSION');
    if(action==='scheduler.complete'&&!eq(old,n)){
      if(proposal.proof?.taskId!==old.id)fail('COMPLETE_RESOURCE_MISMATCH');
      if(Object.keys(old).some(k=>!['status','revision','result_hash'].includes(k)&&!eq(old[k],n[k])))fail('COMPLETE_TASK_MUTATION');
    }
    if(['scheduler.consistency.approve','scheduler.consistency.reject','scheduler.consistency.bindUpload'].includes(action)&&!eq(old,n)&&
      (old.id!==proposal.artifactTaskId||Object.keys(old).some(k=>k!=='revision'&&!eq(old[k],n[k]))))fail('ARTIFACT_TASK_MUTATION');
    if(['scheduler.markSent','scheduler.settleEffect'].includes(action)&&!eq(old,n)&&
      (old.id!==proposal.effectTaskId||Object.keys(old).some(k=>k!=='revision'&&!eq(old[k],n[k]))))fail('EFFECT_TASK_MUTATION');
    if(n.status==='SUCCEEDED'&&old.status!=='SUCCEEDED'&&action!=='scheduler.complete')fail('SUCCESS_REQUIRES_COMPLETION');
    if(action==='scheduler.complete'&&n.status!==old.status&&(proposal.proof?.taskId!==n.id||old.status!=='RUNNING'||n.status!=='SUCCEEDED'))fail('COMPLETE_RESOURCE_MISMATCH');
    if(['scheduler.control','scheduler.resume','scheduler.grantTask','scheduler.setPolicy'].includes(action)&&!eq(old,n)&&proposal.target!==old.id)fail('COMMAND_RESOURCE_MISMATCH');
    if(action==='scheduler.setPolicy'&&Object.keys(old).some(k=>k!=='revision'&&!eq(old[k],n[k])))fail('POLICY_TASK_MUTATION');
    if(action==='scheduler.grantTask'&&Object.keys(old).some(k=>!['revision','enabled','grant_rev'].includes(k)&&!eq(old[k],n[k])))fail('GRANT_TASK_MUTATION');
    if(n.grant_rev!==old.grant_rev&&action!=='scheduler.grantTask')fail('AUTHORIZATION_ACTION_MISMATCH');
    if(n.status!==old.status&&!['scheduler.claim','scheduler.maintain','scheduler.complete','scheduler.control','scheduler.stopped','scheduler.resume',
      'scheduler.checkpoints.resume','scheduler.checkpoints.afterBoot','scheduler.checkpoints.afterNativeStop'].includes(action))fail('TASK_TRANSITION_ACTION_MISMATCH');
    if(denied(authority,n))validateDeniedChange(before,after,old,n,action,state,authority.authority);
  }
  for (const t of after.tasks) if (t.owner_id!==authority.owner) fail('CROSS_OWNER_PROJECTION');
  if(after.tasks.length>before.tasks.length && action!=='scheduler.enqueue')fail('UNAUTHORIZED_TASK_CREATION');
  for(const t of after.tasks)if(!before.tasks.some(x=>x.id===t.id)&&(proposal.target!==t.id||t.status!=='QUEUED'||t.epoch!==0||t.grant_rev!==1))fail('NEW_TASK_PROPOSAL_MISMATCH');
  for(const w of after.workers){const old=before.workers.find(x=>x.id===w.id);
    if(w.owner_id!==authority.owner)fail('WORKER_OWNER_MISMATCH');
    if(!old&&(!['authorize'].includes(suffix)||proposal.target!==w.id||w.auth_rev!==1))fail('NEW_WORKER_PROPOSAL_MISMATCH');
    if(old&&['authorize','revoke','register'].includes(suffix)&&!eq(old,w)&&proposal.target!==w.id)fail('WORKER_RESOURCE_MISMATCH');
    if(old&&w.auth_rev<old.auth_rev)fail('WORKER_AUTH_REGRESSION');
  }
  for (const old of before.effects) {
    const n=after.effects.find(x=>x.effect_key===old.effect_key);
    if (!n || (old.state==='CONFIRMED_SUCCESS' && n.state!==old.state) ||
      (['SENT','DISPATCHING','UNKNOWN'].includes(old.state) && n.state==='UNSENT')||(old.state==='UNKNOWN'&&['SENT','DISPATCHING'].includes(n.state))) fail('OPERATION_REGRESSION');
    if(['scheduler.markSent','scheduler.settleEffect'].includes(action)&&!eq(old,n)&&
      (old.effect_key!==proposal.effectKey||Object.keys(old).some(k=>!['state','receipt'].includes(k)&&!eq(old[k],n[k]))))fail('EFFECT_RESOURCE_MISMATCH');
    if(action==='scheduler.settleEffect'&&!eq(old,n)&&(n.state!==proposal.effectOutcome||n.receipt!==proposal.effectReceipt))fail('EFFECT_RECEIPT_BINDING');
    if(action==='scheduler.markSent'&&!eq(old,n)&&(n.state!=='SENT'||n.receipt!==old.receipt))fail('EFFECT_RECEIPT_BINDING');
  }
  for(const old of before.executions){const n=after.executions.find(x=>x.id===old.id);if(!n||n.token_hash!==old.token_hash||n.epoch!==old.epoch||n.task_id!==old.task_id||n.worker_id!==old.worker_id||
    (old.status==='FENCED'&&n.status!=='FENCED')||(old.status==='SUCCEEDED'&&n.status!==old.status))fail('EXECUTION_FACT_REGRESSION');
    if(action==='scheduler.complete'&&!eq(old,n)&&(old.id!==proposal.proof?.executionId||Object.keys(old).some(k=>k!=='status'&&!eq(old[k],n[k]))))fail('COMPLETE_EXECUTION_MUTATION');}
  for(const artifact of before.artifacts)if(!after.artifacts.some(a=>a.id===artifact.id))fail('ARTIFACT_FACT_REGRESSION');
  for(const artifact of after.artifacts){
    const old=before.artifacts.find(a=>a.id===artifact.id);
    if(old&&!eq(old,artifact)){
      const mutable=action==='scheduler.consistency.bindUpload'?['upload_id']:['approval_id','approval_hash','approval_until','approval_revision'];
      if(!['scheduler.consistency.approve','scheduler.consistency.reject','scheduler.consistency.bindUpload'].includes(action)||artifact.id!==proposal.artifactId)fail('ARTIFACT_RESOURCE_MISMATCH');
      if(Object.keys(old).some(k=>!mutable.includes(k)&&!eq(old[k],artifact[k])))fail('ARTIFACT_FACT_REGRESSION');
      if(old.upload_id&&artifact.upload_id!==old.upload_id)fail('ARTIFACT_UPLOAD_BINDING_IMMUTABLE');
    }
    if(!old){
      const task=after.tasks.find(t=>t.id===artifact.task_id),execution=after.executions.find(e=>e.id===artifact.execution_id);
      if(action!=='scheduler.complete'||artifact.task_id!==proposal.proof?.taskId||artifact.execution_id!==proposal.proof?.executionId||
        !task||!execution||task.status!=='SUCCEEDED'||execution.status!=='SUCCEEDED'||artifact.owner_id!==authority.owner||
        artifact.result_hash!==task.result_hash||artifact.grant_rev!==task.grant_rev||artifact.generation!==execution.generation||
        artifact.upload_id||artifact.approval_id||artifact.approval_hash||Number(artifact.approval_until??0)!==0||Number(artifact.approval_revision)!==0)fail('CANDIDATE_BINDING_INVALID');
    }
  }
  for(const fx of after.effects)if(['CONFIRMED_SUCCESS','CONFIRMED_FAILURE'].includes(fx.state) &&
    !Object.values(state.operations).some(op=>op.owner===authority.owner&&op.authority===authority.authority&&op.effectKey===fx.effect_key&&op.state===fx.state&&
      createHash('sha256').update(op.receipt).digest('hex')===fx.receipt))fail('AUTHENTICATED_EFFECT_RECEIPT_REQUIRED');
  for(const fx of after.effects)if(fx.state==='UNKNOWN')for(const op of Object.values(state.operations))
    if(op.authority===authority.authority&&op.owner===authority.owner&&op.effectKey===fx.effect_key&&op.state==='DISPATCHING')op.state='UNKNOWN';
  for (const old of before.archives) if (!after.archives.some(x=>eq(x,old))) fail('ARCHIVE_RECEIPT_REGRESSION');
  for (const old of before.grants) {
    const n=after.grants.find(x=>x.id===old.id);
    if (!n || n.revision<old.revision || (old.revoked && !n.revoked)) fail('AUTHORIZATION_REGRESSION');
  }
  for (const policy of after.policies) {
    if (policy.asset_id) fail('MANAGED_SOURCE_RELEASE_UNAVAILABLE');
    if (policy.business_root && !Object.values(state.intents).some(i=>i.authority===authority.authority &&
        i.owner===authority.owner && i.businessRoot===policy.business_root && i.target===policy.provider)) fail('INDEPENDENT_DECISION_REQUIRED');
  }
  if (after.roots.length || after.grants.length) fail('MANAGED_FILE_RELEASE_UNAVAILABLE');
}

function taskBindings(snapshot,id){
  const artifacts=snapshot.artifacts.filter(a=>a.task_id===id),ids=new Set(artifacts.map(a=>a.id));
  return {executions:snapshot.executions.filter(e=>e.task_id===id),effects:snapshot.effects.filter(e=>e.task_id===id),
    policies:snapshot.policies.filter(p=>p.task_id===id),artifacts,archives:snapshot.archives.filter(a=>ids.has(a.artifact_id)),
    grants:snapshot.grants.filter(g=>g.task_id===id)};
}
function unsettledRevocation(a){return a.snapshot.tasks.some(t=>!!t.enabled&&a.denies[t.id]?.revoked&&Number(t.grant_rev)<=Number(a.denies[t.id].grantRevision));}
function validateDeniedChange(before,after,old,n,action,state,authorityId){
  const a=taskBindings(before,old.id),b=taskBindings(after,old.id);
  // A durable denial blocks the affected task, not an unrelated unchanged projection.
  if(eq(old,n)&&eq(a,b))return;
  if(action==='scheduler.settleEffect'||action==='scheduler.markSent'){
    if(Object.keys(old).some(k=>k!=='revision'&&!eq(old[k],n[k]))||!eq({...a,effects:[]},{...b,effects:[]}))fail('TASK_DENIED');
    for(const fx of b.effects){const previous=a.effects.find(e=>e.effect_key===fx.effect_key);
      if(!previous||Object.keys(previous).some(k=>!['state','receipt'].includes(k)&&!eq(previous[k],fx[k])))fail('TASK_DENIED');
      if(eq(previous,fx))continue;
      if(action==='scheduler.markSent'&&fx.state==='SENT'&&previous.state==='DISPATCHING'&&Object.values(state.operations).some(op=>op.authority===authorityId&&op.owner===fx.owner_id&&op.taskId===fx.task_id&&op.effectKey===fx.effect_key&&['CONFIRMED_SUCCESS','CONFIRMED_FAILURE'].includes(op.state)))continue;
      if(fx.state==='UNKNOWN'&&['DISPATCHING','SENT','UNKNOWN'].includes(previous.state))continue;
      if(!['CONFIRMED_SUCCESS','CONFIRMED_FAILURE'].includes(fx.state)||!Object.values(state.operations).some(op=>op.authority===authorityId&&
        op.owner===fx.owner_id&&op.taskId===fx.task_id&&op.effectKey===fx.effect_key&&op.state===fx.state&&op.receipt&&createHash('sha256').update(op.receipt).digest('hex')===fx.receipt))fail('TASK_DENIED');
    }
    return;
  }
  const cleanup=new Set(['scheduler.control','scheduler.stopped','scheduler.maintain','scheduler.grantTask',
    'scheduler.security.revoke','scheduler.consistency.reject','scheduler.checkpoints.clean',
    'scheduler.checkpoints.afterBoot','scheduler.checkpoints.afterNativeStop']);
  if(!cleanup.has(action)||n.status==='SUCCEEDED'&&old.status!=='SUCCEEDED'||n.result_hash!==old.result_hash||Number(n.enabled)>Number(old.enabled))fail('TASK_DENIED');
  const closing=['CANCELLED','CANCELLING','PAUSED','PAUSING','FAILED','EXPIRED'];
  const disableOnly=n.status===old.status&&n.enabled===0&&old.enabled===1&&n.epoch===old.epoch&&n.current_id===old.current_id;
  if(!eq(old,n)&&!closing.includes(n.status)&&!disableOnly)fail('TASK_DENIED');
  if(!eq(a.policies,b.policies)||!eq(a.archives,b.archives))fail('TASK_DENIED');
  for(const x of b.executions){const previous=a.executions.find(e=>e.id===x.id);
    if(!previous||Number(x.lease_until)>Number(previous.lease_until)||x.status==='ACTIVE'&&previous.status!=='ACTIVE'||
      Object.keys(previous).some(k=>!['status','lease_until'].includes(k)&&!eq(previous[k],x[k])))fail('TASK_DENIED');}
  for(const x of b.effects){const previous=a.effects.find(e=>e.effect_key===x.effect_key);
    if(!previous||Object.keys(previous).some(k=>!['state','receipt'].includes(k)&&!eq(previous[k],x[k]))||!['UNKNOWN','CONFIRMED_SUCCESS','CONFIRMED_FAILURE'].includes(x.state)&&!eq(previous,x))fail('TASK_DENIED');}
  for(const x of b.artifacts){const previous=a.artifacts.find(e=>e.id===x.id);
    if(!previous||!eq(previous,x)&&(action!=='scheduler.consistency.reject'||x.approval_id||x.approval_hash||Number(x.approval_until??0)>0))fail('TASK_DENIED');}
  for(const x of b.grants){const previous=a.grants.find(e=>e.id===x.id);if(!previous||!eq(previous,x)&&(!x.revoked||Number(x.revision)<Number(previous.revision)))fail('TASK_DENIED');}
}
