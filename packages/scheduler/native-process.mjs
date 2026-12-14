import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import {readFileSync,lstatSync,realpathSync,existsSync} from 'node:fs';
import {resolve,dirname,join} from 'node:path';
import {createHash} from 'node:crypto';
import {WINDOWS_PROCESS_SHA256,LEGACY_PROCESS_PS_SHA256} from './native-integrity.mjs';
export function windowsSystemEnvironment(){
  return Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
}
export function verifyWindowsProcessAdapter(supplied){
 const path=resolve(supplied??fileURLToPath(new URL('./native/runtime/windows-process.exe',import.meta.url)));
 const legacy=path.toLowerCase().endsWith('.ps1');
 if(!legacy&&!path.toLowerCase().endsWith('.exe'))throw Error('NATIVE_PROCESS_ADAPTER_PATH_INVALID');
 const info=lstatSync(path);
 if(!info.isFile()||info.isSymbolicLink()||realpathSync.native(path).toLowerCase()!==path.toLowerCase())throw Error('NATIVE_PROCESS_ADAPTER_PATH_INVALID');
 if(createHash('sha256').update(readFileSync(path)).digest('hex')!==(legacy?LEGACY_PROCESS_PS_SHA256:WINDOWS_PROCESS_SHA256))throw Error('NATIVE_PROCESS_CODE_MISMATCH');
 if(!legacy&&(existsSync(path+'.config')||existsSync(path+'.local')))throw Error('NATIVE_PROCESS_SIDECAR_REJECTED');
 return {path,legacy};
}
export async function nativeProcess(action, pid, birth = "", scriptPath) {
  if (
    process.platform !== "win32" ||
    !["snapshot", "stop"].includes(action) ||
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    (action === "stop" && !/^\d{1,20}$/.test(birth))
  )
    throw Error("NATIVE_PROCESS_ADAPTER_UNAVAILABLE");
  const adapter=verifyWindowsProcessAdapter(scriptPath);
  const command=adapter.legacy?join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'):adapter.path;
  const args=adapter.legacy?[
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-File",
      adapter.path,
      "-Action",
      action,
      "-TargetPid",
      String(pid),
      ...(birth ? ["-ExpectedBirth", birth] : []),
    ]:['--action',action,'--pid',String(pid),...(birth?['--birth',birth]:[])];
  let stdout;
  try{({stdout}=await promisify(execFile)(command,args,{windowsHide:true,timeout:12000,maxBuffer:8192,cwd:dirname(adapter.path),env:windowsSystemEnvironment()}));}
  catch(error){
    // A native helper may report a real unconfirmed stop/unknown exit code with
    // exit 1. Retain that structured evidence; never turn an exception into stop.
    if(!adapter.legacy&&typeof error.stdout==='string'&&error.stdout.trim().startsWith('{'))stdout=error.stdout;
    else throw Error(adapter.legacy?'NATIVE_PROCESS_LEGACY_REJECTED':'NATIVE_PROCESS_ADAPTER_UNAVAILABLE');
  }
  let reply;try{reply=JSON.parse(stdout.trim())}catch{throw Error('NATIVE_PROCESS_REPLY_INVALID')}
  if(reply.pid!==pid)throw Error('NATIVE_PROCESS_REPLY_INVALID');
  if(action==='snapshot'){
    if(!/^\d{1,20}$/.test(reply.birth??''))throw Error('PROCESS_BIRTH_UNAVAILABLE');
  }else{
    if(reply.expectedBirth!==birth||!['stopped','unconfirmed'].includes(reply.status))throw Error('PROCESS_TERMINATION_UNCONFIRMED');
    if(reply.status==='stopped'){
      const absent=reply.action==='native-process-absent'&&reply.nativeError===87;
      const reused=reply.action==='pid-reused-left-alone'&&/^\d{1,20}$/.test(reply.birth??'')&&reply.birth!==birth;
      const exited=['native-exit-observed','native-termination'].includes(reply.action)&&reply.birth===birth&&reply.waitResult===0;
      if(!absent&&!reused&&!exited)throw Error('PROCESS_TERMINATION_UNCONFIRMED');
    }
  }
  return reply;
}
