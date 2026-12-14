import { z } from 'zod';
import { providerSchema, type Provider } from './contracts';
import { harnessEngines, type HarnessEngine } from './harness';
import { isOfficialOpenAi, supportsTextConversation } from './reasoning';

export const supplierInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(50),
  identifier: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
  presetId: z.string().max(40).optional(),
  type: providerSchema.shape.type,
  baseUrl: providerSchema.shape.baseUrl,
  apiKey: providerSchema.shape.apiKey,
  enabled: z.boolean(),
  publicDns: z.boolean().default(false),
  harnesses: z.array(z.enum(harnessEngines)).max(harnessEngines.length),
}).refine(input => new Set(input.harnesses).size === input.harnesses.length, 'Harness选择重复');
export const supplierModelSchema = providerSchema.omit({type:true,baseUrl:true,apiKey:true,dailyLimit:true,publicDns:true}).strict();
export type SupplierInput = z.infer<typeof supplierInputSchema>;
export type SupplierModelInput = z.infer<typeof supplierModelSchema>;
export type ModelSupplier = Omit<SupplierInput,'apiKey'> & {
  id:string;revision:number;hasKey:boolean;createdAt:string;models:Provider[];
};
export type SupplierPreset = {id:string;name:string;identifier:string;type:SupplierInput['type'];baseUrl:string;mark:string};
export const supplierPresets:SupplierPreset[] = [
  {id:'deepseek',name:'DeepSeek',identifier:'deepseek',type:'openai-chat',baseUrl:'https://api.deepseek.com',mark:'D'},
  {id:'qwen',name:'Qwen',identifier:'qwen',type:'openai-chat',baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',mark:'Q'},
  {id:'openai',name:'OpenAI',identifier:'openai',type:'openai-responses',baseUrl:'https://api.openai.com/v1',mark:'O'},
  {id:'anthropic',name:'Anthropic',identifier:'anthropic',type:'anthropic',baseUrl:'https://api.anthropic.com',mark:'A'},
  {id:'ollama',name:'Ollama',identifier:'ollama',type:'ollama',baseUrl:'http://127.0.0.1:11434/api',mark:'L'},
];
export type SupplierSnapshot = {suppliers:ModelSupplier[];presets:SupplierPreset[];harnesses:{id:typeof harnessEngines[number];name:string}[]};
export type DiscoveredModels = {supplierId:string;revision:number;models:string[];discoveredAt:string;notice:string};
export function providerSupportsHarness(provider:Pick<Provider,'type'|'harnesses'> & Partial<Pick<Provider,'baseUrl'|'model'>>,engine:HarnessEngine){
  if(engine!=='dsh')return false;
  const supported=provider.type==='openai-chat'||engine==='dsh'&&provider.type==='openai-responses'&&isOfficialOpenAi(provider);
  return supported&&supportsTextConversation(provider)&&(provider.harnesses??harnessEngines).includes(engine);
}
export function groupProviders(providers:Provider[]){
  const groups=new Map<string,{id:string;name:string;identifier?:string;models:Provider[]}>();
  for(const provider of providers){
    const id=provider.supplierId??provider.id,name=provider.supplierName??provider.name;
    const group=groups.get(id)??{id,name,identifier:provider.supplierIdentifier,models:[]};group.models.push(provider);groups.set(id,group);
  }
  const values=[...groups.values()],counts=new Map<string,number>();
  for(const group of values)counts.set(group.name,(counts.get(group.name)??0)+1);
  return values.map(group=>(counts.get(group.name)??0)>1?{...group,name:group.name+' · '+(group.identifier??group.id.slice(0,8))}:group);
}
