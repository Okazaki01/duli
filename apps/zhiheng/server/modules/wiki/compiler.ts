import {createHash} from 'node:crypto';
import {sourceContainsQuote} from '../ai-tutor';
import {layaLabels,layaRevision,wikiThreshold,wikiMaterialSchema,wikiClaimsSchema,
  type ClaimCheck,type CompiledWiki,type WikiClaim,type LayaLabel} from '../../../shared/wiki';

const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const reviewVersion='wiki-laya-choice-v1';
export function compileWiki(input:unknown,draft:unknown):CompiledWiki{
  const material=wikiMaterialSchema.parse(input),claims=wikiClaimsSchema.parse(draft);
  const sections=new Map<string,WikiClaim[]>();
  for(const c of claims){const list=sections.get(c.section)??[];list.push(c);sections.set(c.section,list);}
  const lines=['# '+material.title,'',material.subject+' · '+material.asOf,'',material.scope];
  for(const [section,items] of sections){
    lines.push('','## '+section,'');
    for(const c of items)lines.push('- '+c.text+(c.citations.length?' '+c.citations.map(s=>'〔'+s.sourceId+'〕').join(''):''));
  }
  lines.push('','## 来源','');
  for(const s of material.sources)lines.push('- 〔'+s.id+'〕 '+s.title+' · '+s.locator+(s.sourceVersion?' · '+s.sourceVersion:'')+(s.url?' · '+s.url:''));
  return {...material,claims,markdown:lines.join('\n'),digest:hash(JSON.stringify({material,claims}))};
}

export type LayaRow={id:string;state:string};
export type LayaResult={id:string;inputTokens:number;truncated:boolean;choice?:LayaLabel;probabilities?:Record<LayaLabel,number>;latencyMs?:number};
export type WikiJudge=(rows:LayaRow[],signal?:AbortSignal)=>Promise<LayaResult[]>;
type ReviewPage={id:string;compiled:CompiledWiki;previous?:Record<string,ClaimCheck>};

function prepare(page:CompiledWiki,claim:WikiClaim){
  const sources=new Map(page.sources.map(s=>[s.id,s]));
  const selected=[...new Set(claim.citations.map(c=>c.sourceId))].map(id=>sources.get(id));
  const complete=selected.length>0&&selected.every(s=>s!==undefined);
  const quoteOk=complete&&claim.citations.every(c=>sourceContainsQuote(sources.get(c.sourceId)!.text,c.quote));
  const parts=selected.flatMap(s=>s?[
    `来源：${s.title}；定位：${s.locator}${s.sourceVersion?'；资料版本：'+s.sourceVersion:''}；发布日期：${s.documentDate||'未提供'}；施行日期：${s.effectiveDate||'未提供'}\n资料内容：${s.text}`
  ]:[]);
  const state=parts.join('\n')+`\n题设时点：${page.asOf}\n题设：${page.title} / ${claim.section}。 ${page.scope}\n待判断主张：${claim.text}`;
  const key=hash(JSON.stringify([reviewVersion,layaRevision,wikiThreshold,page.subject,state,selected,claim.citations]));
  return {complete,quoteOk,state,key};
}
export function validateLayaRows(input:LayaRow[],results:LayaResult[]){
  const expected=new Set(input.map(i=>i.id));
  if(results.length!==expected.size)throw Error('WIKI_LAYA_PROTOCOL');
  for(const r of results){
    if(!r||!expected.delete(r.id)||!Number.isSafeInteger(r.inputTokens)||r.inputTokens<1||typeof r.truncated!=='boolean')throw Error('WIKI_LAYA_PROTOCOL');
    if(r.truncated)continue;
    if(!r.choice||!layaLabels.includes(r.choice)||!r.probabilities||Object.keys(r.probabilities).length!==layaLabels.length||typeof r.latencyMs!=='number'||!Number.isFinite(r.latencyMs)||r.latencyMs<0)throw Error('WIKI_LAYA_PROTOCOL');
    const values=layaLabels.map(k=>r.probabilities![k]);
    if(values.some(p=>!Number.isFinite(p)||p<0||p>1)||Math.abs(values.reduce((a,b)=>a+b,0)-1)>0.001)throw Error('WIKI_LAYA_PROTOCOL');
  }
}
/** Account for every compiled claim; cache reuse requires the exact evidence, prompt and checkpoint. */
export async function checkCompiledWikis(pages:ReviewPage[],judge:WikiJudge,signal?:AbortSignal){
  const results=new Map<string,Record<string,ClaimCheck>>(),pending=new Map<string,{pageId:string;claimId:string;key:string;quoteOk:boolean}>();
  const rows:LayaRow[]=[];
  for(const page of pages){
    if(results.has(page.id))throw Error('WIKI_DUPLICATE_PAGE');
    const checks:Record<string,ClaimCheck>=Object.create(null);results.set(page.id,checks);
    for(const claim of page.compiled.claims){
      const {complete,quoteOk,state,key}=prepare(page.compiled,claim),old=page.previous?.[claim.id];
      if(old?.key===key&&(old.choice!==null||old.inputTokens!==undefined||!complete)){checks[claim.id]=old;continue;}
      if(!complete){checks[claim.id]={key,quoteOk:false,choice:null,probabilities:null,priority:'review',reason:'缺少对应来源'};continue;}
      const id=String(rows.length+1);rows.push({id,state});pending.set(id,{pageId:page.id,claimId:claim.id,key,quoteOk});
    }
  }
  if(rows.length){
    const output=await judge(rows,signal);validateLayaRows(rows,output);
    for(const r of output){
      const {pageId,claimId,key,quoteOk}=pending.get(r.id)!;
      const routine=quoteOk&&!r.truncated&&r.choice==='supported'&&r.probabilities!.supported>=wikiThreshold;
      const reason=!quoteOk?'短引未匹配原文':r.truncated?'证据超过模型可读范围':r.choice==='contradicted'?'模型提示与依据矛盾':
        r.choice==='not_stated'?'模型提示依据未说明':!routine?'支持分数偏低':'引文已匹配，模型倾向支持';
      results.get(pageId)![claimId]={key,quoteOk,choice:r.truncated?null:r.choice!,probabilities:r.truncated?null:r.probabilities!,
        inputTokens:r.inputTokens,latencyMs:r.latencyMs,priority:routine?'routine':'review',reason};
    }
  }
  return results;
}
export function localCheckPending(page:CompiledWiki){
  return Object.fromEntries(page.claims.map(c=>{
    const {key,quoteOk,complete}=prepare(page,c);
    const reason=!complete?'缺少对应来源':!quoteOk?'短引未匹配原文':'等待本机模型复核';
    return [c.id,{key,quoteOk,choice:null,probabilities:null,reason,priority:'review'} satisfies ClaimCheck];
  }));
}
