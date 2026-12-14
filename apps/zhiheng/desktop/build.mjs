import { build } from "esbuild";
import { mkdir, writeFile, readFile, cp, stat } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {execFile,spawnSync} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {WINDOWS_PROCESS_SHA256,WINDOWS_PROCESS_SOURCE_SHA256} from '../../../packages/scheduler/native-integrity.mjs';
createRequire(import.meta.url)("./licenses.cjs");
await import('./prepare-embedding.mjs');
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
await mkdir(resolve(root, ".desktop"), { recursive: true });
await build({entryPoints:[resolve(root,'server/modules/developer-bridge/client.ts')],outfile:resolve(root,'.desktop/developer-bridge/client.cjs'),bundle:true,platform:'node',format:'cjs',target:'node24',logLevel:'info'});
await build({entryPoints:[resolve(root,'server/modules/harness/supervisor.ts')],outfile:resolve(root,'.desktop/harness-host/supervisor.cjs'),bundle:true,platform:'node',format:'cjs',target:'node24',logLevel:'info'});
await build({entryPoints:[resolve(root,'server/modules/code-workspace/supervisor.ts')],outfile:resolve(root,'.desktop/code-host/supervisor.cjs'),bundle:true,platform:'node',format:'cjs',target:'node24',logLevel:'info'});
await mkdir(resolve(root,".desktop/scheduler-security"),{recursive:true});
for(const file of ["worker.mjs","windows-process.ps1"])
  await cp(resolve(root,"../../packages/scheduler",file),resolve(root,".desktop/scheduler-security",file));
const helperSource=resolve(root,'../../packages/scheduler/native/windows-process.cs');
const helperBinary=resolve(root,'../../packages/scheduler/native/runtime/windows-process.exe');
const helperHash=async path=>createHash('sha256').update(await readFile(path)).digest('hex');
if(await helperHash(helperSource)!==WINDOWS_PROCESS_SOURCE_SHA256||await helperHash(helperBinary)!==WINDOWS_PROCESS_SHA256)
  throw Error('NATIVE_PROCESS_REVIEWED_RESOURCE_MISMATCH');
await cp(helperBinary,resolve(root,'.desktop/scheduler-security/windows-process.exe'));
let writebackHash='';
const programTrust=JSON.parse(await readFile(resolve(root,'desktop/program-trust.json'),'utf8'));
if(!/^[a-f0-9]{64}$/.test(programTrust.keyId)||createHash('sha256').update(Buffer.from(programTrust.publicKeySpki,'base64')).digest('hex')!==programTrust.keyId)throw Error('PROGRAM_BUILD_TRUST_INVALID');
let programUpdateHash='';
let dliHash='';
if(process.platform==='win32'){
  const dli = await promisify(execFile)('dotnet', ['publish', resolve(root, 'native/DliCli/Dli.Cli.csproj'),
    '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true', '--artifacts-path',
    resolve(root, '../../work/tasks/duli-native-build/cache/dli'), '-o', resolve(root, '.desktop/dli')],
    {windowsHide: true, maxBuffer: 1024 * 1024});
  process.stdout.write(dli.stdout);
  dliHash=await helperHash(resolve(root,'.desktop/dli/dli.exe'));
  const buildDir=resolve(root,'.desktop/program-update-build'),output=resolve(root,'.desktop/program-update');
  await mkdir(buildDir,{recursive:true});
  const generated=resolve(buildDir,'Trust.g.cs');
  await writeFile(generated,`internal static class UpdateTrust { public const string KeyId = "${programTrust.keyId}"; public const string PublicKeySpki = "${programTrust.publicKeySpki}"; }\n`);
  const published=await promisify(execFile)('dotnet',['publish',resolve(root,'native/ProgramUpdate/Duli.ProgramUpdate.csproj'),'-c','Release','-r','win-x64','--self-contained','true','--artifacts-path',resolve(root,'../../work/tasks/duli-native-build/cache/program-update'),'-p:DuliGeneratedTrust='+generated,'-o',output],{windowsHide:true,maxBuffer:1024*1024});
  process.stdout.write(published.stdout);
  programUpdateHash=await helperHash(resolve(output,'Duli.ProgramUpdate.exe'));
  const helperDir=resolve(root,'.desktop/writeback-helper'),helperPath=resolve(helperDir,'Duli.Writeback.exe'),manifestPath=resolve(helperDir,'manifest.json');
  const digest=async path=>createHash('sha256').update(await readFile(path)).digest('hex');
  const sourceSha256=await digest(resolve(root,'native/Writeback/Program.cs')),projectSha256=await digest(resolve(root,'native/Writeback/Duli.Writeback.csproj'));
  let cache;try{cache=JSON.parse(await readFile(manifestPath,'utf8'));}catch{}
  let usable=false;try{usable=cache?.configuration==='Release-production'&&cache.sourceSha256===sourceSha256&&cache.projectSha256===projectSha256&&cache.sha256===await digest(helperPath);}catch{}
  if(!usable){const result=await promisify(execFile)('dotnet',['publish',resolve(root,'native/Writeback/Duli.Writeback.csproj'),'-c','Release','-r','win-x64','--self-contained','true','--artifacts-path',resolve(root,'../../work/tasks/duli-native-build/cache/writeback'),'-o',helperDir],{windowsHide:true,maxBuffer:1024*1024});process.stdout.write(result.stdout);}
  const probe=spawnSync(helperPath,['--test-pause-after-first-chunk'],{windowsHide:true,input:'',encoding:'utf8',timeout:5000});
  if(probe.status!==1||!probe.stdout.includes('WRITEBACK_NATIVE_ARGUMENT'))throw Error('WRITEBACK_PRODUCTION_HELPER_INVALID');
  writebackHash=await digest(helperPath);
  await writeFile(manifestPath,JSON.stringify({schemaVersion:1,configuration:'Release-production',sourceSha256,projectSha256,sha256:writebackHash,bytes:(await stat(helperPath)).size},null,2));
}
await build({
  entryPoints: [resolve(root, "desktop/main.ts")],
  define:{__DULI_WRITEBACK_SHA__:JSON.stringify(writebackHash),__DULI_UPDATE_TRUST__:JSON.stringify(programTrust),__DULI_UPDATE_HELPER_SHA__:JSON.stringify(programUpdateHash),__DULI_CLI_SHA256__:JSON.stringify(dliHash)},
  outfile: resolve(root, ".desktop/main.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  external: ["electron","onnxruntime-node","onnxruntime-common"],
  logLevel: "info",
});
await cp(createRequire(import.meta.url).resolve("pdfjs-dist/legacy/build/pdf.worker.mjs"), resolve(root, ".desktop/pdf.worker.mjs"));
await cp(resolve(root, "desktop/assets"), resolve(root, "assets"), {
  recursive: true,
});
if(process.platform==='win32'){
  const result=await promisify(execFile)('dotnet',['build',resolve(root,'native/ProtectedRuntime/Duli.ProtectedRuntime.csproj'),'--artifacts-path',resolve(root,'../../work/tasks/duli-native-build/cache'),'-o',resolve(root,'.desktop/protected-runtime')],{windowsHide:true,maxBuffer:1024*1024});
  process.stdout.write(result.stdout);
}
