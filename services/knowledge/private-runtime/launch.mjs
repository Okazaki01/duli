import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

const activeDirectories = new Map();
const runtimeName = 'weknora-lite-0.9.0';

function dpapi(operation, bytes) {
  const method = operation === 'protect' ? 'Protect' : 'Unprotect';
  const script = `Add-Type -AssemblyName System.Security
$taskBytes = [Convert]::FromBase64String([Console]::In.ReadLine())
$taskResult = [Security.Cryptography.ProtectedData]::${method}($taskBytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($taskResult))`;
  return new Promise((resolveResult, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.resume();
    child.on('error', () => reject(new Error('Windows 本机密钥保护不可用。')));
    child.on('close', code => {
      if (code !== 0 || !/^[A-Za-z0-9+/=]+$/.test(output.trim())) {
        reject(new Error('Windows 本机密钥保护失败。'));
        return;
      }
      resolveResult(Buffer.from(output.trim(), 'base64'));
    });
    child.stdin.end(bytes.toString('base64') + '\n');
  });
}

async function persistentKeys(directory) {
  const path = join(directory, 'runtime-keys.dpapi');
  let sealed;
  try {
    sealed = await readFile(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const keys = { aes: randomBytes(16).toString('hex'), jwt: randomBytes(32).toString('hex') };
    const generated = await dpapi('protect', Buffer.from(JSON.stringify(keys)));
    try {
      await writeFile(path, generated, { flag: 'wx', mode: 0o600 });
      sealed = generated;
    } catch (writeError) {
      if (writeError.code !== 'EEXIST') throw writeError;
      sealed = await readFile(path);
    }
  }
  const decoded = JSON.parse((await dpapi('unprotect', sealed)).toString('utf8'));
  if (!/^[a-f0-9]{32}$/.test(decoded.aes) || !/^[a-f0-9]{64}$/.test(decoded.jwt)) {
    throw new Error('本机知识库密钥格式不正确。');
  }
  return decoded;
}

async function assertOwner(directory, userId) {
  const digest = createHash('sha256').update(userId).digest('hex');
  const path = join(directory, 'runtime-owner.json');
  try {
    await writeFile(path, JSON.stringify({ version: 1, identityHash: digest }) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = JSON.parse(await readFile(path, 'utf8'));
    if (owner.version !== 1 || owner.identityHash !== digest) throw new Error('本机知识库目录属于另一个账号。');
  }
}

function ephemeralPort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return server.close(() => reject(new Error('无法分配本机端口。')));
      server.close(error => error ? reject(error) : resolvePort(address.port));
    });
  });
}

function processEnvironment(runtimeDirectory, directory, keys, bridgeAddress) {
  const env = {};
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'COMSPEC', 'PATHEXT']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return {
    ...env,
    DULI_PRIVATE_RUNTIME: '1',
    ...(bridgeAddress ? { DULI_MODEL_BRIDGE_ADDRESS: bridgeAddress } : {}),
    GIN_MODE: 'release', LOG_LEVEL: 'warn',
    DB_DRIVER: 'sqlite', DB_PATH: join(directory, 'weknora.db'), AUTO_MIGRATE: 'true', AUTO_RECOVER_DIRTY: 'false',
    RETRIEVE_DRIVER: 'sqlite', STORAGE_TYPE: 'local', STORAGE_ALLOW_LIST: 'local', LOCAL_STORAGE_BASE_DIR: join(directory, 'files'),
    STREAM_MANAGER_TYPE: 'memory', WEKNORA_WEB_DIR: join(runtimeDirectory, 'web'),
    // gojieba opens these paths in C using the Windows ANSI code page.
    // The working directory is set with Unicode-aware CreateProcessW, so a
    // relative dictionary path also works when the runtime path has Chinese.
    JIEBA_DICT_DIR: 'jieba',
    WEKNORA_TENANT_ENABLE_RBAC: 'true', WEKNORA_TENANT_ENABLE_CROSS_TENANT_ACCESS: 'false',
    WEKNORA_TENANT_SELF_SERVICE_CREATION_ENABLED: 'false', DISABLE_REGISTRATION: 'true',
    WEKNORA_SANDBOX_MODE: 'disabled', NEO4J_ENABLE: 'false', ENABLE_GRAPH_RAG: 'false',
    DUCKDB_SKIP_EXTENSION_LOAD: 'true', SYSTEM_AES_KEY: keys.aes, JWT_SECRET: keys.jwt,
  };
}

async function stopChild(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolveExit => child.once('exit', resolveExit));
  child.stdin.end();
  let timeout;
  const graceful = await Promise.race([exited.then(() => true), new Promise(resolveTimeout => {
    timeout = setTimeout(() => resolveTimeout(false), 12_000);
  })]);
  clearTimeout(timeout);
  if (!graceful) {
    child.kill();
    await exited;
  }
}

