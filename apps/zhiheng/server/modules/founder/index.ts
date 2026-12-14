import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type { createStore } from '../../storage';
import { seal, unseal } from '../model-gateway/security';
import { managementActions, type FounderState, type ManagedGrant, type ManagementActor, type ManagementAudit, type ManagementResult } from '../../../shared/founder';

const derive = promisify(scrypt), password = z.string().min(10).max(128);
const secretSchema = z.object({ salt: z.string().regex(/^[a-f0-9]{32}$/), hash: z.string().regex(/^[a-f0-9]{128}$/) });
const policySchema = z.object({ revision: z.number().int().nonnegative(), epoch: z.number().int().nonnegative(), enabled: z.boolean(), password: secretSchema.optional(), recovery: secretSchema.optional() }).refine(p => !p.enabled || !!(p.password && p.recovery));
type Policy = z.infer<typeof policySchema>;
type Token = { id: string; hash: string; browser: string; client: string; revision: number; epoch: number; createdAt: string; expiresAt: string; deadline: number };
type Context = { actor: ManagementActor; revision?: number; epoch?: number };
export const founderMessages: Record<string, string> = {
  FOUNDER_SESSION_REQUIRED: '此操作需要管理解锁。请解锁后回到原操作重新确认；没有自动重试。',
  FOUNDER_CHANGED: '管理设置或会话已变化，请刷新后重新解锁。',
  FOUNDER_PASSWORD_INVALID: '管理密码或恢复码不正确。',
  FOUNDER_RATE_LIMIT: '验证尝试过于频繁，请稍后再试；学习和停止操作仍可使用。',
  FOUNDER_STATE_INVALID: '管理保护状态无法读取，授权变更已关闭；请保留数据并检查备份。',
  FOUNDER_DISABLED: '尚未启用管理密码保护。',
  FOUNDER_ALREADY_ENABLED: '管理保护已开启，请使用现有密码解锁。',
  FOUNDER_BROWSER_REQUIRED: '请先刷新治理页面以建立当前浏览器会话。',
  FOUNDER_GRANT_CHANGED: '授权状态或版本已变化，请刷新后核对。',
};
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export function founderService(store: ReturnType<typeof createStore>, key: Buffer, ports: {
  grants(): { grants: ManagedGrant[]; gaps: string[] };
  revoke(kind: ManagedGrant['kind'], id: string, revision: number): void;
  now?: () => number; monotonic?: () => number; ttlMs?: number;
}) {
  const settings = store.scope<{ id: string; encrypted: string }>('p63.private.management');
  const audits = store.scope<{ id: string; encrypted: string }>('p63.private.audits');
  const receipts = store.scope<{ id: string; hash: string; target: string }>('p63.private.revocations');
  const throttle = store.scope<{ id: string; failures: number; retryAt: number }>('p63.private.auth-throttle');
  const context = new AsyncLocalStorage<Context>(), sessions = new Map<string, Token>(), cookieKey = randomBytes(32);
  const now = ports.now ?? Date.now, mono = ports.monotonic ?? (() => performance.now()), ttl = ports.ttlMs ?? 10 * 60000;
  let closed = false, verifying = 0;
  function policy(): Policy {
    const row = settings.get('local'); if (!row) return { revision: 0, epoch: 0, enabled: false };
    try { return policySchema.parse(JSON.parse(unseal(row.encrypted, key, 'p63-policy'))); } catch { throw Error('FOUNDER_STATE_INVALID'); }
  }
  function put(p: Policy) { settings.put('local', { id: 'local', encrypted: seal(JSON.stringify(p), key, 'p63-policy') }); }
  function audit(action: string, outcome: string, target?: string) {
    const value: ManagementAudit = { id: randomUUID(), at: new Date(now()).toISOString(), action, outcome, ...(target ? { target } : {}) };
    audits.put(value.id, { id: value.id, encrypted: seal(JSON.stringify(value), key, value.id) });
    const all = audits.all(); for (const old of all.slice(0, Math.max(0, all.length - 500))) audits.remove(old.id);
  }
  function active(actor: ManagementActor, p = policy()) {
    if (closed || !actor.token) return undefined;
    const s = sessions.get(hash(actor.token));
    if (!s || s.browser !== actor.browser || s.client !== actor.client || !p.enabled || s.revision !== p.revision || s.epoch !== p.epoch || now() >= Date.parse(s.expiresAt) || mono() >= s.deadline) { if (s && (s.revision !== p.revision || s.epoch !== p.epoch || now() >= Date.parse(s.expiresAt) || mono() >= s.deadline)) sessions.delete(s.hash); return undefined; }
    return s;
  }
  function actorRequired(actor: ManagementActor) { if (!actor.browser || !z.string().uuid().safeParse(actor.client).success) throw Error('FOUNDER_BROWSER_REQUIRED'); }
  function requireSession(actor: ManagementActor) { const s = active(actor); if (!s) throw Error('FOUNDER_SESSION_REQUIRED'); return s; }
  function authorize(action: string, target?: string) {
    const c = context.getStore(); if (!c || closed) throw Error('FOUNDER_SESSION_REQUIRED');
    const p = policy();
    if (c.revision === undefined) { c.revision = p.revision; c.epoch = p.epoch; }
    if (c.revision !== p.revision || c.epoch !== p.epoch) throw Error('FOUNDER_CHANGED');
    if (p.enabled) requireSession(c.actor);
    if (target) audit(action, 'committed', target);
  }
  function state(actor: ManagementActor): FounderState {
    const p = policy(), current = active(actor, p), projected = ports.grants();
    const list = [...sessions.values()].filter(s => s.revision === p.revision && s.epoch === p.epoch && now() < Date.parse(s.expiresAt) && mono() < s.deadline);
    const view = (s: Token) => ({ id: s.id, createdAt: s.createdAt, expiresAt: s.expiresAt, current: s.id === current?.id });
    return { enabled: p.enabled, revision: p.revision, session: current ? view(current) : null, sessions: current ? list.map(view) : [], ...projected, protectedActions: [...managementActions], audits: audits.all().slice(-100).reverse().map(a => JSON.parse(unseal(a.encrypted, key, a.id))) };
  }
  async function encoded(secret: string) { checkThrottle(); verifying++;try{const salt = randomBytes(16).toString('hex'); return { salt, hash: (await derive(secret, salt, 64) as Buffer).toString('hex') };}finally{verifying--;} }
  function checkThrottle() { if (verifying >= 2 || (throttle.get('local')?.retryAt ?? 0) > now()) throw Error('FOUNDER_RATE_LIMIT'); }
  async function verify(secret: string, expected: NonNullable<Policy['password']>) {
    checkThrottle(); verifying++;
    try {
      const ok = timingSafeEqual(await derive(secret, expected.salt, 64) as Buffer, Buffer.from(expected.hash, 'hex'));
      store.transaction(() => { const old = throttle.get('local') ?? { id: 'local', failures: 0, retryAt: 0 }; throttle.put('local', ok ? { id: 'local', failures: 0, retryAt: 0 } : { id: 'local', failures: old.failures + 1, retryAt: old.failures + 1 >= 5 ? now() + 30000 : 0 }); });
      if (!ok) { audit('验证管理身份', 'denied'); throw Error('FOUNDER_PASSWORD_INVALID'); }
    } finally { verifying--; }
  }
  function session(actor: ManagementActor, p: Policy) {
    actorRequired(actor); for (const s of sessions.values()) if (s.browser === actor.browser && s.client === actor.client || now() >= Date.parse(s.expiresAt) || mono() >= s.deadline) sessions.delete(s.hash);
    if (sessions.size >= 64) throw Error('FOUNDER_RATE_LIMIT');
    const token = 'duli-manage.' + randomBytes(32).toString('base64url'), s: Token = { id: randomUUID(), hash: hash(token), browser: actor.browser, client: actor.client, revision: p.revision, epoch: p.epoch, createdAt: new Date(now()).toISOString(), expiresAt: new Date(now() + ttl).toISOString(), deadline: mono() + ttl };
    sessions.set(s.hash, s); audit('管理解锁', 'issued', s.id); return token;
  }
  function response(actor: ManagementActor, token?: string, recoveryCode?: string): ManagementResult { return { state: state({ ...actor, token: token ?? actor.token }), ...(token ? { token } : {}), ...(recoveryCode ? { recoveryCode } : {}) }; }
  async function change(actor: ManagementActor, raw: unknown, kind: 'setup' | 'credential' | 'recover' | 'disable') {
    actorRequired(actor); const shape = { revision: z.number().int().nonnegative() };
    const v = (kind === 'setup' ? z.strictObject({ ...shape, password, acknowledge: z.literal(true) }) : kind === 'recover' ? z.strictObject({ ...shape, recoveryCode: z.string().min(20).max(128), newPassword: password }) : kind === 'credential' ? z.strictObject({ ...shape, password: z.string().max(128), newPassword: password }) : z.strictObject({ ...shape, password: z.string().max(128) })).parse(raw) as { revision: number; password?: string; newPassword?: string; recoveryCode?: string };
    const before = policy(); if (before.revision !== v.revision) throw Error('FOUNDER_CHANGED');
    if (kind === 'setup') { if (before.enabled) throw Error('FOUNDER_ALREADY_ENABLED'); checkThrottle(); }
    else { if (!before.enabled) throw Error('FOUNDER_DISABLED'); if (kind !== 'recover') requireSession(actor); await verify(kind === 'recover' ? v.recoveryCode! : v.password!, kind === 'recover' ? before.recovery! : before.password!); }
    const recoveryCode = kind === 'disable' ? undefined : 'duli-recover.' + randomBytes(24).toString('base64url');
    const credentials = recoveryCode ? { password: await encoded(kind === 'setup' ? v.password! : v.newPassword!), recovery: await encoded(recoveryCode) } : {};
    const p = store.transaction(() => {
      const latest = policy(); if (latest.revision !== before.revision || latest.epoch !== before.epoch || closed) throw Error('FOUNDER_CHANGED');
      if (kind !== 'setup' && kind !== 'recover') requireSession(actor);
      const next = { revision: before.revision + 1, epoch: before.epoch + 1, enabled: kind !== 'disable', ...credentials };
      put(next); audit({ setup: '开启管理保护', credential: '更换管理密码', recover: '恢复管理密码', disable: '关闭管理保护' }[kind], 'committed'); return next;
    });
    sessions.clear(); return response(actor, p.enabled ? session(actor, p) : undefined, recoveryCode);
  }
  return {
    state, authorize, audit, change,
    withActor<T>(actor: ManagementActor, fn: () => T): T { return context.run({ actor }, fn); },
    browser(cookieHeader?: string): { id: string; setCookie?: string } {
      const text = cookieHeader?.split(';').map(v => v.trim()).find(v => v.startsWith('duli_management_browser='))?.slice('duli_management_browser='.length) ?? '';
      const [id, mac] = text.split('.'), sign = (id: string) => createHmac('sha256', cookieKey).update(id).digest('hex');
      if (z.string().uuid().safeParse(id).success && /^[a-f0-9]{64}$/.test(mac ?? '') && timingSafeEqual(Buffer.from(mac), Buffer.from(sign(id)))) return { id };
      const next = randomUUID(); return { id: next, setCookie: `duli_management_browser=${next}.${sign(next)}; HttpOnly; SameSite=Strict; Path=/api` };
    },
    async unlock(actor: ManagementActor, raw: unknown) {
      actorRequired(actor); const v = z.strictObject({ password: z.string().max(128) }).parse(raw), before = policy();
      if (!before.enabled) throw Error('FOUNDER_DISABLED'); await verify(v.password, before.password!);
      return store.transaction(() => { const p = policy(); if (closed || p.revision !== before.revision || p.epoch !== before.epoch) throw Error('FOUNDER_CHANGED'); return response(actor, session(actor, p)); });
    },
    lock(actor: ManagementActor) { const s = active(actor); if (s) { sessions.delete(s.hash); audit('锁定本窗口', 'revoked', s.id); } return response(actor); },
    lockAll(actor: ManagementActor) { store.transaction(() => { const p = policy(); put({ ...p, epoch: p.epoch + 1 }); audit('撤销全部管理会话', 'revoked'); }); sessions.clear(); return response(actor); },
    revokeSession(actor: ManagementActor, raw: unknown) { requireSession(actor); const { id } = z.strictObject({ id: z.string().uuid() }).parse(raw); const s = [...sessions.values()].find(s => s.id === id); if (s) { sessions.delete(s.hash); audit('撤销管理会话', 'revoked', id); } return response(actor); },
    revokeGrant(raw: unknown) {
      const v = z.strictObject({ kind: z.enum(['local-read', 'diagnostics']), id: z.string().uuid(), revision: z.number().int().positive(), operationId: z.string().uuid() }).parse(raw), digest = hash(JSON.stringify(v));
      return store.transaction(() => { const old = receipts.get(v.operationId); if (old) { if (old.hash !== digest) throw Error('IDEMPOTENCY_CONFLICT'); return { revoked: true, id: old.target, replayed: true }; }
        const current = ports.grants().grants.find(g => g.kind === v.kind && g.id === v.id); if (!current || current.revision !== v.revision || current.status !== 'active') throw Error('FOUNDER_GRANT_CHANGED');
        ports.revoke(v.kind, v.id, v.revision); receipts.put(v.operationId, { id: v.operationId, hash: digest, target: v.id }); audit('撤回' + (v.kind === 'local-read' ? '资料授权' : '诊断授权'), 'revoked', v.id); return { revoked: true, id: v.id, replayed: false };
      });
    },
    close() { closed = true; sessions.clear(); context.disable(); },
  };
}
