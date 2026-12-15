import { isIP } from 'node:net';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

export type ApiNetworkPolicy = { bindAddress: string; trustedProxyAddresses: string[] };

/** The caller must control every trusted proxy address and its forwarded headers. */
export function apiNetworkPolicy(env: NodeJS.ProcessEnv): ApiNetworkPolicy {
  const bindAddress = env.API_BIND_ADDRESS?.trim() || '127.0.0.1';
  if (!['127.0.0.1', '0.0.0.0', '::1', '::'].includes(bindAddress))
    throw Error('API_BIND_ADDRESS_INVALID');
  const raw = env.API_TRUST_PROXY_ADDRESSES?.trim();
  if (!raw) return { bindAddress, trustedProxyAddresses: [] };
  const addresses = raw.split(',').map(value => value.trim());
  if (addresses.length > 16 || addresses.some(address => !isIP(address) || address === '0.0.0.0' || address === '::'))
    throw Error('API_TRUST_PROXY_ADDRESSES_INVALID');
  return { bindAddress, trustedProxyAddresses: [...new Set(addresses)] };
}

export type ApiControlScope = 'account-notes' | 'account-learning' | undefined;

export function apiControlScope(env: NodeJS.ProcessEnv): ApiControlScope {
  const scope = env.DULI_CONTROL_SCOPE?.trim();
  if (!scope) return undefined;
  if (scope !== 'account-notes' && scope !== 'account-learning') throw Error('DULI_CONTROL_SCOPE_INVALID');
  return scope;
}

/** Restrict the pilot before the server reads or parses a request body. */
export function createControlScopeAdmission(scope: ApiControlScope, publicKnowledgeEnabled = false): RequestHandler {
  if (!scope) return (_req, _res, next) => next();

  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  const item = new RegExp(`^/api/v1/(?:notes|auth/sessions)/${uuid}/?$`, 'i');

  return (req, res, next) => {
    const path = req.path.toLowerCase().replace(/\/$/, '');
    const read = req.method === 'GET' || req.method === 'HEAD';
    const allowed =
      (publicKnowledgeEnabled && scope === 'account-learning' && ((read && path === '/api/v1/public-knowledge/catalog') ||
       (req.method === 'POST' && path === '/api/v1/public-knowledge/search'))) ||
      (scope === 'account-learning' && read && (path === '/learn' || path.startsWith('/learn/'))) ||
      (req.method === 'POST' && path === '/api/v1/note-writes') ||
      (read && new RegExp('^/api/v1/note-writes/' + uuid + '$', 'i').test(path)) ||
      (read && (path === '/api/v1/notes-page' || new RegExp('^/api/v1/note-operations/' + uuid + '$', 'i').test(path))) ||
      (scope === 'account-learning' && (
        (read && /^\/api\/v1\/feedback\/(?:tickets(?:\/[0-9a-f-]{36}(?:\/projection)?)?|operations\/[0-9a-f-]{36})$/.test(path)) ||
        (req.method === 'POST' && path === '/api/v1/feedback/commands') ||
        (read && path === '/api/v1/notifications') ||
        (req.method === 'PUT' && /^\/api\/v1\/notifications\/[0-9a-f-]{36}\/read$/i.test(path)) ||
        (read && /^\/api\/v1\/governance\/(?:state|audit|accounts\/[0-9a-f-]{36}|operations\/[0-9a-f-]{36})$/.test(path)) ||
        (req.method === 'POST' && /^\/api\/v1\/governance\/(?:reauth|close|roles|password)$/.test(path)) ||
        (read&&/^\/api\/v1\/account-web\/(?:state|notes|operations\/[0-9a-f-]{36})$/.test(path))||
        (req.method==='POST'&&['/api/v1/account-web/mutations','/api/v1/account-web/preview','/api/v1/account-exams/commands'].includes(path))||
        (read&&/^\/api\/v1\/account-exams(?:\/[0-9a-f-]{36}|\/operations\/[0-9a-f-]{36})?$/.test(path))||
        (read && /^\/api\/v1\/learning-(?:profile|plan|reading|history)\/head$/.test(path)) ||
        ((path === '/api/v1/learning-profile' || path === '/api/v1/learning-plan' || path === '/api/v1/learning-reading' || path === '/api/v1/learning-history') && (read || req.method === 'PUT' || req.method === 'DELETE')) ||
        (read && new RegExp('^/api/v1/learning-(?:profile|plan|reading|history)/operations/' + uuid + '$', 'i').test(path)) ||
        (read && path === '/api/v1/social/overview') ||
        (req.method === 'PUT' && path === '/api/v1/social/privacy') ||
        (req.method === 'POST' && ['/api/v1/social/lookup', '/api/v1/social/requests', '/api/v1/social/blocks', '/api/v1/social/reports'].includes(path)) ||
        (req.method === 'POST' && new RegExp('^/api/v1/social/requests/' + uuid + '/action$', 'i').test(path)) ||
        (req.method === 'DELETE' && new RegExp('^/api/v1/social/(?:friends|blocks)/' + uuid + '$', 'i').test(path)) ||
        (read && (path === '/api/v1/case-sim/state' || new RegExp('^/api/v1/case-sim/matches/' + uuid + '$', 'i').test(path))) ||
        (req.method === 'POST' && ['/api/v1/case-sim/rooms', '/api/v1/case-sim/queue/enqueue', '/api/v1/case-sim/queue/cancel', '/api/v1/case-sim/queue/confirm'].includes(path)) ||
        (req.method === 'PUT' && new RegExp('^/api/v1/case-sim/rooms/' + uuid + '/config$', 'i').test(path)) ||
        (req.method === 'POST' && new RegExp('^/api/v1/case-sim/rooms/' + uuid + '/(?:ready|start|stop-backfill|invites|kick|transfer-host|leave|disconnect)$', 'i').test(path)) ||
        (req.method === 'POST' && new RegExp('^/api/v1/case-sim/invites/' + uuid + '/respond$', 'i').test(path)) ||
        (req.method === 'POST' && new RegExp('^/api/v1/case-sim/matches/' + uuid + '/(?:messages|handover|advance-day|draft|submit|review|swap-task|mute|reconnect|leave)$', 'i').test(path))
      )) ||
      (read && [
        '/api/v1/health', '/api/v1/auth/me', '/api/v1/auth/sessions', '/api/v1/notes',
      ].includes(path)) ||
      (req.method === 'POST' && [
        '/api/v1/auth/register', '/api/v1/auth/login', '/api/v1/auth/logout', '/api/v1/notes',
      ].includes(path)) ||
      (item.test(req.path) && (
        (path.startsWith('/api/v1/notes/') && (read || req.method === 'PUT' || req.method === 'DELETE')) ||
        (path.startsWith('/api/v1/auth/sessions/') && req.method === 'DELETE')
      ));
    if (allowed) return next();

    res.setHeader('Connection', 'close');
    res.status(503).json({
      code: 'CONTROL_SCOPE_CLOSED',
      message: scope === 'account-learning' ? '当前试点仅开放账号、笔记、学习档案与计划。' : '当前试点仅开放账号和笔记。',
      requestId: res.locals.requestId,
    });
    req.resume();
  };
}

