import type { State } from '../../shared/contracts';
import { friendlyError } from '../friendly-errors';
import type { AccountWebDomain } from '../../../../packages/contracts/src/account-web';
import { accountExamCommandSchema, accountExamReceiptSchema, accountExamStateSchema, type AccountExamCommand, type AccountExamReceipt, type AccountExamState } from '../../../../packages/contracts/src/account-exams';
import type { PublicCoreExam } from '../../shared/learning-core';
import { reauthenticationSchema, changePasswordSchema, roleCommandSchema } from '../../../../packages/contracts/src/governance';
import { FEEDBACK_POLICY,feedbackCommandSchema,feedbackContentSchema,feedbackSourceSchema,feedbackListQuerySchema,feedbackReceiptSchema,type FeedbackPending,type FeedbackPreview } from '../../../../packages/contracts/src/cloud-feedback';
import { readFeedbackPending,reserveFeedback,deliverFeedback,finishFeedback,FeedbackStorageError } from './feedback-storage';
import { notificationQuerySchema, notificationReadSchema, notificationPageSchema, notificationReceiptSchema } from '../../../../packages/contracts/src/notifications';

export type WebUser = { id: string; email: string; displayName: string };
type Session = { user: WebUser; csrf: string; generation: string; epoch: string; versions?: Record<AccountWebDomain, number> };
export type Receipt = { operationId: string; status: 'APPLIED'; result: unknown } | { operationId: string; status: 'REJECTED'; code: string; message: string };
export type Pending = { scope: string; operationId: string; generation: string; path: string; method: string; body: unknown; baseRevision: number; createdAt: string; kind?: 'exam'; requestHash?: string; delivery?: Receipt | AccountExamReceipt };
export type Archived = Pending & { archiveKey: string; archivedAt: string };
export class AccountWebError extends Error {
  constructor(message: string, public status = 0, public code = 'ACCOUNT_WEB_ERROR') { super(friendlyError(message, code)); }
}
let session: Session | undefined;
const controlGrants = new Map<string, { token: string; epoch: string; expiresAt: string }>();
const feedbackPreviews=new Map<string,{preview:FeedbackPreview;epoch:string;clientId:string}>();
let processed: { item: Pending; epoch: string; afterRead: number } | undefined;
let readSerial = 0, completedRead = 0;
const channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('duli-account-web-v1');
export const isAccountWeb = () => /^\/learn(?:\/|$)/.test(location.pathname);
const changed = () => { window.dispatchEvent(new Event('duli-web-pending')); channel?.postMessage({ type: 'pending' }); };
channel?.addEventListener('message', event => {
  if (event.data?.type === 'pending') window.dispatchEvent(new Event('duli-web-pending'));
  if (event.data?.type === 'auth' && session) { clearSession(); window.dispatchEvent(new Event('duli-web-auth-changed')); }
});
export function setSession(user: WebUser, csrf: string, generation: string, broadcast = false) {
  feedbackPreviews.clear();
  controlGrants.clear();
  processed = undefined;
  readSerial = 0; completedRead = 0;
  session = { user, csrf, generation, epoch: crypto.randomUUID() };
  if (broadcast) channel?.postMessage({ type: 'auth' });
}
export function clearSession(broadcast = false) {
  feedbackPreviews.clear();
  controlGrants.clear();
  session = undefined;
  processed = undefined;
  readSerial = 0; completedRead = 0;
  if (broadcast) channel?.postMessage({ type: 'auth' });
}
export function currentSession() { return session; }
function sameSession(value: Session) { return session?.epoch === value.epoch; }
function requireSession() {
  if (!session) throw new AccountWebError('登录状态已变化，请重新登录。', 401, 'SESSION_CHANGED');
  return session;
}
function invalidate(value: Session) {
  if (sameSession(value)) { clearSession(); window.dispatchEvent(new Event('duli-web-auth-changed')); }
}
const scopeFor = (value: Session) => JSON.stringify([location.origin, value.user.id]);

