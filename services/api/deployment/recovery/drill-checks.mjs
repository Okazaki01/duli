import { randomBytes, randomInt, randomUUID, createHash } from 'node:crypto';
import { requireThat } from './windows-common.mjs';

const socketClient = `
const fs = require('node:fs');
const http = require('node:http');
let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  const value = JSON.parse(input);
  const key = fs.readFileSync('/run/duli-recovery/admin.key', 'utf8').trim();
  const request = http.request({
    socketPath: '/tmp/admin.sock', path: value.path, method: value.method,
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }
  }, response => {
    let body = '';
    response.on('data', chunk => { body += chunk; });
    response.on('end', () => {
      if (response.statusCode !== 200) process.exit(2);
      process.stdout.write(body);
    });
  });
  request.on('error', () => process.exit(3));
  request.end(value.body ? JSON.stringify(value.body) : undefined);
});
`;
const httpClient = `
let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', async () => {
  try {
    const value = JSON.parse(input);
    const response = await fetch('http://127.0.0.1:4317/api/v1' + value.path, {
      method: value.method, headers: value.headers,
      body: value.body ? JSON.stringify(value.body) : undefined,
      signal: AbortSignal.timeout(10000)
    });
    const body = await response.json().catch(() => null);
    process.stdout.write(JSON.stringify({
      status: response.status, body,
      cookie: response.headers.get('set-cookie')?.split(';')[0]
    }));
  } catch { process.exit(2); }
});
`;

export async function requestLocalApi(dock, api, path, { method = 'GET', body, session, generation } = {}) {
  const headers = { origin: 'https://recovery.duli.invalid', 'content-type': 'application/json',
    ...(generation ? { 'x-duli-generation': generation } : {}),
    ...(session ? { cookie: session.cookie, 'x-csrf-token': session.csrfToken } : {}) };
  const result = JSON.parse(await dock(['exec','-i',api,'node','-e',httpClient], { input: JSON.stringify({ path, method, headers, body }) }));
  return { status: result.status, body: result.body,
    session: result.cookie ? { cookie: result.cookie, csrfToken: result.body.csrfToken } : undefined };
}

