import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { dockerCommand, dockerExecutable, localDockerEndpoint, safeHostEnvironment } from '../harness/component';
import type { CodeComponent } from '../../../shared/code-workspace';

const nodeVersion = '24.22.2' as const, typescriptVersion = '5.9.3' as const, recipeVersion = 'node-ts-esm-v1' as const;
const contextFiles = ['.dockerignore', 'Dockerfile', 'package-lock.json', 'package.json', 'compile.mjs', 'load.mjs', 'validate.mjs'].sort();
async function fingerprint(dir: string) {
  const hash = createHash('sha256');
  for (const file of contextFiles) { hash.update(file + '\0'); hash.update(await readFile(join(dir, file))); }
  return hash.digest('hex');
}

export function codeComponentManager(componentDir: string, supervisorPath: string, dataDir: string, authorizeInstall?: () => void) {
  let installing: Promise<void> | undefined, lastError: string | undefined;
  async function status(): Promise<CodeComponent> {
    let componentHash = '', supervisorHash = '';
    const common = { nodeVersion, typescriptVersion, recipeVersion };
    try {
      componentHash = await fingerprint(componentDir);
      if (!existsSync(supervisorPath)) throw Error('CODE_SUPERVISOR_MISSING');
      supervisorHash = createHash('sha256').update(await readFile(supervisorPath)).digest('hex');
      const docker = dockerExecutable(), version = await dockerCommand(docker, ['version', '--format', '{{json .Server}}']);
      if (version.code) throw Error('CODE_DOCKER_UNAVAILABLE');
      const server = JSON.parse(version.stdout); if (server.Os !== 'linux' || server.Arch !== 'amd64') throw Error('CODE_PLATFORM_UNSUPPORTED');
      const imageTag = 'duli-p65-code:' + componentHash.slice(0, 16);
      const inspected = await dockerCommand(docker, ['image', 'inspect', imageTag, '--format', '{{json .}}']);
      let imageId: string | undefined;
      if (!inspected.code) {
        const image = JSON.parse(inspected.stdout);
        if (image.Config?.Labels?.['cn.duli.component'] !== 'p65-code' || image.Config?.Labels?.['cn.duli.component-hash'] !== componentHash || !/^sha256:[a-f0-9]{64}$/.test(image.Id)) throw Error('CODE_IMAGE_INTEGRITY');
        imageId = image.Id;
      } else if (!/No such (?:image|object)/i.test(inspected.stderr)) throw Error('CODE_IMAGE_INSPECTION_FAILED');
      return { ...common, available: true, installed: !!imageId, installing: !!installing, componentHash, supervisorHash, imageTag, imageId,
        message: installing ? '正在准备固定源码执行组件。' : imageId ? '固定源码执行组件可用。' : 'Docker 可用，请先准备固定源码执行组件。', error: lastError };
    } catch (error) {
      return { ...common, available: false, installed: false, installing: !!installing, componentHash, supervisorHash, message: '固定源码执行组件暂不可用。', error: (error as Error).message };
    }
  }
  return {
    componentDir, supervisorPath, dataDir, status,
    async requireInstalled() {
      const s = await status(); if (!s.available || !s.installed || !s.imageId) throw Error(s.error ?? 'CODE_COMPONENT_REQUIRED');
      return { componentHash: s.componentHash, supervisorHash: s.supervisorHash, imageId: s.imageId, dockerPath: dockerExecutable(), supervisorPath, recipeVersion, nodeVersion, typescriptVersion };
    },
    async install(raw: { componentHash: string; acknowledge: true }): Promise<{ accepted: true }> {
      if (!raw || Object.keys(raw).sort().join(',') !== 'acknowledge,componentHash' || raw.acknowledge !== true || !/^[a-f0-9]{64}$/.test(raw.componentHash)) throw Error('CODE_INSTALL_CONFIRMATION_REQUIRED');
      authorizeInstall?.();
      const before = await status();
      if (!before.available) throw Error(before.error ?? 'CODE_DOCKER_UNAVAILABLE');
      if (before.componentHash !== raw.componentHash) throw Error('CODE_COMPONENT_CHANGED');
      if (installing || before.installed) return { accepted: true };
      const docker = dockerExecutable(); lastError = undefined;
      const operation = async () => {
        await mkdir(join(dataDir, 'code-components'), { recursive: true });
        if (await fingerprint(componentDir) !== before.componentHash) throw Error('CODE_COMPONENT_CHANGED');
        authorizeInstall?.();
        const code = await new Promise<number>((done, fail) => {
          const p = spawn(docker, ['--host', localDockerEndpoint, 'build', '--network=default', '--label', 'cn.duli.component=p65-code', '--label', 'cn.duli.component-hash=' + before.componentHash, '--tag', before.imageTag!, componentDir], { windowsHide: true, env: safeHostEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
          let bytes = 0; const consume = (b: Buffer) => { bytes += b.length; if (bytes > 8 * 1024 * 1024) p.kill(); };
          p.stdout.on('data', consume); p.stderr.on('data', consume);
          const timer = setTimeout(() => p.kill(), 10 * 60000);
          p.once('error', error => { clearTimeout(timer); fail(error); }); p.once('close', result => { clearTimeout(timer); done(result ?? -1); });
        });
        if (code || await fingerprint(componentDir) !== before.componentHash) throw Error('CODE_COMPONENT_BUILD_FAILED');
        const after = await status(); if (!after.installed || !after.imageId) throw Error('CODE_COMPONENT_BUILD_FAILED');
        const path = join(dataDir, 'code-components', 'installed.json'), pending = path + '.pending';
        await writeFile(pending, JSON.stringify({ componentHash: after.componentHash, imageId: after.imageId, imageTag: after.imageTag, recipeVersion, installedAt: new Date().toISOString() }), { flush: true }); await rename(pending, path);
      };
      installing = operation().catch(error => { lastError = (error as Error).message || 'CODE_COMPONENT_BUILD_FAILED'; }).finally(() => { installing = undefined; });
      return { accepted: true };
    },
    async waitInstall() { await installing; },
  };
}
