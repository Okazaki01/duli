import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { createStore } from '../../storage';
import { seal, unseal } from '../model-gateway/security';
import type {
  ExtensionPackage, ExtensionSummary, ExtensionDetail, ExtensionPreview, ExtensionSnapshot,
  SelectedSkill, SkillOption, McpProbe,
} from '../../../shared/extensions';
import { extensionEngines, extensionPackageSchema } from '../../../shared/extensions';
import { parseExtension, extensionDigest } from './parse';
import { probeHttpMcp } from './mcp-probe';

type Row = { key: string; hash: string; enabled: boolean; removed: boolean; revision: number;
  installedAt: string; encrypted: string; probes: McpProbe[] };
type Candidate = { value: ExtensionPackage; hash: string; expiresAt: number };
const versionInput = z.strictObject({ revision: z.number().int().positive(), acknowledge: z.literal(true) });

export const extensionMessages: Record<string, string> = {
  EXTENSION_FILE_TOO_LARGE: '扩展文件最多1 MiB，请选择较小的扩展包。',
  EXTENSION_JSON_INVALID: '扩展文件不是有效的JSON，请重新选择。',
  EXTENSION_FORMAT_INVALID: '扩展配置不完整，请核对技能或MCP服务内容。',
  EXTENSION_FORMAT_UNSUPPORTED: '请选择SKILL.md、标准mcpServers配置或独砺声明式扩展包。原生脚本插件需单独适配。',
  EXTENSION_SKILL_HEADER_REQUIRED: '请选择包含name和description信息头的SKILL.md。',
  EXTENSION_VERSION_CONFLICT: '相同扩展版本已有不同内容，请使用新的版本号。',
  EXTENSION_PREVIEW_EXPIRED: '安装预览已过期，请重新选择文件。',
  EXTENSION_PREVIEW_CHANGED: '扩展内容与安装预览不一致，请重新预览。',
  EXTENSION_STATE_CHANGED: '扩展状态已在另一窗口变化，请刷新后重试。',
  EXTENSION_NOT_FOUND: '未找到这个扩展版本，请刷新扩展中心。',
  EXTENSION_DISABLED: '所选扩展已停用或卸载，请重新选择技能。',
  EXTENSION_ENGINE_UNSUPPORTED: '此扩展未声明适用于当前执行器，请重新选择。',
  EXTENSION_SELECTION_CHANGED: '本轮所选技能已变化，请重新预览。',
  EXTENSION_MCP_URL_INVALID: 'MCP地址需使用HTTP或HTTPS，凭据请通过请求头配置。',
  EXTENSION_MCP_HEADERS_INVALID: 'MCP请求头格式不正确，请保留标准协议头并核对授权配置。',
  EXTENSION_MCP_TRANSPORT_UNSUPPORTED: '此配置已登记。当前连接检查支持Streamable HTTP，STDIO和旧SSE运行适配另行接入。',
  EXTENSION_PROBE_BUSY: '连接检查正在进行，请稍后查看结果。',
  EXTENSION_CLOSED: '扩展服务正在关闭，请重新打开独砺后再试。',
  EXTENSION_LIMIT_REACHED: '本机已保存200个扩展版本，请核对已有版本。',
};

