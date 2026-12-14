import {z} from 'zod';
import type {WorkflowInput} from './workflows';
const text=(min:number,max:number)=>z.string().trim().min(min).max(max).refine(v=>!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v)&&!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v),'包含不支持或不完整的字符');
export const workshopKinds=['lecture','questions','course','slides','comparison'] as const;
export type WorkshopKind=typeof workshopKinds[number];
export const workshopSourceSelectionSchema=z.discriminatedUnion('kind',[
 z.strictObject({kind:z.literal('event'),eventId:z.string().regex(/^[a-f0-9]{64}$/),start:z.number().int().min(0).max(50000),length:z.number().int().min(1).max(4000)}),
 z.strictObject({kind:z.literal('rule-candidate'),candidateId:z.string().regex(/^[a-f0-9]{64}$/)}),
 z.strictObject({kind:z.literal('textbook'),bookId:z.enum(['accounting','audit','finance','strategy','law','tax']),page:z.number().int().min(1).max(10000),start:z.number().int().min(0).max(50000),length:z.number().int().min(1).max(4000)})
]);
export type WorkshopSourceSelection=z.infer<typeof workshopSourceSelectionSchema>;
export type WorkshopSource={id:string;kind:WorkshopSourceSelection['kind'];title:string;locator:string;version:string;contentHash:string;excerptHash:string;text:string;start:number;length:number;capturedAt:string;eventId?:string;sourceId?:string;bookId?:string;pdfPage?:number;year?:number;quality?:string;sourceBinding?:string;status:'current'|'historical'|'snapshot'|'unavailable';notice:string};
export const workshopCitationSchema=z.strictObject({sourceId:z.string().uuid(),quote:text(2,1000)});
export const workshopTableSchema=z.strictObject({headers:z.array(text(1,60)).min(2).max(5),rows:z.array(z.array(text(0,100)).min(2).max(5)).min(1).max(12)}).refine(t=>t.rows.every(r=>r.length===t.headers.length),'表格列数不一致');
export const workshopSectionSchema=z.strictObject({id:z.string().uuid(),title:text(1,80),body:text(1,5000),notes:text(0,6000),answer:text(0,5000),explanation:text(0,5000),support:z.enum(['source','inference','unverified']),citations:z.array(workshopCitationSchema).max(6),table:workshopTableSchema.optional()});
export type WorkshopSection=z.infer<typeof workshopSectionSchema>;
export const workshopContentSchema=z.strictObject({title:text(2,100),kind:z.enum(workshopKinds),goal:text(2,600),targetYear:z.number().int().min(2026).max(2040).nullable(),scopeNote:text(0,600),sections:z.array(workshopSectionSchema).min(1).max(24)}).superRefine((v,c)=>{if(new Set(v.sections.map(s=>s.id)).size!==v.sections.length)c.addIssue({code:'custom',message:'段落标识重复'});if(JSON.stringify(v).length>60000)c.addIssue({code:'custom',message:'单份草稿过长，请拆分'});});
export type WorkshopContent=z.infer<typeof workshopContentSchema>;
export const workshopPreviewInputSchema=z.strictObject({title:text(2,100),kind:z.enum(workshopKinds),goal:text(2,600),targetYear:z.number().int().min(2026).max(2040).nullable(),scopeNote:text(0,600),sources:z.array(workshopSourceSelectionSchema).max(4),output:z.strictObject({runId:z.string().uuid(),nodeId:z.string().uuid(),channel:z.enum(['response','candidates'])}).nullable()});
export type WorkshopPreviewInput=z.infer<typeof workshopPreviewInputSchema>;
export type WorkshopOrigin={runId:string;nodeId:string;definitionRevision:number;channel:'response'|'candidates';digest:string;mode:string;text:string};
export type WorkshopPreview={id:string;createdAt:string;expiresAt:string;payloadHash:string;content:WorkshopContent;sources:WorkshopSource[];origin?:WorkshopOrigin;warnings:string[]};
export type WorkshopDocument={id:string;revision:number;createdAt:string;updatedAt:string;content:WorkshopContent;sources:WorkshopSource[];origin?:WorkshopOrigin;contentHash:string;sourcesDigest:string};
export type WorkshopReview={id:string;category:'sources'|'correctness'|'layout';revision:number;contentHash:string;sourcesDigest:string;decision:'pass'|'needs-work';note:string;at:string;exportId?:string;artifactHash?:string;layoutVersion?:string;current:boolean};
export type WorkshopExport={id:string;documentId:string;revision:number;format:'md'|'json'|'pptx';filename:string;sha256:string;bytes:number;createdAt:string;contentHash:string;sourcesDigest:string;layoutVersion:string;layoutHash:string;reviewed:boolean};
export type WorkshopView={document:WorkshopDocument;issues:string[];reviews:WorkshopReview[];exports:WorkshopExport[];history:{revision:number;updatedAt:string;title:string}[];allReviewed:boolean};
export type WorkshopPage={titleLines:string[];bodyLines:string[];notes:string;sourceLabels:string[];sectionId:string|null;kind:'cover'|'content'|'sources';bodyY:number;footer:string;table?:z.infer<typeof workshopTableSchema>;tableRowHeights?:number[]};
export type WorkshopLayout={documentId:string;revision:number;contentHash:string;sourcesDigest:string;layoutVersion:string;layoutHash:string;pages:WorkshopPage[]};
export type WorkshopState={documents:{id:string;title:string;kind:WorkshopKind;revision:number;updatedAt:string}[];events:{id:string;title:string;sourceName:string;version:string;chars:number}[];candidates:{id:string;ruleName:string;sourceTitle:string;chars:number;current:boolean}[];runs:{id:string;title:string;mode:string;nodes:{id:string;title:string;channel:'response'|'candidates'}[]}[];books:{id:string;title:string;pages:number;year:number}[];textbooksAvailable:boolean};
export type WorkshopComparison={older:WorkshopSource;newer:WorkshopSource;rows:{kind:'same'|'removed'|'added';text:string}[];notice:string};
export type WorkshopWritingPreview={id:string;documentId:string;revision:number;payloadHash:string;expiresAt:string;workflow:WorkflowInput;notice:string};
export const workshopModelContentSchema=z.strictObject({sections:z.array(z.strictObject({title:text(1,80),body:text(1,5000),notes:text(0,6000).default(''),answer:text(0,5000).default(''),explanation:text(0,5000).default('')})).min(1).max(24)});
