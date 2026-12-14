import {createHash} from 'node:crypto';
import {closeSync,existsSync,openSync,readFileSync,readSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {LocalEmbedding,modelDimension,modelSha256,tokenizerSha256} from '../retrieval/embedding';

import {guidebookFiles} from '../../../shared/book-shelf';
export {guidebookFiles};
export type GuidebookId = keyof typeof guidebookFiles;
export type GuidebookStatus = {bookId:GuidebookId;filename:string;pages:number;indexedPages:number;windows:number;sourceSha256:string;ready:boolean;reason?:string};
export type GuidebookHit = {bookId:GuidebookId;page:number;snippet:string;score:number;sourceSha256:string;quality:'pdf-text'|'ocr-local';start:number;end:number};
export type GuidebooksOptions = {sourceRoot:string;indexDir:string;modelDir:string;runtimeDir?:string};
type Page={page:number;text:string;quality:'pdf-text'|'ocr-local'};
type WindowRecord={page:number;start:number;end:number};
type Manifest={version:number;bookId:GuidebookId;filename:string;sourceSha256:string;sourceBytes:number;
  modelSha256:string;tokenizerSha256:string;dimensions:number;pages:number;indexedPages:number;windows:number;
  vectorSha256:string;pagesSha256:string;windowsSha256:string};
type Loaded={manifest:Manifest;pages:Map<number,Page>;windows:WindowRecord[];vectors:Buffer;signature:string};
const knownIds=Object.keys(guidebookFiles) as GuidebookId[];

function fileHash(path:string){
  const fd=openSync(path,'r'),hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024);
  try {for(;;){const n=readSync(fd,buffer,0,buffer.length,null);if(!n)break;hash.update(buffer.subarray(0,n));}}
  finally{closeSync(fd);}
  return hash.digest('hex');
}
function stamp(path:string){const s=statSync(path);return [s.size,s.mtimeMs,s.ctimeMs,s.ino].join(':');}
function jsonLines<T>(path:string):T[]{return readFileSync(path,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line) as T);}
export function guidebooksService(options:GuidebooksOptions){
  const indexDir=resolve(options.indexDir),sourceRoot=resolve(options.sourceRoot);
  const loaded=new Map<GuidebookId,Loaded>();
  const active=new Set<Promise<GuidebookHit[]>>(),lifecycle=new AbortController();
  let model:Promise<LocalEmbedding>|undefined,disposed=false;
  function load(bookId:GuidebookId):Loaded{
    if(disposed)throw Error('GUIDEBOOK_SERVICE_CLOSED');
    if(!knownIds.includes(bookId))throw Error('GUIDEBOOK_ID_INVALID');
    const pointerPath=join(indexDir,bookId+'.json'),source=join(sourceRoot,guidebookFiles[bookId]);
    if(!existsSync(pointerPath))throw Error('GUIDEBOOK_INDEX_MISSING');
    if(!existsSync(source))throw Error('GUIDEBOOK_SOURCE_MISSING');
    const pointer=JSON.parse(readFileSync(pointerPath,'utf8')) as {directory?:unknown};
    if(typeof pointer.directory!=='string'||!new RegExp('^'+bookId+'-[a-f0-9]{16}-[a-f0-9]{8}$').test(pointer.directory))throw Error('GUIDEBOOK_INDEX_INVALID');
    const dir=join(indexDir,pointer.directory),manifestPath=join(dir,'manifest.json'),pagesPath=join(dir,'pages.jsonl'),
      windowsPath=join(dir,'windows.jsonl'),vectorsPath=join(dir,'vectors.f32');
    const signature=[pointerPath,source,manifestPath,pagesPath,windowsPath,vectorsPath].map(stamp).join('|');
    const previous=loaded.get(bookId);if(previous?.signature===signature)return previous;
    const m=JSON.parse(readFileSync(manifestPath,'utf8')) as Manifest;
    if(m.version!==1||m.bookId!==bookId||m.filename!==guidebookFiles[bookId]||m.modelSha256!==modelSha256||
      m.tokenizerSha256!==tokenizerSha256||m.dimensions!==modelDimension||!Number.isInteger(m.pages)||m.pages<1||
      !Number.isInteger(m.windows)||m.windows<1||!Number.isInteger(m.indexedPages)||m.indexedPages<1||
      m.indexedPages>m.pages||!/^([a-f0-9]{64})$/.test(m.sourceSha256)||statSync(source).size!==m.sourceBytes||
      pointer.directory!==bookId+'-'+m.sourceSha256.slice(0,16)+'-'+modelSha256.slice(0,8))
      throw Error('GUIDEBOOK_INDEX_INVALID');
    if(fileHash(source)!==m.sourceSha256)throw Error('GUIDEBOOK_SOURCE_CHANGED');
    if(fileHash(pagesPath)!==m.pagesSha256||fileHash(windowsPath)!==m.windowsSha256||fileHash(vectorsPath)!==m.vectorSha256)
      throw Error('GUIDEBOOK_INDEX_CHANGED');
    const pageList=jsonLines<Page>(pagesPath),windows=jsonLines<WindowRecord>(windowsPath),vectors=readFileSync(vectorsPath);
    if(pageList.length!==m.pages||vectors.length!==m.windows*modelDimension*4||windows.length!==m.windows||
      pageList.some((p,i)=>p.page!==i+1||typeof p.text!=='string'||!['pdf-text','ocr-local'].includes(p.quality)))
      throw Error('GUIDEBOOK_INDEX_INVALID');
    const pages=new Map(pageList.map(p=>[p.page,p]));
    if(windows.some(w=>!Number.isInteger(w.page)||!Number.isInteger(w.start)||!Number.isInteger(w.end)||
      !pages.has(w.page)||w.start<0||w.end<=w.start||w.end>pages.get(w.page)!.text.length))throw Error('GUIDEBOOK_INDEX_INVALID');
    if(new Set(windows.map(w=>w.page)).size!==m.indexedPages)throw Error('GUIDEBOOK_INDEX_INVALID');
    const result={manifest:m,pages,windows,vectors,signature};loaded.set(bookId,result);return result;
  }
  function status():{books:GuidebookStatus[]}{
    return {books:knownIds.map(bookId=>{
      try {const m=load(bookId).manifest;return {bookId,filename:m.filename,pages:m.pages,indexedPages:m.indexedPages,
        windows:m.windows,sourceSha256:m.sourceSha256,ready:true};}
      catch(e){return {bookId,filename:guidebookFiles[bookId],pages:0,indexedPages:0,windows:0,sourceSha256:'',ready:false,
        reason:(e as Error).message.startsWith('GUIDEBOOK_')?(e as Error).message:'GUIDEBOOK_INDEX_INVALID'};}
    })};
  }
  async function searchInternal(input:{bookId:GuidebookId;query:string;limit?:number},signal:AbortSignal):Promise<GuidebookHit[]>{
    const query=input.query?.trim();
    if(!query||query.length<2||query.length>500||!Number.isInteger(input.limit??6)||(input.limit??6)<1||(input.limit??6)>20)
      throw Error('GUIDEBOOK_QUERY_INVALID');
    const book=load(input.bookId);
    if(signal?.aborted)throw Error('REQUEST_CANCELLED');
    model??=LocalEmbedding.create(options.modelDir,options.runtimeDir).catch(error=>{model=undefined;throw error;});
    const embedding=await model;
    const encoded=await embedding.embed([query],'query',signal),vector=encoded.vectors[0];
    const best=new Map<number,{score:number;start:number;end:number}>();
    for(let i=0;i<book.windows.length;i++){
      if((i&255)===0){if(signal?.aborted)throw Error('REQUEST_CANCELLED');await new Promise<void>(done=>setImmediate(done));}
      const record=book.windows[i];let score=0,offset=i*modelDimension*4;
      for(let j=0;j<modelDimension;j++,offset+=4)score+=vector[j]*book.vectors.readFloatLE(offset);
      if(!Number.isFinite(score))throw Error('GUIDEBOOK_INDEX_INVALID');
      if(!best.has(record.page)||score>best.get(record.page)!.score)best.set(record.page,{score,start:record.start,end:record.end});
    }
    // Check the source and index signatures again before exposing evidence.
    if(load(input.bookId)!==book)throw Error('GUIDEBOOK_INDEX_CHANGED');
    return [...best].sort((a,b)=>b[1].score-a[1].score).slice(0,input.limit??6).map(([page,v])=>{
      const source=book.pages.get(page)!;
      return {bookId:input.bookId,page,snippet:source.text.slice(v.start,v.end),score:v.score,
        sourceSha256:book.manifest.sourceSha256,quality:source.quality,start:v.start,end:v.end};
    });
  }
  function search(input:{bookId:GuidebookId;query:string;limit?:number},signal?:AbortSignal){
    if(disposed)return Promise.reject(Error('GUIDEBOOK_SERVICE_CLOSED'));
    const combined=signal?AbortSignal.any([signal,lifecycle.signal]):lifecycle.signal;
    const pending=searchInternal(input,combined);active.add(pending);
    void pending.then(()=>active.delete(pending),()=>active.delete(pending));return pending;
  }
  return {status,search,async dispose(){
    disposed=true;lifecycle.abort();await Promise.allSettled([...active]);loaded.clear();
    if(model){const value=await model;await value.dispose();}
  }};
}