let database: Promise<IDBDatabase> | undefined;
function openDatabase() {
  if (!database) database = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('duli-account-web-recovery', 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('pending')) db.createObjectStore('pending', { keyPath: 'scope' });
      const archive = db.objectStoreNames.contains('archive') ? request.transaction!.objectStore('archive') : db.createObjectStore('archive', { keyPath: 'archiveKey' });
      if (!archive.indexNames.contains('scope')) archive.createIndex('scope', 'scope');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('浏览器恢复记录数据库被其他页面阻塞。'));
  }).catch(error => { database = undefined; throw error; });
  return database;
}
async function pendingFor(scope: string): Promise<Pending | undefined> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('pending', 'readonly'), request = tx.objectStore('pending').get(scope);
    tx.oncomplete = () => resolve(request.result as Pending | undefined);
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('无法读取恢复记录。'));
  });
}
export async function readRecovery() {
  const value = requireSession(), scope = scopeFor(value), db = await openDatabase();
  const pending = await pendingFor(scope);
  const archive = await new Promise<Archived[]>((resolve, reject) => {
    const tx = db.transaction('archive', 'readonly'), request = tx.objectStore('archive').index('scope').getAll(scope);
    tx.oncomplete = () => resolve((request.result as Archived[]).sort((a, b) => b.archivedAt.localeCompare(a.archivedAt)));
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('无法读取隔离记录。'));
  });
  if (!sameSession(value)) throw new AccountWebError('账号已变化。', 401, 'SESSION_CHANGED');
  return { pending, archive };
}
async function reserve(item: Pending) {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('pending', 'readwrite'), store = tx.objectStore('pending');
    let occupied = false;
    const get = store.get(item.scope);
    get.onsuccess = () => { if (get.result) { occupied = true; tx.abort(); } else store.add(item); };
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(occupied ? new AccountWebError('已有未决学习操作，请先在恢复栏核对。', 409, 'PENDING_OPERATION') : tx.error ?? new Error('无法保存原请求，未发送。'));
  });
  changed();
}
async function storeDelivery(item: Pending, delivery: Receipt | AccountExamReceipt) {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['pending', 'archive'], 'readwrite'), store = tx.objectStore('pending'), get = store.get(item.scope);
    get.onsuccess = () => {
      const existing = get.result as Pending | undefined;
      if (existing?.operationId === item.operationId) { store.put({ ...existing, delivery }); return; }
      const archive = tx.objectStore('archive'), archived = archive.get(JSON.stringify([item.scope, item.operationId]));
      archived.onsuccess = () => { if (archived.result) archive.put({ ...archived.result, delivery }); };
    };
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('无法保存回执，请保留原请求。'));
  });
  changed();
}
async function removePending(item: Pending, archive: boolean) {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(archive ? ['pending', 'archive'] : ['pending'], 'readwrite');
    const store = tx.objectStore('pending'), get = store.get(item.scope);
    get.onsuccess = () => {
      const existing = get.result as Pending | undefined;
      if (existing?.operationId !== item.operationId) return;
      if (archive) tx.objectStore('archive').put({ ...existing, archiveKey: JSON.stringify([item.scope, item.operationId]), archivedAt: new Date().toISOString() });
      store.delete(item.scope);
    };
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('无法更新恢复记录。'));
  });
  changed();
}
export async function confirmDelivery(item: Pending) {
  const value = requireSession();
  if (item.scope !== scopeFor(value)) throw new AccountWebError('账号已变化，请重新核对。');
  const current = await pendingFor(item.scope);
  if (!current || current.operationId !== item.operationId || !current.delivery) throw new AccountWebError('尚未取得终态回执。');
  await removePending(current, false);
}
export function confirmProcessedAfterRefresh() {
  const candidate = processed;
  if (!candidate || session?.epoch !== candidate.epoch || completedRead <= candidate.afterRead) return;
  processed = undefined;
  window.setTimeout(() => {
    if (session?.epoch === candidate.epoch) void removePending(candidate.item, false).catch(() => changed());
  }, 0);
}
export async function archiveOld(item: Pending) {
  const value = requireSession();
  if (item.scope !== scopeFor(value) || item.generation === value.generation) throw new AccountWebError('只有旧代次原请求可隔离。');
  await removePending(item, true);
}
function parseReceipt(data: any, id: string): Receipt {
  if (data?.operationId !== id || (data.status !== 'APPLIED' && data.status !== 'REJECTED') ||
      (data.status === 'APPLIED' && !('result' in data)) ||
      (data.status === 'REJECTED' && (typeof data.code !== 'string' || typeof data.message !== 'string')))
    throw new AccountWebError('服务回执无法核对，原请求已保留。', 0, 'INVALID_RECEIPT');
  return data as Receipt;
}
async function request(path: string, method = 'GET', body?: unknown, value?: Session, generation?: string, signal?: AbortSignal, additionalHeaders: Record<string,string> = {}) {
  let response: Response;
  try {
    response = await fetch(path, { method, credentials: 'same-origin', cache: 'no-store', signal,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(value ? { 'X-Account-Id': value.user.id, 'X-CSRF-Token': value.csrf } : {}),
        ...(generation ? { 'X-Duli-Generation': generation } : {}), ...additionalHeaders },
      body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    throw new AccountWebError(path.endsWith('/mutations') || path.endsWith('/account-exams/commands') ? '网络未返回结果，请在恢复栏核对原请求。' : '网络暂时不可用，请稍后重试。', 0, 'NETWORK_UNKNOWN');
  }
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    if (value && (response.status === 401 || data?.code === 'CSRF_REJECTED' || data?.code === 'ACCOUNT_CHANGED' || data?.code === 'RECOVERY_GENERATION_CHANGED')) invalidate(value);
    throw new AccountWebError(data?.message ?? '服务暂时不可用，请稍后重试。', response.status, data?.code);
  }
  return data;
}
export const health = () => request('/api/v1/health');
export const identity = () => request('/api/v1/auth/me');
export const authenticate = (kind: 'login' | 'register', input: unknown) => request('/api/v1/auth/' + kind, 'POST', input);
export async function logout() { const value = requireSession(); return request('/api/v1/auth/logout', 'POST', undefined, value, value.generation); }
export async function sessions() { const value = requireSession(); const result = await request('/api/v1/auth/sessions', 'GET', undefined, value); if (!sameSession(value)) throw new AccountWebError('账号已变化。'); return result; }
export async function revokeSession(id: string) { const value = requireSession(); return request('/api/v1/auth/sessions/' + encodeURIComponent(id), 'DELETE', undefined, value, value.generation); }
export async function readAccountNotes(cursor?: string | null) {
  const value = requireSession();
  const data = await request('/api/v1/account-web/notes' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), 'GET', undefined, value);
  if (!sameSession(value)) throw new AccountWebError('账号已变化。', 401, 'SESSION_CHANGED');
  if (!Array.isArray(data?.items) || !(data.nextCursor === null || typeof data.nextCursor === 'string')) throw new AccountWebError('账号笔记分页无法核对。');
  return data as { items: import('../../shared/contracts').Note[]; nextCursor: string | null };
}

