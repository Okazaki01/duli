import ts from 'typescript';
import { readdir, mkdir, copyFile, chmod, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

const allowed = ['/source', '/app/node_modules/typescript/lib', '/app/node_modules/@types/node', '/app/node_modules/undici-types'];
const isAllowed = path => { const p = resolve(path); return allowed.some(root => p === root || p.startsWith(root + sep)); };
const mayTraverse = path => { const p = resolve(path); return isAllowed(p) || allowed.some(root => root.startsWith(p + sep)); };
try {
  const all = [];
  async function walk(dir) { for (const entry of await readdir(dir, { withFileTypes: true })) { const p = join(dir, entry.name); if (entry.isDirectory()) await walk(p); else if (entry.isFile() && p !== '/source/package.json') all.push(p); else if (!entry.isFile()) throw Error('UNEXPECTED_ENTRY'); } }
  await walk('/source');
  const options = { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, allowJs: true, checkJs: true, noEmitOnError: true, rootDir: '/source', outDir: '/out', typeRoots: ['/app/node_modules/@types'], types: ['node'], resolveJsonModule: true, skipLibCheck: false };
  const host = ts.createCompilerHost(options);
  for (const name of ['fileExists', 'readFile', 'realpath']) { const original = host[name]?.bind(host); if (original) host[name] = p => isAllowed(p) ? original(p) : undefined; }
  const originalDirectoryExists = host.directoryExists?.bind(host); host.directoryExists = p => mayTraverse(p) && !!originalDirectoryExists?.(p);
  const originalGetDirectories = host.getDirectories?.bind(host); host.getDirectories = p => mayTraverse(p) ? (originalGetDirectories?.(p) ?? []).filter(q => mayTraverse(join(p, q))) : [];
  const program = ts.createProgram(all.filter(p => /\.(?:ts|mts|js|mjs)$/.test(p)), options, host);
  const result = program.emit(); const diagnostics = ts.getPreEmitDiagnostics(program).concat(result.diagnostics);
  if (diagnostics.length) console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, { getCurrentDirectory: () => '/source', getCanonicalFileName: p => p, getNewLine: () => '\n' }));
  if (result.emitSkipped || diagnostics.some(d => d.category === ts.DiagnosticCategory.Error)) throw Error('COMPILATION_FAILED');
  for (const source of all.filter(p => p.endsWith('.json'))) { const target = '/out/' + source.slice('/source/'.length); await mkdir(dirname(target), { recursive: true }); await copyFile(source, target); }
  await writeFile('/out/package.json', '{"type":"module"}\n', { flag: 'wx', mode: 0o444 });
  async function seal(dir) { for (const entry of await readdir(dir, { withFileTypes: true })) { const p = join(dir, entry.name); if (entry.isDirectory()) await seal(p); else if (entry.isFile()) await chmod(p, 0o444); else throw Error('UNEXPECTED_OUTPUT'); } await chmod(dir, 0o555); }
  await seal('/out');
} catch (error) { console.error('compile failed:', error.message); process.exitCode = 1; }
