import {z} from 'zod';

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const ticketText = {
 title:z.string().trim().min(2).max(120),
 description:z.string().trim().min(10).max(4000),
 steps:z.string().trim().max(3000),
 expected:z.string().trim().max(2000),
 actual:z.string().trim().max(2000),
};
const withinTicketLimit = (v:{title:string;description:string;steps:string;expected:string;actual:string}) =>
 v.title.length+v.description.length+v.steps.length+v.expected.length+v.actual.length <= 12000;

export const feedbackCreateSchema = z.strictObject({operationId:z.string().uuid(),...ticketText}).refine(withinTicketLimit);
export const feedbackUpdateSchema = z.strictObject({revision:z.number().int().positive(),...ticketText}).refine(withinTicketLimit);
export const feedbackTransitionSchema = z.strictObject({revision:z.number().int().positive(),operationId:z.string().uuid(),action:z.enum(['withdraw','reopen','resolve'])});
export const proposalInputSchema = z.strictObject({
 operationId:z.string().uuid(),snapshotHash:hashSchema,
 title:z.string().trim().min(2).max(120),diagnosis:z.string().trim().min(10).max(4000),
 changes:z.array(z.strictObject({area:z.string().trim().min(1).max(160),description:z.string().trim().min(2).max(1000)})).min(1).max(10),
 validationPlan:z.string().trim().min(10).max(3000),risks:z.string().trim().max(1500),
});
export const feedbackDecisionSchema = z.strictObject({operationId:z.string().uuid(),revision:z.number().int().positive(),contentHash:hashSchema,decision:z.enum(['approved','rejected']),note:z.string().trim().max(1500)});
export const feedbackVerificationSchema = z.strictObject({operationId:z.string().uuid(),revision:z.number().int().positive(),contentHash:hashSchema,result:z.enum(['passed','failed','unknown']),version:z.string().trim().min(1).max(120),notes:z.string().trim().max(1500),acknowledge:z.literal(true)});

export type FeedbackTicket = {
 id:string;revision:number;title:string;description:string;steps:string;expected:string;actual:string;
 status:'open'|'withdrawn'|'resolved';createdAt:string;updatedAt:string;
};
export type FeedbackSnapshot = {ticket:FeedbackTicket;digest:string};
export type FeedbackBinding = {ticketId:string;ticketRevision:number;grantId:string;sourceDigest:string;documentHash:string};
export type FeedbackProposal = {
 id:string;ticketId:string;ticketRevision:number;binding:FeedbackBinding;
 content:{title:string;diagnosis:string;changes:{area:string;description:string}[];validationPlan:string;risks:string};
 contentHash:string;createdAt:string;decision:'pending'|'approved'|'rejected';decisionRevision:number;decisionNote?:string;
 verification?:{result:'passed'|'failed'|'unknown';version:string;notes:string;at:string;source:'user-recorded'};
 execution:'not-executed';publication:'not-published';
};
export type FeedbackHistory = {id:string;at:string;entity:'ticket'|'proposal';action:string;value:FeedbackTicket|FeedbackProposal};
export type FeedbackDetail = {ticket:FeedbackTicket;proposals:FeedbackProposal[];history:FeedbackHistory[];resolution:{proposalId:string;decisionRevision:number}|null};
