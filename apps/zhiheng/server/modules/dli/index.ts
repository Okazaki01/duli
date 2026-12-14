import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { localReaderId, readGrantInputSchema, readIssueSchema, readScopeSchema, type ReadGrant } from '../../../shared/local-tools';
import type { DliState } from '../../../shared/dli';
import type { localToolService } from '../local-tools';
import { LocalEmbedding, modelSha256, tokenizerSha256 } from '../retrieval/embedding';

type ReadTools = Pick<ReturnType<typeof localToolService>, 'preview' | 'issue' | 'invoke' | 'revoke' | 'snapshot'>;
type Binding = { grant: ReadGrant; capability: string; operationId: string };
const cliRequest = z.discriminatedUnion('command', [
  z.strictObject({ command: z.literal('status') }),
  z.strictObject({ command: z.literal('rag.embed'), query: z.string().trim().min(2).max(200) }),
  z.strictObject({ command: z.literal('textbook.search'), book: readScopeSchema.shape.bookId,
    year: z.number().int(), query: z.string().trim().min(2).max(200), limit: z.number().int().min(1).max(6) }),
  z.strictObject({ command: z.literal('textbook.read'), book: readScopeSchema.shape.bookId,
    year: z.number().int(), page: z.number().int().min(1).max(10000), offset: z.number().int().min(0).max(200000), length: z.number().int().min(1).max(6000) }),
]);
const messages: Record<string, string> = {
  DLI_UNAVAILABLE: '本机 CLI 尚未就绪，请启动桌面版并检查组件。',
  DLI_GRANT_REQUIRED: '请先在扩展中心选择教材页码并确认授权。',
  DLI_GRANT_ACTIVE: '已有生效的 CLI 授权，请先停止。',
  DLI_PREVIEW_INVALID: '授权预览已失效，请重新核对范围。',
  DLI_BUSY: '授权操作正在进行，请稍后重试。',
  DLI_REQUEST_INVALID: '命令参数无效，请运行 dli --help。',
  DLI_FAILED: '本机资料读取未完成，请在独砺中核对授权和来源。',
  RAG_EMBEDDING_UNAVAILABLE: '本机 BGE 查询向量不可用，请检查模型和运行环境。',
  READ_OUT_OF_SCOPE: '所选书籍、页码或年度不在本次授权范围内。',
  READ_CALL_LIMIT: '本次授权的调用次数已用完。',
  READ_OUTPUT_LIMIT: '本次授权的返回额度已用完。',
  READ_SOURCE_CHANGED: '本机教材或索引已变化，请重新确认授权。',
  READ_GRANT_EXPIRED: '本次授权已到期，请重新确认。',
};
const failure = (error: string) => ({ ok: false, error, message: messages[error] ?? messages.DLI_FAILED });

export function dliPipeName(dataDir: string) {
  return 'duli-cli-' + createHash('sha256').update(resolve(dataDir).toLowerCase(), 'utf8').digest('hex').slice(0, 32);
}

