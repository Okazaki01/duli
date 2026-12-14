import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { lstat, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

// This process executes only inside the isolated CVM test container.
// Credentials and the vault key never leave this process or its private mount.
const require = createRequire('/app/services/api/src/hub/s3-store.js');
const { createDurableScopedCosCredentials, createCredentialVault, createTencentAssumeRoleIssuer,
  storageCredentialsFromEnv } = require('/app/publication-runtime/services/asset-publication/s444-sts-runtime.cjs');
const { digest } = await import('/app/publication-runtime/packages/recovery-witness/protocol.mjs');
const directory = '/evidence/s444-vault', keyFile = '/evidence/s444-vault.key', ledgerPath = '/evidence/s444-sts-telemetry.json';
const bootId = randomUUID(), lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let broker, config, ledger, lastIdentity;
const safeCode = error => {
  const value = error?.code ?? error?.message ?? '';
  return typeof value === 'string' && /^[A-Z0-9_]{1,90}$/.test(value) ? value : 'S444_OPERATION_FAILED';
};
const send = value => process.stdout.write('S444_MESSAGE=' + JSON.stringify(value) + '\n');
const save = () => writeFile(ledgerPath, JSON.stringify(ledger, null, 2), { mode: 0o600 });
const privateMode = info => info.mode & 0o777;
const lookup = id => ({ realm: config.realm, owner: config.owner, intentId: id });
const hashIdentity = identity => digest({ accessKeyId: identity.accessKeyId, secretAccessKey: identity.secretAccessKey,
  sessionToken: identity.sessionToken, expirationMs: identity.expiration.getTime() });
const callback = async (route, action, body, commandId) => {
  const response = await fetch(`http://127.0.0.1:19083/${route}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-S444-Token': config.token },
    body: JSON.stringify({ action, body, commandId }), signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw Error('S444_WITNESS_UNAVAILABLE');
  return response.json();
};
async function initialize(value) {
  config = value;
  const plan = config.plan;
  if (!plan || plan.bucket !== 'duli-cos-remediation-ver-r1-1250000000' || plan.region !== 'ap-chengdu' ||
      plan.roleArn !== 'qcs::cam::uin/100000000000:roleName/DULI-COS-S43-TEST' ||
      plan.prefix !== 'duli-tests/s43-20261110/dbe9baf9-36ee-42e1-b6d2-47884a23f667/' ||
      !/^[a-f0-9]{64}$/.test(config.token) || !config.rootTrust?.rootId || !config.rootTrust?.publicKey ||
      !['first','restart'].includes(config.mode)) throw Error('S444_CONFIG_INVALID');
  if (config.mode === 'first') ledger = { sdkAttempts: 0, sdkSucceeded: 0, unknownInjectedBeforeSdk: 0 };
  else ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
  await save();
  const cache = await createCredentialVault({ directory, keyFile, ...(config.mode === 'first' ? { initialize: true } : {}) });
  const source = storageCredentialsFromEnv({ DULI_S3_STS_FILE: '/run/duli-sts/sts.json' });
  const realIssuer = createTencentAssumeRoleIssuer({ source, region: plan.region, roleArn: plan.roleArn });
  const issue = async input => {
    if (input.scope.intentId === config.unknownId && ledger.unknownInjectedBeforeSdk === 0) {
      ledger.unknownInjectedBeforeSdk++; await save(); throw Error('S444_SYNTHETIC_BEFORE_SDK');
    }
    ledger.sdkAttempts++; await save();
    const result = await realIssuer(input);
    ledger.sdkSucceeded++; await save();
    return result;
  };
  broker = createDurableScopedCosCredentials({ realm: config.realm, owner: config.owner, principalId: 'coordinatorRecovered',
    rootTrust: config.rootTrust, witness: { call: (action, body, commandId) => callback('witness', action, body, commandId) },
    operator: { call: (action, body, commandId) => callback('operator', action, body, commandId) },
    issue, access: config.access, cache, durationSeconds: 900 });
  return { bootId, pid: process.pid, identity: broker.identity(), counts: ledger };
}
async function inspectVault() {
  const directoryStat = await lstat(directory), keyStat = await lstat(keyFile), names = await readdir(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || keyStat.isSymbolicLink() || !keyStat.isFile()) throw Error('S444_VAULT_INVALID');
  const entries = [];
  for (const name of names) {
    if (!/^[a-f0-9-]{36}\.enc$/.test(name)) throw Error('S444_VAULT_ENTRY_INVALID');
    const info = await lstat(`${directory}/${name}`), contents = await readFile(`${directory}/${name}`, 'utf8');
    const envelope = JSON.parse(contents);
    const encrypted = envelope.version === 1 && typeof envelope.ciphertext === 'string' && typeof envelope.iv === 'string' && typeof envelope.tag === 'string';
    const lacksPlaintext = !lastIdentity || ![lastIdentity.accessKeyId, lastIdentity.secretAccessKey, lastIdentity.sessionToken].some(secret => contents.includes(secret));
    entries.push({ mode: privateMode(info), encrypted, lacksPlaintext });
  }
  return { directoryMode: privateMode(directoryStat), keyMode: privateMode(keyStat), entries, counts: ledger };
}
async function cleanup() {
  let names;
  try { names = await readdir(directory); } catch (error) { if (error.code !== 'ENOENT') throw error; names = null; }
  for (const name of names ?? []) {
    if (!/^[a-f0-9-]{36}\.enc$/.test(name) && !/^\.credential-[a-f0-9-]{36}\.tmp$/.test(name)) throw Error('S444_CLEANUP_SCOPE_INVALID');
    const target = `${directory}/${name}`, info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) throw Error('S444_CLEANUP_SCOPE_INVALID');
    await unlink(target);
  }
  if (names) await rmdir(directory);
  try {
    const keyStat = await lstat(keyFile);
    if (!keyStat.isFile() || keyStat.isSymbolicLink()) throw Error('S444_CLEANUP_SCOPE_INVALID');
    await unlink(keyFile);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  let directoryRemoved = false, keyRemoved = false;
  try { await lstat(directory); } catch (error) { directoryRemoved = error.code === 'ENOENT'; }
  try { await lstat(keyFile); } catch (error) { keyRemoved = error.code === 'ENOENT'; }
  if (!directoryRemoved || !keyRemoved) throw Error('S444_CLEANUP_PENDING');
  ledger.cleanup = 'PASS'; await save();
  return { directoryRemoved, keyRemoved, counts: ledger };
}

if (process.env.S444_CLEAN_ONLY === '1') {
  try {
    try { ledger = JSON.parse(await readFile(ledgerPath, 'utf8')); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      ledger = { sdkAttempts: 0, sdkSucceeded: 0, unknownInjectedBeforeSdk: 0 };
    }
    send({ id: 'cleanup', status: 'PASS', result: await cleanup() });
  } catch (error) { send({ id: 'cleanup', status: 'FAIL', code: safeCode(error) }); process.exitCode = 1; }
} else for await (const line of lines) {
  let message;
  try {
    message = JSON.parse(line);
    if (message.action === 'configure') {
      if (broker) throw Error('S444_ALREADY_CONFIGURED');
      send({ id: message.id, status: 'PASS', result: await initialize(message.config) });
    } else {
      if (!broker) throw Error('S444_NOT_CONFIGURED');
      let result;
      if (message.action === 'open') result = await broker.open();
      else if (message.action === 'acquire') {
        if (![config.successId, config.unknownId].includes(message.intentId)) throw Error('S444_SCOPE_INVALID');
        const identity = await broker.forPublication(lookup(message.intentId))();
        lastIdentity = identity;
        result = { credentialHash: hashIdentity(identity), expiresAt: identity.expiration.toISOString(), counts: ledger };
      } else if (message.action === 'status') result = await broker.status();
      else if (message.action === 'abandon') result = await broker.acknowledgeUnknown(message.issueId);
      else if (message.action === 'inspect') result = await inspectVault();
      else if (message.action === 'cleanup') result = await cleanup();
      else if (message.action === 'stop') { send({ id: message.id, status: 'PASS', result: { stopped: true, counts: ledger } }); break; }
      else throw Error('S444_ACTION_INVALID');
      send({ id: message.id, status: 'PASS', result });
    }
  } catch (error) { send({ id: message?.id ?? null, status: 'FAIL', code: safeCode(error), counts: ledger }); }
}
lines.close();
