const endpoint = 'http://127.0.0.1:18432';
export const name = 'duli-native-tools';
export const inject = ['tools'];

async function request(path, body, signal) {
  const response = await fetch(endpoint + path, {method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : {'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body), signal});
  if (!response.ok) throw Error('DULI_NATIVE_BRIDGE_FAILED');
  return response.json();
}
export async function apply(ctx) {
  const manifest = await request('/native-tools');
  if (!Array.isArray(manifest.tools)) throw Error('DULI_NATIVE_MANIFEST_INVALID');
  for (const tool of manifest.tools) {
    ctx.tools.register({name: tool.name, description: tool.description, parameters: tool.inputSchema,
      output: {schema: {type: 'object', additionalProperties: true},
        render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}]},
      async execute(args, exec) {
        return request('/native-call', {callId: exec.callId, name: tool.name, arguments: args}, exec.signal);
      },
    });
  }
  const agents = new Set();
  const report = (agent, signal) => request('/native-catalog', {
    tools: ctx.tools.schemas(agent).map(tool => ({name: tool.name, description: tool.description ?? '', inputSchema: tool.parameters})),
  }, signal);
  ctx.on('agent/created', async ({agent, signal}) => {
    agents.add(agent);
    await report(agent, signal);
  });
  ctx.on('agent/disposed', ({agent}) => {agents.delete(agent);});
  let reports = Promise.resolve();
  ctx.on('tools/change', () => {
    reports = reports.then(async () => {for (const agent of agents) await report(agent);});
    reports.catch(() => {});
  });
}
