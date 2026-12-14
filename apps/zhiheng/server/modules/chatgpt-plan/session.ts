import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify, type JsonWebKey } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { z } from 'zod';
import type { ChatGptPlanState, PlanModel } from '../../../shared/chatgpt-plan';
import { planIssues, planHttpCode } from '../../../shared/chatgpt-plan';
import type { StoredProvider } from '../model-gateway';
import {streamPlanResponse} from './stream';
import type {PostOptions} from '../model-gateway/security';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const tokenUrl = issuer + '/api/accounts/oauth/token';
const planScope = 'chatgpt.tokens.use.direct';
const firstClient = 'dynamic_agent_client';
const newNonce = () => randomBytes(32).toString('base64url');
const credential = z.string().min(1).max(65536);
const modelSchema = z.object({ id: z.string().uuid(), slug: z.string(), name: z.string() });
const grantSchema = z.object({
  access: credential, refresh: credential.nullable(), hint: credential.nullable(),
  until: z.number(), scopes: z.array(z.string()),
});
const accountSchema = z.object({
  id: z.string().uuid(), subject: z.string(), client: z.string(), email: z.string(),
  created: z.string(), models: z.array(modelSchema), grant: grantSchema.nullable(),
});
const fileSchema = z.object({
  version: z.literal(1), host: z.string().startsWith('urn:uuid:'),
  active: z.string().uuid().nullable(), welcomed: z.boolean(), accounts: z.array(accountSchema),
});
type Book = z.infer<typeof fileSchema>;
type Account = Book['accounts'][number];
type Grant = NonNullable<Account['grant']>;
export type PlanPorts = {
  load: () => string | null;
  save: (data: string) => void;
  openBrowser: (url: string) => Promise<void>;
  fetch?: typeof fetch;
};
const tokenResponse = z.object({
  access_token: credential, token_type: z.string().regex(/^Bearer$/i),
  expires_in: z.number().int().positive(), scope: z.string().optional(),
  refresh_token: credential.optional(), id_token: credential.optional(),
});
type Token = z.infer<typeof tokenResponse>;
type Attempt = { state: string; nonce: string; verifier: string; redirect: string; server: Server;
  account?: Account; timer?: NodeJS.Timeout; consuming: boolean };
const bad = (code: string): never => { throw Error(code); };
const equal = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function planErrorCode(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (code.startsWith('PROVIDER_STREAM_') || code==='PROVIDER_EMPTY_RESPONSE') return 'PLAN_PROTOCOL';
  return Object.hasOwn(planIssues, code) ? code : 'PLAN_NETWORK';
}
function toGrant(t: Token, previous?: Grant): Grant {
  return { access: t.access_token, refresh: t.refresh_token ?? previous?.refresh ?? null,
    hint: t.id_token ?? previous?.hint ?? null, until: Date.now() + t.expires_in * 1000,
    scopes: t.scope === undefined ? previous?.scopes ?? [] : t.scope.split(/\s+/).filter(Boolean) };
}
function newBook(): Book {
  return { version: 1, host: 'urn:uuid:' + randomUUID(), active: null, welcomed: false, accounts: [] };
}

