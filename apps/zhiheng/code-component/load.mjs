import { mkdir, writeFile, chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { validateFiles } from './validate.mjs';

try {
  let input = ''; for await (const chunk of process.stdin) { input += chunk; if (Buffer.byteLength(input) > 2 * 1024 * 1024) throw Error('INPUT_LIMIT'); }
  const data = JSON.parse(input); if (!data || Object.keys(data).join(',') !== 'files') throw Error('INVALID_INPUT');
  const files = validateFiles(data.files), dirs = new Set(['/source']);
  for (const file of files) {
    const target = join('/source', file.path), dir = dirname(target);
    await mkdir(dir, { recursive: true }); let p = dir; while (p !== '/source') { dirs.add(p); p = dirname(p); }
    await writeFile(target, Buffer.from(file.contentBase64, 'base64'), { flag: 'wx', mode: 0o444 }); await chmod(target, 0o444);
  }
  await writeFile('/source/package.json', '{"type":"module"}\n', { flag: 'wx', mode: 0o444 });
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) await chmod(dir, 0o555);
} catch (error) { console.error('source load failed:', error.message); process.exitCode = 1; }
