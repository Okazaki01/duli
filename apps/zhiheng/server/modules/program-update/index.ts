import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,open,unlink,lstat,type FileHandle} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {z} from 'zod';
import {programPrepareSchema,programInstallSchema,type ProgramTrust,type ProgramCandidate,type ProgramUpdateSnapshot} from '../../../shared/program-update';
import {verifyProgramRelease,assertProgramUpgrade,manifestBytes} from './signatures';

export type ProgramUpdatePorts = {
  root: string; trust: ProgramTrust;
  pickInstaller(): Promise<string | null>;
  prepareInstall(input: {stageDirectory: string; nonce: string; currentVersion: string}, authorize: () => void): Promise<{commit(): void; cancel(): void} | null>;
};
type Saved = {formatVersion: 1; maximumSequence: number; maximumDigest: string; candidate: ProgramCandidate | null};
const savedSchema=z.object({formatVersion:z.literal(1),maximumSequence:z.number().int().nonnegative().safe(),maximumDigest:z.string(),
  candidate:z.object({id:z.string().uuid(),operationId:z.string().uuid(),manifestHash:z.string().length(64),state:z.enum(['copying','verified','handoff','awaiting-verification','completed','failed','unknown']),
    preparedAt:z.string(),fromVersion:z.string(),release:z.unknown(),code:z.string().optional(),nonce:z.string().regex(/^[a-f0-9]{64}$/).optional(),installOperationId:z.string().uuid().optional()}).nullable()});
export const programUpdateMessages: Record<string,string> = {
  PROGRAM_UPDATE_UNAVAILABLE:'请在 Windows 桌面版中使用程序更新。',
  PROGRAM_UPDATE_BUSY:'正在准备另一项更新，请稍后再试。',
  PROGRAM_SIGNATURE_INVALID:'更新清单的发行签名未通过，请重新获取完整清单。',
  PROGRAM_TRUST_INVALID:'内置发行身份无法核对，请检查当前程序来源。',
  PROGRAM_VERSION_INCOMPATIBLE:'此更新与当前版本不兼容，或目标版本已经使用。请查看版本说明。',
  PROGRAM_SEQUENCE_CHANGED:'已准备过更新的发行清单，请使用最新清单。',
  PROGRAM_FILE_MISMATCH:'安装包大小或摘要与签名清单不一致，请重新获取。',
  PROGRAM_FILE_INVALID:'请选择普通本机安装包文件。',
  PROGRAM_STATE_INVALID:'更新记录暂时无法核对，请保留现有文件并检查当前版本。',
  PROGRAM_CANDIDATE_CHANGED:'更新候选已变化，请刷新后重新核对。',
  PROGRAM_UPDATE_INTERRUPTED:'上次准备被中断，请重新选择安装包。',
  PROGRAM_HELPER_FAILED:'更新交接未完成，请查看当前更新状态后重试。',
};

