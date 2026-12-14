import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildSync } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const destinationArgument = process.argv[2];
if (!destinationArgument || process.argv.length !== 3)
  throw Error('Usage: node services/api/build-release.mjs <new work/tasks/.../cloud-context directory>');
const destination = resolve(destinationArgument);
const taskRoot = resolve(root, 'work/tasks');
const withinTasks = relative(taskRoot, destination);
if (!withinTasks || withinTasks === '..' || withinTasks.startsWith('..' + sep) || isAbsolute(withinTasks))
  throw Error('BUILD_CONTEXT_MUST_BE_IN_WORK_TASKS');
const resolvedTaskRoot = await realpath(taskRoot);
const resolvedParent = await realpath(dirname(destination));
const actualParent = relative(resolvedTaskRoot, resolvedParent);
if (actualParent === '..' || actualParent.startsWith('..' + sep) || isAbsolute(actualParent))
  throw Error('BUILD_CONTEXT_PARENT_OUTSIDE_WORK_TASKS');
await mkdir(destination); // A pre-existing context is never overwritten.
const manifest = [];

async function copy(path) {
  const source = join(root, path);
  const info = await lstat(source);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw Error('BUILD_SOURCE_INVALID_' + path);
  const target = join(destination, path);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
  const bytes = await readFile(target);
  manifest.push({ path: path.replaceAll('\\', '/'), bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') });
}

async function sources(dir, extensions) {
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) throw Error('BUILD_SOURCE_LINK_REJECTED_' + path);
    if (entry.isDirectory()) await sources(path, extensions);
    else if (entry.isFile() && extensions.some(ext => entry.name.endsWith(ext)) && !/\.(test|spec)\./.test(entry.name)) await copy(path);
  }
}

for (const path of [
  '.dockerignore',
  'services/api/Dockerfile', 'services/api/Dockerfile.dockerignore',
  'services/api/deployment/package.json', 'services/api/deployment/package-lock.json',
  'services/api/deployment/tsconfig.release.json', 'services/api/deployment/migrate.mjs',
  'packages/scheduler/ordinary-host.mjs', 'packages/scheduler/worker.mjs',
  'packages/scheduler/ordinary-host.d.mts',
  'packages/scheduler/boot.mjs', 'packages/scheduler/native-process.mjs',
  'packages/scheduler/native-integrity.mjs', 'apps/zhiheng/account-service-info/index.html',
]) await copy(path);
for (const [path, extensions] of [
  ['services/api/src', ['.ts']], ['services/api/migrations', ['.sql']],
  ['packages/contracts/src', ['.ts']], ['packages/hub-contracts/src', ['.ts']], ['packages/hub-core/src', ['.ts']],
  ['packages/scheduler/src', ['.ts']], ['packages/revocable', ['.ts']],
  ['packages/asset-inspection/src', ['.ts']], ['packages/recovery-witness', ['.mjs', '.d.mts']],
]) await sources(path, extensions);
// The trusted facade closure contains public lesson metadata, never the private corpus.
const domain = buildSync({ entryPoints: [join(root,'apps/zhiheng/server/account-web-domain.ts')], bundle: true,
  platform: 'node', format: 'cjs', target: 'node24', external: ['zod'], write: false, metafile: true });
for (const file of Object.keys(domain.metafile.inputs)) {
  const path = relative(root,resolve(file)).replaceAll('\\','/');
  if (!manifest.some(item=>item.path===path)) await copy(path);
}
const learn = join(destination,'services/api/deployment/learn');
const ui = spawnSync(process.execPath,[join(root,'node_modules/vite/bin/vite.js'),'build','--base=/learn/',
  '--outDir',learn],{cwd:join(root,'apps/zhiheng'),stdio:'inherit'});
if (ui.status!==0) throw Error('ACCOUNT_WEB_BUILD_FAILED');
async function generated(dir) {
  for (const entry of await readdir(dir,{withFileTypes:true})) {
    const path=join(dir,entry.name);
    if(entry.isSymbolicLink())throw Error('GENERATED_LINK_REJECTED');
    if(entry.isDirectory())await generated(path);
    else {const bytes=await readFile(path);manifest.push({path:relative(destination,path).replaceAll('\\','/'),bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});}
  }
}
await generated(learn);
manifest.sort((a, b) => a.path.localeCompare(b.path, 'en'));
const ignore = await readFile(join(root, 'services/api/Dockerfile.dockerignore'), 'utf8');
const allowed = new Set(ignore.split(/\r?\n/).filter(line => line.startsWith('!')).map(line => line.slice(1)));
for (const file of manifest) {
  if (!allowed.has(file.path) && !(file.path.startsWith('services/api/deployment/learn/') && allowed.has('services/api/deployment/learn/**'))) throw Error('BUILD_ALLOWLIST_MISSING_SOURCE_' + file.path);
}
await writeFile(join(destination, 'manifest.json'), JSON.stringify({ files: manifest }, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ context: destination, files: manifest.length, status: 'CONTEXT_READY' }));
