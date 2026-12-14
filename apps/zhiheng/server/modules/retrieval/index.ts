import { existsSync, readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { setImmediate as yieldNow } from 'node:timers/promises';
import { retrievalQuerySchema, type KnowledgeRecord, type RetrievalEvidence, type RetrievalQuery, type RetrievalResult, type RetrievalStatus } from '../../../shared/ai-contracts';
import type { TextbookCatalog } from '../../../shared/learning-core';
import { LocalEmbedding, maxTokens, modelDimension, modelName, modelSha256, queryPrefix, sha256, tokenizerSha256, windowOverlap } from './embedding';
import { normalize, terms, bm25Score, ranks, hybridScore } from '../../../../../packages/knowledge-retrieval/rank.mjs';

type Options={corpusRoot:string;modelDir:string;indexDir:string;runtimeDir?:string;catalog:TextbookCatalog;validateBook:(id:string)=>void};
type WindowMeta={recordId:string;recordIndex:number;startOffset:number;endOffset:number;tokenStart:number;tokenEnd:number;tokenCount:number};
type VectorMeta={version:2;corpusSha256:string;sourceVersion:string;catalogSha256:string;modelSha256:string;tokenizerSha256:string;dimensions:number;count:number;windowCount:number;maxTokens:number;windowOverlap:number;windowAlgorithm:'wordpiece-offset-v1';pooling:'CLS-L2';queryPrefix:string;totalTokens:number;coveredTokens:number;truncated:number;reusedFirstWindows:number;vectorSha256:string;buildMs:number;createdAt:string;ids:string[];windows:WindowMeta[]};
type LegacyMeta={version:1;corpusSha256:string;sourceVersion:string;modelSha256:string;tokenizerSha256:string;dimensions:number;count:number;maxTokens:number;vectorSha256:string;ids:string[]};
function checkAbort(signal?:AbortSignal){if(signal?.aborted)throw Error('REQUEST_CANCELLED');}
function readHash(path:string){return sha256(readFileSync(path));}

export function createRetrieval(options:Options){
 const corpusPath=join(options.corpusRoot,'knowledge-records.jsonl'),manifestPath=join(options.corpusRoot,'manifest.json');
 const vectorPath=join(options.indexDir,'bge-v1.f32'),metaPath=join(options.indexDir,'bge-v1.json');
 let records:KnowledgeRecord[]=[],byId=new Map<string,KnowledgeRecord>(),corpusHash:string|null=null,initialError:string|undefined;
 let vectorBytes:Buffer|undefined,metadata:VectorMeta|undefined,metadataHash:string|undefined,embedding:LocalEmbedding|undefined,embeddingPromise:Promise<LocalEmbedding>|undefined;
 let legacyVectorBytes:Buffer|undefined;
 let building=false,progress={completed:0,total:0},degraded:string|undefined;
 let disposed=false;const lifecycle=new AbortController(),active=new Set<Promise<unknown>>();
 const sourceVersion=options.catalog.version;
 const catalogHash=sha256(JSON.stringify(options.catalog));
 const catalogValid=()=>sha256(JSON.stringify(options.catalog))===catalogHash;
 try{
  const bytes=readFileSync(corpusPath),manifest=JSON.parse(readFileSync(manifestPath,'utf8'));corpusHash=sha256(bytes);
  if(manifest.version!==sourceVersion||manifest.knowledgeRecords?.sha256!==corpusHash)throw Error('RETRIEVAL_CORPUS_CHANGED');
  records=bytes.toString('utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line) as KnowledgeRecord);
  if(records.length!==manifest.knowledgeRecords.count||new Set(records.map(r=>r.id)).size!==records.length)throw Error('RETRIEVAL_CORPUS_INVALID');
  for(const r of records){const b=options.catalog.books.find(b=>b.id===r.bookId);if(!b||r.sourceSha256!==b.sha256||r.subject!==b.subject||r.year!==2026||r.stage!=='professional'||r.rightsScope!=='local-private-only'||!Number.isInteger(r.pdfPage)||r.pdfPage<1||r.pdfPage>b.pages||r.endOffset-r.startOffset!==r.text.length||r.id!==sha256(`${r.sourceSha256}:${r.pdfPage}:${r.startOffset}:${r.endOffset}`))throw Error('RETRIEVAL_CORPUS_INVALID');}
  byId=new Map(records.map(r=>[r.id,r]));progress.total=records.length;
 }catch(e){initialError=(e as Error).message;records=[];byId.clear();corpusHash=null;}
 function modelValid(){try{return readHash(join(options.modelDir,'onnx','model_quantized.onnx'))===modelSha256&&readHash(join(options.modelDir,'tokenizer.json'))===tokenizerSha256;}catch{return false;}}
 function runtimeValid(){try{createRequire(resolvePath(options.runtimeDir??process.cwd(),'package.json'))('onnxruntime-node');return true;}catch{return false;}}
 function corpusValid(){try{return !!corpusHash&&readHash(corpusPath)===corpusHash&&JSON.parse(readFileSync(manifestPath,'utf8')).knowledgeRecords?.sha256===corpusHash;}catch{return false;}}
 function loadIndex(){try{const rawMeta=readFileSync(metaPath,'utf8'),meta=JSON.parse(rawMeta) as VectorMeta|LegacyMeta,bytes=readFileSync(vectorPath);
  if(meta.corpusSha256!==corpusHash||meta.sourceVersion!==sourceVersion||meta.modelSha256!==modelSha256||meta.tokenizerSha256!==tokenizerSha256||meta.dimensions!==modelDimension||meta.count!==records.length||meta.maxTokens!==maxTokens||meta.ids.length!==records.length||meta.ids.some((id,i)=>id!==records[i].id)||sha256(bytes)!==meta.vectorSha256)throw Error('RETRIEVAL_INDEX_CHANGED');
  if(meta.version===1){if(bytes.byteLength!==records.length*modelDimension*4)throw Error('RETRIEVAL_INDEX_CHANGED');legacyVectorBytes=bytes;metadata=undefined;metadataHash=undefined;vectorBytes=undefined;degraded='旧向量只覆盖片段首窗，需要重新建立完整分窗索引。';return;}
  if(meta.version!==2||meta.catalogSha256!==catalogHash||meta.windowAlgorithm!=='wordpiece-offset-v1'||meta.windowOverlap!==windowOverlap||meta.pooling!=='CLS-L2'||meta.queryPrefix!==queryPrefix||meta.coveredTokens!==meta.totalTokens||meta.truncated!==0||meta.windowCount!==meta.windows.length||bytes.byteLength!==meta.windowCount*modelDimension*4)throw Error('RETRIEVAL_INDEX_CHANGED');
  let previous:WindowMeta|undefined;for(const w of meta.windows){const r=records[w.recordIndex];if(!r||w.recordId!==r.id||w.startOffset<r.startOffset||w.endOffset>r.endOffset||w.startOffset>w.endOffset||w.tokenStart<0||w.tokenEnd>w.tokenCount||w.tokenStart>w.tokenEnd||(!previous&&w.recordIndex!==0)||(previous&&w.recordIndex<previous.recordIndex)||(previous&&w.recordIndex===previous.recordIndex&&(w.tokenStart>previous.tokenEnd||w.tokenCount!==previous.tokenCount))||(previous&&w.recordIndex!==previous.recordIndex&&(w.recordIndex!==previous.recordIndex+1||previous.tokenEnd!==previous.tokenCount))||((!previous||w.recordIndex!==previous.recordIndex)&&w.tokenStart!==0))throw Error('RETRIEVAL_INDEX_CHANGED');previous=w;}if(!previous||previous.recordIndex!==records.length-1||previous.tokenEnd!==previous.tokenCount)throw Error('RETRIEVAL_INDEX_CHANGED');
  metadata=meta;metadataHash=sha256(rawMeta);vectorBytes=bytes;degraded=undefined;
 }catch(e){metadata=undefined;metadataHash=undefined;vectorBytes=undefined;degraded=existsSync(metaPath)||existsSync(vectorPath)?'向量索引缺失或摘要不匹配，请重新建立索引。':'本地向量索引尚未建立。';}}
 if(!initialError)loadIndex();
 async function getEmbedding(){if(!embeddingPromise){embeddingPromise=LocalEmbedding.create(options.modelDir,options.runtimeDir).then(m=>(embedding=m)).catch(e=>{embeddingPromise=undefined;throw e;});}return embeddingPromise;}
 function status():RetrievalStatus{
  const hasCorpus=corpusValid()&&catalogValid(),hasModel=modelValid(),hasRuntime=runtimeValid();
  let validIndex=false;if(metadata&&metadataHash&&vectorBytes&&hasCorpus&&hasModel&&hasRuntime){try{validIndex=readHash(vectorPath)===metadata.vectorSha256&&readHash(metaPath)===metadataHash;}catch{validIndex=false;}}
  const reason=initialError?'本机教材索引不可用或完整性校验失败。':!hasCorpus?'教材语料发生变化，须重新核对并建立索引。':!hasModel?'本地 BGE 模型缺失或校验失败，当前只能使用关键词检索。':!hasRuntime?'本机向量运行时不可用，当前只能使用关键词检索。':!validIndex?(degraded??'向量索引发生变化，请重新建立。'):undefined;
  return {available:hasCorpus,sourceVersion,recordCount:records.length,corpusSha256:hasCorpus?corpusHash:null,vectorReady:validIndex,embeddingModel:modelName,embeddingModelSha256:hasModel?modelSha256:null,dimension:modelDimension,indexPathConfigured:!!options.indexDir,building,progress:{...progress},degradedReason:reason,notice:'本地检索未调用模型服务；教材 OCR 未经逐字或 CPA 专业审核，数字、公式及表格须核对原页。'};
 }
 async function build(signal?:AbortSignal){
  if(building)throw Error('RETRIEVAL_BUILD_IN_PROGRESS');checkAbort(signal);if(!catalogValid())throw Error('RETRIEVAL_CATALOG_CHANGED');if(!corpusValid())throw Error('RETRIEVAL_CORPUS_CHANGED');if(!modelValid())throw Error('EMBEDDING_MODEL_UNAVAILABLE');
  building=true;progress={completed:0,total:records.length};const started=Date.now();
  try{
   for(const b of options.catalog.books){checkAbort(signal);options.validateBook(b.id);}
   const model=await getEmbedding();const windows:WindowMeta[]=[],encoded:number[][]=[];let totalTokens=0;
   for(let i=0;i<records.length;i++){checkAbort(signal);const r=records[i],parts=model.tokenizer.windows(r.text);totalTokens+=parts.tokenCount;for(const part of parts.windows){windows.push({recordId:r.id,recordIndex:i,startOffset:r.startOffset+part.startOffset,endOffset:r.startOffset+part.endOffset,tokenStart:part.tokenStart,tokenEnd:part.tokenEnd,tokenCount:parts.tokenCount});encoded.push(part.ids);}if(i%128===0)await yieldNow();}
   const buffer=Buffer.allocUnsafe(windows.length*modelDimension*4),pending:{index:number;ids:number[]}[]=[];let reusedFirstWindows=0,completed=0;progress={completed:0,total:windows.length};
   for(let i=0;i<windows.length;i++){const w=windows[i];if(legacyVectorBytes&&w.tokenStart===0){legacyVectorBytes.copy(buffer,i*modelDimension*4,w.recordIndex*modelDimension*4,(w.recordIndex+1)*modelDimension*4);reusedFirstWindows++;completed++;}else pending.push({index:i,ids:encoded[i]});}
   progress={completed,total:windows.length};
   for(let i=0;i<pending.length;i+=8){checkAbort(signal);const slice=pending.slice(i,i+8),result=await model.embedEncoded(slice.map(w=>w.ids),signal);
    result.forEach((v,j)=>{for(let d=0;d<modelDimension;d++)buffer.writeFloatLE(v[d],slice[j].index*modelDimension*4+d*4);});completed+=slice.length;progress={completed,total:windows.length};await yieldNow();
   }
   checkAbort(signal);if(!catalogValid())throw Error('RETRIEVAL_CATALOG_CHANGED');if(!corpusValid())throw Error('RETRIEVAL_CORPUS_CHANGED');if(!modelValid())throw Error('EMBEDDING_MODEL_INTEGRITY');
   const meta:VectorMeta={version:2,corpusSha256:corpusHash!,sourceVersion,catalogSha256:catalogHash,modelSha256,tokenizerSha256,dimensions:modelDimension,count:records.length,windowCount:windows.length,maxTokens,windowOverlap,windowAlgorithm:'wordpiece-offset-v1',pooling:'CLS-L2',queryPrefix,totalTokens,coveredTokens:totalTokens,truncated:0,reusedFirstWindows,windows,vectorSha256:sha256(buffer),buildMs:Date.now()-started,createdAt:new Date().toISOString(),ids:records.map(r=>r.id)};
   mkdirSync(options.indexDir,{recursive:true});const tmpVec=vectorPath+'.tmp',tmpMeta=metaPath+'.tmp',serialized=JSON.stringify(meta);writeFileSync(tmpVec,buffer);writeFileSync(tmpMeta,serialized);renameSync(tmpVec,vectorPath);renameSync(tmpMeta,metaPath);metadata=meta;metadataHash=sha256(serialized);vectorBytes=buffer;legacyVectorBytes=undefined;degraded=undefined;
   return {...status(),building:false};
  }finally{building=false;}
 }
 function evidence(r:KnowledgeRecord,score=0,lexicalScore=0,vectorScore:number|null=null):RetrievalEvidence{
  const book=options.catalog.books.find(b=>b.id===r.bookId)!,chapter=book.chapters.find(c=>c.id===r.chapterId);
  const warnings=['扫描版 OCR 未经专业校对；教材原页是核验依据。'];if(r.pageTextQuality==='low-text')warnings.push('本页文字较少或识别质量偏低。');if(r.kind==='formula-candidate')warnings.push('公式为自动候选，请核对原页。');if(r.kind==='table-candidate')warnings.push('表格为自动候选，请核对原页。');if(chapter?.verification!=='toc-and-page-checked'&&chapter)warnings.push('章节定位仍有估计，请核对原页。');if(!chapter)warnings.push('该页未归入章节，可能为前言或附录。');
  return {id:r.id,bookId:r.bookId,bookTitle:book.title,subject:r.subject,year:r.year,chapterId:r.chapterId,chapterTitle:chapter?.title??null,pdfPage:r.pdfPage,sourceSha256:r.sourceSha256,startOffset:r.startOffset,endOffset:r.endOffset,text:r.text,textSha256:sha256(r.text),kind:r.kind,quality:r.quality,reviewStatus:r.reviewStatus,chapterPosition:chapter?`第 ${chapter.number} 章 · PDF 第 ${r.pdfPage} 页`:`未归章 · PDF 第 ${r.pdfPage} 页`,score,lexicalScore,vectorScore,sourceVersion,warnings};
 }
 async function verify(items:RetrievalEvidence[]){
  if(!catalogValid())throw Error('RETRIEVAL_CATALOG_CHANGED');if(!corpusValid())throw Error('RETRIEVAL_CORPUS_CHANGED');
  const pages=new Map<string,{sha256:string;pages:{page:number;text:string}[]}>();
  for(const e of items){const r=byId.get(e.id);const canonical=r?evidence(r):undefined;if(!r||!canonical||e.textSha256!==sha256(r.text)||e.text!==r.text||e.bookId!==r.bookId||e.subject!==r.subject||e.year!==r.year||e.chapterId!==r.chapterId||e.pdfPage!==r.pdfPage||e.sourceSha256!==r.sourceSha256||e.startOffset!==r.startOffset||e.endOffset!==r.endOffset||e.sourceVersion!==sourceVersion||e.bookTitle!==canonical.bookTitle||e.chapterTitle!==canonical.chapterTitle||e.kind!==canonical.kind||e.quality!==canonical.quality||e.reviewStatus!==canonical.reviewStatus||e.chapterPosition!==canonical.chapterPosition||JSON.stringify(e.warnings)!==JSON.stringify(canonical.warnings))throw Error('RETRIEVAL_EVIDENCE_CHANGED');
   options.validateBook(r.bookId);let bookPages=pages.get(r.bookId);if(!bookPages){try{bookPages=JSON.parse(readFileSync(join(options.corpusRoot,r.bookId+'.pages.json'),'utf8'));}catch{throw Error('RETRIEVAL_PAGE_UNAVAILABLE');}pages.set(r.bookId,bookPages!);}
   const page=bookPages!.pages.find(p=>p.page===r.pdfPage);if(bookPages!.sha256!==r.sourceSha256||!page||page.text.slice(r.startOffset,r.endOffset)!==r.text)throw Error('RETRIEVAL_SOURCE_CHANGED');
  }
 }
 async function resolve(ids:string[]){if(ids.length>24||new Set(ids).size!==ids.length)throw Error('RETRIEVAL_IDS_INVALID');if(!catalogValid())throw Error('RETRIEVAL_CATALOG_CHANGED');if(!corpusValid())throw Error('RETRIEVAL_CORPUS_CHANGED');const result=ids.map(id=>{const r=byId.get(id);if(!r)throw Error('RETRIEVAL_EVIDENCE_NOT_FOUND');return evidence(r);});await verify(result);return result;}
 async function search(input:RetrievalQuery,signal?:AbortSignal,scope?:{bookId:string;fromPage:number;toPage:number}[]):Promise<RetrievalResult>{
  const started=Date.now(),query=retrievalQuerySchema.parse(input);checkAbort(signal);if(!catalogValid())throw Error('RETRIEVAL_CATALOG_CHANGED');if(!corpusValid())throw Error('RETRIEVAL_CORPUS_CHANGED');
  const candidates=records.map((record,index)=>({record,index})).filter(x=>x.record.year===query.year&&query.subjects.includes(x.record.subject as typeof query.subjects[number])&&(!scope||scope.some(s=>s.bookId===x.record.bookId&&x.record.pdfPage>=s.fromPage&&x.record.pdfPage<=s.toPage)));
  const current=status();let mode:RetrievalResult['mode']=query.strategy==='lexical'?'keyword-only':query.strategy==='vector'?'vector-local-bge':'hybrid-local-bge';
  if(!current.vectorReady&&query.strategy!=='lexical')mode='keyword-only';
  const noticeParts=[mode==='hybrid-local-bge'?'本机 BM25 与 BGE 分窗向量融合，未调用外部服务。':mode==='vector-local-bge'?'本机 BGE 分窗向量检索。':'关键词检索；向量未参与。','OCR、公式及表格可能有误，请核对原页。'];
  if(!candidates.length)noticeParts.push(`${query.year} 年所选科目暂无已索引材料，未自动跨年。`);
  if(query.strategy!=='lexical'&&!current.vectorReady)noticeParts.push(`已降级为关键词检索。${current.degradedReason??'本地向量不可用。'}`);
  if(!candidates.length)return {query,evidence:[],mode,sourceVersion,corpusSha256:corpusHash!,notice:noticeParts.join(' '),elapsedMs:Date.now()-started};
  const lex=new Map<number,number>(),vec=new Map<number,number>();
  if(mode!=='vector-local-bge'){
   const words=terms(query.query),docHits:number[][]=[],df=words.map(()=>0);let totalLength=0;
   for(let start=0;start<candidates.length;start+=128){checkAbort(signal);for(const c of candidates.slice(start,start+128)){const text=normalize(c.record.text),length=Math.max(1,text.length);totalLength+=length;const counts=words.map((word,i)=>{let pos=0,count=0;while(count<12){const at=text.indexOf(word,pos);if(at<0)break;count++;pos=at+Math.max(1,word.length);}if(count)df[i]++;return count;});docHits.push([length,...counts]);}await yieldNow();}
   const avg=totalLength/candidates.length||1;for(let i=0;i<candidates.length;i++){const [length,...counts]=docHits[i];const score=bm25Score(length,counts,df,candidates.length,avg);if(score>0)lex.set(candidates[i].index,score);}
  }
  if(mode!=='keyword-only'){
   checkAbort(signal);const model=await getEmbedding(),encodedQuery=await model.embed([query.query],'query',signal),q=encodedQuery.vectors[0],bytes=vectorBytes!,eligible=new Set(candidates.map(c=>c.index));
   if(encodedQuery.truncated)noticeParts.push('查询超过向量长度上限，向量只使用前 256 个 token；关键词按查询词匹配。');
   const allWindows=metadata!.windows;
   for(let start=0;start<allWindows.length;start+=256){checkAbort(signal);for(let j=start;j<Math.min(start+256,allWindows.length);j++){const window=allWindows[j];if(!eligible.has(window.recordIndex))continue;let score=0;for(let d=0;d<modelDimension;d++)score+=q[d]*bytes.readFloatLE((j*modelDimension+d)*4);const previous=vec.get(window.recordIndex);if(previous===undefined||score>previous)vec.set(window.recordIndex,score);}await yieldNow();}
  }
  const lr=ranks(lex),vr=ranks(vec),qWords=terms(query.query);
  // Full-text BM25 receives twice the RRF weight of a single max-over-window
  // embedding score; both rankings still contribute when a record has both.
  const ranked=candidates.map(c=>{const l=lex.get(c.index)??0,v=vec.get(c.index)??null,chapter=options.catalog.books.find(b=>b.id===c.record.bookId)?.chapters.find(ch=>ch.id===c.record.chapterId);let score=mode==='keyword-only'?1/(60+(lr.get(c.index)??1000000)):mode==='vector-local-bge'?1/(60+(vr.get(c.index)??1000000)):hybridScore(lr.get(c.index),vr.get(c.index));
   if(!l&&mode==='keyword-only')score=0;if(chapter&&qWords.some(w=>normalize(chapter.title).includes(w)))score*=1.12;if(!chapter)score*=.65;if(c.record.pageTextQuality==='low-text')score*=.7;if(c.record.kind!=='text')score*=.96;return {...c,score,l,v};}).filter(x=>x.score>0).sort((a,b)=>b.score-a.score);
  const picked:typeof ranked=[];while(ranked.length&&picked.length<query.limit){let best=0,bestAdjusted=-Infinity;for(let i=0;i<ranked.length;i++){const c=ranked[i],similar=picked.some(p=>p.record.bookId===c.record.bookId&&Math.abs(p.record.pdfPage-c.record.pdfPage)<=1),adjusted=c.score*(similar ? .6 : 1);if(adjusted>bestAdjusted){bestAdjusted=adjusted;best=i;}}const item=ranked.splice(best,1)[0];item.score=bestAdjusted;picked.push(item);}
  const found=picked.map(c=>evidence(c.record,c.score,c.l,c.v));await verify(found);checkAbort(signal);
  if(mode!=='keyword-only'&&!status().vectorReady)throw Error('RETRIEVAL_INDEX_CHANGED');
  return {query,evidence:found,mode,sourceVersion,corpusSha256:corpusHash!,notice:noticeParts.join(' '),elapsedMs:Date.now()-started};
 }
 function run<T>(operation:(signal:AbortSignal)=>Promise<T>,signal?:AbortSignal):Promise<T>{
  if(disposed)return Promise.reject(Error('RETRIEVAL_DISPOSED'));
  const combined=signal?AbortSignal.any([signal,lifecycle.signal]):lifecycle.signal;
  const promise=operation(combined);active.add(promise);void promise.then(()=>active.delete(promise),()=>active.delete(promise));return promise;
 }
 return {status,build:(signal?:AbortSignal)=>run(s=>build(s),signal),search:(query:RetrievalQuery,signal?:AbortSignal)=>run(s=>search(query,s),signal),searchScoped:(query:RetrievalQuery,scope:{bookId:string;fromPage:number;toPage:number}[],signal?:AbortSignal)=>run(s=>search(query,s,scope),signal),resolve,verify,async dispose(){disposed=true;lifecycle.abort();await Promise.allSettled([...active]);if(embedding){await embedding.dispose();embedding=undefined;embeddingPromise=undefined;}}};
}
