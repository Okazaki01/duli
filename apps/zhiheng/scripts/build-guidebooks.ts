import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {closeSync,existsSync,fsyncSync,mkdirSync,openSync,readFileSync,renameSync,statSync,truncateSync,writeFileSync,writeSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {LocalEmbedding,modelDimension,modelSha256,tokenizerSha256,maxTokens,windowOverlap} from '../server/modules/retrieval/embedding';
import {guidebookFiles,type GuidebookId} from '../server/modules/guidebooks';

type Page={page:number;text:string;quality:'pdf-text'|'ocr-local'};
type Work={page:number;start:number;end:number;ids:number[]};
const sourceRoot=resolve(process.env.DULI_GUIDEBOOK_SOURCE_ROOT??'E:/独砺知识');
const indexRoot=resolve(process.env.DULI_GUIDEBOOK_INDEX_DIR??join(homedir(),'.duli/knowledge/guidebooks'));
const modelDir=resolve(process.env.DULI_GUIDEBOOK_MODEL_DIR??'assets/models/bge-small-zh-v1.5');
const runtimeDir=resolve(process.env.DULI_GUIDEBOOK_RUNTIME_DIR??'apps/zhiheng/.desktop/embedding-runtime');
const python=process.env.DULI_GUIDEBOOK_PYTHON??'python';
const extractor=fileURLToPath(new URL('./build-guidebooks-text.py',import.meta.url));
const selection=process.argv.slice(2);
const ids=(Object.keys(guidebookFiles) as GuidebookId[]).filter(id=>!selection.length||selection.includes(id));
if(!ids.length||ids.length!==new Set(selection).size&&selection.length)throw Error('GUIDEBOOK_ID_INVALID');
function hash(path:string){
  const fd=openSync(path,'r'),h=createHash('sha256'),buf=Buffer.allocUnsafe(1024*1024);
  try{for(;;){const n=readSyncCompat(fd,buf);if(!n)break;h.update(buf.subarray(0,n));}}finally{closeSync(fd);}
  return h.digest('hex');
}
import {readSync} from 'node:fs';
function readSyncCompat(fd:number,buf:Buffer){return readSync(fd,buf,0,buf.length,null);}
function atomic(path:string,value:unknown){
  const temp=path+'.tmp',fd=openSync(temp,'w');
  try{writeFileSync(fd,JSON.stringify(value,null,2));fsyncSync(fd);}finally{closeSync(fd);}
  renameSync(temp,path);
}
async function extract(source:string,output:string){
  return await new Promise<void>((ok,bad)=>{
    const child=spawn(python,[extractor,'--source',source,'--output',output],{windowsHide:true,stdio:['ignore','pipe','inherit']});
    let summary='';child.stdout.on('data',data=>{summary+=String(data);if(summary.length>16384)child.kill();});
    child.on('error',bad);child.on('close',code=>{
      if(code!==0)return bad(Error('GUIDEBOOK_EXTRACTION_FAILED'));
      console.log(JSON.stringify({stage:'extracted',summary:JSON.parse(summary)}));ok();
    });
  });
}
async function build(){
  mkdirSync(indexRoot,{recursive:true});
  let model:LocalEmbedding|undefined;
  try{
    for(const id of ids){
      const filename=guidebookFiles[id],source=join(sourceRoot,filename),sourceBytes=statSync(source).size,sourceSha256=hash(source),
        suffix=id.replace('dongao-',''),stage=join(indexRoot,'build-'+suffix+'-'+sourceSha256.slice(0,16)),
        targetName=id+'-'+sourceSha256.slice(0,16)+'-'+modelSha256.slice(0,8),target=join(indexRoot,targetName);
      if(existsSync(target)){
        const manifest=JSON.parse(readFileSync(join(target,'manifest.json'),'utf8'));
        if(manifest.sourceSha256!==sourceSha256||hash(join(target,'vectors.f32'))!==manifest.vectorSha256||
          hash(join(target,'pages.jsonl'))!==manifest.pagesSha256||hash(join(target,'windows.jsonl'))!==manifest.windowsSha256)throw Error('GUIDEBOOK_FINAL_INDEX_CHANGED');
        atomic(join(indexRoot,id+'.json'),{directory:targetName});console.log(JSON.stringify({bookId:id,stage:'already-built'}));continue;
      }
      mkdirSync(stage,{recursive:true});
      const pagesPath=join(stage,'pages.jsonl'),vectorsPath=join(stage,'vectors.f32'),
        windowsPath=join(stage,'windows.jsonl'),checkpointPath=join(stage,'checkpoint.json');
      if(!existsSync(pagesPath))await extract(source,pagesPath);
      const pages=readFileSync(pagesPath,'utf8').split('\n').filter(Boolean).map(s=>JSON.parse(s) as Page);
      if(!pages.length||pages.some((p,i)=>p.page!==i+1||typeof p.text!=='string'||!['pdf-text','ocr-local'].includes(p.quality)))throw Error('GUIDEBOOK_PAGES_INVALID');
      model??=await LocalEmbedding.create(modelDir,runtimeDir);
      const work:Work[]=[];
      for(const page of pages)for(const w of model.tokenizer.windows(page.text).windows){
        if(w.endOffset<=w.startOffset)continue;
        work.push({page:page.page,start:w.startOffset,end:w.endOffset,ids:w.ids});
      }
      if(!work.length)throw Error('GUIDEBOOK_PAGES_EMPTY');
      const pagesSha256=hash(pagesPath),initial={version:1,sourceSha256,modelSha256,tokenizerSha256,pagesSha256,totalWindows:work.length,done:0,vectorBytes:0,windowBytes:0};
      let checkpoint=existsSync(checkpointPath)?JSON.parse(readFileSync(checkpointPath,'utf8')) as typeof initial:initial;
      if(checkpoint.version!==1||checkpoint.sourceSha256!==sourceSha256||checkpoint.modelSha256!==modelSha256||
        checkpoint.tokenizerSha256!==tokenizerSha256||checkpoint.pagesSha256!==pagesSha256||checkpoint.totalWindows!==work.length||
        !Number.isInteger(checkpoint.done)||checkpoint.done<0||checkpoint.done>work.length||checkpoint.vectorBytes!==checkpoint.done*modelDimension*4||
        !Number.isInteger(checkpoint.windowBytes)||checkpoint.windowBytes<0)throw Error('GUIDEBOOK_CHECKPOINT_INVALID');
      if(!existsSync(vectorsPath))writeFileSync(vectorsPath,'');
      if(!existsSync(windowsPath))writeFileSync(windowsPath,'');
      if(statSync(vectorsPath).size<checkpoint.vectorBytes||statSync(windowsPath).size<checkpoint.windowBytes)throw Error('GUIDEBOOK_CHECKPOINT_INCOMPLETE');
      truncateSync(vectorsPath,checkpoint.vectorBytes);truncateSync(windowsPath,checkpoint.windowBytes);
      const vf=openSync(vectorsPath,'r+'),wf=openSync(windowsPath,'r+');let lastReport=0;
      try{
        for(let i=checkpoint.done;i<work.length;i+=8){
          const part=work.slice(i,i+8),vectors=await model.embedEncoded(part.map(w=>w.ids));
          const bytes=Buffer.allocUnsafe(vectors.length*modelDimension*4);
          vectors.forEach((v,j)=>v.forEach((value,k)=>bytes.writeFloatLE(value,(j*modelDimension+k)*4)));
          const meta=Buffer.from(part.map(w=>JSON.stringify({page:w.page,start:w.start,end:w.end})).join('\n')+'\n');
          writeSync(vf,bytes,0,bytes.length,checkpoint.vectorBytes);
          writeSync(wf,meta,0,meta.length,checkpoint.windowBytes);
          fsyncSync(vf);fsyncSync(wf);
          checkpoint={...checkpoint,done:i+part.length,vectorBytes:checkpoint.vectorBytes+bytes.length,windowBytes:checkpoint.windowBytes+meta.length};
          atomic(checkpointPath,checkpoint);
          if(checkpoint.done===work.length||Date.now()-lastReport>10000){
            console.log(JSON.stringify({bookId:id,stage:'embed',windows:checkpoint.done,total:work.length}));lastReport=Date.now();
          }
        }
      }finally{closeSync(vf);closeSync(wf);}
      if(statSync(source).size!==sourceBytes||hash(source)!==sourceSha256)throw Error('GUIDEBOOK_SOURCE_CHANGED');
      const manifest={version:1,bookId:id,filename,sourceSha256,sourceBytes,modelSha256,tokenizerSha256,
        dimensions:modelDimension,maxTokens,windowOverlap,pages:pages.length,indexedPages:new Set(work.map(w=>w.page)).size,
        ocrPages:pages.filter(p=>p.quality==='ocr-local').length,emptyPages:pages.filter(p=>!p.text).map(p=>p.page),
        lowTextPages:pages.filter(p=>(p.text.match(/[\u3400-\u9fff]/g)?.length??0)<80).map(p=>p.page),
        windows:work.length,pagesSha256,windowsSha256:hash(windowsPath),vectorSha256:hash(vectorsPath),createdAt:new Date().toISOString()};
      atomic(join(stage,'manifest.json'),manifest);renameSync(stage,target);atomic(join(indexRoot,id+'.json'),{directory:targetName});
      console.log(JSON.stringify({bookId:id,stage:'complete',pages:manifest.pages,indexedPages:manifest.indexedPages,windows:manifest.windows,ocrPages:manifest.ocrPages,lowTextPages:manifest.lowTextPages}));
    }
  }finally{await model?.dispose();}
}
build().catch(error=>{console.error((error as Error).message);process.exitCode=1;});