// These checks create synthetic records only inside the disposable restored copy.
export async function checkRestoredBusiness({ api, sql, dock, generation, manifest }) {
  const email = 's82-' + randomUUID() + '@example.invalid', password = randomBytes(24).toString('hex');
  const request = async (path, { method = 'GET', body, session, gen = generation } = {}) => {
    return requestLocalApi(dock, api, path, { method, body, session, generation: gen });
  };
  const registered = await request('/auth/register', { method: 'POST', body: { email, password, displayName: '恢复演练合成账号' } });
  requireThat(registered.status === 201 && registered.session && registered.body.user?.id, 'DRILL_REGISTRATION_FAILED');
  const owner = registered.body.user.id, session = registered.session;
  const note = await request('/notes', { method: 'POST', session, body: { title: '恢复演练', body: '仅在隔离环境产生', operationId: randomUUID() } });
  requireThat(note.status === 201 && note.body.item?.id, 'DRILL_NOTE_WRITE_FAILED');
  const read = await request('/notes/' + note.body.item.id, { session });
  requireThat(read.status === 200 && read.body.item.body === '仅在隔离环境产生', 'DRILL_NOTE_READ_FAILED');
  const other = await request('/auth/register', { method: 'POST', body: { email: 's82-' + randomUUID() + '@example.invalid',
    password: randomBytes(24).toString('hex'), displayName: '恢复演练隔离账号' } });
  requireThat(other.status === 201 && other.session, 'DRILL_OTHER_ACCOUNT_FAILED');
  const crossAccount = await request('/notes/' + note.body.item.id, { session: other.session });
  requireThat(crossAccount.status === 404, 'DRILL_CROSS_ACCOUNT_READ_ACCEPTED');
  const staleWrite = await request('/notes', { method: 'POST', session, gen: manifest.source.generation,
    body: { title: '旧代次写入', body: '应拒绝', operationId: randomUUID() } });
  requireThat(staleWrite.status === 409 && staleWrite.body.code === 'RECOVERY_GENERATION_CHANGED', 'DRILL_OLD_GENERATION_ACCEPTED');
  const oldToken = randomBytes(32).toString('hex'), oldCsrf = randomBytes(32).toString('hex');
  const oldHash = createHash('sha256').update(oldToken).digest('hex');
  await sql(`INSERT INTO identity.sessions(id,owner_id,token_hash,csrf_token,device_label,expires_at,sync_generation) VALUES('${randomUUID()}','${owner}','${oldHash}','${oldCsrf}','isolated-old-session',now()+interval '1 day','${manifest.source.generation}');`);
  const staleSession = await request('/auth/me', { session: { cookie: '__Host-cpa_session=' + oldToken, csrfToken: oldCsrf } });
  requireThat(staleSession.status === 401 && staleSession.body.code === 'SESSION_GENERATION_EXPIRED', 'DRILL_OLD_SESSION_ACCEPTED');
  await sql(`SELECT governance.operator_command('${owner}','recover-admin',NULL,'S82_ISOLATED_SYNTHETIC_ADMIN','${randomUUID()}');`);
  const noCode = await request('/auth/login', { method: 'POST', body: { email, password } });
  requireThat(noCode.status === 401 && noCode.body.code === 'ADMIN_CODE_UNAVAILABLE', 'DRILL_ADMIN_CODE_NOT_REQUIRED');
  const oldCode = String(randomInt(10000000, 100000000));
  const digest = createHash('sha256').update(oldCode).digest('hex');
  await sql(`INSERT INTO governance.admin_login_challenges(id,owner_id,digest,generation,boot_id,settings_revision,role_revision,credential_revision,interval_seconds,issued_at,expires_at,state) VALUES('${randomUUID()}','${owner}','${digest}','${manifest.source.generation}','${randomUUID()}',1,1,1,30,now(),now()+interval '30 seconds','active');`);
  const staleCode = await request('/auth/login', { method: 'POST', body: { email, password, adminCode: oldCode } });
  requireThat(staleCode.status === 401, 'DRILL_OLD_ADMIN_CHALLENGE_ACCEPTED');
  const admin = async (path, method, body) => JSON.parse(await dock(['exec', '-i', api, 'node', '-e', socketClient], { input: JSON.stringify({ path, method, body }) }));
  await admin('/v1/activate', 'POST', { generation, operationId: randomUUID() });
  const status = await admin('/v1/status', 'GET');
  const entry = status.admins.find(item => item.id === owner);
  requireThat(status.enforced && status.generation === generation && entry, 'DRILL_ADMIN_STATUS_INVALID');
  const code = String(randomInt(10000000, 100000000));
  await admin('/v1/issue', 'POST', { ownerId: owner, challengeId: randomUUID(), code, expectedSettingsRevision: entry.settingsRevision });
  const login = await request('/auth/login', { method: 'POST', body: { email, password, adminCode: code } });
  requireThat(login.status === 200 && login.session && login.body.user.id === owner, 'DRILL_FRESH_ADMIN_LOGIN_FAILED');
  const used = await request('/auth/login', { method: 'POST', body: { email, password, adminCode: code } });
  requireThat(used.status === 401, 'DRILL_CONSUMED_ADMIN_CODE_ACCEPTED');
  const scope = await request('/hub/assets', { session: login.session });
  requireThat(scope.status === 503 && scope.body.code === 'CONTROL_SCOPE_CLOSED', 'DRILL_FROZEN_ASSET_ENTRY_OPEN');
  return { businessChecks: { ordinaryRegistration: true, noteWriteRead: true, crossAccountReadRejected: true, oldGenerationRejected: true,
    oldSessionRejected: true, adminCodeRequired: true, oldAdminChallengeRejected: true, newAdminCodeLogin: true,
    consumedCodeRejected: true, frozenAssetsClosed: true } };
}
