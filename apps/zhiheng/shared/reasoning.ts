import {z} from 'zod';
export const reasoningAdapters=['chat-effort','deepseek-chat','responses-effort','anthropic-adaptive','ollama-think'] as const;
export const effortValue=z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).refine(v=>!['off','default','auto','none'].includes(v));
export const reasoningProfileSchema=z.strictObject({adapter:z.enum(reasoningAdapters),levels:z.array(z.strictObject({value:effortValue,label:z.string().trim().min(1).max(20)})).min(1).max(12),defaultEffort:effortValue,canDisable:z.boolean()}).refine(v=>new Set(v.levels.map(l=>l.value)).size===v.levels.length&&v.levels.some(l=>l.value===v.defaultEffort),'档位不得重复且默认值必须属于档位列表');
export const reasoningSelectionSchema=z.union([effortValue,z.literal('off')]);
export type ReasoningProfile=z.infer<typeof reasoningProfileSchema>;
export type ReasoningProvider={type:string;model:string;baseUrl?:string;thinking?:'auto'|'disabled'|'enabled';reasoning?:ReasoningProfile;reasoningEffort?:string};
export type ReasoningCapabilities={profile:ReasoningProfile|null;source:'official'|'custom'|'unknown';notice:string};
export function isOfficialOpenAi(p:{baseUrl?:string}){
 try{return new URL(p.baseUrl??'').origin==='https://api.openai.com';}catch{return false;}
}
// The models endpoint also lists models for non-conversational endpoints.
// Do not guess about unknown names or apply OpenAI naming rules to proxies.
export function supportsTextConversation(p:{baseUrl?:string;model?:string}){
 if(!isOfficialOpenAi(p)||!p.model)return true;
 return !(/(?:^|[-.])(?:image|embedding|realtime|live|audio|speech|transcribe|tts|moderation|video)(?:[-.]|$)/i.test(p.model)||/^(?:dall-e|whisper|sora|computer-use)(?:[-.]|$)/i.test(p.model));
}
export function usesOpenAiResponsesForTools(p:ReasoningProvider){
 return isOfficialOpenAi(p)&&(p.type==='openai-responses'||p.type==='openai-chat'&&/^gpt-/i.test(p.model));
}
export function requiresOpenAiResponsesForTools(p:ReasoningProvider){
 let origin='';try{origin=new URL(p.baseUrl??'').origin;}catch{}
 return origin==='https://api.openai.com'&&p.type==='openai-chat'&&p.model==='gpt-6.2-sol';
}
export function requiresOpenAiToolReasoningOff(p:ReasoningProvider){
 let origin='';try{origin=new URL(p.baseUrl??'').origin;}catch{}
 return origin==='https://api.openai.com'&&p.type==='openai-chat'&&p.model==='gpt-5.6-sol';
}
const labels:Record<string,string>={low:'轻度',medium:'中等',high:'高',xhigh:'更高',max:'最高',minimal:'极轻',ultra:'Ultra'};
export const makeLevels=(values:string[])=>values.map(value=>({value,label:labels[value]??value}));
export function reasoningPreset(kind:'deepseek'|'openai'|'anthropic'|'ollama',type:string):ReasoningProfile{
 const values=kind==='deepseek'?['low','high','max']:kind==='ollama'?['low','medium','high']:['low','medium','high','xhigh','max'];
 return {adapter:kind==='deepseek'?(type==='openai-responses'?'responses-effort':type==='anthropic'?'anthropic-adaptive':'deepseek-chat'):kind==='openai'?(type==='openai-responses'?'responses-effort':'chat-effort'):kind==='anthropic'?'anthropic-adaptive':'ollama-think',levels:makeLevels(values),defaultEffort:kind==='ollama'?'medium':'high',canDisable:kind==='deepseek'};
}
export function reasoningCapabilities(p:ReasoningProvider):ReasoningCapabilities{
 if(p.reasoning)return {profile:p.reasoning,source:'custom',notice:'按此模型已登记的接口与档位发送；服务商是否接受以实际请求为准。'};
 let host='';try{host=new URL(p.baseUrl??'').hostname;}catch{}
 if(host==='api.deepseek.com'&&['deepseek-flash','deepseek-v4-pro'].includes(p.model)&&['openai-chat','openai-responses'].includes(p.type))return {profile:reasoningPreset('deepseek',p.type),source:'official',notice:'官方 DeepSeek 当前模型：轻度、高、最高。'};
 const openAiModels=['gpt-6.2-astra','gpt-6.2-sol','gpt-6.1-terra','gpt-6-astra','gpt-6.1-sol','gpt-6-sol','gpt-6-luna','gpt-5.6','gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna'];
 if(isOfficialOpenAi(p)&&openAiModels.includes(p.model)&&['openai-chat','openai-responses'].includes(p.type)){
  const profile=reasoningPreset('openai',p.type);
  profile.defaultEffort='medium';
  profile.canDisable=['gpt-6.1-terra','gpt-6-sol','gpt-6-luna','gpt-5.6','gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna'].includes(p.model);
  return {profile,source:'official',notice:'官方模型思考档位；默认由供应商决定。'};
 }
 if(p.type==='ollama'&&['gpt-oss','gpt-oss:20b','gpt-oss:120b'].includes(p.model))return {profile:reasoningPreset('ollama',p.type),source:'official',notice:'GPT-OSS 支持轻度、中等、高；不支持关闭思考。'};
 return {profile:null,source:'unknown',notice:'该模型尚未登记强度档位；可在模型配置中选择接口模板或登记供应商支持的档位。'};
}
export function validateReasoning(p:ReasoningProvider,override?:string){
 const caps=reasoningCapabilities(p),profile=caps.profile,value=override??p.reasoningEffort;
 if(profile){const types:Record<ReasoningProfile['adapter'],string[]>={'chat-effort':['openai-chat'],'deepseek-chat':['openai-chat'],'responses-effort':['openai-responses'],'anthropic-adaptive':['anthropic'],'ollama-think':['ollama']};if(!types[profile.adapter].includes(p.type))throw Error('REASONING_PROTOCOL_MISMATCH');}
 if(value!==undefined){if(!profile){if(!(value==='off'&&requiresOpenAiToolReasoningOff(p)))throw Error('REASONING_UNREGISTERED');}else if(value==='off'){if(!profile.canDisable&&!requiresOpenAiToolReasoningOff(p))throw Error('REASONING_OFF_UNSUPPORTED');}else if(!profile.levels.some(l=>l.value===value))throw Error('REASONING_LEVEL_UNSUPPORTED');}
 if(value===undefined&&p.thinking==='disabled'&&profile&&!profile.canDisable&&!requiresOpenAiToolReasoningOff(p))throw Error('REASONING_OFF_UNSUPPORTED');
 if(!profile&&p.thinking&&p.thinking!=='auto'&&['anthropic','openai-responses'].includes(p.type))throw Error('REASONING_UNREGISTERED');
 return {profile,value:value??(p.thinking==='disabled'?'off':p.thinking==='enabled'?profile?.defaultEffort:undefined)};
}
export function reasoningFields(p:ReasoningProvider,override?:string):Record<string,unknown>{
 const {profile,value}=validateReasoning(p,override);
 if(requiresOpenAiToolReasoningOff(p)&&value==='off')return {reasoning_effort:'none'};
 if(!profile){if(p.type==='ollama'&&p.thinking&&p.thinking!=='auto')return {think:p.thinking==='enabled'};return p.type==='openai-chat'&&p.thinking&&p.thinking!=='auto'?{thinking:{type:p.thinking}}:{};}
 if(value===undefined)return {};
 const off=value==='off';switch(profile.adapter){
 case 'deepseek-chat':return off?{thinking:{type:'disabled'}}:{thinking:{type:'enabled'},reasoning_effort:value};
 case 'chat-effort':return {reasoning_effort:off?'none':value};
 case 'responses-effort':return {reasoning:{effort:off?'none':value}};
 case 'anthropic-adaptive':return off?{thinking:{type:'disabled'}}:{thinking:{type:'adaptive'},output_config:{effort:value}};
 case 'ollama-think':return {think:off?false:value};
 }
}
export function chatOutputLimit(p:ReasoningProvider,max:number|null|undefined){if(max==null)return {};return reasoningCapabilities(p).profile?.adapter==='chat-effort'?{max_completion_tokens:max}:{max_tokens:max};}
export function validateReasoningTools(p:ReasoningProvider,override?:string){
 let origin='';try{origin=new URL(p.baseUrl??'').origin;}catch{}
 if(origin!=='https://api.openai.com')return;
 if(requiresOpenAiResponsesForTools(p))throw Error('REASONING_CHAT_TOOLS_UNSUPPORTED');
 if(requiresOpenAiToolReasoningOff(p)&&validateReasoning(p,override).value!=='off')throw Error('REASONING_CHAT_TOOLS_UNSUPPORTED');
 if(['gpt-6-astra','gpt-6.1-sol'].includes(p.model))throw Error('REASONING_CHAT_TOOLS_UNSUPPORTED');
 if(['gpt-6-sol','gpt-6-luna'].includes(p.model)&&validateReasoning(p,override).value!=='off')throw Error('REASONING_CHAT_TOOLS_UNSUPPORTED');
}
