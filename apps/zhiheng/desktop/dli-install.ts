import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

async function matches(file: string, expected: string) {
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex') === expected;
  } catch { return false; }
}

// A portable Electron application is unpacked into a different temporary directory on each launch.
export async function installDesktopCli(profile: string, bundled: string, expected: string) {
  if (!/^[a-f0-9]{64}$/.test(expected)) return undefined;
  const dir = join(profile,'tools','dli'), stable = join(dir,'dli.exe');
  if (await matches(stable,expected)) return stable;
  const staged = join(dir,randomUUID()+'.tmp');
  try {
    await mkdir(dir,{recursive:true});
    await copyFile(bundled,staged);
    if (!await matches(staged,expected)) return undefined;
    try { await rename(staged,stable); return stable; }
    catch (e) {
      if (!['EPERM','EBUSY','EACCES'].includes((e as NodeJS.ErrnoException).code??'')) throw e;
      // An external MCP client may still be running the preceding release during an update.
      const current = join(dir,expected,'dli.exe');
      if (await matches(current,expected)) return current;
      await mkdir(join(dir,expected),{recursive:true}); await rename(staged,current); return current;
    }
  } catch { return undefined; }
  finally { await rm(staged,{force:true}).catch(()=>{}); }
}
