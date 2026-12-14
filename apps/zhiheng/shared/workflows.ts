import {z} from 'zod';
import {rehearsalSchema,type AgentProfile,type AgentAvailability,type WorkItemView} from './workforce';
import type {HarnessProject} from './harness';
export const flowNodeSchema=z.strictObject({id:z.string().uuid(),title:z.string().trim().min(2).max(60),kind:z.enum(['agent','human-review']),instruction:z.string().trim().min(2).max(600),selection:z.enum(['fixed','auto']),agentId:z.string().uuid().nullable(),output:z.enum(['response','candidates']),x:z.number().finite().min(-5000).max(5000),y:z.number().finite().min(-5000).max(5000)});
// Optional for existing definitions/run snapshots: missing ports mean out → in.
// Do not materialize defaults into old snapshots or change their bound hashes.
export const flowEdgeSchema=z.strictObject({id:z.string().uuid(),from:z.string().uuid(),to:z.string().uuid(),fromPort:z.enum(['out','out-slot-2','out-slot-3','out-slot-4']).optional(),toPort:z.enum(['in','in-slot-2','in-slot-3','in-slot-4']).optional(),source:z.enum(['response','candidates']),maxChars:z.number().int().min(50).max(1000)});
export const workflowInputSchema=z.strictObject({title:z.string().trim().min(2).max(100),goal:z.string().trim().min(2).max(600),sourceText:z.string().trim().max(600),projectId:z.string().uuid().nullable(),mode:z.enum(['live','local-rehearsal']),rehearsal:rehearsalSchema.nullable(),nodes:z.array(flowNodeSchema).min(2).max(12),edges:z.array(flowEdgeSchema).min(1).max(24)});
export type WorkflowInput=z.infer<typeof workflowInputSchema>;
export type FlowNode=z.infer<typeof flowNodeSchema>;
export type FlowEdge=z.infer<typeof flowEdgeSchema>;
export type WorkflowDefinition=WorkflowInput&{id:string;revision:number;createdAt:string;updatedAt:string};
export type FlowMatch={engine?:'dsh'|'openhands';nodeId:string;agentId:string;agentRevision:number;name:string;mode:'live'|'local-rehearsal';providerName?:string;model?:string;reason:string;tools:string[]};
export type FlowInputReference={nodeId:string;title:string;source:'response'|'candidates';text:string;fullText?:string;originalChars:number;sentChars:number;truncated:boolean;digest:string;candidateIds:string[]};
export type FlowReview={nodeId:string;digest:string;decision:'approve'|'reject';note:string;at:string};
export type WorkflowRunSummary={id:string;workflowId:string;definitionRevision:number;title:string;mode:WorkflowInput['mode'];createdAt:string;cancelled:boolean;cancelReason?:string};
export type FlowNodeView={node:FlowNode;status:string;reason?:string;match?:FlowMatch;workItem?:WorkItemView;inputs:FlowInputReference[];review?:FlowReview;reviewTarget?:{digest:string;inputs:FlowInputReference[]};canPrepare:boolean;canReview:boolean};
export type WorkflowRunView={run:WorkflowRunSummary;definition:WorkflowDefinition;nodes:FlowNodeView[];status:string;readyNodeIds:string[]};
export type WorkflowsState={workflows:WorkflowDefinition[];runs:WorkflowRunSummary[];agents:(AgentProfile&{availability:AgentAvailability})[];projects:HarnessProject[]};
export type WorkflowRunPreview={id:string;workflowId:string;definitionRevision:number;payloadHash:string;expiresAt:string;matches:FlowMatch[];notices:string[]};
