import {outputLimitSchema} from './output-limit';
import {z} from 'zod';
import type {WorkflowInput} from './workflows';
export const workflowPlanningInputSchema=z.strictObject({
 title:z.string().trim().min(2).max(100),goal:z.string().trim().min(2).max(600),sourceText:z.string().trim().max(600),
 providerId:z.string().uuid(),agentIds:z.array(z.string().uuid()).max(8),maxOutputTokens:outputLimitSchema.default(null)
});
export type WorkflowPlanningInput=z.infer<typeof workflowPlanningInputSchema>;
export type PlanningAgent={id:string;revision:number;name:string;responsibility:string;candidateExtension:boolean};
export type WorkflowPlanPreview={id:string;input:WorkflowPlanningInput;providerName:string;model:string;agents:PlanningAgent[];bodyJson:string;requestHash:string;payloadHash:string;createdAt:string;expiresAt:string;estimatedInputTokens:number;estimatedCostMicros:number|null;pricingLabel:string;budget:{remainingRequests:number|null;remainingInputTokens:number|null;remainingOutputTokens:number|null;maxOutputTokensPerCall:number|null};warnings:string[]};
export type WorkflowPlanState={id:string;title:string;createdAt:string;providerName:string;model:string;status:'preview'|'running'|'ready'|'invalid'|'cancelled'|'unknown'|'failed'|'interrupted'|'expired';gatewayStatus?:string;runId?:string;cancelRequested:boolean;message:string;error?:string;text:string;reasoning:string;proposal?:WorkflowInput;proposalHash?:string;usage?:{inputTokens:number;outputTokens:number;totalTokens:number}|null;finishReason?:string|null};
export type WorkflowPlanDetail={preview:WorkflowPlanPreview;state:WorkflowPlanState};
export type WorkflowPlanSummary=Pick<WorkflowPlanState,'id'|'title'|'createdAt'|'providerName'|'model'|'status'|'gatewayStatus'|'cancelRequested'|'message'>;
// Model authors tasks and dependencies only; identity, authority and coordinates are assigned locally.
export const proposedGraphSchema=z.strictObject({nodes:z.array(z.strictObject({key:z.string().regex(/^[a-z][a-z0-9_-]{0,19}$/),title:z.string().trim().min(2).max(60),kind:z.enum(['agent','human-review']),instruction:z.string().trim().min(2).max(600),output:z.enum(['response','candidates'])})).min(2).max(8),edges:z.array(z.strictObject({from:z.string().min(1).max(20),to:z.string().min(1).max(20),source:z.enum(['response','candidates'])})).min(1).max(24)});
