import {z} from 'zod';

const line=z.string().trim().min(1);
const id=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/).refine(s=>!['constructor','prototype'].includes(s));
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s=>{
  const value=Date.parse(s+'T00:00:00Z');
  return Number.isFinite(value)&&new Date(value).toISOString().slice(0,10)===s;
},'请填写有效的业务日期');
export const wikiSubjects=['会计','审计','财务成本管理','税法','经济法','公司战略与风险管理'] as const;
export const wikiSourceSchema=z.object({
  id,title:line,locator:line,text:line,url:z.string().url().regex(/^https?:\/\//i).optional(),
  documentDate:z.string().optional(),effectiveDate:z.string().optional(),
  evidenceId:z.string().regex(/^[a-f0-9]{64}$/).optional(),bookId:z.string().optional(),pdfPage:z.number().int().positive().optional(),
  sourceVersion:z.string().optional(),sourceSha256:z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export const wikiMaterialSchema=z.object({
  title:line,subject:z.enum(wikiSubjects),asOf:date,scope:line,sources:z.array(wikiSourceSchema).min(1),
}).refine(v=>new Set(v.sources.map(s=>s.id)).size===v.sources.length,'来源编号重复');
export const wikiClaimSchema=z.object({id,section:line,text:line,citations:z.array(z.object({sourceId:id,quote:line}))});
export const wikiClaimsSchema=z.array(wikiClaimSchema).min(1).refine(c=>new Set(c.map(x=>x.id)).size===c.length,'结论编号重复');
export type WikiMaterial=z.infer<typeof wikiMaterialSchema>;
export type WikiSource=z.infer<typeof wikiSourceSchema>;
export type WikiClaim=z.infer<typeof wikiClaimSchema>;
export const layaLabels=['supported','contradicted','not_stated'] as const;
export type LayaLabel=(typeof layaLabels)[number];
export const layaRevision='7888aeecb5e80bfde9952292c18de28e974eabc4';
export const layaModel='convaiinnovations/laya-multilingual';
export const layaWeights='9d628fd971b700382ac6f65920a86f149777b2e748e0c955fb3b19695aa8f204';
export const wikiThreshold=0.80;
export type ClaimCheck={
  key:string;quoteOk:boolean;choice:LayaLabel|null;probabilities:Record<LayaLabel,number>|null;
  priority:'routine'|'review';reason:string;inputTokens?:number;latencyMs?:number;
};
export type CompiledWiki=WikiMaterial & {claims:WikiClaim[];markdown:string;digest:string};
export type WikiPage={
  id:string;revision:number;createdAt:string;updatedAt:string;material:WikiMaterial;compiled?:CompiledWiki;
  status:'compiling'|'checking'|'reviewed'|'compile-error'|'check-error';
  provider?:string;model?:string;error?:string;checks:Record<string,ClaimCheck>;
  human:Record<string,{key:string;at:string}>;
};
export type WikiSummary=Pick<WikiPage,'id'|'revision'|'status'|'updatedAt'> & {title:string;subject:string;count:number;flagged:number;checkedByEditor:number};
export type WikiRuntimeStatus={available:boolean;model:string;revision:string;setupCommand:string};
export type WikiPreview={id:string;providerName:string;model:string;material:WikiMaterial;prompt:string;expiresAt:string};
