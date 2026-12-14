import { createHash } from 'node:crypto';

// The same checks are repeated in the supervisor before anything reaches Docker.
export function validateFiles(files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > 40) throw Error('INVALID_FILES');
  const paths = new Set(), outputs = new Map(), entries = new Map(); let total = 0;
  const fold = text => text.toUpperCase().toLowerCase().normalize('NFC');
  for (const file of files) {
    if (!file || typeof file !== 'object' || Object.keys(file).sort().join(',') !== 'bytes,contentBase64,path,sha256') throw Error('INVALID_FILE');
    const { path, contentBase64, sha256, bytes } = file;
    if (typeof path !== 'string' || path !== path.normalize('NFC') || path.length > 1024 || !/^[\p{L}\p{N}._/-]+$/u.test(path)) throw Error('INVALID_PATH');
    const parts = path.split('/');
    for (const part of parts) {
      if (!part || part === '.' || part === '..' || part.endsWith('.') || Buffer.byteLength(part) > 255 || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) || /^(?:node_modules|\.git|__proto__|constructor|prototype|package\.json|tsconfig\.json|\.npmrc)$/i.test(part)) throw Error('INVALID_PATH');
    }
    if (!/\.(?:ts|mts|js|mjs|json)$/.test(path)) throw Error('INVALID_EXTENSION');
    if (typeof contentBase64 !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(contentBase64)) throw Error('INVALID_BASE64');
    const content = Buffer.from(contentBase64, 'base64');
    if (content.toString('base64') !== contentBase64 || !Number.isSafeInteger(bytes) || bytes !== content.length || bytes > 256 * 1024 || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) || createHash('sha256').update(content).digest('hex') !== sha256) throw Error('INVALID_CONTENT');
    total += bytes; if (total > 1024 * 1024) throw Error('FILES_TOO_LARGE');
    const folded = fold(path); if (paths.has(folded)) throw Error('PATH_COLLISION'); paths.add(folded);
    for (let i = 1; i <= parts.length; i++) {
      const prefix = fold(parts.slice(0, i).join('/')), actual = parts.slice(0, i).join('/');
      const previous = entries.get(prefix);
      if (previous && (previous.actual !== actual || previous.file || i === parts.length)) throw Error('PATH_COLLISION');
      entries.set(prefix, { actual, file: i === parts.length });
    }
    if (!/\.d\.(?:ts|mts)$/.test(path)) {
      const output = path.replace(/\.mts$/, '.mjs').replace(/\.ts$/, '.js'), parts = output.split('/');
      for (let i = 1; i <= parts.length; i++) {
        const prefix = fold(parts.slice(0, i).join('/')), actual = parts.slice(0, i).join('/'), previous = outputs.get(prefix);
        if (previous && (previous.actual !== actual || previous.file || i === parts.length)) throw Error('OUTPUT_COLLISION');
        outputs.set(prefix, { actual, file: i === parts.length });
      }
    }
  }
  return files;
}
