import type{feedbackService}from'../feedback';
import type{repairDeliveryService}from'./index';
import{fingerprint}from'../harness/protocol';
import{projectionSnapshotSchema,type ProjectionSnapshot,type ProjectionOptions}from'../../../../../packages/contracts/src/feedback-projection';
export function deliveryProjectionSource(feedback:ReturnType<typeof feedbackService>,deliveries:ReturnType<typeof repairDeliveryService>){
 function capture(source:ProjectionSnapshot['source'],proposalId:string,deliveryId?:string):ProjectionSnapshot{
  const detail=feedback.detail(source.ticketId),proposal=detail.proposals.find(row=>row.id===proposalId);
  if(!proposal||detail.ticket.revision<source.revision)throw Error('PROJECTION_SOURCE_UNAVAILABLE');
  const view=deliveryId?deliveries.inspect(deliveryId):undefined;
  if(view&&(view.record.facts.ticketId!==source.ticketId||view.record.facts.proposalId!==proposalId))throw Error('PROJECTION_SOURCE_MISMATCH');
  const runtime=view?.runtime??deliveries.runtimeInfo();
  return projectionSnapshotSchema.parse({source,localTicket:{id:detail.ticket.id,revision:detail.ticket.revision,status:detail.ticket.status},
   approval:{id:proposal.id,revision:proposal.decisionRevision,decision:proposal.decision,ticketRevision:proposal.ticketRevision,contentHash:proposal.contentHash,
    verification:proposal.verification?{result:proposal.verification.result,version:proposal.verification.version,at:proposal.verification.at,source:proposal.verification.source}:null},
   delivery:view?{id:view.record.id,revision:view.record.revision,status:view.record.status,proposalId:view.record.facts.proposalId,proposalRevision:view.record.facts.proposalRevision,
    ticketRevision:view.record.facts.ticketRevision,contentHash:view.record.facts.contentHash,factsHash:view.record.factsHash,kind:view.record.facts.evidence.kind,runId:view.record.facts.evidence.runId,
    beforeHash:view.record.facts.beforeHash,afterHash:view.record.facts.afterHash,evidenceStatus:view.evidenceStatus,targetVersion:view.record.targetVersion,adoption:view.record.adoption?.status??null}:null,
   runtime,observationHash:fingerprint({ticket:detail.ticket,proposal,delivery:view?.fingerprint??null,runtime}),observedAt:new Date().toISOString(),publication:'gated'});
 }
 function options(source:ProjectionSnapshot['source']):ProjectionOptions{
  const detail=feedback.detail(source.ticketId);
  if(detail.ticket.revision<source.revision)throw Error('PROJECTION_SOURCE_UNAVAILABLE');
  return{available:true,source,proposals:detail.proposals.map(proposal=>({id:proposal.id,revision:proposal.decisionRevision,decision:proposal.decision,title:proposal.content.title,
   deliveries:deliveries.state(proposal.id).deliveries.map(view=>({id:view.record.id,revision:view.record.revision,title:view.record.title,evidenceStatus:view.evidenceStatus}))}))};
 }
 return{capture,options};
}
