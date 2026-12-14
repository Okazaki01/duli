import { z } from 'zod';

export const extensionKinds = ['plugin', 'mcp', 'skill'] as const;
export const extensionEngines = ['dsh'] as const;
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
const stringMap = z.record(z.string().max(120), z.string().max(8000));
export const extensionSkillSchema = z.strictObject({
  id: identifier, name: z.string().trim().min(1).max(120), description: z.string().trim().min(1).max(2000),
  instructions: z.string().trim().min(1).max(16000),
});
export const extensionMcpSchema = z.discriminatedUnion('transport', [
  z.strictObject({ id: identifier, name: z.string().trim().min(1).max(120), transport: z.literal('http'),
    url: z.string().url().max(4000), headers: stringMap.default({}) }),
  z.strictObject({ id: identifier, name: z.string().trim().min(1).max(120), transport: z.enum(['stdio', 'sse']),
    url: z.string().max(4000).optional(), command: z.string().max(2000).optional(),
    args: z.array(z.string().max(4000)).max(40).default([]), env: stringMap.default({}) }),
]);
export const extensionPackageSchema = z.strictObject({
  format: z.literal('DULI_EXTENSION_PACKAGE'), formatVersion: z.literal(1), id: identifier, version: identifier,
  kind: z.enum(extensionKinds), name: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(2000), author: z.string().trim().min(1).max(120),
  engines: z.array(z.enum(extensionEngines)).min(1).max(extensionEngines.length),
  skills: z.array(extensionSkillSchema).max(10), mcpServers: z.array(extensionMcpSchema).max(10),
}).superRefine((value, context) => {
  if (!value.skills.length && !value.mcpServers.length) context.addIssue({ code: 'custom', message: '扩展包没有技能或MCP配置' });
  if (value.kind === 'skill' && (value.skills.length !== 1 || value.mcpServers.length)) context.addIssue({ code: 'custom', message: '技能包结构不正确' });
  if (value.kind === 'mcp' && (value.skills.length || !value.mcpServers.length)) context.addIssue({ code: 'custom', message: 'MCP包结构不正确' });
  if (new Set(value.skills.map(item => item.id)).size !== value.skills.length ||
      new Set(value.mcpServers.map(item => item.id)).size !== value.mcpServers.length ||
      new Set(value.engines).size !== value.engines.length) context.addIssue({ code: 'custom', message: '扩展内容标识重复' });
});
export type ExtensionPackage = z.infer<typeof extensionPackageSchema>;
export type McpProbe = { serverId: string; status: 'passed' | 'failed'; at: string; message: string;
  protocolVersion?: string; serverName?: string;
  tools: { name: string; description: string; inputSchema: Record<string, unknown> }[] };
export type ExtensionSummary = {
  key: string; id: string; version: string; kind: typeof extensionKinds[number]; name: string;
  description: string; author: string; engines: typeof extensionEngines[number][];
  hash: string; enabled: boolean; removed: boolean; revision: number; installedAt: string;
  skills: { id: string; name: string; description: string; chars: number }[];
  mcpServers: { id: string; name: string; transport: 'http' | 'stdio' | 'sse'; address: string;
    credentialNames: string[]; probe?: McpProbe }[];
};
export type ExtensionSnapshot = { items: ExtensionSummary[]; builtins: {
  id: string; name: string; kind: 'plugin' | 'mcp'; description: string; state: string;
  page: 'harness' | 'developer-bridge';
}[] };
export type ExtensionPreview = { previewId: string; fingerprint: string; expiresAt: string;
  item: ExtensionSummary; existing: boolean; notices: string[];
  skillContents: { id: string; name: string; instructions: string }[] };
export type ExtensionDetail = ExtensionSummary & { skillContents: { id: string; name: string; instructions: string }[] };
export type SelectedSkill = { id: string; packageKey: string; packageRevision: number; hash: string;
  name: string; version: string; instructions: string };
export type SkillOption = Omit<SelectedSkill, 'instructions'> & { description: string };