const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value as object).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])])) : value;
async function examHash(command: unknown) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(canonical(command))));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
async function parseExamReceipt(data: unknown, item: Pending): Promise<AccountExamReceipt> {
  const parsed = accountExamReceiptSchema.safeParse(data), command = accountExamCommandSchema.safeParse(item.body);
  if (!parsed.success || !command.success || parsed.data.operationId !== item.operationId || !item.requestHash ||
      item.requestHash !== await examHash(command.data) || parsed.data.requestHash !== item.requestHash ||
      (parsed.data.status === 'APPLIED' && parsed.data.examId !== (command.data.kind === 'publish' ? command.data.publication.id : command.data.examId)))
    throw new AccountWebError('模考回执与原请求不符，已保留原请求。', 0, 'INVALID_RECEIPT');
  return parsed.data;
}
async function sendExamOriginal(item: Pending, value: Session) {
  if (item.generation !== value.generation) throw new AccountWebError('原请求属于旧代次，不能在当前代次重发。', 409, 'OLD_GENERATION');
  if (!item.requestHash || item.requestHash !== await examHash(item.body)) throw new AccountWebError('模考原请求无法核对。', 409, 'INVALID_REQUEST');
  const receipt = await parseExamReceipt(await request('/api/v1/account-exams/commands', 'POST', item.body, value, item.generation), item);
  await storeDelivery(item, receipt);
  return receipt;
}
export async function readWebExams(cursor?: string | null) {
  const value = requireSession(), result = await request('/api/v1/account-exams' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), 'GET', undefined, value);
  if (!sameSession(value)) throw new AccountWebError('账号已变化。', 401, 'SESSION_CHANGED');
  if (!Array.isArray(result?.items) || !(result.nextCursor === null || typeof result.nextCursor === 'string')) throw new AccountWebError('账号模考列表无法核对。');
  return result as { items: { id: string; revision: number; status: string; title: string; deadline: string }[]; nextCursor: string | null };
}
export async function readWebExam(id: string): Promise<AccountExamState> {
  const value = requireSession(), result = await request('/api/v1/account-exams/' + encodeURIComponent(id), 'GET', undefined, value);
  if (!sameSession(value)) throw new AccountWebError('账号已变化。', 401, 'SESSION_CHANGED');
  const parsed = accountExamStateSchema.safeParse(result);
  if (!parsed.success || parsed.data.id !== id) throw new AccountWebError('账号模考状态无法核对。');
  return parsed.data;
}
export async function previewWebExam(body: unknown) {
  const value = requireSession(), result = await request('/api/v1/account-web/preview', 'POST', { path: '/learning/core/exams/preview', body }, value, value.generation);
  if (!sameSession(value)) throw new AccountWebError('账号已变化。', 401, 'SESSION_CHANGED');
  const parsed = accountExamCommandSchema.options[0].shape.publication.safeParse(result?.publication);
  if (!parsed.success || !result?.exam || result.exam.id !== parsed.data.id) throw new AccountWebError('模考预览无法核对。');
  return { publication: parsed.data, exam: result.exam as PublicCoreExam };
}
export async function executeWebExam(commandInput: AccountExamCommand) {
  const value = requireSession(), command = accountExamCommandSchema.parse(commandInput), operationId = command.operationId;
  const item: Pending = { scope: scopeFor(value), operationId, generation: value.generation, kind: 'exam', path: '/account-exams/commands', method: 'POST',
    body: JSON.parse(JSON.stringify(command)), baseRevision: command.kind === 'publish' ? 0 : command.expectedRevision, requestHash: await examHash(command), createdAt: new Date().toISOString() };
  try { await reserve(item); }
  catch (error) { if (error instanceof AccountWebError) throw error; throw new AccountWebError('浏览器无法持久保存模考原请求，本次没有发送。', 0, 'RECOVERY_STORAGE_UNAVAILABLE'); }
  if (!sameSession(value)) throw new AccountWebError('账号已变化，原请求未发送并已保留。', 401, 'SESSION_CHANGED');
  const receipt = await sendExamOriginal(item, value);
  if (!sameSession(value)) throw new AccountWebError('账号已变化，请在原账号核对模考回执。', 401, 'SESSION_CHANGED');
  if (receipt.status === 'REJECTED') {
    window.setTimeout(() => { if (sameSession(value)) void removePending(item, false).catch(() => changed()); }, 0);
    return receipt;
  }
  processed = { item, epoch: value.epoch, afterRead: readSerial };
  return receipt;
}

