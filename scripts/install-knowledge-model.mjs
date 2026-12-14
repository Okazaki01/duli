import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import profile from '../packages/knowledge-retrieval/bge-m3-profile.json' with { type: 'json' };

const directory = resolve(process.argv[2] ?? join(homedir(), '.duli', 'models', 'bge-m3'));
async function sha256(path) {
  const hash = createHash('sha256');
  for await (const block of createReadStream(path)) hash.update(block);
  return hash.digest('hex');
}

for (const [name, expected] of Object.entries(profile.files)) {
  const path = join(directory, name);
  const existing = await sha256(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing !== expected) {
    const temporary = path + '.part-' + process.pid;
    await mkdir(dirname(path), { recursive: true });
    try {
      const response = await fetch(new URL(name, profile.source));
      if (!response.ok || !response.body) throw new Error('MODEL_HTTP_' + response.status);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: 'wx' }));
      if (await sha256(temporary) !== expected) throw new Error('MODEL_CHECKSUM_' + name);
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  console.log('Verified ' + name);
}