/** Call only in DULI's trusted main process after authenticating the account. */
export async function launchPrivateRuntime({ directory, role, userId, displayName, runtimeDirectory, modelBridge } = {}) {
  if (process.platform !== 'win32') throw new Error('本机 WeKnora 服务需要 Windows。');
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('需要本机知识库数据目录的绝对路径。');
  if (typeof userId !== 'string' || !userId || userId.length > 512 || userId.trim() !== userId) throw new Error('账号身份无效。');
  if (role !== 'contributor' && role !== 'owner') throw new Error('知识库权限无效。');
  if (displayName !== undefined && (typeof displayName !== 'string' || Array.from(displayName).length > 60 || /[\r\n\0]/.test(displayName))) {
    throw new Error('账号名称无效。');
  }
  let bridgeAddress;
  if (modelBridge !== undefined) {
    if (!modelBridge || typeof modelBridge.baseUrl !== 'string' || typeof modelBridge.apiKey !== 'string' ||
        !modelBridge.apiKey || modelBridge.apiKey.length > 4096 || /[\r\n]/.test(modelBridge.apiKey)) throw new Error('本机模型桥配置无效。');
    let parsed;
    try { parsed = new URL(modelBridge.baseUrl); } catch { throw new Error('本机模型桥地址无效。'); }
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('本机模型桥必须使用回环地址和独立端口。');
    }
    for (const name of [modelBridge.chatModel, modelBridge.embeddingModel]) {
      if (name !== undefined && (typeof name !== 'string' || name.length > 200 || name.trim() !== name || /[\r\n]/.test(name))) {
        throw new Error('本机模型名称无效。');
      }
    }
    bridgeAddress = parsed.host;
  }
  const dataDirectory = resolve(directory);
  const ownerKey = dataDirectory.toLowerCase();
  if (activeDirectories.has(ownerKey)) throw new Error('这个本机知识库已在运行。');
  const instance = Symbol('private-runtime');
  activeDirectories.set(ownerKey, instance);
  const releaseDirectory = () => {
    if (activeDirectories.get(ownerKey) === instance) activeDirectories.delete(ownerKey);
  };
  let child;
  try {
    await mkdir(dataDirectory, { recursive: true });
    await assertOwner(dataDirectory, userId);
    const keys = await persistentKeys(dataDirectory);
    const runtime = resolve(runtimeDirectory ?? join(homedir(), '.duli', 'runtimes', runtimeName));
    const port = await ephemeralPort();
    child = spawn(join(runtime, 'WeKnora-lite.exe'), [], {
      cwd: runtime, env: processEnvironment(runtime, dataDirectory, keys, bridgeAddress),
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.once('exit', releaseDirectory);
    child.stdin.on('error', () => {});
    child.stderr.resume();
    const bootstrap = await new Promise((resolveBootstrap, reject) => {
      let pending = '', value, ready = false, settled = false;
      const timer = setTimeout(() => finish(new Error('本机知识库启动超时。')), 120_000);
      function finish(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error); else resolveBootstrap(value);
      }
      child.once('error', () => finish(new Error('未能启动本机知识库组件。')));
      child.once('exit', () => finish(new Error('本机知识库在启动时退出。')));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        pending += chunk;
        if (pending.length > 64 * 1024) pending = pending.slice(-64 * 1024);
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, newline).trim();
          pending = pending.slice(newline + 1);
          if (line.startsWith('DULI_PRIVATE_BOOTSTRAP:')) {
            try { value = JSON.parse(line.slice('DULI_PRIVATE_BOOTSTRAP:'.length)); }
            catch { finish(new Error('本机知识库身份引导失败。')); return; }
          } else if (line === 'DULI_PRIVATE_READY:' + port) ready = true;
          if (value && ready) {
            if (typeof value.accessToken !== 'string' || typeof value.refreshToken !== 'string' || typeof value.userId !== 'string') {
              finish(new Error('本机知识库身份响应无效。')); return;
            }
            finish();
          }
        }
      });
      child.stdin.write(JSON.stringify({ userId, role, port, displayName, modelBridge }) + '\n');
    });
    let accessToken = bootstrap.accessToken, refreshToken = bootstrap.refreshToken, closed = false, refreshing;
    const origin = `http://127.0.0.1:${port}`;
    return {
      origin,
      get accessToken() { return accessToken; },
      userId: bootstrap.userId,
      async refreshAccessToken() {
        if (closed) throw new Error('本机知识库已关闭。');
        if (!refreshing) refreshing = (async () => {
          const response = await fetch(origin + '/api/v1/auth/refresh', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ refreshToken }), signal: AbortSignal.timeout(15_000),
          });
          const body = await response.json();
          if (!response.ok || typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string') {
            throw new Error('本机知识库会话刷新失败。');
          }
          accessToken = body.access_token;
          refreshToken = body.refresh_token;
          return accessToken;
        })().finally(() => { refreshing = undefined; });
        return refreshing;
      },
      async close() {
        if (closed) return;
        closed = true;
        try { await stopChild(child); } finally { releaseDirectory(); }
      },
    };
  } catch (error) {
    if (child) await stopChild(child).catch(() => {});
    releaseDirectory();
    throw error;
  }
}
