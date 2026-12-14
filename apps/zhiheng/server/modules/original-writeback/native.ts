import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';import {createHash,randomBytes,randomUUID} from 'node:crypto';import {z} from 'zod';
import {performance} from 'node:perf_hooks';
import type {FileIdentity,FileParent} from '../../../shared/original-writeback';
const identity=z.strictObject({volumeSerialNumber:z.string().regex(/^[a-f0-9]{16}$/),fileId:z.string().regex(/^[a-f0-9]{32}$/)});
const readySchema=z.strictObject({v:z.literal(1),type:z.literal('ready'),operationId:z.string().uuid(),nonce:z.string().length(64),path:z.string().min(3).max(32768),identity,parents:z.array(z.strictObject({path:z.string(),identity})).min(1).max(128),sha256:z.string().regex(/^[a-f0-9]{64}$/),contentBase64:z.string().max(349528),size:z.number().int().min(0).max(262144)});
export type NativeSnapshot={path:string;identity:FileIdentity;parents:FileParent[];sha256:string;contentBase64:string;size:number};
export type NativeReceipt={identity:FileIdentity;sha256:string;size:number};
export class NativeWriteError extends Error{constructor(code:string,public noWrite:boolean){super(code);}}
export type NativeFileSession={snapshot:NativeSnapshot;assertHeld():void;commit(bytes:Buffer):Promise<NativeReceipt>;close():Promise<void>};
export type NativeFileFactory=(path:string,signal?:AbortSignal)=>Promise<NativeFileSession>;
export const byteHash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
export function nativeFileFactory(options:{helperPath:string;expectedHash:string;denyRoots:string[];testArgs?:string[];onTestPause?:(phase:string,terminate:()=>void)=>void}):NativeFileFactory{
 return async(path,signal)=>{
  if(process.platform!=='win32')throw new NativeWriteError('WRITEBACK_WINDOWS_REQUIRED',true);
  if(byteHash(readFileSync(options.helperPath))!==options.expectedHash)throw new NativeWriteError('WRITEBACK_HELPER_CHANGED',true);
  const operationId=randomUUID(),nonce=randomBytes(32).toString('hex');
  const child=spawn(options.helperPath,options.testArgs??[],{windowsHide:true,shell:false,stdio:['pipe','pipe','pipe'],env:{SystemRoot:process.env.SystemRoot??'C:\\Windows',WINDIR:process.env.SystemRoot??'C:\\Windows',TEMP:process.env.TEMP,TMP:process.env.TMP}});
  const started=performance.now();
  let buffer='',sent=false,settled=false,ready:NativeSnapshot|undefined,exit=false;
  let resolveReady!:(v:NativeSnapshot)=>void,rejectReady!:(e:Error)=>void,resolveCommit:((v:NativeReceipt)=>void)|undefined,rejectCommit:((e:Error)=>void)|undefined;
  const preparation=new Promise<NativeSnapshot>((yes,no)=>{resolveReady=yes;rejectReady=no;});
  const exited=new Promise<void>(yes=>child.once('close',()=>{exit=true;yes();}));
  const fail=(error:Error)=>{rejectReady(error);rejectCommit?.(error);};
  const abort=()=>{if(!sent){fail(new NativeWriteError('WRITEBACK_CANCELLED',true));child.kill();}};
  signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  const timer=setTimeout(()=>{fail(new NativeWriteError('WRITEBACK_NATIVE_TIMEOUT',!sent));child.kill();},40000);
  child.on('error',()=>fail(new NativeWriteError('WRITEBACK_HELPER_UNAVAILABLE',!sent)));
  child.stdin.on('error',()=>fail(new NativeWriteError('WRITEBACK_PIPE_CLOSED',!sent)));
  child.once('close',()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);if(!settled)fail(new NativeWriteError('WRITEBACK_PROCESS_ENDED',!sent));});
  child.stderr.on('data',()=>{});child.stdout.setEncoding('utf8');
  child.stdout.on('data',chunk=>{buffer+=chunk;if(Buffer.byteLength(buffer)>1024*1024){fail(new NativeWriteError('WRITEBACK_PROTOCOL_INVALID',!sent));child.kill();return;}
   for(;;){const at=buffer.indexOf('\n');if(at<0)break;const line=buffer.slice(0,at).trim();buffer=buffer.slice(at+1);if(!line)continue;
    try{const m=JSON.parse(line);if(m.v!==1||m.operationId!==operationId||m.nonce!==nonce)throw Error();
     if(m.type==='error'){const code=typeof m.code==='string'&&/^WRITEBACK_NATIVE_[A-Z0-9_]+$/.test(m.code)?m.code:'WRITEBACK_PROTOCOL_INVALID';fail(new NativeWriteError(code,m.writeStarted===false));continue;}
     if(m.type==='ready'){if(ready||sent)throw Error();const value=readySchema.parse(m),bytes=Buffer.from(value.contentBase64,'base64');if(bytes.length!==value.size||bytes.toString('base64')!==value.contentBase64||byteHash(bytes)!==value.sha256)throw Error();ready={path:value.path,identity:value.identity,parents:value.parents,sha256:value.sha256,contentBase64:value.contentBase64,size:value.size};resolveReady(ready);}
     else if(m.type==='writing'){if(!sent)throw Error();}
     else if(m.type==='committed'){if(!sent||!resolveCommit||!identity.safeParse(m.identity).success||typeof m.sha256!=='string'||!Number.isInteger(m.size))throw Error();clearTimeout(timer);settled=true;resolveCommit({identity:m.identity,sha256:m.sha256,size:m.size});}
     else if(m.type==='test-pause'&&options.testArgs?.length){options.onTestPause?.(String(m.phase),()=>child.kill());}
     else throw Error();
    }catch{fail(new NativeWriteError('WRITEBACK_PROTOCOL_INVALID',!sent));child.kill();}
   }
  });
  child.stdin.write(JSON.stringify({v:1,action:'prepare',operationId,nonce,path,denyRoots:options.denyRoots})+'\n');
  let snapshot:NativeSnapshot;try{snapshot=await preparation;}catch(e){child.kill();await exited;throw e;}
  function assertHeld(){if(exit||child.exitCode!==null||!child.pid||performance.now()-started>=25000)throw new NativeWriteError('WRITEBACK_LOCK_UNCONFIRMED',!sent);try{process.kill(child.pid,0);}catch{throw new NativeWriteError('WRITEBACK_LOCK_UNCONFIRMED',!sent);}}
  return {snapshot,assertHeld,commit(bytes){assertHeld();if(sent||exit||signal?.aborted)throw new NativeWriteError('WRITEBACK_SESSION_CHANGED',true);if(bytes.length>262144)throw new NativeWriteError('WRITEBACK_SIZE_LIMIT',true);
    const promise=new Promise<NativeReceipt>((yes,no)=>{resolveCommit=yes;rejectCommit=no;});sent=true;
    // No await between persistent admission in the caller and this synchronous pipe write.
    child.stdin.write(JSON.stringify({v:1,action:'commit',operationId,nonce,expectedHash:snapshot.sha256,afterHash:byteHash(bytes),contentBase64:bytes.toString('base64')})+'\n');return promise;
   },async close(){signal?.removeEventListener('abort',abort);if(!exit){settled=true;child.stdin.end(JSON.stringify({v:1,action:'release',operationId,nonce})+'\n');let timeout:ReturnType<typeof setTimeout>|undefined;await Promise.race([exited,new Promise<void>(yes=>{timeout=setTimeout(()=>{child.kill();yes();},2000);})]);clearTimeout(timeout);}clearTimeout(timer);}};
 };
}
