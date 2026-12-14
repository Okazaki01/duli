import {spawn} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const {version} = JSON.parse(readFileSync(resolve(root, 'apps/zhiheng/package.json'), 'utf8'));
const candidates = [
  resolve(root, `dist/release/Duli-${version}-Portable.exe`),
  resolve(root, `dist/release/win-unpacked/独砺.exe`),
];
const executable = candidates.find((p) => existsSync(p));
if (!executable) {
  console.error('请先运行 npm run package:zhiheng 生成独砺客户端，或使用 npm run desktop 启动开发版。');
  process.exitCode = 1;
} else {
  spawn(executable, [], {cwd: dirname(executable), detached: true, stdio: 'ignore', windowsHide: false}).unref();
}