function domainFor(path: string, method: string): AccountWebDomain | 'notes' | undefined {
  if ((path === '/profile' || path === '/learning/enrollment/setup') && method === 'PUT' || ['/learning/enrollment/reset','/learning/enrollment/confirm'].includes(path) && method === 'POST') return 'profile';
  if ((path === '/tasks' || path === '/learning/core/plan/apply') && method === 'POST' || /^\/tasks\/[0-9a-f-]{36}$/i.test(path) && ['PATCH', 'DELETE'].includes(method)) return 'plan';
  if (path === '/learning/core/reading' && method === 'PUT') return 'reading';
  if (path === '/learning/core/draft' && method === 'PUT' || path === '/learning/core/attempts' && method === 'POST' || path === '/attempts' && method === 'POST' || path === '/review' && method === 'PUT' || /^\/learning\/core\/attempts\/[0-9a-f-]{36}\/(assessment|review)$/i.test(path) && method === 'PUT') return 'history';
  if (path === '/notes' && method === 'POST' || /^\/notes\/[0-9a-f-]{36}$/i.test(path) && ['PUT', 'DELETE'].includes(method)) return 'notes';
  return undefined;
}
async function sendOriginal(item: Pending, value: Session, signal?: AbortSignal) {
  if (item.generation !== value.generation) throw new AccountWebError('原请求属于旧代次，不能在当前代次重发。', 409, 'OLD_GENERATION');
  const { operationId, path, method, body, baseRevision } = item;
  const data = await request('/api/v1/account-web/mutations', 'POST', { operationId, path, method, body, baseRevision }, value, item.generation, signal);
  const receipt = parseReceipt(data, item.operationId);
  await storeDelivery(item, receipt);
  return receipt;
}
export async function lookupReceipt(item: Pending) {
  const value = requireSession();
  if (item.scope !== scopeFor(value)) throw new AccountWebError('账号已变化。');
  if (item.generation !== value.generation) throw new AccountWebError('原请求属于旧代次，当前服务无法证明旧代次结果。');
  try {
    const data = await request((item.kind === 'exam' ? '/api/v1/account-exams/operations/' : '/api/v1/account-web/operations/') + encodeURIComponent(item.operationId), 'GET', undefined, value);
    const receipt = item.kind === 'exam' ? await parseExamReceipt(data, item) : parseReceipt(data, item.operationId);
    await storeDelivery(item, receipt);
    return receipt;
  } catch (error) {
    if (error instanceof AccountWebError && error.status === 404) return undefined;
    throw error;
  }
}
export async function retryOriginal(item: Pending) {
  const value = requireSession();
  if (item.scope !== scopeFor(value)) throw new AccountWebError('账号已变化。');
  const current = await pendingFor(item.scope);
  if (!current || current.operationId !== item.operationId || current.delivery) throw new AccountWebError('原请求状态已变化，请重新核对。');
  return current.kind === 'exam' ? sendExamOriginal(current, value) : sendOriginal(current, value);
}
async function governanceRequest(path: string, verb: string, body: unknown, value: Session, signal?: AbortSignal) {
  const url = new URL(path, location.origin), clientId = url.searchParams.get('clientId');
  if (!clientId || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientId)) throw new AccountWebError('安全页面标识无效，请重新打开账号页面。');
  const action = url.pathname.slice('/account/governance/'.length);
  const allowed = verb === 'GET' ? /^(state|audit|accounts\/[a-f0-9-]{36}|operations\/[a-f0-9-]{36})$/i.test(action)
    : verb === 'POST' && ['reauth','close','roles','password'].includes(action);
  if (!allowed) throw new AccountWebError('不支持的安全操作。', 403, 'GOVERNANCE_PATH_UNSUPPORTED');
  url.searchParams.delete('clientId');
  let grant = controlGrants.get(clientId);
  if (grant && (grant.epoch !== value.epoch || Date.parse(grant.expiresAt) <= Date.now())) { controlGrants.delete(clientId); grant = undefined; }
  const headers: Record<string,string> = grant ? { 'X-Duli-Control-Token': grant.token } : {};
  if (action === 'reauth') body = reauthenticationSchema.parse(body);
  if (action === 'password') body = changePasswordSchema.parse(body);
  if (action === 'roles') body = roleCommandSchema.parse(body);
  if (action === 'close') controlGrants.delete(clientId);
  let result: any;
  try { result = await request('/api/v1/governance/' + action + url.search, verb, body, value, value.generation, signal, headers); }
  catch (error) { if (['CONTROL_SESSION_REQUIRED','PLATFORM_ADMIN_REQUIRED'].includes((error as AccountWebError).code)) controlGrants.delete(clientId); throw error; }
  if (!sameSession(value)) throw new AccountWebError('账号已变化，请重新核对安全页面。',401,'SESSION_CHANGED');
  if (action === 'reauth') {
    if (!/^[a-f0-9]{64}$/.test(result?.token ?? '') || !['account-security','platform-admin'].includes(result?.scope) || !Number.isFinite(Date.parse(result?.expiresAt))) throw new AccountWebError('短时安全会话响应无法核对。');
    controlGrants.set(clientId,{token:result.token,epoch:value.epoch,expiresAt:result.expiresAt});
    return {scope:result.scope,expiresAt:result.expiresAt};
  }
  if (action === 'state' && !result.controlSession) controlGrants.delete(clientId);
  if (action === 'password' && result.status === 'APPLIED') { clearSession(true); window.dispatchEvent(new Event('duli-web-auth-changed')); }
  return result;
}
async function feedbackRequest(path:string,verb:string,body:unknown,value:Session,signal?:AbortSignal){
 const url=new URL(path,location.origin),clientId=url.searchParams.get('clientId'),action=url.pathname.slice('/account/feedback/'.length);
 if(!clientId||!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientId))throw new AccountWebError('反馈页面标识无效。');
 url.searchParams.delete('clientId');
 const scope=JSON.stringify([location.origin,value.user.id]);
 const hash=async(input:unknown)=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(input))))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
 const pending=async()=>{const saved=await readFeedbackPending(scope);if(saved){const command=feedbackCommandSchema.parse(saved.command);if(saved.requestHash!==await hash(command))throw new AccountWebError('保存的反馈原请求校验失败。');}return saved;};
 const remote=async(route:string,method='GET',input?:unknown)=>{
  const grant=controlGrants.get(clientId),headers:Record<string,string>=grant&&grant.epoch===value.epoch&&Date.parse(grant.expiresAt)>Date.now()?{'X-Duli-Control-Token':grant.token}:{};
  return request('/api/v1/feedback/'+route,method,input,value,value.generation,signal,headers);
 };
 const settle=async(original:FeedbackPending,input:unknown)=>{const receipt=feedbackReceiptSchema.parse(input);if(receipt.operationId!==original.command.operationId||receipt.ticketId!==original.command.ticketId||receipt.requestHash!==original.requestHash)throw new AccountWebError('反馈回执与原请求不匹配。');await deliverFeedback(scope,original,receipt);if(!sameSession(value))throw new AccountWebError('账号已变化，请在原账号核对回执。',401,'SESSION_CHANGED');return{status:'SETTLED',receipt};};
 const send=async(original:FeedbackPending)=>settle(original,await remote('commands','POST',original.command));
 const reserve=async(command:FeedbackPending['command'])=>{const original={command,requestHash:await hash(command),generation:value.generation,createdAt:new Date().toISOString()};try{await reserveFeedback(scope,original);}catch(error){throw new AccountWebError(error instanceof Error?error.message:'无法保存原反馈请求，本次没有发送。',409,error instanceof FeedbackStorageError?error.code:'FEEDBACK_STORAGE_UNAVAILABLE');}if(!sameSession(value))throw new AccountWebError('账号已变化，原请求已保留。',401,'SESSION_CHANGED');return original;};
 if(verb==='GET'&&action==='local-sources')return{items:[]};
 if(verb==='GET'&&action==='projection-options')return{available:false,reason:'请在有原始记录的独砺桌面选择本机状态快照。',proposals:[]};
 if(verb==='GET'&&action==='projection-state'){
  const target=url.searchParams.get('ticketId');if(!target||!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(target))throw new AccountWebError('反馈编号无效。');
  url.searchParams.delete('ticketId');const query=feedbackListQuerySchema.omit({all:true}).parse(Object.fromEntries(url.searchParams));
  const result=await remote('tickets/'+target+'/projection'+(url.search?'?'+new URLSearchParams(query as Record<string,string>):''));
  if(!sameSession(value))throw new AccountWebError('账号已变化。',401,'SESSION_CHANGED');return{...result,localEvidenceStatus:'not-checked'};
 }
 if(verb==='GET'&&action==='state'){
  const query=feedbackListQuerySchema.parse(Object.fromEntries(url.searchParams)),result=await remote('tickets'+(url.search?'?'+new URLSearchParams(query as Record<string,string>):'')),original=await pending();
  if(!sameSession(value))throw new AccountWebError('账号已变化。',401,'SESSION_CHANGED');return{...result,origin:location.origin,accountId:value.user.id,generation:value.generation,pending:original,policy:FEEDBACK_POLICY};
 }
 if(verb==='GET'&&/^tickets\/[a-f0-9-]{36}$/i.test(action)){
  const query=feedbackListQuerySchema.omit({all:true}).parse(Object.fromEntries(url.searchParams)),result=await remote(action+(url.search?'?'+new URLSearchParams(query as Record<string,string>):''));if(!sameSession(value))throw new AccountWebError('账号已变化。',401,'SESSION_CHANGED');return result;
 }
 if(verb!=='POST')throw new AccountWebError('不支持此反馈操作。',403,'FEEDBACK_PATH_UNSUPPORTED');
 if(action==='projection-preview')throw new AccountWebError('请在有原始记录的独砺桌面预览本机状态。',409,'PROJECTION_LOCAL_REQUIRED');
 if(action==='preview'){
  const input=body as{kind?:string;content?:unknown;source?:unknown;ticketId?:string;expectedRevision?:number};
  if(await pending())throw new AccountWebError('请先核对上一条反馈回执。',409,'FEEDBACK_RESULT_PENDING');
  const command=feedbackCommandSchema.parse({kind:input.kind,content:feedbackContentSchema.parse(input.content),...(input.source?{source:feedbackSourceSchema.parse(input.source)}:{}),ticketId:input.kind==='create'?crypto.randomUUID():input.ticketId,...(input.kind==='reopen'?{expectedRevision:input.expectedRevision}:{}),operationId:crypto.randomUUID(),policyVersion:FEEDBACK_POLICY.version,confirmSelectedText:true});
  if(command.kind!=='create'&&command.kind!=='reopen')throw new AccountWebError('反馈文字预览类型无效。');
  const fields={id:crypto.randomUUID(),command,bytes:new TextEncoder().encode(JSON.stringify(command)).byteLength,expiresAt:new Date(Date.now()+300000).toISOString(),origin:location.origin,accountId:value.user.id,generation:value.generation};
  const preview={...fields,fingerprint:await hash({...fields,epoch:value.epoch})};if(!sameSession(value))throw new AccountWebError('账号已变化。');
  for(const[key,ticket]of feedbackPreviews)if(ticket.clientId===clientId||Date.parse(ticket.preview.expiresAt)<=Date.now())feedbackPreviews.delete(key);
  if(feedbackPreviews.size>=8)feedbackPreviews.delete(feedbackPreviews.keys().next().value!);
  feedbackPreviews.set(preview.id,{preview,epoch:value.epoch,clientId});return preview;
 }
 if(action==='confirm'){
  const input=body as{id?:string;fingerprint?:string;confirmSelectedText?:boolean},ticket=feedbackPreviews.get(input.id??'');
  if(!ticket||ticket.clientId!==clientId||ticket.epoch!==value.epoch||ticket.preview.fingerprint!==input.fingerprint||input.confirmSelectedText!==true||Date.parse(ticket.preview.expiresAt)<=Date.now())throw new AccountWebError('反馈预览已失效，请重新预览。',409,'FEEDBACK_PREVIEW_EXPIRED');
  const original=await reserve(ticket.preview.command);feedbackPreviews.delete(ticket.preview.id);return send(original);
 }
 if(action==='command'){
  const command=feedbackCommandSchema.parse(body);if(command.kind==='create'||command.kind==='reopen'||command.kind==='publish-projection')throw new AccountWebError('请先在原设备预览提交内容。');return send(await reserve(command));
 }
 const input=body as{operationId?:string;retry?:boolean;requestHash?:string;confirmUnknown?:boolean},original=await pending();
 if(!sameSession(value))throw new AccountWebError('账号已变化，请重新核对反馈页面。',401,'SESSION_CHANGED');
 if(!original||original.command.operationId!==input.operationId)throw new AccountWebError('原反馈请求已变化。');
 if(action==='received'){await finishFeedback(scope,original.command.operationId);return{received:true};}
 if(action==='retire'){
  if(input.confirmUnknown!==true||original.generation===value.generation)throw new AccountWebError('原反馈请求尚未被新代次隔离。');await finishFeedback(scope,original.command.operationId,value.generation);return{status:'UNKNOWN_ARCHIVED'};
 }
 if(action==='reconcile'){
  if(original.receipt)return{status:'SETTLED',receipt:original.receipt};
  try{return await settle(original,await remote('operations/'+original.command.operationId));}catch(error){if(!(error instanceof AccountWebError&&error.code==='OPERATION_NOT_FOUND'))throw error;}
  if(input.retry!==true)return{status:'UNKNOWN'};
  if(original.generation!==value.generation||input.requestHash!==original.requestHash)throw new AccountWebError('请核对原请求与恢复代次后重试。');return send(original);
 }
 throw new AccountWebError('不支持此反馈操作。',403,'FEEDBACK_PATH_UNSUPPORTED');
}
export async function accountWebRequest<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal, expectedAccountId?: string): Promise<T> {
  const value = requireSession(), verb = method.toUpperCase();
  if (expectedAccountId && expectedAccountId !== value.user.id) throw new AccountWebError('账号已变化，请重新核对当前页面。',409,'ACCOUNT_CHANGED');
  if (path.startsWith('/account/governance/')) return governanceRequest(path, verb, body, value, signal);
  if (path.startsWith('/account/feedback/')) return feedbackRequest(path,verb,body,value,signal);
  if (path.startsWith('/account/notifications/')) {
    const url = new URL(path, location.origin);
    const clientId = url.searchParams.get('clientId');
    if (!clientId || !/^[0-9a-f-]{36}$/i.test(clientId)) throw new AccountWebError('通知页面标识无效。');
    url.searchParams.delete('clientId');
    const action = url.pathname.slice('/account/notifications/'.length);
    if (verb === 'GET' && action === 'state') {
      const query = new URLSearchParams(notificationQuerySchema.parse(Object.fromEntries(url.searchParams)) as Record<string, string>);
      const page = notificationPageSchema.parse(await request('/api/v1/notifications' + (query.size ? '?' + query : ''), 'GET', undefined, value, value.generation, signal));
      if (!sameSession(value)) throw new AccountWebError('账号已变化。', 401, 'SESSION_CHANGED');
      return { ...page, origin: location.origin, accountId: value.user.id, generation: value.generation } as T;
    }
    const match = /^([0-9a-f-]{36})\/read$/i.exec(action);
    if (verb === 'PUT' && match && !url.searchParams.size) {
      const input = notificationReadSchema.parse(body);
      if (input.generation !== value.generation) throw new AccountWebError('通知属于其他恢复代次，请刷新收件箱。', 409, 'NOTIFICATION_GENERATION_CHANGED');
      const receipt = notificationReceiptSchema.parse(await request('/api/v1/notifications/' + match[1] + '/read', 'PUT', input, value, value.generation, signal));
      if (!sameSession(value)) throw new AccountWebError('账号已变化。', 401, 'SESSION_CHANGED');
      if (receipt.id !== match[1]) throw new AccountWebError('通知回执与所选通知不符。');
      return receipt as T;
    }
    throw new AccountWebError('不支持此通知操作。', 403, 'NOTIFICATION_PATH_UNSUPPORTED');
  }
  if (verb === 'GET' && (path === '/state' || path === '/learning/core')) {
    const read = ++readSerial;
    const data = await request('/api/v1/account-web/state', 'GET', undefined, value, undefined, signal) as State;
    if (!sameSession(value)) throw new AccountWebError('账号已变化，请重新登录。', 401, 'SESSION_CHANGED');
    if (data?.runtime?.mode !== 'account-web' || !data.accountWeb?.versions) throw new AccountWebError('账号学习状态无法核对。');
    if ((['profile', 'plan', 'reading', 'history'] as const).some(domain => !Number.isSafeInteger(data.accountWeb!.versions[domain]) || data.accountWeb!.versions[domain] < 0))
      throw new AccountWebError('账号学习版本无法核对。');
    if (value.versions && (Object.keys(value.versions) as AccountWebDomain[]).some(domain => data.accountWeb!.versions[domain] < value.versions![domain]))
      throw new AccountWebError('学习状态已更新，请重新刷新。', 409, 'STALE_SNAPSHOT');
    value.versions = data.accountWeb.versions;
    completedRead = Math.max(completedRead, read);
    return (path === '/state' ? data : data.learningCore) as T;
  }
  if (verb === 'GET' && path === '/notes') {
    const data = await request('/api/v1/account-web/notes', 'GET', undefined, value, undefined, signal);
    if (!sameSession(value)) throw new AccountWebError('账号已变化。', 401, 'SESSION_CHANGED');
    return data as T;
  }
  if (verb === 'POST' && ['/learning/core/plan/preview','/learning/enrollment/preview'].includes(path)) {
    const data = await request('/api/v1/account-web/preview', 'POST', { path, body: body ?? null }, value, value.generation, signal);
    if (!sameSession(value)) throw new AccountWebError('账号已变化。', 401, 'SESSION_CHANGED');
    return data as T;
  }
  const domain = domainFor(path, verb);
  if(path==='/learning/enrollment/confirm')body={...(body as Record<string,unknown>),expectedPlanRevision:value.versions?.plan};
  if (!domain) throw new AccountWebError('此功能暂未在账号学习空间开放。', 403, 'ACCOUNT_WEB_PATH_UNSUPPORTED');
  const revision = domain === 'notes' ? Number((body as { revision?: number } | undefined)?.revision ?? 0) : value.versions?.[domain];
  if (!Number.isSafeInteger(revision) || revision! < 0) throw new AccountWebError('请先刷新学习状态，再进行修改。', 409, 'STATE_REQUIRED');
  const encoded = JSON.stringify(body ?? null);
  const suppliedId = (body as { operationId?: unknown } | undefined)?.operationId;
  const operationId = typeof suppliedId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedId) ? suppliedId.toLowerCase() : crypto.randomUUID();
  const item: Pending = { scope: scopeFor(value), operationId, generation: value.generation, path, method: verb,
    body: JSON.parse(encoded), baseRevision: revision!, createdAt: new Date().toISOString() };
  try { await reserve(item); }
  catch (error) { if (error instanceof AccountWebError) throw error; throw new AccountWebError('浏览器无法持久保存原请求，本次没有发送。', 0, 'RECOVERY_STORAGE_UNAVAILABLE'); }
  if (!sameSession(value)) throw new AccountWebError('账号已变化，原请求未发送并已保留。', 401, 'SESSION_CHANGED');
  const receipt = await sendOriginal(item, value, signal);
  if (!sameSession(value)) throw new AccountWebError('账号已变化，请在原账号核对回执。', 401, 'SESSION_CHANGED');
  if (receipt.status === 'REJECTED') {
    // The caller's catch handler receives the rejection before this task runs.
    window.setTimeout(() => { if (sameSession(value)) void removePending(item, false).catch(() => changed()); }, 0);
    throw new AccountWebError(receipt.message, 409, receipt.code);
  }
  // Keep successful deliveries until the caller has refreshed the actual state.
  // A reload or a failed refresh leaves the original and receipt recoverable.
  processed = { item, epoch: value.epoch, afterRead: readSerial };
  return receipt.result as T;
}