type Lease = { running: boolean; workDone: boolean; released: boolean; release: () => void };

/** A slot covers body parsing and the complete operation, including unknown in-flight work. */
export function createBodyAdmission(limit: number, code: string, message: string, options: { holdForResponse?: boolean } = {}) {
  let active = 0;
  const leases = new WeakMap<Response, Lease>();
  const gate: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
      if (req.aborted || res.destroyed || res.writableEnded) { req.resume(); return; }
      if (active >= limit) {
        res.setHeader('Retry-After', '2');
        res.setHeader('Connection', 'close');
        res.status(503).json({ code, message, requestId: res.locals.requestId });
        req.resume();
        return;
      }
      active++;
      const release = () => {
        if (lease.released) return;
        lease.released = true;
        active--;
        leases.delete(res);
        req.removeListener('aborted', aborted);
        res.removeListener('finish', ended);
        res.removeListener('close', ended);
        res.removeListener('error', ended);
      };
      const lease: Lease = { running: false, workDone: false, released: false, release };
      // Before the handler starts, aborts and parser errors release the slot.
      // During storage work the handler retains it until the work settles.
      const ended = () => { if (!lease.running || lease.workDone) release(); };
      const aborted = () => { if (!lease.running || lease.workDone) release(); };
      leases.set(res, lease);
      req.once('aborted', aborted);
      res.once('finish', ended);
      res.once('close', ended);
      res.once('error', ended);
      next();
  };
  return {
    gate,
    owns: (response: Response) => leases.has(response),
    async run<T>(res: Response, work: () => Promise<T>): Promise<T> {
      const lease = leases.get(res);
      if (!lease || lease.released) throw Error('REQUEST_CAPACITY_LEASE_INVALID');
      lease.running = true;
      try { return await work(); }
      finally {
        lease.workDone = true;
        if (!options.holdForResponse || res.destroyed || res.writableFinished) lease.release();
      }
    },
  };
}

export function createUploadAdmission() {
  const message = '当前上传处理繁忙，请稍后重试。';
  const parts = createBodyAdmission(2, 'UPLOAD_CAPACITY_BUSY', message);
  const completion = createBodyAdmission(1, 'UPLOAD_CAPACITY_BUSY', message);
  return {
    part: parts.gate,
    completion: completion.gate,
    run<T>(response: Response, work: () => Promise<T>) {
      if (parts.owns(response)) return parts.run(response, work);
      if (completion.owns(response)) return completion.run(response, work);
      throw Error('UPLOAD_CAPACITY_LEASE_INVALID');
    },
  };
}