export function createDliService(options: { readTools: ReadTools; dataDir: string; executablePath?: string; ragEmbedding?: {modelDir: string; runtimeDir?: string} }) {
  let child: ChildProcessWithoutNullStreams | undefined, lines: Interface | undefined;
  let ready = false, closed = false, activating = false, binding: Binding | undefined;
  const previews = new Map<string, string>();
  const lifecycle = new AbortController();
  let embedding: LocalEmbedding | undefined, embeddingPromise: Promise<LocalEmbedding> | undefined;
  const embeddingCalls = new Set<Promise<unknown>>();
  const pipeName = dliPipeName(options.dataDir);

  function current(): ReadGrant | null {
    if (!binding) return null;
    const fresh = options.readTools.snapshot().grants.find(item => item.id === binding?.grant.id);
    if (!fresh || fresh.status !== 'active' || !fresh.currentSession || Date.parse(fresh.expiresAt) <= Date.now()) {
      binding = undefined;
      return null;
    }
    binding.grant = fresh;
    return fresh;
  }
  function state(): DliState {
    const grant = current();
    return { available: ready && !closed, executablePath: options.executablePath ?? null, pipeName,
      message: ready && !closed ? '本机 CLI 已就绪' : '桌面 CLI 未就绪', grant };
  }
  function stop() {
    if (activating && !closed) throw Error('DLI_BUSY');
    const existing = binding;
    if (existing) options.readTools.revoke(existing.grant.id, existing.grant.revision);
    binding = undefined;
    return state();
  }
  async function dispatch(raw: unknown) {
    const parsed = cliRequest.safeParse(raw);
    if (!parsed.success) return failure('DLI_REQUEST_INVALID');
    const request = parsed.data;
    if (request.command === 'rag.embed') {
      if (!options.ragEmbedding || closed) return failure('RAG_EMBEDDING_UNAVAILABLE');
      const work = (async () => {
        if (!embeddingPromise) embeddingPromise = LocalEmbedding.create(options.ragEmbedding!.modelDir, options.ragEmbedding!.runtimeDir)
          .then(value => (embedding = value)).catch(error => { embeddingPromise = undefined; throw error; });
        const model = await embeddingPromise;
        const result = await model.embed([request.query], 'query', lifecycle.signal);
        return { ok: true, data: { modelSha256, tokenizerSha256, values: Array.from(result.vectors[0]), truncated: result.truncated > 0 } };
      })();
      embeddingCalls.add(work);
      try { return await work; } catch { return failure('RAG_EMBEDDING_UNAVAILABLE'); }
      finally { embeddingCalls.delete(work); }
    }
    if (request.command === 'status') {
      const grant = current();
      return { ok: true, data: { available: ready && !closed,
        grant: grant && { status: grant.status, year: grant.input.year, scopes: grant.scopes.map(({bookId,bookTitle,fromPage,toPage}) => ({bookId,bookTitle,fromPage,toPage})),
          expiresAt: grant.expiresAt, callsUsed: grant.callsUsed, maxCalls: grant.input.maxCalls,
          outputCharsUsed: grant.outputCharsUsed, maxOutputChars: grant.input.maxOutputChars } } };
    }
    const grant = current(), authorized = binding;
    if (!grant || !authorized || closed || !ready) return failure('DLI_GRANT_REQUIRED');
    const envelope = { grantId: grant.id, revision: grant.revision, agentId: localReaderId, operationId: randomUUID() };
    const input = request.command === 'textbook.search'
      ? { ...envelope, tool: 'knowledge.search' as const, arguments: { query: request.query, year: request.year, bookIds: [request.book], limit: request.limit, strategy: 'hybrid' as const } }
      : { ...envelope, tool: 'knowledge.read' as const, arguments: { bookId: request.book, year: request.year, page: request.page, offset: request.offset, length: request.length } };
    try {
      const result = await options.readTools.invoke(input, authorized.capability, lifecycle.signal);
      if (result.call.status !== 'succeeded') return failure(result.call.error && result.call.error in messages ? result.call.error : 'DLI_FAILED');
      return { ok: true, data: result.data };
    } catch (error) {
      const code = (error as Error).message;
      return failure(code in messages ? code : 'DLI_FAILED');
    }
  }
  async function start() {
    if (closed || child || process.platform !== 'win32' || !options.executablePath || !existsSync(options.executablePath)) return;
    const env = Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP'].flatMap(name => process.env[name] ? [[name, process.env[name]!]] : []));
    const processChild = spawn(options.executablePath, ['--serve', '--pipe', pipeName, '--parent', String(process.pid)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
    child = processChild;
    // Neither requests nor results are written to application or development logs.
    processChild.stderr.resume();
    processChild.stdin.on('error', () => {});
    lines = createInterface({ input: processChild.stdout, crlfDelay: Infinity });
    await new Promise<void>(resolveStart => {
      let settled = false;
      const settle = () => { if (!settled) { settled = true; clearTimeout(timer); resolveStart(); } };
      const timer = setTimeout(() => { processChild.kill(); settle(); }, 8000);
      lines!.on('line', line => {
        let packet: { kind?: unknown; payload?: unknown };
        try { packet = JSON.parse(line); } catch { processChild.kill(); return; }
        if (packet.kind === 'ready') { ready = true; settle(); return; }
        if (packet.kind !== 'request' || !ready) { processChild.kill(); return; }
        void dispatch(packet.payload).then(result => {
          if (child === processChild && !processChild.stdin.destroyed) processChild.stdin.write(JSON.stringify(result) + '\n');
        }, () => {
          if (child === processChild && !processChild.stdin.destroyed) processChild.stdin.write(JSON.stringify(failure('DLI_FAILED')) + '\n');
        });
      });
      processChild.once('error', () => { ready = false; if (child === processChild) child = undefined; try { stop(); } catch {} settle(); });
      processChild.once('exit', () => { ready = false; if (child === processChild) child = undefined; try { stop(); } catch {} settle(); });
    });
  }
  return {
    start, state,
    async preview(raw: unknown) {
      if (!ready || closed) throw Error('DLI_UNAVAILABLE');
      if (current()) throw Error('DLI_GRANT_ACTIVE');
      const input = readGrantInputSchema.parse(raw);
      if (input.agentId !== localReaderId) throw Error('DLI_PREVIEW_INVALID');
      const result = await options.readTools.preview(input);
      if (previews.size >= 20) previews.delete(previews.keys().next().value!);
      previews.set(result.id, result.payloadHash);
      return result;
    },
    async activate(raw: unknown) {
      if (!ready || closed) throw Error('DLI_UNAVAILABLE');
      const input = readIssueSchema.parse(raw);
      const existing = current();
      if (existing) {
        if (binding?.operationId === input.operationId && previews.get(input.previewId) === input.payloadHash) return state();
        throw Error('DLI_GRANT_ACTIVE');
      }
      if (previews.get(input.previewId) !== input.payloadHash) throw Error('DLI_PREVIEW_INVALID');
      if (activating) throw Error('DLI_BUSY');
      activating = true;
      try {
        const issued = await options.readTools.issue(input);
        if (closed || !ready) { options.readTools.revoke(issued.grant.id, issued.grant.revision); throw Error('DLI_UNAVAILABLE'); }
        binding = { ...issued, operationId: input.operationId };
        return state();
      } finally { activating = false; }
    },
    stop,
    async close() {
      if (closed) return;
      closed = true; lifecycle.abort();
      try { stop(); } catch {}
      lines?.close();
      if (child) { child.kill(); child = undefined; }
      ready = false; previews.clear();
      await Promise.allSettled([...embeddingCalls]);
      if (embedding) await embedding.dispose();
    },
  };
}

export function registerDliRoutes(app: FastifyInstance, dli: ReturnType<typeof createDliService>) {
  const handle = async <T>(reply: FastifyReply, work: () => Promise<T> | T) => {
    try { return await work(); }
    catch (error) {
      const code = (error as Error).message;
      if (code in messages) return reply.code(409).send({ error: code, message: messages[code] });
      throw error;
    }
  };
  app.get('/api/dli/state', () => dli.state());
  app.post('/api/dli/previews', (req, reply) => handle(reply, () => dli.preview(req.body)));
  app.post('/api/dli/activate', (req, reply) => handle(reply, () => dli.activate(req.body)));
  app.post('/api/dli/stop', (_req, reply) => handle(reply, () => dli.stop()));
}
