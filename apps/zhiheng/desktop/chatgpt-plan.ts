import { safeStorage, session, shell } from 'electron';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PlanPorts } from '../server/modules/chatgpt-plan/session';

export function desktopPlanPorts(profile: string): PlanPorts | undefined {
  if (process.platform !== 'win32' || !safeStorage.isEncryptionAvailable()) return undefined;
  const dir = join(profile, 'private-connections'), file = join(dir, 'chatgpt.dpapi');
  return {
    fetch: (input,init) => session.fromPartition('duli-chatgpt-plan').fetch(
      typeof input==='string'||input instanceof URL ? input.toString() : input.url, {...init,credentials:'omit'}),
    load() {
      try { return safeStorage.decryptString(readFileSync(file)); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
    },
    save(text) {
      mkdirSync(dir, { recursive: true });
      const tmp = join(dir, randomUUID()+'.tmp');
      try { writeFileSync(tmp, safeStorage.encryptString(text), {flag:'wx', mode:0o600, flush:true}); renameSync(tmp,file); }
      finally { try { unlinkSync(tmp); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } }
    },
    openBrowser(url) {
      const target = new URL(url);
      if (target.origin !== 'https://auth.openai.com' || target.pathname !== '/api/accounts/authorize') throw Error('PLAN_AUTH');
      return shell.openExternal(target.href);
    },
  };
}
