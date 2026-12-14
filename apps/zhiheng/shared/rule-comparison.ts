import {z} from 'zod';

export const ruleCheckDate='2026-11-21';
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s=>{
  const ms=Date.parse(s+'T00:00:00Z');return Number.isFinite(ms)&&new Date(ms).toISOString().slice(0,10)===s;
},'日期无效');
const manual=z.strictObject({title:z.string().trim().min(2).max(200),locator:z.string().trim().min(1).max(200),excerpt:z.string().trim().min(4).max(1200),
  from:date,through:date}).refine(v=>v.from<=v.through,'适用日期范围无效');
export const comparisonSchema=z.strictObject({topic:z.enum(['manual','vat-goods','vat-transport']),originalDate:date,revisedDate:date,
  originalSource:manual.optional(),revisedSource:manual.optional()}).refine(v=>v.originalDate<=v.revisedDate,'新版日期应在原题日期之后或同一天')
  .refine(v=>v.topic==='manual'||!(v.originalSource||v.revisedSource),'请选择对应主题的依据');
export type ComparisonInput=z.infer<typeof comparisonSchema>;
export type RuleSource={title:string;locator:string;excerpt:string;from:string;through:string;origin:'official'|'user';url?:string};
export type RuleSide={date:string;source:RuleSource|null};
export type RulePair={original:RuleSide;revised:RuleSide};
export type ComparedAnswer={original:string|null;revised:string|null;originalQuote:string|null;revisedQuote:string|null};

const sources=[
  {from:'2018-05-01',through:'2019-03-31',title:'关于调整增值税税率的通知（财税〔2018〕32号）',locator:'第一条、第六条',
    url:'https://www.chinatax.gov.cn/chinatax/n810341/n810765/n3359382/201804/c3545207/content.html',
    goods:'原适用17%税率的增值税应税销售行为或者进口货物，自2018年5月1日起适用16%税率。',transport:'原适用11%税率的应税销售行为，自2018年5月1日起适用10%税率。'},
  {from:'2019-04-01',through:'2025-12-31',title:'关于深化增值税改革有关政策的公告（2019年第39号）',locator:'第一条、第九条',
    url:'https://tianjin.chinatax.gov.cn/11200000000/0300/030004/03000418/20190325162517597.shtml',
    goods:'一般纳税人发生应税销售行为或者进口货物，原适用16%税率的，自2019年4月1日起税率调整为13%。',transport:'一般纳税人发生应税销售行为，原适用10%税率的，自2019年4月1日起税率调整为9%。'},
  {from:'2026-01-01',through:ruleCheckDate,title:'中华人民共和国增值税法',locator:'第十条、第三十八条',
    url:'https://fgk.chinatax.gov.cn/zcfgk/c100009/c5237365/content.html',
    goods:'销售货物、加工修理修配服务、有形动产租赁服务和进口货物，除第十条第二项、第四项、第五项规定外，税率为百分之十三。',transport:'销售交通运输服务，适用第十条第二项规定的百分之九税率；另须核对零税率、简易计税和税收优惠等特殊条件。'}
] as const;
function resolveSide(input:ComparisonInput,side:'original'|'revised'):RuleSide{
  const when=side==='original'?input.originalDate:input.revisedDate;
  if(input.topic==='manual'){
    const source=side==='original'?input.originalSource:input.revisedSource;
    return {date:when,source:source&&source.from<=when&&when<=source.through?{...source,origin:'user'}:null};
  }
  const record=sources.find(r=>r.from<=when&&when<=r.through);
  if(!record)return {date:when,source:null};
  const {goods,transport,...rest}=record;
  return {date:when,source:{...rest,origin:'official',excerpt:input.topic==='vat-goods'?goods:transport}};
}
export function resolveRulePair(input:ComparisonInput):RulePair{
  return {original:resolveSide(input,'original'),revised:resolveSide(input,'revised')};
}
export function newComparison():ComparisonInput{
  const now=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  return {topic:'manual',originalDate:'',revisedDate:now};
}
export function requestsComparison(text:string){
  if(/旧题|新旧规定|新旧口径|按新旧|旧版.{0,8}新版|原题.{0,8}现行/.test(text))return true;
  const exam=/(20\d{2})\s*年(?:度)?[^。\n]{0,8}(?:真题|考题|试题)/.exec(text);
  return !!exam&&Number(exam[1])<Number(new Intl.DateTimeFormat('en',{timeZone:'Asia/Shanghai',year:'numeric'}).format(new Date()));
}
export function parseComparedAnswer(raw:string,pair:RulePair):ComparedAnswer{
  const side=z.strictObject({answer:z.string().trim().min(1).max(5000),quote:z.string().trim().min(4).max(800)}).nullable();
  let value;try{value=z.strictObject({original:side,revised:side}).parse(JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi,'')));}catch{throw Error('MODEL_SCHEMA_INVALID');}
  for(const k of ['original','revised'] as const){
    const output=value[k],source=pair[k].source;
    if(source?(!output||!source.excerpt.includes(output.quote)||output.quote.replace(/[^\p{L}\p{N}]/gu,'').length<4):!!output)throw Error('CITATION_REJECTED');
  }
  return {original:value.original?.answer??null,revised:value.revised?.answer??null,originalQuote:value.original?.quote??null,revisedQuote:value.revised?.quote??null};
}