export function programUpdateService(currentVersion:string,ports:ProgramUpdatePorts|undefined,authorize:()=>void) {
  let saved:Saved={formatVersion:1,maximumSequence:0,maximumDigest:'',candidate:null};
  let busy=false,closed=false,invalid=false;
  const root=ports?resolve(ports.root):'';
  const statePath=join(root,'state.json');
  function requireAvailable(){if(!ports||closed)throw Error('PROGRAM_UPDATE_UNAVAILABLE');if(invalid)throw Error('PROGRAM_STATE_INVALID');return ports;}
  const stagePath=(candidate:ProgramCandidate)=>join(root,candidate.id);
  async function atomic(path:string,value:unknown){
    const temporary=path+'.'+randomUUID()+'.tmp';
    try{await writeFile(temporary,JSON.stringify(value),{flag:'wx',mode:0o600,flush:true});await rename(temporary,path);}
    finally{await unlink(temporary).catch(()=>{});}
  }
  const persist=()=>atomic(statePath,saved);
  async function ordinary(path:string){const file=await lstat(path);if(!file.isFile()||file.isSymbolicLink())throw Error('PROGRAM_FILE_INVALID');return file;}
  async function readManifest(candidate:ProgramCandidate){
    const path=join(stagePath(candidate),'manifest.json');
    if((await ordinary(path)).size>32768)throw Error('PROGRAM_STATE_INVALID');
    const verified=verifyProgramRelease(JSON.parse(await readFile(path,'utf8')),requireAvailable().trust);
    if(verified.manifestHash!==candidate.manifestHash)throw Error('PROGRAM_CANDIDATE_CHANGED');
    return verified;
  }
  async function observeReceipt(candidate:ProgramCandidate){
    let receipt:{nonce?:string;state?:string;exitCode?:number;code?:string}|undefined;
    try{const path=join(stagePath(candidate),'result.json');if((await ordinary(path)).size<=8192)receipt=JSON.parse(await readFile(path,'utf8'));}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    if(saved.candidate!==candidate)return;
    const prior=candidate.state+'|'+candidate.code;
    if(receipt?.nonce!==candidate.nonce){candidate.state='unknown';candidate.code='PROGRAM_RESULT_UNKNOWN';}
    else if(receipt?.state==='installer-finished'&&receipt.exitCode===0){candidate.state=candidate.release.version===currentVersion?'completed':'awaiting-verification';delete candidate.code;}
    else if(receipt?.state==='failed'){candidate.state='failed';candidate.code='PROGRAM_HELPER_FAILED';}
    else{candidate.state='unknown';candidate.code='PROGRAM_RESULT_UNKNOWN';}
    if(prior!==candidate.state+'|'+candidate.code)await persist();
  }
  const initialized=(async()=>{
    if(!ports)return;
    try{
      await mkdir(root,{recursive:true,mode:0o700});
      let bytes:Buffer;
      try{if((await ordinary(statePath)).size>65536)throw Error('PROGRAM_STATE_INVALID');bytes=await readFile(statePath);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
      const parsed=savedSchema.parse(JSON.parse(bytes.toString('utf8')));
      saved={...parsed,candidate:parsed.candidate as ProgramCandidate|null};
      if(!saved.candidate)return;
      const candidate=saved.candidate;
      const verified=await readManifest(candidate);candidate.release=verified.release;
      if(candidate.state==='copying'){
        candidate.state='failed';candidate.code='PROGRAM_UPDATE_INTERRUPTED';
        await unlink(join(stagePath(candidate),'installer.exe.part')).catch(()=>{});await persist();
      }else if(['handoff','awaiting-verification','unknown'].includes(candidate.state)){
        await observeReceipt(candidate);
      }
    }catch{invalid=true;}
  })();
  async function snapshot():Promise<ProgramUpdateSnapshot>{
    await initialized;
    if(!busy&&!closed&&!invalid&&saved.candidate&&['unknown','awaiting-verification'].includes(saved.candidate.state)){
      busy=true;
      try{await observeReceipt(saved.candidate);}catch{invalid=true;}finally{busy=false;}
    }
    return {available:!!ports&&!invalid&&!closed,keyId:ports?.trust.keyId??null,candidate:invalid?null:structuredClone(saved.candidate),
      ...(invalid?{message:programUpdateMessages.PROGRAM_STATE_INVALID}:!ports?{message:programUpdateMessages.PROGRAM_UPDATE_UNAVAILABLE}:{})};
  }
  async function prepare(raw:unknown){
    await initialized;const active=requireAvailable();
    if(busy)throw Error('PROGRAM_UPDATE_BUSY');
    const input=programPrepareSchema.parse(raw),verified=verifyProgramRelease(input.manifest,active.trust);
    assertProgramUpgrade(verified.release,currentVersion);
    if(verified.release.releaseSequence<saved.maximumSequence ||
      (verified.release.releaseSequence===saved.maximumSequence&&saved.maximumDigest!==verified.manifestHash))throw Error('PROGRAM_SEQUENCE_CHANGED');
    if(saved.candidate?.operationId===input.operationId&&saved.candidate.manifestHash===verified.manifestHash&&saved.candidate.state==='verified')return snapshot();
    if(saved.candidate)throw Error('PROGRAM_CANDIDATE_CHANGED');
    busy=true;
    let candidate:ProgramCandidate|undefined;
    try{
      const selected=await active.pickInstaller();if(!selected)return snapshot();
      authorize();requireAvailable();
      if(!(await ordinary(selected)).isFile())throw Error('PROGRAM_FILE_INVALID');
      candidate={id:randomUUID(),operationId:input.operationId,manifestHash:verified.manifestHash,release:verified.release,
        state:'copying',fromVersion:currentVersion,preparedAt:new Date().toISOString()};
      const directory=stagePath(candidate);await mkdir(directory,{mode:0o700});
      await writeFile(join(directory,'manifest.json'),manifestBytes(verified.envelope),{flag:'wx',mode:0o600,flush:true});
      saved.candidate=candidate;await persist();
      const source=await open(selected,'r');let target:FileHandle|undefined;
      const hash=createHash('sha256');let bytes=0;
      try{
        target=await open(join(directory,'installer.exe.part'),'wx',0o600);
        const info=await source.stat();if(!info.isFile()||info.size!==verified.release.artifact.bytes)throw Error('PROGRAM_FILE_MISMATCH');
        for await(const chunk of source.createReadStream({autoClose:false})){
          requireAvailable();bytes+=chunk.length;
          if(bytes>verified.release.artifact.bytes)throw Error('PROGRAM_FILE_MISMATCH');
          hash.update(chunk);await target.writeFile(chunk);
        }
        if(bytes!==verified.release.artifact.bytes||hash.digest('hex')!==verified.release.artifact.sha256)throw Error('PROGRAM_FILE_MISMATCH');
        await target.sync();
      }finally{await Promise.all([source.close(),target?.close()]);}
      authorize();requireAvailable();
      await rename(join(directory,'installer.exe.part'),join(directory,'installer.exe'));
      candidate.state='verified';saved.maximumSequence=verified.release.releaseSequence;saved.maximumDigest=verified.manifestHash;await persist();
      return snapshot();
    }catch(error){
      if(candidate){candidate.state='failed';candidate.code=closed?'PROGRAM_UPDATE_INTERRUPTED':/^[A-Z][A-Z0-9_]+$/.test((error as Error).message)?(error as Error).message:'PROGRAM_FILE_INVALID';
        await unlink(join(stagePath(candidate),'installer.exe.part')).catch(()=>{});await persist().catch(()=>{invalid=true;});}
      throw error;
    }finally{busy=false;}
  }
  async function install(raw:unknown){
    await initialized;const active=requireAvailable();if(busy)throw Error('PROGRAM_UPDATE_BUSY');
    const input=programInstallSchema.parse(raw),candidate=saved.candidate;
    if(candidate?.id===input.candidateId&&candidate.installOperationId===input.operationId&&candidate.state==='handoff')return snapshot();
    if(!candidate||candidate.id!==input.candidateId||candidate.state!=='verified')throw Error('PROGRAM_CANDIDATE_CHANGED');
    busy=true;
    let handoff:Awaited<ReturnType<ProgramUpdatePorts['prepareInstall']>>=null;
    try{
      const verified=await readManifest(candidate);assertProgramUpgrade(verified.release,currentVersion);authorize();
      const nonce=randomBytes(32).toString('hex');
      handoff=await active.prepareInstall({stageDirectory:stagePath(candidate),nonce,currentVersion},authorize);
      if(!handoff)return snapshot();
      authorize();requireAvailable();candidate.state='handoff';candidate.nonce=nonce;candidate.installOperationId=input.operationId;await persist();authorize();
      handoff.commit();return snapshot();
    }catch(error){handoff?.cancel();if(candidate.state==='handoff'){candidate.state='verified';delete candidate.nonce;delete candidate.installOperationId;await persist().catch(()=>{invalid=true;});}throw error;}
    finally{busy=false;}
  }
  async function dismiss(){
    await initialized;requireAvailable();if(busy||saved.candidate?.state==='handoff')throw Error('PROGRAM_UPDATE_BUSY');
    const candidate=saved.candidate;if(!candidate)return snapshot();
    busy=true;
    let installer:FileHandle|undefined;
    try{
      try{installer=await open(join(stagePath(candidate),'installer.exe'),'r+');}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw Error('PROGRAM_UPDATE_BUSY');}
      await atomic(join(stagePath(candidate),'record.json'),candidate);
      saved.candidate=null;
      try{await persist();}catch(error){saved.candidate=candidate;throw error;}
      for(const name of ['installer.exe','installer.exe.part','Duli.ProgramUpdate.exe'])await unlink(join(stagePath(candidate),name)).catch(()=>{});
      return snapshot();
    }finally{await installer?.close();busy=false;}
  }
  return {snapshot,prepare,install,dismiss,close(){closed=true;}};
}
