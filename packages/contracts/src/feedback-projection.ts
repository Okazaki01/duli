import {z} from 'zod';
const uuid=z.string().uuid(),revision=z.number().int().positive().max(Number.MAX_SAFE_INTEGER),hash=z.string().regex(/^[a-f0-9]{64}$/);
const label=z.string().min(1).max(120).refine(value=>!/[\u0000\uD800-\uDFFF]/u.test(value),'版本标签包含无法保存的字符');
export const PROJECTION_POLICY={version:'feedback-projection-v1',notice:'仅提交所列批准、验证、交付和运行版本元数据，作为账号本人确认的设备状态快照。在线投影随反馈正文期限管理，撤回投影清除当前快照，保留必要回执与来源版本高水位。'} as const;
export const projectionSnapshotSchema=z.strictObject({
 source:z.strictObject({ticketId:uuid,revision}),
 localTicket:z.strictObject({id:uuid,revision,status:z.enum(['open','resolved','withdrawn'])}),
 approval:z.strictObject({id:uuid,revision,decision:z.enum(['pending','approved','rejected']),ticketRevision:revision,contentHash:hash,
  verification:z.strictObject({result:z.enum(['passed','failed','unknown']),version:label,at:z.string().datetime(),source:z.literal('user-recorded')}).nullable()}),
 delivery:z.strictObject({id:uuid,revision,status:z.enum(['active','withdrawn']),proposalId:uuid,proposalRevision:revision,ticketRevision:revision,
  contentHash:hash,factsHash:hash,kind:z.enum(['json','source']),runId:uuid,beforeHash:hash,afterHash:hash,
  evidenceStatus:z.enum(['current','changed','unavailable']),targetVersion:label,adoption:z.enum(['user-adopted','user-rejected']).nullable()}).nullable(),
 runtime:z.strictObject({version:label,packaged:z.boolean(),edition:z.enum(['desktop','web']),startedAt:z.string().datetime()}),
 observationHash:hash,observedAt:z.string().datetime(),publication:z.literal('gated'),
}).superRefine((value,context)=>{
 if(value.source.ticketId!==value.localTicket.id||value.localTicket.revision<value.source.revision||value.approval.ticketRevision>value.localTicket.revision||
  value.delivery&&(value.delivery.proposalId!==value.approval.id||value.delivery.proposalRevision>value.approval.revision||value.delivery.ticketRevision!==value.approval.ticketRevision||value.delivery.contentHash!==value.approval.contentHash))context.addIssue({code:'custom',message:'状态快照来源关系不一致'});
});
export const projectionPublishSchema=z.strictObject({kind:z.literal('publish-projection'),operationId:uuid,ticketId:uuid,
 expectedRevision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),expectedContentRevision:revision,
 snapshot:projectionSnapshotSchema,policyVersion:z.literal(PROJECTION_POLICY.version),confirmMetadata:z.literal(true)});
export const projectionTransitionSchema=z.discriminatedUnion('kind',[
 z.strictObject({kind:z.literal('withdraw-projection'),operationId:uuid,ticketId:uuid,expectedRevision:revision}),
 z.strictObject({kind:z.literal('acknowledge-projection'),operationId:uuid,ticketId:uuid,expectedRevision:revision}),
]);
export type ProjectionSnapshot=z.infer<typeof projectionSnapshotSchema>;
export type ProjectionState={ticketId:string;ownerId:string;feedbackRevision:number;contentRevision:number;source:{ticketId:string;revision:number}|null;
 canPublish:boolean;revision:number;status:'empty'|'reported'|'projection-withdrawn'|'scope-changed';snapshot:ProjectionSnapshot|null;seenRevision:number;
 reportedAt:string|null;reporter:'owner-reported';localEvidenceStatus?:'matches'|'changed'|'unavailable'|'not-checked';
 events:Array<{id:string;revision:number;kind:string;actorId:string|null;operationId:string|null;at:string}>;nextCursor:string|null};
export type ProjectionOptions={available:boolean;source?:{ticketId:string;revision:number};reason?:string;proposals:Array<{id:string;revision:number;decision:string;title:string;deliveries:Array<{id:string;revision:number;title:string;evidenceStatus:string}>}>};
