import { z } from 'zod';
import {projectionPublishSchema,projectionTransitionSchema} from './feedback-projection';

const uuid=z.string().uuid();
const revision=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const text=(minimum:number,maximum:number)=>z.string().trim().min(minimum).max(maximum).refine(value=>!/[\u0000\uD800-\uDFFF]/u.test(value),'内容包含无法保存的字符');
export const FEEDBACK_POLICY={version:'feedback-text-v1',retentionDays:90,purpose:'定位、沟通和处理独砺产品问题',notice:'仅提交本次预览的文字。在线正文保留90天，撤回清除当前在线正文；历史加密备份作为独立恢复点保留，由运维策略单独管理。'} as const;
export const feedbackContentSchema=z.strictObject({title:text(2,120),description:text(10,4000),steps:text(0,3000),expected:text(0,2000),actual:text(0,2000)})
  .refine(value=>Object.values(value).reduce((total,item)=>total+item.length,0)<=12000,'反馈文字总长度超过12000字');
export const feedbackSourceSchema=z.strictObject({ticketId:uuid,revision});
const selected={content:feedbackContentSchema,source:feedbackSourceSchema.optional(),policyVersion:z.literal(FEEDBACK_POLICY.version),confirmSelectedText:z.literal(true)};
export const feedbackCommandSchema=z.discriminatedUnion('kind',[
  projectionPublishSchema,...projectionTransitionSchema.options,
  z.strictObject({kind:z.literal('create'),operationId:uuid,ticketId:uuid,...selected}),
  z.strictObject({kind:z.literal('reopen'),operationId:uuid,ticketId:uuid,expectedRevision:revision,...selected}),
  z.strictObject({kind:z.literal('withdraw'),operationId:uuid,ticketId:uuid,expectedRevision:revision}),
  z.strictObject({kind:z.literal('acknowledge'),operationId:uuid,ticketId:uuid,expectedRevision:revision}),
  z.strictObject({kind:z.literal('process'),operationId:uuid,ticketId:uuid,expectedRevision:revision,status:z.enum(['processing','resolved']),reply:text(1,4000)}),
]);
export const feedbackReceiptSchema=z.strictObject({operationId:uuid,requestHash:z.string().regex(/^[a-f0-9]{64}$/),ticketId:uuid,
  status:z.enum(['APPLIED','REJECTED']),revision:revision.optional(),phase:z.enum(['open','processing','resolved','withdrawn','expired','reported','projection-withdrawn','scope-changed']).optional(),code:z.string().max(100).optional()})
  .superRefine((value,context)=>{if(value.status==='APPLIED'?value.revision===undefined||value.phase===undefined:!value.code)context.addIssue({code:'custom',message:'反馈回执状态不完整'});});
export const feedbackListQuerySchema=z.strictObject({all:z.enum(['0','1']).optional(),before:z.string().refine(value=>/^[1-9][0-9]{0,18}$/.test(value)&&BigInt(value)<=9223372036854775807n,'页码无效').optional()});
export type FeedbackCommand=z.infer<typeof feedbackCommandSchema>;
export type FeedbackContent=z.infer<typeof feedbackContentSchema>;
export type FeedbackReceipt=z.infer<typeof feedbackReceiptSchema>;
export type CloudFeedbackTicket={id:string;ownerId:string;revision:number;status:'open'|'processing'|'resolved'|'withdrawn'|'expired';
  content:FeedbackContent|null;source:z.infer<typeof feedbackSourceSchema>|null;reply:string|null;seenRevision:number;createdAt:string;updatedAt:string;expiresAt:string};
export type CloudFeedbackSummary=Omit<CloudFeedbackTicket,'content'|'source'|'reply'>&{title:string|null};
export type CloudFeedbackEvent={id:string;kind:string;revision:number;status:string;at:string;actorId:string|null;operationId:string|null};
export type FeedbackPending={command:FeedbackCommand;requestHash:string;generation:string;createdAt:string;receipt?:FeedbackReceipt};
export type FeedbackOverview={origin:string;accountId:string;generation:string;items:CloudFeedbackSummary[];nextCursor:string|null;pending:FeedbackPending|null;policy:typeof FEEDBACK_POLICY};
export type FeedbackPreview={id:string;fingerprint:string;command:FeedbackCommand;bytes:number;expiresAt:string;origin:string;accountId:string;generation:string};