export function extensionService(store: ReturnType<typeof createStore>, vaultKey: Buffer,
  options: { version: string; desktop: boolean; authorize(): void }) {
  const rows = store.scope<Row>('extensions.private.packages');
  const receipts = store.scope<{ requestHash: string; key: string }>('extensions.install_receipts');
  const candidates = new Map<string, Candidate>();
  const running = new Map<string, AbortController>();
  let closed = false;

  function requireRow(key: string) {
    const row = rows.get(key);
    if (!row) throw Error('EXTENSION_NOT_FOUND');
    return row;
  }
  function decode(row: Row) {
    // Old package hashes cover their original engine list. Check that original before
    // presenting the remaining engine; an OpenHands-only package never gains DSH.
    const value = JSON.parse(unseal(row.encrypted, vaultKey, row.key));
    if (extensionDigest(value) !== row.hash) throw Error('EXTENSION_PREVIEW_CHANGED');
    const engines = z.array(z.enum(['dsh','openhands'])).min(1).max(2)
      .refine(items=>new Set(items).size===items.length).parse(value.engines);
    const parsed = extensionPackageSchema.parse({...value,engines:['dsh']});
    return {...parsed,engines:engines.filter((engine):engine is 'dsh'=>engine==='dsh')};
  }
  function publicAddress(server: ExtensionPackage['mcpServers'][number]) {
    if (server.transport === 'stdio') return `本机STDIO配置（${server.args.length}个参数）`;
    try {
      const url = new URL(server.url ?? '');
      return url.origin + (url.pathname === '/' ? '/' : '/[路径已隐藏]');
    } catch { return '服务地址待核对'; }
  }
  function summary(row: Row, value = decode(row)): ExtensionSummary {
    return { key: row.key, id: value.id, version: value.version, kind: value.kind, name: value.name,
      description: value.description, author: value.author, engines: value.engines, hash: row.hash,
      enabled: row.enabled, removed: row.removed, revision: row.revision, installedAt: row.installedAt,
      skills: value.skills.map(skill => ({ id: skill.id, name: skill.name, description: skill.description, chars: skill.instructions.length })),
      mcpServers: value.mcpServers.map(server => ({ id: server.id, name: server.name, transport: server.transport,
        address: publicAddress(server), credentialNames: Object.keys(server.transport === 'http' ? server.headers : server.env),
        probe: row.probes.find(probe => probe.serverId === server.id) })) };
  }
  function abortPackage(key: string) {
    for (const [id, controller] of running) if (id.startsWith(key + '/')) controller.abort();
  }

  return {
    snapshot(): ExtensionSnapshot {
      return { items: rows.all().map(row => summary(row)), builtins: [
        { id: 'candidate-markdown-v1', name: '候选文稿', kind: 'plugin', state: '随包内置，按会话确认启用',
          description: '复用现有draft_create工具，将模型产物保存为待核对文稿。', page: 'harness' },
        { id: 'duli-diagnostics', name: '独砺诊断MCP', kind: 'mcp', state: options.desktop ? '桌面连接器，先授权诊断范围' : '桌面应用授权后连接',
          description: '复用原开发者通道，将获准诊断交给外部MCP客户端。', page: 'developer-bridge' },
      ] };
    },
    detail(key: string): ExtensionDetail {
      const row = requireRow(key), value = decode(row);
      return { ...summary(row, value), skillContents: value.skills.map(skill => ({ id: skill.id, name: skill.name, instructions: skill.instructions })) };
    },
    preview(raw: unknown): ExtensionPreview {
      const input = z.strictObject({ filename: z.string().min(1).max(250), contents: z.string().max(1024 * 1024) }).parse(raw);
      const value = parseExtension(input.filename, input.contents), hash = extensionDigest(value);
      const key = value.id + '@' + value.version, previous = rows.get(key);
      if (previous && previous.hash !== hash) throw Error('EXTENSION_VERSION_CONFLICT');
      for (const [id, candidate] of candidates) if (candidate.expiresAt <= Date.now()) candidates.delete(id);
      if (candidates.size >= 20) candidates.delete(candidates.keys().next().value!);
      const previewId = randomUUID(), expiresAt = Date.now() + 5 * 60000;
      candidates.set(previewId, { value, hash, expiresAt });
      const row: Row = previous ?? { key, hash, enabled: false, removed: false, revision: 1,
        installedAt: new Date().toISOString(), encrypted: '', probes: [] };
      return { previewId, fingerprint: hash, expiresAt: new Date(expiresAt).toISOString(), item: summary(row, value), existing: !!previous,
        notices: ['新安装的扩展默认停用。技能在会话中明确选择后才会进入请求预览。',
          'Plugin支持声明式技能与MCP配置组合。HTTP MCP连接检查仅发送初始化和工具发现，通用会话工具调用另行接入。'],
        skillContents: value.skills.map(skill => ({ id: skill.id, name: skill.name, instructions: skill.instructions })) };
    },
    importPackage(raw: unknown) {
      const request = z.strictObject({ previewId: z.string().uuid(), fingerprint: z.string().length(64),
        operationId: z.string().uuid(), acknowledge: z.literal(true) }).parse(raw);
      return store.transaction(() => {
        options.authorize();
        const requestHash = extensionDigest(request), previousReceipt = receipts.get(request.operationId);
        if (previousReceipt) {
          if (previousReceipt.requestHash !== requestHash) throw Error('IDEMPOTENCY_CONFLICT');
          const current = requireRow(previousReceipt.key);
          return { key: current.key, reused: true, removed: current.removed };
        }
        const candidate = candidates.get(request.previewId);
        if (!candidate || candidate.expiresAt <= Date.now()) throw Error('EXTENSION_PREVIEW_EXPIRED');
        if (candidate.hash !== request.fingerprint) throw Error('EXTENSION_PREVIEW_CHANGED');
        const key = candidate.value.id + '@' + candidate.value.version, old = rows.get(key);
        if (old && old.hash !== candidate.hash) throw Error('EXTENSION_VERSION_CONFLICT');
        if (!old && rows.all().length >= 200) throw Error('EXTENSION_LIMIT_REACHED');
        if (!old) rows.put(key, { key, hash: candidate.hash, enabled: false, removed: false, revision: 1,
          installedAt: new Date().toISOString(), probes: [], encrypted: seal(JSON.stringify(candidate.value), vaultKey, key) });
        else if (old.removed) rows.put(key, { ...old, removed: false, enabled: false, revision: old.revision + 1 });
        receipts.put(request.operationId, { requestHash, key });
        return { key, reused: !!old && !old.removed };
      });
    },
    setEnabled(key: string, raw: unknown) {
      const request = versionInput.extend({ enabled: z.boolean() }).parse(raw);
      return store.transaction(() => {
        if (request.enabled) options.authorize();
        const row = requireRow(key), value = decode(row);
        if (row.removed) throw Error('EXTENSION_DISABLED');
        if (row.enabled === request.enabled) return summary(row, value);
        if (row.revision !== request.revision) throw Error('EXTENSION_STATE_CHANGED');
        if (request.enabled) for (const old of rows.all()) {
          if (old.key !== key && old.enabled && decode(old).id === value.id) {
            rows.put(old.key, { ...old, enabled: false, revision: old.revision + 1 }); abortPackage(old.key);
          }
        }
        const next = { ...row, enabled: request.enabled, revision: row.revision + 1 };
        rows.put(key, next);
        if (!request.enabled) abortPackage(key);
        return summary(next, value);
      });
    },
    remove(key: string, raw: unknown) {
      const request = versionInput.parse(raw);
      return store.transaction(() => {
        const row = requireRow(key);
        if (row.removed) return summary(row);
        if (row.revision !== request.revision) throw Error('EXTENSION_STATE_CHANGED');
        const next = { ...row, removed: true, enabled: false, revision: row.revision + 1 };
        rows.put(key, next); abortPackage(key);
        return summary(next);
      });
    },
    restore(key: string, raw: unknown) {
      const request = versionInput.parse(raw);
      return store.transaction(() => {
        options.authorize();
        const row = requireRow(key);
        if (!row.removed) return summary(row);
        if (row.revision !== request.revision) throw Error('EXTENSION_STATE_CHANGED');
        const next = { ...row, removed: false, enabled: false, revision: row.revision + 1 };
        rows.put(key, next);
        return summary(next);
      });
    },
    resolveSkills(ids: string[], engine: typeof extensionEngines[number]): SelectedSkill[] {
      if (ids.length > 3 || new Set(ids).size !== ids.length) throw Error('EXTENSION_SELECTION_CHANGED');
      return ids.map(id => {
        const split = id.lastIndexOf('/'), key = id.slice(0, split), localId = id.slice(split + 1);
        const row = requireRow(key), value = decode(row);
        if (!row.enabled || row.removed) throw Error('EXTENSION_DISABLED');
        if (!value.engines.includes(engine)) throw Error('EXTENSION_ENGINE_UNSUPPORTED');
        const skill = value.skills.find(item => item.id === localId);
        if (!skill) throw Error('EXTENSION_NOT_FOUND');
        return { id, packageKey: key, packageRevision: row.revision, hash: extensionDigest({ hash: row.hash, skill }),
          name: skill.name, version: value.version, instructions: skill.instructions };
      });
    },
    skillOptions(engine: typeof extensionEngines[number]): SkillOption[] {
      return rows.all().filter(row => row.enabled && !row.removed).flatMap(row => {
        const value = decode(row);
        if (!value.engines.includes(engine)) return [];
        return value.skills.map(skill => ({ id: row.key + '/' + skill.id, packageKey: row.key, packageRevision: row.revision,
          hash: extensionDigest({ hash: row.hash, skill }), name: skill.name, description: skill.description, version: value.version }));
      });
    },
    checkSkills(skills: SelectedSkill[]) {
      for (const skill of skills) {
        const row = requireRow(skill.packageKey);
        if (!row.enabled || row.removed || row.revision !== skill.packageRevision) throw Error('EXTENSION_SELECTION_CHANGED');
      }
    },
    async probe(key: string, serverId: string, raw: unknown) {
      const request = versionInput.extend({ hash: z.string().length(64) }).parse(raw);
      const selected = store.transaction(() => {
        options.authorize();
        const row = requireRow(key);
        if (!row.enabled || row.removed) throw Error('EXTENSION_DISABLED');
        if (row.hash !== request.hash || row.revision !== request.revision) throw Error('EXTENSION_STATE_CHANGED');
        const server = decode(row).mcpServers.find(server => server.id === serverId);
        if (!server) throw Error('EXTENSION_NOT_FOUND');
        if (server.transport !== 'http') throw Error('EXTENSION_MCP_TRANSPORT_UNSUPPORTED');
        return server;
      });
      const id = key + '/' + serverId;
      if (running.has(id) || running.size >= 4) throw Error('EXTENSION_PROBE_BUSY');
      const controller = new AbortController(); running.set(id, controller);
      try {
        const result = await probeHttpMcp(selected, options.version, controller.signal);
        if (closed) throw Error('EXTENSION_CLOSED');
        return store.transaction(() => {
          options.authorize();
          const row = requireRow(key);
          if (!row.enabled || row.removed) throw Error('EXTENSION_DISABLED');
          if (row.hash !== request.hash || row.revision !== request.revision) throw Error('EXTENSION_STATE_CHANGED');
          rows.put(key, { ...row, probes: [...row.probes.filter(probe => probe.serverId !== serverId), result] });
          return result;
        });
      } finally { running.delete(id); }
    },
    close() { closed = true; for (const controller of running.values()) controller.abort(); candidates.clear(); },
  };
}
