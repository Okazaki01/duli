import{randomUUID,createHash}from'node:crypto';
import{mkdirSync}from'node:fs';
import{join}from'node:path';
import{createStore}from'../../apps/zhiheng/server/storage';
import{feedbackService}from'../../apps/zhiheng/server/modules/feedback';
import{repairWorkspaceService}from'../../apps/zhiheng/server/modules/repair-workspace';
import{deliveryEvidenceProvider}from'../../apps/zhiheng/server/modules/repair-delivery/evidence';
import{repairDeliveryService}from'../../apps/zhiheng/server/modules/repair-delivery';
import{deliveryProjectionSource}from'../../apps/zhiheng/server/modules/repair-delivery/projection';

/** Isolated synthetic authorization with the actual JSON executor and delivery-domain checks. */
export async function createLocalProjectionFixture(directory:string,key:Buffer){
 mkdirSync(directory,{recursive:true});const store=createStore(join(directory,'study.db'));
 const feedback=feedbackService(store,key,{authorizeDecision(){},async checkBinding(){},checkBindingSync(){}});
 const ticket=feedback.create({operationId:randomUUID(),title:'S63 本机合成反馈',description:'S63_PRIVATE_FEEDBACK_DESCRIPTION',steps:'合成步骤',expected:'合成结果',actual:'合成现象'});
 const binding={ticketId:ticket.id,ticketRevision:1,grantId:randomUUID(),sourceDigest:'a'.repeat(64),documentHash:'b'.repeat(64)};
 const draft=feedback.createProposal(binding,{operationId:randomUUID(),snapshotHash:binding.documentHash,title:'S63 合成候选',diagnosis:'S63_PRIVATE_PROPOSAL_DIAGNOSIS',changes:[{area:'theme',description:'合成配置字段修改'}],validationPlan:'使用固定JSON断言进行合成验证。',risks:''},()=>{});
 let proposal=await feedback.decide(draft.id,{operationId:randomUUID(),revision:1,contentHash:draft.contentHash,decision:'approved',note:'S63_PRIVATE_APPROVAL_NOTE'});
 const repairs=repairWorkspaceService(store,key,{dataDir:join(directory,'repair-workspaces'),sessionId:randomUUID(),sessionActive:()=>true,proposal:feedback.executionProposal,ticket:id=>feedback.detail(id).ticket,authorize(){}});
 const bytes=Buffer.from('{"theme":"old"}');
 const workspace=await repairs.create({operationId:randomUUID(),proposalId:proposal.id,decisionRevision:proposal.decisionRevision,contentHash:proposal.contentHash,filename:'synthetic-settings.json',contentBase64:bytes.toString('base64'),sourceHash:createHash('sha256').update(bytes).digest('hex')});
 const contract=await repairs.preview(workspace.id,{operationId:randomUUID(),revision:1,operations:[{pointer:'/theme',value:'dark'}],assertions:[{pointer:'/theme',kind:'equals',expected:'dark'}]});
 repairs.approve(contract.id,{operationId:randomUUID(),payloadHash:contract.payloadHash,acknowledge:true});
 const run=await repairs.execute(contract.id,{operationId:randomUUID(),payloadHash:contract.payloadHash,acknowledge:true});
 if(run.status!=='passed')throw Error('SYNTHETIC_JSON_EXECUTION_FAILED');
 proposal=feedback.verify(proposal.id,{operationId:randomUUID(),revision:proposal.decisionRevision,contentHash:proposal.contentHash,result:'passed',version:'synthetic-validation',notes:'S63_PRIVATE_VERIFICATION_NOTE',acknowledge:true});
 const provider=deliveryEvidenceProvider({feedback,repairs,sources:{deliveryRows:()=>[]} as any,code:{} as any});
 const deliveries=repairDeliveryService(store,key,{...provider,authorize(){},runtime:{version:'0.41.0',packaged:false,edition:'web',startedAt:new Date().toISOString()}});
 const preview=deliveries.preview({proposalId:proposal.id,evidence:{kind:'json',runId:run.id},title:'S63 合成交付',summary:'S63_PRIVATE_DELIVERY_SUMMARY',targetVersion:'0.99.0'});
 const delivered=deliveries.create({operationId:randomUUID(),previewId:preview.id,payloadHash:preview.payloadHash,acknowledge:true});
 const projection=deliveryProjectionSource(feedback,deliveries);
 return{store,key,feedback,repairs,deliveries,projection,ticket,proposalId:proposal.id,deliveryId:delivered.record.id,
  failVerification(){const current=feedback.executionProposal(proposal.id);return feedback.verify(proposal.id,{operationId:randomUUID(),revision:current.decisionRevision,contentHash:current.contentHash,result:'failed',version:'synthetic-later-check',notes:'S63_PRIVATE_LATER_NOTE',acknowledge:true});},
  async close(){await repairs.close();store.close();}};
}
