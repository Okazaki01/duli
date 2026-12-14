import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {homedir} from 'node:os';
import {layaModel,layaRevision,layaWeights,type WikiRuntimeStatus} from '../../../shared/wiki';
import {validateLayaRows,type LayaResult,type LayaRow} from './compiler';

export type LayaPaths={python:string;script:string;modelDir:string};
export function wikiLayaPaths(script:string):LayaPaths{
  const home=join(homedir(),'.duli');
  return {python:join(home,'runtimes','wiki-laya','Scripts','python.exe'),script,modelDir:join(home,'models','laya-multilingual',layaRevision)};
}
export function wikiLayaStatus(paths:LayaPaths):WikiRuntimeStatus{
  const setup=join(dirname(paths.script),'wiki-laya-setup.ps1');
  return {available:[paths.python,paths.script,join(paths.modelDir,'model.safetensors'),join(paths.modelDir,'tokenizer','tokenizer.json')].every(p=>existsSync(p)),
    model:layaModel,revision:layaRevision,setupCommand:'& \''+setup.replaceAll("'","''")+"'"};
}
export function runWikiLaya(paths:LayaPaths,rows:LayaRow[],signal?:AbortSignal):Promise<LayaResult[]>{
  if(!wikiLayaStatus(paths).available)return Promise.reject(Error('WIKI_LAYA_UNAVAILABLE'));
  if(signal?.aborted)return Promise.reject(Error('WIKI_REVIEW_STOPPED'));
  const env:NodeJS.ProcessEnv={};
  for(const k of ['SystemRoot','WINDIR','PATH','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA'])if(process.env[k])env[k]=process.env[k];
  env.HF_HUB_OFFLINE='1';env.TRANSFORMERS_OFFLINE='1';env.HF_HUB_DISABLE_TELEMETRY='1';env.TOKENIZERS_PARALLELISM='false';
  return new Promise((accept,reject)=>{
    const child=spawn(paths.python,['-I','-u',paths.script,'--model-dir',paths.modelDir],{env,windowsHide:true,cwd:dirname(paths.script),stdio:['pipe','pipe','pipe']});
    const chunks:Buffer[]=[],limit=65536+rows.length*2048;let bytes=0,stopReason='';
    const stop=(reason:string)=>{stopReason=reason;child.kill();};
    const abort=()=>stop('WIKI_REVIEW_STOPPED');
    const timer=setTimeout(()=>stop('WIKI_LAYA_TIMEOUT'),180000+rows.length*2500);
    signal?.addEventListener('abort',abort,{once:true});
    child.stdout.on('data',(b:Buffer)=>{bytes+=b.length;if(bytes>limit)stop('WIKI_LAYA_PROTOCOL');else chunks.push(b);});
    // Model text, native error bodies and library logs are never exported.
    let diagnostic='';
    child.stderr.on('data',(b:Buffer)=>{diagnostic=(diagnostic+b.toString('utf8')).slice(-1024);});
    child.stdin.on('error',()=>{ /* close/error provides the outcome */ });
    child.once('error',()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);reject(Error('WIKI_LAYA_UNAVAILABLE'));});
    child.once('close',code=>{
      clearTimeout(timer);signal?.removeEventListener('abort',abort);
      if(stopReason){reject(Error(stopReason));return;}
      if(code!==0){
        const safe=diagnostic.match(/\bWIKI_LAYA_(?:INTEGRITY|DEPENDENCY|MODEL|UNAVAILABLE|INPUT|VERSION)\b/);
        reject(Error(safe?.[0]??'WIKI_LAYA_FAILED'));return;
      }
      try{
        const v=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if(v.version!==1||v.model!==layaModel||v.revision!==layaRevision||v.modelSha256!==layaWeights||!Array.isArray(v.items))throw Error();
        validateLayaRows(rows,v.items);accept(v.items);
      }catch{reject(Error('WIKI_LAYA_PROTOCOL'));}
    });
    child.stdin.end(Buffer.from(JSON.stringify({version:1,rows}),'utf8'));
  });
}
