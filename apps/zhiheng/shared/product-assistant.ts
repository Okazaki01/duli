import {z} from 'zod';
import {productPages, type ProductPage} from './product-pages';
import {composerReferenceSchema} from './composer';

export const pageId=z.enum(productPages.map(p=>p.id) as [ProductPage,...ProductPage[]]);
export const actionId=z.union([pageId,z.enum(['eye','teach','diagnose','delegate','none','duplicates'])]);
export type AssistantAction=z.infer<typeof actionId>;
export const contextSchema=z.strictObject({
  question:z.strictObject({id:z.string().max(120),version:z.string().max(120),attempt:z.string().max(120).optional()}).optional(),
  asset:composerReferenceSchema.options[1].optional(),
  workflow:composerReferenceSchema.options[0].optional(),
  failure:z.strictObject({id:z.string().uuid().optional(),name:z.string().max(260),message:z.string().max(600)}).optional(),
  failures:z.number().int().min(0).max(100).optional(),
  duplicateReport:z.string().max(12000).optional(),
});
export type AssistantContext=z.infer<typeof contextSchema>;
export const askSchema=z.strictObject({
  id:z.string().uuid(),epoch:z.string().uuid(),text:z.string().trim().min(1),
  origin:z.union([pageId,z.literal('navigation')]),context:contextSchema,providerId:z.string().uuid().nullable(),previous:z.string().uuid().optional(),
});
export type AssistantTurn={
  id:string; text:string; origin:z.infer<typeof askSchema>['origin']; context:AssistantContext;
  answer:string; action:AssistantAction; method:'local'|'model'; at:string; runId?:string;
  providerId?:string; conversationId?:string;sessionId?:string; phase?:string;
};
export type AssistantState={epoch:string;providerId:string|null;turns:AssistantTurn[]};
export function offlineAction(text:string): AssistantAction {
  if(/护眼|夜间模式|夜灯|色温|暖色|蓝光|眼睛.{0,5}(累|疼)|屏幕.{0,5}(黄|暖)/i.test(text))return 'eye';
  if(/(委派|委托|交给|让).{0,12}(harness|执行器|dsh)|用\s*(harness|dsh).{1,}/i.test(text))return 'delegate';
  if(/查重|重复文件|文件.{0,4}重复/.test(text))return /整理|分类/.test(text)?'delegate':'duplicates';
  if(/报错|失败|打不开|导不进|传不上|连不上|没导进|无法.{0,6}(导入|连接|打开)/.test(text))return 'diagnose';
  if(/错题.{0,8}(在哪|哪里|入口|查看)|(?:看|找|打开|查看).{0,5}错题/.test(text))return 'review';
  if(/为什么.{0,6}选|这道题|这题|题目怎么做|怎么计算|解释.{0,5}(税|折旧)|会计分录/.test(text))return 'teach';
  if(/(帮我|请|能否).{0,12}(批量|整理|分类).{0,15}(资料|文件)|把这批.{0,16}(整理|分类)/.test(text))return 'delegate';
  const q=text.toLowerCase();
  const ranks=productPages.map(page=>({id:page.id,score:Math.max(0,...[page.label,...page.keywords.split(' ')].filter(s=>s.length>=2&&q.includes(s.toLowerCase())).map(s=>s.length+(s===page.label?6:0)))})).sort((a,b)=>b.score-a.score);
  return ranks[0].score>0&&ranks[0].score!==ranks[1].score?ranks[0].id:'none';
}
export function directOpen(text:string){return /^(?:请|麻烦|可以|现在|你|帮我|直接|给我|一下|\s)*(?:打开|带我去|跳转到|进入)/.test(text);}

