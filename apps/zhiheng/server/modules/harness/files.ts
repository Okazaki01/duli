import { constants, lstatSync, mkdirSync, realpathSync, opendirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep, extname } from 'node:path';
import { createHash } from 'node:crypto';
import { registerSelectedFileRoot, readGrantedFile } from '../../../../../packages/scheduler/file-access';
import type { ComposerPage } from '../../../shared/composer';
import {harnessTransportBytes} from '../../../shared/harness-transport';

export type WorkspaceRoot = { path: string; identity: string };
const textExtensions = new Set(['.txt', '.md', '.markdown', '.csv', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.xml',
  '.html', '.css', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.ps1', '.sh', '.sql', '.rs', '.go', '.java', '.cs', '.cpp', '.c', '.h']);
export const fileDigest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const identity = (value: { dev: number | bigint; ino: number | bigint }) => `${value.dev}:${value.ino}`;
function pathParts(path: string) {
  if (!path) return [];
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part) || /[. ]$/.test(part))) throw Error('COMPOSER_FILE_PATH_INVALID');
  return parts;
}
function readableName(path: string) {
  return !pathParts(path).some(part => part.startsWith('.') || /^(vault\.(dpapi|key)|credentials(\.json)?|.*\.env|.*\.pem|.*\.key)$/i.test(part));
}
export function bindWorkspace(path: string, create = false): WorkspaceRoot {
  if (!isAbsolute(path) || /[\x00-\x1f]/.test(path) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path))) throw Error('COMPOSER_WORKSPACE_PATH_INVALID');
  const requested = resolve(path);
  try {
    if (create) mkdirSync(requested, { recursive: true });
    const canonical = realpathSync.native(requested), item = lstatSync(canonical, { bigint: true });
    if (!item.isDirectory()) throw Error('COMPOSER_WORKSPACE_UNAVAILABLE');
    return { path: canonical, identity: identity(item) };
  } catch { throw Error('COMPOSER_WORKSPACE_UNAVAILABLE'); }
}
export function checkWorkspace(root: WorkspaceRoot) {
  try {
    const item = lstatSync(root.path, { bigint: true });
    if (!item.isDirectory() || item.isSymbolicLink() || identity(item) !== root.identity ||
      realpathSync.native(root.path).toLowerCase() !== root.path.toLowerCase()) throw Error('changed');
  } catch { throw Error('COMPOSER_WORKSPACE_CHANGED'); }
}
function filePath(root: WorkspaceRoot, path: string) {
  checkWorkspace(root);
  let current = root.path;
  for (const part of pathParts(path)) {
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw Error('COMPOSER_FILE_LINK_REJECTED');
  }
  const canonical = realpathSync.native(current), local = relative(root.path, canonical);
  if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) throw Error('COMPOSER_FILE_PATH_INVALID');
  return canonical;
}
export function listWorkspaceFiles(root: WorkspaceRoot, projectId: string | null, directory = '', query = '', offset = 0): ComposerPage {
  const path = filePath(root, directory), opened = opendirSync(path), entries = [];
  let truncated = false;
  try {
    for (let item = opened.readSync(); item; item = opened.readSync()) {
      if (entries.length >= 1000) { truncated = true; break; }
      entries.push(item);
    }
  } finally { opened.closeSync(); }
  checkWorkspace(root);
  const filtered = entries.filter(item => item.name.toLowerCase().includes(query.toLowerCase()))
    .sort((left, right) => Number(right.isDirectory()) - Number(left.isDirectory()) || left.name.localeCompare(right.name, 'zh-CN'));
  return { kind: 'file', directory, rootPath: root.path, parent: directory ? directory.split('/').slice(0, -1).join('/') : null,
    next: filtered.length > offset + 40 ? offset + 40 : null,
    notice: truncated ? '当前文件夹条目较多，只列出前1000项，可进入更具体的文件夹。' : '浏览当前文件夹，选中文本后会在发送前显示内容。',
    items: filtered.slice(offset, offset + 40).map(item => {
      const path = directory ? directory + '/' + item.name : item.name;
      const available = !item.isSymbolicLink() && readableName(path);
      if (item.isDirectory() && available) return { key: 'folder:' + path, title: item.name, description: '打开文件夹', directory: path };
      const disabledReason = !available ? '链接或隐藏配置暂不读取' : !item.isFile() || !textExtensions.has(extname(item.name).toLowerCase()) ? '当前对话支持文本文件' : undefined;
      return { key: 'file:' + path, title: item.name, description: directory || '工作区根目录', disabledReason,
        ...(!disabledReason ? { reference: { kind: 'file' as const, projectId, path } } : {}) };
    }) };
}
export async function readWorkspaceFile(root: WorkspaceRoot, path: string) {
  if (!path || !readableName(path) || !textExtensions.has(extname(path).toLowerCase())) throw Error('COMPOSER_FILE_TYPE_UNSUPPORTED');
  const full = filePath(root, path), expected = lstatSync(full);
  if (!expected.isFile() || expected.nlink !== 1) throw Error('COMPOSER_FILE_UNREADABLE');
  if(expected.size>harnessTransportBytes)throw Error('COMPOSER_FILE_TOO_LARGE');
  let bytes: Buffer;
  if (process.platform === 'win32') {
    const nativeRoot = await registerSelectedFileRoot(root.path);
    checkWorkspace(root);
    bytes = (await readGrantedFile(nativeRoot, path, {maxBytes:harnessTransportBytes})).bytes;
  } else {
    const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || identity(before) !== identity(expected) || before.size !== expected.size) throw Error('COMPOSER_FILE_CHANGED');
      const buffer = Buffer.alloc(before.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const part = await handle.read(buffer, length, buffer.length - length, length);
        if (!part.bytesRead) break;
        length += part.bytesRead;
      }
      const after = await handle.stat();
      if (length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw Error('COMPOSER_FILE_CHANGED');
      bytes = buffer.subarray(0, length);
    } finally { await handle.close(); }
  }
  const current = lstatSync(filePath(root, path));
  if (identity(current) !== identity(expected) || expected.size !== current.size || expected.mtimeMs !== current.mtimeMs) throw Error('COMPOSER_FILE_CHANGED');
  let content: string;
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw Error('COMPOSER_FILE_ENCODING'); }
  if (content.includes('\0')) throw Error('COMPOSER_FILE_TYPE_UNSUPPORTED');
  return { content, digest: fileDigest(bytes) };
}
