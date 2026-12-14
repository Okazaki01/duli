import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { extensionPackageSchema, type ExtensionPackage } from '../../../shared/extensions';

export const extensionDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const extensionFileLimit = 1024 * 1024;
const engines = ['dsh'] as const;
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('EXTENSION_FORMAT_INVALID');
  return value as Record<string, unknown>;
};
const text = (value: unknown, fallback: string) => typeof value === 'string' && value.trim() ? value.trim() : fallback;
function identifier(prefix: string, name: string) {
  const slug = name.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 45) || 'item';
  return `${prefix}-${slug}-${extensionDigest(name).slice(0, 12)}`;
}

export function parseExtension(filename: string, contents: string): ExtensionPackage {
  if (Buffer.byteLength(contents, 'utf8') > extensionFileLimit) throw Error('EXTENSION_FILE_TOO_LARGE');
  let candidate: unknown;
  if (/\.md$/i.test(filename)) {
    const match = contents.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
    if (!match) throw Error('EXTENSION_SKILL_HEADER_REQUIRED');
    let metadata: Record<string, unknown>;
    try { metadata = object(parseYaml(match[1], { uniqueKeys: true, maxAliasCount: 20 })); }
    catch { throw Error('EXTENSION_SKILL_HEADER_REQUIRED'); }
    if (typeof metadata.name !== 'string' || typeof metadata.description !== 'string') throw Error('EXTENSION_SKILL_HEADER_REQUIRED');
    const skill = { id: identifier('skill', metadata.name), name: metadata.name,
      description: metadata.description, instructions: match[2] };
    candidate = { format: 'DULI_EXTENSION_PACKAGE', formatVersion: 1, id: skill.id,
      version: text(metadata.version, 'v-' + extensionDigest(skill).slice(0, 12)), kind: 'skill',
      name: skill.name, description: skill.description, author: text(metadata.author, '提供方未声明'),
      engines: [...engines], skills: [skill], mcpServers: [] };
  } else {
    let value: Record<string, unknown>;
    try { value = object(JSON.parse(contents.replace(/^\uFEFF/, ''))); }
    catch { throw Error('EXTENSION_JSON_INVALID'); }
    if (value.format === 'DULI_EXTENSION_PACKAGE') {
      // Older export files may declare both executors. Keep only the permission
      // they already had for DSH; OpenHands-only imports are rejected below.
      candidate = {...value,engines:Array.isArray(value.engines)?value.engines.filter(engine=>engine!=='openhands'):value.engines};
    }
    else if (value.mcpServers) {
      const servers = object(value.mcpServers), names = Object.keys(servers);
      if (!names.length || names.length > 10) throw Error('EXTENSION_FORMAT_INVALID');
      const mcpServers = names.map(name => {
        const config = object(servers[name]), id = identifier('server', name);
        if (typeof config.url === 'string' && config.type !== 'sse') {
          return { id, name, transport: 'http', url: config.url, headers: config.headers ?? {} };
        }
        return { id, name, transport: config.type === 'sse' ? 'sse' : 'stdio', url: config.url,
          command: config.command, args: config.args ?? [], env: config.env ?? {} };
      });
      candidate = { format: 'DULI_EXTENSION_PACKAGE', formatVersion: 1,
        id: identifier('mcp', names.slice().sort().join('|')), version: text(value.version, 'v-' + extensionDigest(mcpServers).slice(0, 12)),
        kind: 'mcp', name: text(value.name, names.length === 1 ? names[0] : 'MCP连接配置'),
        description: text(value.description, '由用户导入的MCP服务连接配置'), author: text(value.author, '提供方未声明'),
        engines: [...engines], skills: [], mcpServers };
    } else throw Error('EXTENSION_FORMAT_UNSUPPORTED');
  }
  const result = extensionPackageSchema.parse(candidate);
  if (Buffer.byteLength(JSON.stringify(result, null, 2), 'utf8') > extensionFileLimit) throw Error('EXTENSION_FILE_TOO_LARGE');
  for (const server of result.mcpServers) {
    if (server.transport !== 'http') continue;
    const url = new URL(server.url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) throw Error('EXTENSION_MCP_URL_INVALID');
    if (Object.keys(server.headers).length > 20 || Object.keys(server.headers).some(name =>
      !/^[A-Za-z0-9-]+$/.test(name) || /^(host|content-length|connection|transfer-encoding|mcp-session-id|content-type|accept)$/i.test(name)) ||
      Object.values(server.headers).some(value => /[\r\n]/.test(value))) throw Error('EXTENSION_MCP_HEADERS_INVALID');
  }
  for (const server of result.mcpServers) {
    if (server.transport === 'stdio' && !server.command?.trim()) throw Error('EXTENSION_FORMAT_INVALID');
    if (server.transport === 'sse' && !server.url) throw Error('EXTENSION_FORMAT_INVALID');
  }
  return result;
}
