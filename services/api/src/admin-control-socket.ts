import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { AdminLoginCodes } from './admin-login-codes';
import { AdminWeb, adminWebAccess, adminWebAccounts, adminWebClaim, adminWebLogin } from './admin-web';

const uuid = z.string().uuid();
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const issue = z.object({ ownerId: uuid, challengeId: uuid, code: z.string().regex(/^\d{8}$/), expectedSettingsRevision: revision }).strict();
const settings = z.object({ ownerId: uuid, intervalSeconds: z.number().int().min(15).max(300), expectedSettingsRevision: revision, operationId: uuid }).strict();
const activate = z.object({ generation: uuid, operationId: uuid }).strict();
const LIMIT = 4096;

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(body));
}
async function body(req: IncomingMessage): Promise<unknown> {
  const size = Number(req.headers['content-length'] ?? 0);
  if (!Number.isFinite(size) || size < 0 || size > LIMIT) throw Error('TOO_LARGE');
  const chunks: Buffer[] = []; let total = 0;
  for await (const chunk of req) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += value.length;
    if (total > LIMIT) throw Error('TOO_LARGE');
    chunks.push(value);
  }
  if (total === 0) return undefined;
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Error('INVALID_INPUT'); }
}
export function createAdminControlHandler(codes: AdminLoginCodes, web?: AdminWeb) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const match = /^Bearer ([a-fA-F0-9]{64})$/.exec(req.headers.authorization ?? '');
    if (!match || !codes.authenticate(match[1])) { req.resume(); send(res, 401, { code: 'UNAUTHORIZED' }); return; }
    try {
      const input = await body(req);
      if (req.method === 'GET' && req.url === '/v1/status' && input === undefined) return send(res, 200, await codes.status());
      if (req.method === 'POST' && req.url === '/v1/issue') return send(res, 200, await codes.issue(issue.parse(input)));
      if (req.method === 'POST' && req.url === '/v1/settings') return send(res, 200, await codes.settings(settings.parse(input)));
      if (req.method === 'POST' && req.url === '/v1/activate') return send(res, 200, await codes.activate(activate.parse(input)));
      if (web && req.method === 'POST') {
        if (req.url === '/v1/web/login') {
          const actor = await web.signIn(adminWebLogin.parse(input));
          return actor ? send(res, 200, { actor }) : send(res, 401, { code: 'WEB_ADMIN_REQUIRED' });
        }
        if (req.url === '/v1/web/authorize') {
          const allowed = await web.authorized(adminWebClaim.parse(input));
          return allowed ? send(res, 200, { ok: true }) : send(res, 401, { code: 'WEB_ADMIN_REQUIRED' });
        }
        if (req.url === '/v1/web/accounts') return send(res, 200, await web.accounts(adminWebAccounts.parse(input).offset));
        if (req.url === '/v1/web/access') {
          const result = await web.access(adminWebAccess.parse(input));
          return result ? send(res, 200, result) : send(res, 401, { code: 'WEB_ADMIN_REQUIRED' });
        }
      }
      return send(res, 404, { code: 'NOT_FOUND' });
    } catch (error) {
      const value = error instanceof Error ? error.message : '';
      const known = new Set(['TOO_LARGE','INVALID_INPUT','ADMIN_NOT_FOUND','ADMIN_VERSION_CONFLICT','ADMIN_IDEMPOTENCY_CONFLICT',
        'ADMIN_GENERATION_MISMATCH','ADMIN_CHALLENGE_SUPERSEDED','ADMIN_CHALLENGE_BUSY','ADMIN_CONTROL_UNAVAILABLE','ADMIN_REVISION_EXHAUSTED','ADMIN_INPUT_INVALID']);
      const code = error instanceof z.ZodError ? 'INVALID_INPUT' : known.has(value) ? value : 'ADMIN_CONTROL_UNAVAILABLE';
      const status = code === 'TOO_LARGE' ? 413 : code === 'INVALID_INPUT' || code === 'ADMIN_INPUT_INVALID' ? 400 :
        code === 'ADMIN_NOT_FOUND' ? 404 : code === 'ADMIN_CONTROL_UNAVAILABLE' ? 503 : 409;
      if (!res.headersSent) send(res, status, { code });
    }
  };
}
async function staleSocket(path: string) {
  let stat;
  try { stat = await lstat(path); } catch (e: any) { if (e.code === 'ENOENT') return; throw e; }
  if (!stat.isSocket()) throw Error('ADMIN_SOCKET_PATH_UNSAFE');
  const live = await new Promise<boolean>((resolve, reject) => {
    const socket = connect(path);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', (e: NodeJS.ErrnoException) => { socket.destroy(); if (e.code === 'ECONNREFUSED' || e.code === 'ENOENT') resolve(false); else reject(e); });
  });
  if (live) throw Error('ADMIN_SOCKET_IN_USE');
  const current = await lstat(path).catch(() => undefined);
  if (current && current.isSocket() && current.ino === stat.ino && current.dev === stat.dev) await unlink(path);
  else if (current) throw Error('ADMIN_SOCKET_PATH_CHANGED');
}
export async function startAdminControlSocket(codes: AdminLoginCodes, path: string, web?: AdminWeb): Promise<Server> {
  if (!codes.hasKey() || !codes.generation) throw Error('ADMIN_CONTROL_UNAVAILABLE');
  const windowsPipe = process.platform === 'win32' && /^\\\\\.\\pipe\\[^\\]+$/.test(path);
  if (!windowsPipe && (process.platform === 'win32' || !isAbsolute(path))) throw Error('ADMIN_SOCKET_PATH_UNSAFE');
  if (!windowsPipe) await staleSocket(path);
  const handler = createAdminControlHandler(codes, web);
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>((resolve, reject) => {
    const mask = process.umask();
    try {
      if (!windowsPipe) process.umask(mask | 0o117);
      server.once('error', reject);
      server.listen(path, () => { server.removeListener('error', reject); resolve(); });
    } finally { if (!windowsPipe) process.umask(mask); }
  });
  try { if (!windowsPipe) await chmod(path, 0o660); }
  catch (error) { await new Promise<void>(resolve => server.close(() => resolve())); throw error; }
  return server;
}