export function createPlanSession(ports?: PlanPorts) {
  let book = newBook(), broken = false, issue: string | null = null, pending: Attempt | undefined;
  if (ports) {
    try { const file = ports.load(); if (file !== null) book = fileSchema.parse(JSON.parse(file)); }
    catch { broken = true; issue = 'PLAN_VAULT'; }
  }
  const refreshing = new Map<string, Promise<Grant>>();
  const ending = new Set<string>();
  let requests = new AbortController();
  function stopRequests() {requests.abort(); requests = new AbortController();}
  let closed = false;
  const current = () => book.accounts.find(a => a.id === book.active);
  const canUse = (a?: Account) => !!a?.grant?.scopes.includes(planScope) && !ending.has(a.id) && !broken && !closed;
  function requirePorts() {
    if (!ports || closed) return bad('PLAN_DESKTOP');
    if (broken) return bad('PLAN_VAULT');
    return ports;
  }
  function persist() {
    try { requirePorts().save(JSON.stringify(book)); }
    catch { broken = true; issue = 'PLAN_VAULT'; bad('PLAN_VAULT'); }
  }
  function state(): ChatGptPlanState {
    const active = current();
    return { available: !!ports && !broken && !closed, pending: !!pending, active: book.active,
      accounts: book.accounts.map(a => ({ id: a.id, label: (a.email || 'ChatGPT') + ' · ' + a.id.slice(0, 6),
        connected: !!a.grant && !ending.has(a.id), canUsePlan: canUse(a) })),
      models: canUse(active) ? active!.models.map(m => ({...m})) : [],
      welcome: !book.welcomed && canUse(active), issue };
  }
  async function send(url: string, init: RequestInit = {}) {
    const fetcher = requirePorts().fetch ?? fetch;
    return fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(18000),
      credentials: 'omit', cache: 'no-store' });
  }
  async function json(url: string, init?: RequestInit) {
    const r = await send(url, init);
    const data = await r.json().catch(() => null);
    if (!r.ok) bad(planHttpCode(data?.error?.code ?? data?.error, r.status));
    return data;
  }
  async function tokens(values: Record<string,string>) {
    const parsed = tokenResponse.safeParse(await json(tokenUrl, {method:'POST', body: new URLSearchParams({...values, resource})}));
    return parsed.success ? parsed.data : bad('PLAN_PROTOCOL');
  }
  async function identity(jwt: string, client: string, nonce?: string) {
    const parts = jwt.split('.');
    if (parts.length !== 3) return bad('PLAN_IDENTITY');
    let h, p;
    try { h = JSON.parse(Buffer.from(parts[0],'base64url').toString()); p = JSON.parse(Buffer.from(parts[1],'base64url').toString()); }
    catch { return bad('PLAN_IDENTITY'); }
    if (h?.alg !== 'RS256' || typeof h.kid !== 'string' || !p || typeof p !== 'object') return bad('PLAN_IDENTITY');
    const jwks = await json(issuer + '/.well-known/jwks.json');
    const keys = Array.isArray(jwks?.keys) ? jwks.keys.filter((k: Record<string,unknown>) =>
      k.kid === h.kid && k.kty === 'RSA' && (!k.alg || k.alg === 'RS256') && (!k.use || k.use === 'sig')) : [];
    const aud = Array.isArray(p.aud) ? p.aud : [p.aud], now = Date.now() / 1000;
    if (keys.length !== 1 || !verify('RSA-SHA256', Buffer.from(parts[0]+'.'+parts[1]),
      createPublicKey({key: keys[0] as JsonWebKey, format:'jwk'}), Buffer.from(parts[2],'base64url')) ||
      p.iss !== issuer || !aud.includes(client) || ((aud.length > 1 || p.azp !== undefined) && p.azp !== client) ||
      !Number.isFinite(p.exp) || p.exp <= now || (p.nbf !== undefined && (!Number.isFinite(p.nbf) || p.nbf > now + 30)) ||
      !Number.isFinite(p.iat) || p.iat > now + 60 || typeof p.sub !== 'string' || !p.sub ||
      (nonce !== undefined && (typeof p.nonce !== 'string' || !equal(nonce, p.nonce)))) return bad('PLAN_IDENTITY');
    return { subject: p.sub as string, email: typeof p.email === 'string' ? p.email.slice(0,254) : '' };
  }
  function cancel() {
    if (!pending) return;
    const a = pending; pending = undefined; clearTimeout(a.timer); a.server.close();
  }
  async function getGrant(a: Account): Promise<Grant> {
    requirePorts();
    const prior = a.grant;
    if (!prior || ending.has(a.id)) return bad('PLAN_SIGNIN');
    if (!prior.scopes.includes(planScope)) return bad('PLAN_SCOPE');
    if (prior.until > Date.now()+60000) return prior;
    if (!prior.refresh) {a.grant=null; persist(); return bad('PLAN_SIGNIN');}
    const existing = refreshing.get(a.id);
    if (existing) return existing;
    const work = (async () => {
      try {
        const t = await tokens({grant_type:'refresh_token',client_id:a.client,refresh_token:prior.refresh!});
        if (t.id_token && (await identity(t.id_token,a.client)).subject !== a.subject) bad('PLAN_IDENTITY');
        if (a.grant !== prior || closed) return bad('PLAN_SIGNIN');
        const next = toGrant(t,prior); a.grant = next; persist();
        if (!next.scopes.includes(planScope)) bad('PLAN_SCOPE');
        return next;
      } catch (error) {
        if (a.grant === prior && planErrorCode(error) === 'PLAN_SIGNIN') { a.grant = null; persist(); }
        throw error;
      }
    })().finally(() => refreshing.delete(a.id));
    refreshing.set(a.id,work);
    return work;
  }
  async function catalog(a: Account) {
    const g = await getGrant(a);
    const result = await json(resource + '/models',{ headers:{ Authorization:'Bearer '+g.access } });
    if (!Array.isArray(result?.models)) bad('PLAN_PROTOCOL');
    const seen = new Set<string>(), models: PlanModel[] = [];
    for (const m of result.models) {
      if (m?.visibility !== 'list' || typeof m.slug !== 'string' || !m.slug || m.slug.length > 120 || seen.has(m.slug)) continue;
      seen.add(m.slug);
      models.push({id:a.models.find(x=>x.slug === m.slug)?.id ?? randomUUID(), slug:m.slug,
        name:typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : m.slug});
    }
    if (closed || a.grant !== g || ending.has(a.id)) bad('PLAN_SIGNIN');
    a.models = models; persist();
  }
  async function start(accountId?: string) {
    const host = requirePorts(); cancel(); issue = null;
    const account = accountId ? book.accounts.find(a => a.id === accountId) : undefined;
    if (accountId && (!account || ending.has(accountId))) bad('PLAN_SIGNIN');
    persist();
    const a: Attempt = {state:newNonce(), nonce:newNonce(), verifier:newNonce(), redirect:'', account, consuming:false,
      server:createServer({maxHeaderSize:16384,requestTimeout:10000})};
    pending = a;
    a.server.on('request', async (req,res) => {
      res.setHeader('Cache-Control','no-store'); res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('Content-Type','text/plain; charset=utf-8'); res.setHeader('Connection','close');
      const url = URL.parse(req.url ?? '/', 'http://127.0.0.1');
      if (!url || !a.redirect || req.method !== 'GET' || req.headers.host !== new URL(a.redirect).host || url.pathname !== '/auth/callback') {
        res.writeHead(404).end(); return;
      }
      const query = url.searchParams, st = query.getAll('state');
      if (a !== pending || a.consuming || st.length !== 1 || !equal(st[0],a.state)) { res.writeHead(400).end('登录请求无效。'); return; }
      a.consuming = true;
      try {
        if (query.has('error')) bad(query.get('error') === 'access_denied' ? 'PLAN_DENIED' : 'PLAN_AUTH');
        const clients = query.getAll('client_id'), codes = query.getAll('code');
        const client = clients[0] ?? account?.client;
        if (clients.length > 1 || !client || client === firstClient || !/^[A-Za-z0-9._-]{1,255}$/.test(client) ||
          (account && client !== account.client) || codes.length !== 1 || !codes[0]) throw Error('PLAN_IDENTITY');
        const t = await tokens({grant_type:'authorization_code',client_id:client,code:codes[0],code_verifier:a.verifier,redirect_uri:a.redirect});
        const who = await identity(t.id_token ?? '', client, a.nonce);
        const prior = book.accounts.find(saved=>saved.client === client);
        if (a !== pending || closed || (prior && prior.subject !== who.subject) || (account && prior !== account)) throw Error('PLAN_IDENTITY');
        const entry: Account = prior ?? {id:randomUUID(),subject:who.subject,client,email:'',created:new Date().toISOString(),models:[],grant:null};
        entry.email = who.email; entry.grant = toGrant(t);
        if (!prior) book.accounts.push(entry);
        stopRequests(); book.active = entry.id; persist();
        if (canUse(entry)) {
          try { await catalog(entry); } catch (e) { if (a === pending) issue = planErrorCode(e); }
        } else issue = 'PLAN_SCOPE';
        res.end('登录已完成。请返回独砺查看可用模型。');
      } catch (e) {
        if (a === pending) issue = planErrorCode(e);
        res.writeHead(400).end('本次登录未完成。请返回独砺查看原因。');
      } finally { if (a === pending) cancel(); }
    });
    a.server.on('clientError', (_error,socket) => socket.destroy());
    try {
      await new Promise<void>((yes,no) => { a.server.once('error',no); a.server.listen(0,'127.0.0.1',yes); });
      if (a !== pending) { a.server.close(); return state(); }
      const addr = a.server.address(); if (!addr || typeof addr === 'string') throw Error('PLAN_NETWORK');
      a.redirect = 'http://127.0.0.1:'+addr.port+'/auth/callback';
      a.timer = setTimeout(()=>{ if (pending === a) {issue='PLAN_TIMEOUT'; cancel();} },5*60*1000); a.timer.unref();
      const url = new URL(issuer+'/api/accounts/authorize');
      url.search = new URLSearchParams({client_id:account?.client ?? firstClient, ext_agent_host_id:book.host,
        ...(account ? account.grant?.hint ? {id_token_hint:account.grant.hint} : {} : {agent_name_hint:'独砺 DULI'}),
        response_type:'code',redirect_uri:a.redirect,scope:'openid profile email offline_access resource.invoke '+planScope,
        resource,state:a.state,nonce:a.nonce,code_challenge_method:'S256',
        code_challenge:createHash('sha256').update(a.verifier).digest('base64url')}).toString();
      await host.openBrowser(url.href);
    } catch(e) { if (pending === a) cancel(); throw e; }
    return state();
  }
  function providers(): StoredProvider[] {
    const a = current(); if (!a || !canUse(a)) return [];
    return a.models.map(m=>({id:m.id,model:m.slug,name:m.name+' · ChatGPT 套餐',enabled:true,authMode:'chatgpt-plan',
      type:'openai-responses',baseUrl:resource,supplierId:a.id,supplierName:'ChatGPT 私人订阅',supplierEnabled:true,
      harnesses:['dsh'],createdAt:a.created}));
  }
  return {state, start, providers, cancel:()=>{cancel(); return state();},
    close(){closed=true; stopRequests(); cancel();},
    requestSignal(){return requests.signal;},
    respond(token:string,body:unknown,signal:AbortSignal|undefined,options:PostOptions) {
      return streamPlanResponse(requirePorts().fetch??fetch,token,body,signal,options);
    },
    welcome(){requirePorts(); book.welcomed = true; persist(); return state();},
    async select(id:string) {
      requirePorts(); const a = book.accounts.find(x=>x.id===id); if (!a?.grant || ending.has(id)) return bad('PLAN_SIGNIN');
      cancel(); if (book.active!==id) stopRequests(); book.active = id; issue = null; persist();
      if (canUse(a)) try { await catalog(a); } catch (e) { issue = planErrorCode(e); }
      return state();
    },
    async refreshModels(){const a=current(); if (!a) return bad('PLAN_SIGNIN'); await catalog(a); issue=null; return state();},
    async bearer(modelId:string) {
      const a = current(); if (!a || !a.models.some(m=>m.id===modelId)) return bad('PLAN_MODEL');
      const g = await getGrant(a); if (a !== current() || a.grant !== g || !canUse(a)) return bad('PLAN_SIGNIN');
      return g.access;
    },
    async disconnect(id:string) {
      requirePorts(); const a = book.accounts.find(x=>x.id===id);
      if (!a || ending.has(id)) return state();
      ending.add(id); if (book.active===id) stopRequests(); cancel(); issue = null;
      try {
        await refreshing.get(id)?.catch(()=>{});
        if (a.grant?.refresh) {
          const response = await send(issuer+'/api/accounts/oauth/revoke',{method:'POST',body:new URLSearchParams({
            token:a.grant.refresh,token_type_hint:'refresh_token',client_id:a.client})});
          if (response.status !== 200) issue='PLAN_REVOKE_UNKNOWN';
        } else if (a.grant) issue='PLAN_REVOKE_UNKNOWN';
      } catch { issue='PLAN_REVOKE_UNKNOWN'; }
      finally { a.grant=null; ending.delete(id); if (book.active===id) book.active=null; persist(); }
      return state();
    },
  };
}
export type PlanSession = ReturnType<typeof createPlanSession>;
