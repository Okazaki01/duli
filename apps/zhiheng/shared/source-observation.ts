import {z} from 'zod';
import type {WorkflowDefinition} from './workflows';
const fields={name:z.string().trim().min(2).max(80),mode:z.enum(['off','observe']).default('off'),operationId:z.string().uuid()};
export const observationSourceInputSchema=z.discriminatedUnion('kind',[
 z.strictObject({...fields,kind:z.literal('local-note'),noteId:z.string().uuid()}),
 z.strictObject({...fields,kind:z.literal('official-page'),url:z.string().trim().max(1000),publicDns:z.boolean().default(false)})
]);
export type ObservationSourceInput=z.infer<typeof observationSourceInputSchema>;
export type ObservationSource={id:string;name:string;kind:'local-note'|'official-page';noteId?:string;url?:string;publicDns?:boolean;mode:'off'|'observe';revision:number;createdAt:string;checkSequence:number;health:'idle'|'checking'|'healthy'|'unavailable'|'revisited'|'conflict';message:string;lastCheckedAt?:string;lastSuccessAt?:string;lastChangedAt?:string;currentEventId?:string;cursor?:string;observedVersions:number};
export type ObservationEvent={id:string;sourceId:string;sourceName:string;sourceKind:ObservationSource['kind'];sourceLocator:string;kind:'baseline'|'changed';version:string;contentHash:string;title:string;observedAt:string;chars:number;disposition:'pending'|'dismissed'|'workflow-created'|'handoff-pending';workflowId?:string;decisionAt?:string;decisionNote?:string};
export type ObservationHandoffPreview={id:string;eventId:string;sourceRevision:number;createdAt:string;expiresAt:string;title:string;goal:string;templateId:string|null;templateRevision:number|null;templateName:string;start:number;length:number;excerpt:string;sourceText:string;payloadHash:string;fixedAssignments:{title:string;agentId:string;agentName?:string}[]};
export type ObservationEventDetail={event:ObservationEvent;text:string;current:boolean;pendingHandoff?:ObservationHandoffPreview};
export type ObservationState={sources:ObservationSource[];events:ObservationEvent[];notes:{id:string;title:string;subject:string;revision:number}[];templates:{id:string;title:string;revision:number}[];notice:string};
export const observationHandoffInputSchema=z.strictObject({title:z.string().trim().min(2).max(100),goal:z.string().trim().min(2).max(600),templateId:z.string().uuid().nullable(),start:z.number().int().min(0).max(50000),length:z.number().int().min(1).max(400)});
export type ObservationHandoffInput=z.infer<typeof observationHandoffInputSchema>;
export type ObservationHandoffResult={event:ObservationEvent;workflow:WorkflowDefinition};
