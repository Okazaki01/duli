// Shape a public Responses request for the ChatGPT plan transport. Preview and dispatch share this function.
export function planRequest<T extends {body: unknown}>(request: T): T {
  const source = request.body as Record<string,unknown>;
  const input = Array.isArray(source.input) ? source.input.map(item =>
    item?.role === 'system' ? {...item, role:'developer'} : item) : [{role:'user',content:source.input}];
  const tools = Array.isArray(source.tools) && source.tools.length
    ? [{type:'namespace',name:'duli',description:'独砺当前会话允许使用的工具。',tools:source.tools}] : [];
  return {...request, body:{model:source.model, input, store:false, stream:true,
    ...(source.instructions ? {instructions:source.instructions} : {}),
    ...(source.reasoning ? {reasoning:source.reasoning} : {}),
    ...(source.include ? {include:source.include} : {}),
    ...(tools.length ? {tools,tool_choice:'auto',parallel_tool_calls:false} : {}),
  }};
}
