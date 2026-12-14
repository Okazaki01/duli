import type { ProviderInput } from "../../../shared/contracts.js";
import {reasoningFields,chatOutputLimit} from '../../../shared/reasoning';
import type {AiUsage} from '../../../shared/ai-contracts';
export const teachingInstruction =
  "你是中国 CPA 学习辅助导师。不要混用美国 CPA 规则。明确区分题设假设、事实和待核实信息。没有可验证来源时不编造法规、页码或官方依据；遇到缺失年份、税种、准则条件应说明需要补充。当前系统未接入正式审核题库和法规检索，请明确你的回答仅供练习并需要专业核验。不要声称已经检索。按任务实际需要完整回答。";
export function buildRequest(
  provider: Pick<ProviderInput, "type" | "model" | "maxOutputTokens" | "thinking" | "jsonOutput"> & Partial<Pick<ProviderInput,"baseUrl"|"reasoning"|"reasoningEffort">>,
  prompt: string,
  key?: string,
  instruction=teachingInstruction,
): { path: string; headers: Record<string, string>; body: unknown } {
  const headers: Record<string, string> = key
    ? { Authorization: `Bearer ${key}` }
    : {};
  switch (provider.type) {
    case "openai-chat":
      return {
        path: "/chat/completions",
        headers,
        body: {
          model: provider.model,
          messages: [
            { role: "system", content: instruction },
            { role: "user", content: prompt },
          ],
          ...chatOutputLimit(provider,provider.maxOutputTokens),...reasoningFields(provider),
          ...(provider.jsonOutput?{response_format:{type:'json_object'}}:{}),
          stream: false,
        },
      };
    case "openai-responses":
      return {
        path: "/responses",
        headers,
        body: {
          model: provider.model,
          instructions: instruction,
          input: prompt,
          ...(provider.maxOutputTokens==null?{}:{max_output_tokens:provider.maxOutputTokens}),...reasoningFields(provider),
          store: false,
        },
      };
    case "anthropic":
      if(provider.maxOutputTokens==null)throw Error('OUTPUT_LIMIT_PROTOCOL_REQUIRED');
      return {
        path: "/v1/messages",
        headers: { "x-api-key": key ?? "", "anthropic-version": "2023-06-01" },
        body: {
          model: provider.model,
          system: instruction,
          messages: [{ role: "user", content: prompt }],
          max_tokens: provider.maxOutputTokens,...reasoningFields(provider),
        },
      };
    case "ollama":
      return {
        path: "/chat",
        headers: {},
        body: {
          model: provider.model,
          messages: [
            { role: "system", content: instruction },
            { role: "user", content: prompt },
          ],
          stream: false,
          ...(provider.maxOutputTokens==null?{}:{options:{num_predict:provider.maxOutputTokens}}),...reasoningFields(provider),
        },
      };
  }
}
export function readResponse(type: ProviderInput["type"], body: any,limit?:number): string {
  let value: unknown;
  if (type === "openai-chat") value = body.choices?.[0]?.message?.content;
  else if (type === "openai-responses")
    value =
      body.output_text ??
      body.output
        ?.flatMap((o: any) => o.content ?? [])
        .filter((c: any) => c.type === "output_text")
        .map((c: any) => c.text)
        .join("\n");
  else if (type === "anthropic")
    value = body.content
      ?.filter((c: any) => c.type === "text")
      .map((c: any) => c.text)
      .join("\n");
  else value = body.message?.content;
  if (typeof value !== "string" || !value.trim())
    throw new Error("PROVIDER_EMPTY_RESPONSE");
  if(limit!==undefined&&value.length>limit)throw Error('RESPONSE_TOO_LARGE');return value;
}
export function normalizeGeneration(type:ProviderInput['type'],body:any){
 const text=readResponse(type,body);let input:unknown,output:unknown,total:unknown;
 if(type==='openai-chat'){input=body.usage?.prompt_tokens;output=body.usage?.completion_tokens;total=body.usage?.total_tokens;}
 else if(type==='openai-responses'||type==='anthropic'){input=body.usage?.input_tokens;output=body.usage?.output_tokens;total=body.usage?.total_tokens;}
 else {input=body.prompt_eval_count;output=body.eval_count;}
 const valid=(x:unknown)=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
 const usage:AiUsage|undefined=valid(input)&&valid(output)&&(!valid(total)||total===(input as number)+(output as number))?{inputTokens:input as number,outputTokens:output as number,totalTokens:(input as number)+(output as number),source:'provider'}:undefined;
 const finish=type==='openai-chat'?body.choices?.[0]?.finish_reason:type==='openai-responses'?body.status:type==='anthropic'?body.stop_reason:body.done_reason;
 const requestId=typeof body.id==='string'?body.id:undefined;
 return {text,usage,finishReason:typeof finish==='string'?finish:undefined,providerRequestId:requestId};
}
