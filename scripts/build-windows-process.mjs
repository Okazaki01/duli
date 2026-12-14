// Explicit compiler tool. Normal application builds verify and copy the pinned
// runtime resource; changing its source requires a reviewed pin update.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,readFile,lstat} from 'node:fs/promises';
import {resolve,join,dirname,sep} from 'node:path';
import {createHash} from 'node:crypto';
const args=process.argv.slice(2);
if(process.platform!=='win32'||args.length!==2||args[0]!=='--output')throw Error('USAGE_WINDOWS_BUILD_NATIVE_PROCESS_--output_TASK_PATH');
const workspace=resolve('.'),out=resolve(args[1]);
if(!out.startsWith(join(workspace,'work','tasks')+sep)||!out.endsWith('.exe'))throw Error('EXPLICIT_TASK_OUTPUT_REQUIRED');
try{await lstat(out);throw Error('NATIVE_OUTPUT_ALREADY_EXISTS')}catch(e){if(e.code!=='ENOENT')throw e}
const compiler=join(process.env.SystemRoot??'C:\\Windows','Microsoft.NET','Framework64','v4.0.30319','csc.exe');
const source=resolve('packages/scheduler/native/windows-process.cs');
const before=await readFile(source);
await mkdir(dirname(out),{recursive:true});
const built=await promisify(execFile)(compiler,['/nologo','/optimize+','/debug-','/target:exe','/platform:anycpu','/out:'+out,source],{windowsHide:true,maxBuffer:1024*1024});
if(!before.equals(await readFile(source)))throw Error('NATIVE_SOURCE_CHANGED_DURING_BUILD');
const sha=b=>createHash('sha256').update(b).digest('hex');
console.log(JSON.stringify({compiler,sourceSha256:sha(before),binarySha256:sha(await readFile(out)),output:out,bytes:(await lstat(out)).size,compilerOutput:built.stdout.trim(),systemPolicyChanged:false}));
