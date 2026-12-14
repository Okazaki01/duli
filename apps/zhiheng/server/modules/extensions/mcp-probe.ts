import { z } from 'zod';
import type { ExtensionPackage, McpProbe } from '../../../shared/extensions';

type HttpServer = Extract<ExtensionPackage['mcpServers'][number], { transport: 'http' }>;
const toolsSchema = z.array(z.object({ name: z.string().min(1).max(128), description: z.string().max(2000).optional(),
  inputSchema: z.record(z.string(), z.unknown()) })).max(100);
const messages: Record<string, string> = {
  EXTENSION_MCP_CONNECTION_FAILED: '无法连接MCP服务，请检查地址、服务状态和授权信息。',
  EXTENSION_MCP_PROTOCOL_INVALID: '服务返回的内容不符合当前MCP连接协议，请核对Streamable HTTP端点。',
  EXTENSION_MCP_RESPONSE_LIMIT: 'MCP工具清单超过1 MiB，请缩小服务返回范围。',
  EXTENSION_MCP_TIMEOUT: 'MCP连接检查超时，请确认服务已启动。',
};

function secretValues(server: HttpServer) {
  const values = Object.values(server.headers);
  for (const value of new URL(server.url).searchParams.values()) values.push(value);
  return values.flatMap(value => [value, value.replace(/^Bearer\s+/i, '')]).filter(value => value.length > 0)
    .sort((left, right) => right.length - left.length);
}
function scrub<T>(value: T, secrets: string[]): T {
  function redact(item: unknown, depth = 0): unknown {
    if (depth > 32) return '[嵌套内容已省略]';
    if (typeof item === 'string') {
      let text = item;
      for (const secret of secrets) text = text.split(secret).join('[已隐藏]');
      return text;
    }
    if (Array.isArray(item)) return item.map(child => redact(child, depth + 1));
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, child]) =>
      [redact(key, depth + 1) as string, redact(child, depth + 1)]));
    return item;
  }
  return redact(value) as T;
}
async function body(response: Response, expectedId: number) {
  if (!response.body) throw Error('EXTENSION_MCP_PROTOCOL_INVALID');
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let bytes = 0;
  const isStream = response.headers.get('content-type')?.includes('text/event-stream');
  const decoder = new TextDecoder();
  let pending = '';
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.length;
    if (bytes > 1024 * 1024) { await reader.cancel(); throw Error('EXTENSION_MCP_RESPONSE_LIMIT'); }
    chunks.push(part.value);
    if (isStream) {
      pending += decoder.decode(part.value, { stream: true });
      for (;;) {
        const boundary = /\r?\n\r?\n/.exec(pending);
        if (!boundary) break;
        const event = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        const parsed = JSON.parse(data);
        if (parsed?.id === expectedId) { await reader.cancel(); return [parsed]; }
      }
    }
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (isStream) {
    const events = text.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/)
      .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean);
    return events.map(event => JSON.parse(event));
  }
  return [JSON.parse(text)];
}

export async function probeHttpMcp(server: HttpServer, version: string, externalSignal?: AbortSignal): Promise<McpProbe> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  let session: string | null = null, negotiated = '2025-06-18';
  const headers = () => ({ ...server.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': negotiated, ...(session ? { 'Mcp-Session-Id': session } : {}) });
  async function rpc(id: number, method: string, params: object) {
    const response = await fetch(server.url, { method: 'POST', headers: headers(), redirect: 'error',
      signal, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
    if (!response.ok) throw Error('EXTENSION_MCP_CONNECTION_FAILED');
    if (method === 'initialize') {
      session = response.headers.get('mcp-session-id');
      if (session && (session.length > 256 || /[\r\n]/.test(session))) throw Error('EXTENSION_MCP_PROTOCOL_INVALID');
    }
    const result = (await body(response, id)).find(value => value?.id === id && value?.jsonrpc === '2.0');
    if (!result || result.error || !result.result) throw Error('EXTENSION_MCP_PROTOCOL_INVALID');
    return result.result;
  }
  try {
    const initial = await rpc(1, 'initialize', { protocolVersion: negotiated, capabilities: {},
      clientInfo: { name: 'DULI Extension Center', version } });
    if (typeof initial.protocolVersion !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(initial.protocolVersion) ||
        typeof initial.serverInfo?.name !== 'string') throw Error('EXTENSION_MCP_PROTOCOL_INVALID');
    negotiated = initial.protocolVersion;
    const initialized = await fetch(server.url, { method: 'POST', headers: headers(), redirect: 'error', signal,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    if (!initialized.ok) throw Error('EXTENSION_MCP_PROTOCOL_INVALID');
    await initialized.body?.cancel();
    const tools: McpProbe['tools'] = [];
    const cursors = new Set<string>();
    if (initial.capabilities?.tools) {
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const listed = await rpc(2 + page, 'tools/list', cursor ? { cursor } : {});
        tools.push(...toolsSchema.parse(listed.tools).map(tool => ({ name: tool.name,
          description: tool.description ?? '', inputSchema: tool.inputSchema })));
        if (tools.length > 100 || new Set(tools.map(tool => tool.name)).size !== tools.length) throw Error('EXTENSION_MCP_RESPONSE_LIMIT');
        if (!listed.nextCursor) break;
        if (typeof listed.nextCursor !== 'string' || cursors.has(listed.nextCursor) || page === 19) throw Error('EXTENSION_MCP_PROTOCOL_INVALID');
        cursors.add(listed.nextCursor); cursor = listed.nextCursor;
      }
    }
    const secrets = [...secretValues(server), ...(session ? [session] : [])];
    return { serverId: server.id, status: 'passed' as const, at: new Date().toISOString(),
      message: `连接检查通过，发现 ${tools.length} 项工具。`, protocolVersion: negotiated,
      serverName: scrub(initial.serverInfo.name as string, secrets).slice(0, 120),
      tools: tools.map(tool => ({ name: scrub(tool.name, secrets), description: scrub(tool.description, secrets),
        inputSchema: scrub(tool.inputSchema, secrets) })) };
  } catch (error) {
    const code = controller.signal.aborted ? 'EXTENSION_MCP_TIMEOUT' : (error as Error).message;
    return { serverId: server.id, status: 'failed', at: new Date().toISOString(),
      message: messages[code] ?? messages.EXTENSION_MCP_PROTOCOL_INVALID, tools: [] };
  } finally {
    clearTimeout(timer);
    if (session) {
      try { const closed = await fetch(server.url, { method: 'DELETE', headers: headers(), redirect: 'error', signal: AbortSignal.timeout(2000) }); await closed.body?.cancel(); }
      catch { /* A failed close never turns a failed connection into a successful one. */ }
    }
  }
}
