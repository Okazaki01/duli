import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir, mkdir, writeFile, rename } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';
import { createHash } from 'node:crypto';
import type { HarnessComponent } from '../../../shared/harness';

export const harnessSdkVersion = '0.2.1-rc.5';
export const localDockerEndpoint = 'npipe:////./pipe/dockerDesktopLinuxEngine';
export function safeHostEnvironment() {
  const env: Record<string, string> = {};
  for (const name of ['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']) {
    const key = Object.keys(process.env).find(k => k.toLowerCase() === name.toLowerCase()); if (key) env[key] = process.env[key]!;
  }
  return env;
}
export function dockerExecutable() {
  if (process.platform !== 'win32') throw Error('HARNESS_PLATFORM_UNSUPPORTED');
  const candidates = [join(process.env.LOCALAPPDATA ?? '', 'Programs/DockerDesktop/resources/bin/docker.exe'), 'C:/Program Files/Docker/Docker/resources/bin/docker.exe'];
  const found = candidates.find(existsSync); if (!found) throw Error('HARNESS_DOCKER_UNAVAILABLE'); return resolve(found);
}
export async function dockerCommand(docker: string, args: string[], timeout = 15000) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(yes => execFile(docker, ['--host', localDockerEndpoint, ...args],
    { windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024, env: safeHostEnvironment() }, (error, stdout, stderr) => yes({ code: error ? typeof error.code === 'number' ? error.code : -1 : 0, stdout: String(stdout), stderr: String(stderr) })));
}
async function contextFingerprint(dir: string) {
  const files = (await readdir(dir)).filter(f => /^(Dockerfile|\.dockerignore|package\.json|package-lock\.json|[^/]+\.(mjs|yml|yaml|json))$/.test(f)).sort();
  if (!['Dockerfile', 'package.json', 'package-lock.json', 'runner.mjs'].every(f => files.includes(f))) throw Error('HARNESS_COMPONENT_FILES_MISSING');
  const hash = createHash('sha256');
  for (const f of files) { hash.update(f + '\0'); hash.update(await readFile(join(dir, f))); }
  return hash.digest('hex');
}

export function harnessComponentManager(componentDir: string, supervisorPath: string, dataDir: string, authorizeInstall?: (target?:string)=>void) {
  let installing: Promise<void> | undefined, lastError: string | undefined;
  async function status(): Promise<HarnessComponent> {
    let componentHash = '';
    try {
      componentHash = await contextFingerprint(componentDir);
      if (!existsSync(supervisorPath)) throw Error('HARNESS_SUPERVISOR_MISSING');
      const docker = dockerExecutable();
      const version = await dockerCommand(docker, ['version', '--format', '{{json .Server}}']);
      if (version.code !== 0) throw Error('HARNESS_DOCKER_UNAVAILABLE');
      const server = JSON.parse(version.stdout); if (server.Os !== 'linux' || server.Arch !== 'amd64') throw Error('HARNESS_PLATFORM_UNSUPPORTED');
      const imageTag = 'duli-p42-dsh:' + componentHash.slice(0, 16), image = await dockerCommand(docker, ['image', 'inspect', imageTag, '--format', '{{json .}}']);
      let imageId: string | undefined;
      if (image.code === 0) {
        const value = JSON.parse(image.stdout);
        if (value.Config?.Labels?.['cn.duli.component-hash'] !== componentHash || !/^sha256:[a-f0-9]{64}$/.test(value.Id)) throw Error('HARNESS_IMAGE_INTEGRITY');
        imageId = value.Id;
      }
      return { available: true, installed: !!imageId, installing: !!installing, sdkVersion: harnessSdkVersion, componentHash, imageTag, imageId, dockerVersion: server.Version,
        message: installing ? '正在准备固定版本运行组件，不读取教材或调用模型。' : imageId ? '本机受控DSH组件可用。' : 'Docker可用；需要先准备固定版本运行组件。', error: lastError };
    } catch (e) { return { available: false, installed: false, installing: !!installing, sdkVersion: harnessSdkVersion, componentHash, message: '受控运行组件暂不可用，普通学习和本机资料工具仍可使用。', error: (e as Error).message }; }
  }
  return {
    componentDir, supervisorPath, dataDir, status,
    async requireInstalled() {
      const s = await status(); if (!s.available || !s.installed || !s.imageId) throw Error(s.error ?? 'HARNESS_COMPONENT_REQUIRED');
      return { ...s, imageId: s.imageId, dockerPath: dockerExecutable() };
    },
    async install() {
      authorizeInstall?.();
      if (installing) return { accepted: true };
      const before = await status(); if (!before.available) throw Error(before.error ?? 'HARNESS_DOCKER_UNAVAILABLE');
      if (before.installed) return { accepted: true };
      const docker = dockerExecutable(); lastError = undefined;
      const operation = async () => {
        await mkdir(join(dataDir, 'harness-components'), { recursive: true });
        authorizeInstall?.(before.componentHash);
        const code = await new Promise<number>((yes, no) => {
          const p = spawn(docker, ['--host', localDockerEndpoint, 'build', '--network=default', '--label', 'cn.duli.component=p42', '--label', 'cn.duli.component-hash=' + before.componentHash, '--tag', before.imageTag!, componentDir], { windowsHide: true, env: safeHostEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
          // Build output is not a model stream and contains no user inputs or credentials. Bound and discard it.
          let bytes = 0; const consume = (b: Buffer) => { bytes += b.length; if (bytes > 8 * 1024 * 1024) p.kill(); }; p.stdout.on('data', consume); p.stderr.on('data', consume);
          const timer = setTimeout(() => p.kill(), 10 * 60000); p.once('error', e => { clearTimeout(timer); no(e); }); p.once('exit', c => { clearTimeout(timer); yes(c ?? -1); });
        });
        if (code !== 0 || await contextFingerprint(componentDir) !== before.componentHash) throw Error('HARNESS_COMPONENT_BUILD_FAILED');
        const after = await status(); if (!after.installed) throw Error('HARNESS_COMPONENT_BUILD_FAILED');
        const path = join(dataDir, 'harness-components', 'installed.json'), tmp = path + '.pending';
        await writeFile(tmp, JSON.stringify({ sdkVersion: harnessSdkVersion, componentHash: after.componentHash, imageId: after.imageId, imageTag: after.imageTag, installedAt: new Date().toISOString() })); await rename(tmp, path);
      };
      installing = operation().catch(() => { lastError = 'HARNESS_COMPONENT_BUILD_FAILED'; }).finally(() => { installing = undefined; });
      return { accepted: true };
    },
    async waitInstall() { await installing; },
  };
}
