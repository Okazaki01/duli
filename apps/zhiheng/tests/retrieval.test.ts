import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KnowledgeRecord } from '../shared/ai-contracts';
import type { TextbookCatalog } from '../shared/learning-core';
import { BertTokenizer, LocalEmbedding, sha256 } from '../server/modules/retrieval/embedding';
import { createRetrieval } from '../server/modules/retrieval/index';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
const model=join(root,'assets/models/bge-small-zh-v1.5');
const scratch=join(root,'work/tasks/duli-p4-readtools-20261107/tmp/retrieval');mkdirSync(scratch,{recursive:true});
const hashA='a'.repeat(64),hashB='b'.repeat(64);
function fixture(){
 const dir=mkdtempSync(join(scratch,'test-')),corpus=join(dir,'corpus'),index=join(dir,'index');mkdirSync(corpus);
 const texts=[{book:'accounting',sha:hashA,chapter:'accounting-ch-01',text:'资产等于负债加所有者权益，企业购入存货需要核实计量和会计科目。'},
 {book:'accounting',sha:hashA,chapter:'accounting-ch-02',text:'公司业务部门记录基础资料。'.repeat(60)+'存货盘点应核对仓库数量，发生减值应计算可收回金额。'},
 {book:'tax',sha:hashB,chapter:'tax-ch-01',text:'增值税计算要区分销项税额、进项税额并核对适用的法规年度。'}];
 const book=(id:string,hash:string,chapters:string[])=>({id,subject:id,title:id,filename:id+'.pdf',sha256:hash,pages:2,isbn:'test',edition:'test',publisher:'test',sourceStatus:'test',textQuality:'ocr-unverified',chapters:chapters.map((c,i)=>({id:c,number:i+1,title:i?'存货盘点':'基础概念',printedStart:i+1,startPage:i+1,endPage:i+1,goals:[],prerequisites:[],keyTerms:[],difficulty:'foundation',estimatedMinutes:10,verification:'toc-and-page-checked'}))});
 const catalog={version:'test-catalog',year:2026,books:[book('accounting',hashA,['accounting-ch-01','accounting-ch-02']),book('tax',hashB,['tax-ch-01'])]} as TextbookCatalog;
 const records:KnowledgeRecord[]=texts.map((v,i)=>{const page=i===1?2:1;return {id:sha256(`${v.sha}:${page}:0:${v.text.length}`),bookId:v.book,subject:v.book,year:2026,stage:'professional',chapterId:v.chapter,pdfPage:page,printedPage:null,printedPageStatus:'unknown',sectionTitle:null,startOffset:0,endOffset:v.text.length,text:v.text,sourceSha256:v.sha,quality:'ocr-unreviewed',pageTextQuality:'ocr',reviewStatus:'extracted-unreviewed',rightsScope:'local-private-only',kind:'text'};});
 const jsonl=records.map(r=>JSON.stringify(r)+'\n').join('');writeFileSync(join(corpus,'knowledge-records.jsonl'),jsonl);
 writeFileSync(join(corpus,'manifest.json'),JSON.stringify({version:catalog.version,knowledgeRecords:{sha256:sha256(jsonl),count:records.length}}));
 writeFileSync(join(corpus,'accounting.pages.json'),JSON.stringify({sha256:hashA,pages:[{page:1,text:texts[0].text},{page:2,text:texts[1].text}]}));
 writeFileSync(join(corpus,'tax.pages.json'),JSON.stringify({sha256:hashB,pages:[{page:1,text:texts[2].text}]}));
 let valid=true;const validateBook=()=>{if(!valid)throw Error('TEXTBOOK_SOURCE_CHANGED');};
 return {dir,corpus,index,catalog,records,validateBook,invalidate:()=>{valid=false;}};
}
const query={query:'库存盘点和减值',year:2026,subjects:['accounting'] as ('accounting')[],limit:3,strategy:'hybrid' as const};

test('P4 authorization filters candidates before top-k, and an empty scope never means unrestricted search',async()=>{
 const f=fixture();for(const r of f.records.filter(r=>r.bookId==='accounting')){r.text='会计基础知识';r.startOffset=0;r.endOffset=r.text.length;r.id=sha256(`${r.sourceSha256}:${r.pdfPage}:0:${r.text.length}`);}
 const jsonl=f.records.map(r=>JSON.stringify(r)+'\n').join('');writeFileSync(join(f.corpus,'knowledge-records.jsonl'),jsonl);writeFileSync(join(f.corpus,'manifest.json'),JSON.stringify({version:f.catalog.version,knowledgeRecords:{sha256:sha256(jsonl),count:f.records.length}}));
 writeFileSync(join(f.corpus,'accounting.pages.json'),JSON.stringify({sha256:hashA,pages:f.records.filter(r=>r.bookId==='accounting').map(r=>({page:r.pdfPage,text:r.text}))}));
 const service=createRetrieval({corpusRoot:f.corpus,modelDir:model,indexDir:f.index,runtimeDir:root,catalog:f.catalog,validateBook:f.validateBook});
 try{const q={...query,query:'会计基础',strategy:'lexical' as const,limit:1};assert.equal((await service.search(q)).evidence[0].pdfPage,1);const scoped=await service.searchScoped(q,[{bookId:'accounting',fromPage:2,toPage:2}]);assert.equal(scoped.evidence.length,1);assert.equal(scoped.evidence[0].pdfPage,2);assert.equal((await service.searchScoped(q,[])).evidence.length,0);}finally{await service.dispose();rmSync(f.dir,{recursive:true,force:true});}
});

test('BGE tokenizer, local semantic vectors, filters, integrity, downgrade and abort', {timeout:90000},async()=>{
 const tokens=new BertTokenizer(readFileSync(join(model,'tokenizer.json')));
 assert.deepEqual(tokens.encode('中国注册会计师考试').ids,[101,704,1744,3800,1085,833,6369,2360,5440,6407,102]);
 const long=tokens.windows('投资预算与财务管理。'.repeat(110)+'存货盘点核对差异。');assert.ok(long.windows.length>1);assert.equal(long.windows[0].tokenStart,0);assert.equal(long.windows.at(-1)!.tokenEnd,long.tokenCount);assert.ok(long.windows.every((w,i)=>i===0||w.tokenStart<=long.windows[i-1].tokenEnd));
 const embedder=await LocalEmbedding.create(model,root);
 try {const input=['会计资产负债与权益','企业资产和负债的会计处理','我想买一辆新汽车'];const first=await embedder.embed(input,'query');
  const repeated=await embedder.embed(input,'query'),single=await embedder.embed([input[0]],'query');assert.equal(first.vectors[0].length,512);
  const dot=(a:Float32Array,b:Float32Array)=>a.reduce((n,v,i)=>n+v*b[i],0);
  assert.ok(Math.abs(dot(first.vectors[0],first.vectors[0])-1)<1e-5);assert.ok(dot(first.vectors[0],first.vectors[1])>dot(first.vectors[0],first.vectors[2]));
  assert.ok(dot(first.vectors[0],repeated.vectors[0])>0.99999);
  // Quantized ONNX may shift slightly when dynamic quantization sees a different batch.
  assert.ok(dot(first.vectors[0],single.vectors[0])>0.99);
 }finally{await embedder.dispose();}
 const f=fixture();let service=createRetrieval({corpusRoot:f.corpus,modelDir:model,indexDir:f.index,runtimeDir:root,catalog:f.catalog,validateBook:f.validateBook});
 try{
  assert.equal(service.status().vectorReady,false);const fallback=await service.search(query);assert.equal(fallback.mode,'keyword-only');assert.match(fallback.notice,/降级/);
  const cancelBuild=new AbortController(),aborted=service.build(cancelBuild.signal);cancelBuild.abort();await assert.rejects(()=>aborted,/REQUEST_CANCELLED/);assert.equal(service.status().building,false);
  const built=await service.build();assert.equal(built.vectorReady,true);assert.equal(built.building,false);
  const meta=JSON.parse(readFileSync(join(f.index,'bge-v1.json'),'utf8'));assert.ok(meta.windowCount>meta.count);assert.equal(meta.coveredTokens,meta.totalTokens);assert.equal(meta.truncated,0);
  const result=await service.search(query);assert.equal(result.mode,'hybrid-local-bge');assert.ok(result.evidence.length>0);assert.ok(result.evidence.every(e=>e.subject==='accounting'));
  assert.equal((await service.search({...query,year:2027})).evidence.length,0);assert.match((await service.search({...query,year:2027})).notice,/未自动跨年/);
  const byId=await service.resolve([result.evidence[0].id]);assert.equal(byId[0].text,result.evidence[0].text);await service.verify(result.evidence);
  await assert.rejects(()=>service.verify([{...result.evidence[0],chapterTitle:'伪造'}]),/RETRIEVAL_EVIDENCE_CHANGED/);
  const previousTitle=f.catalog.books[0].title;f.catalog.books[0].title='未改变版本的目录漂移';assert.equal(service.status().available,false);await assert.rejects(()=>service.search(query),/RETRIEVAL_CATALOG_CHANGED/);f.catalog.books[0].title=previousTitle;
  const cancelled=new AbortController();cancelled.abort();await assert.rejects(()=>service.search(query,cancelled.signal),/REQUEST_CANCELLED/);
  const missingModel=createRetrieval({corpusRoot:f.corpus,modelDir:join(f.dir,'missing-model'),indexDir:f.index,runtimeDir:root,catalog:f.catalog,validateBook:f.validateBook});
  try{assert.equal(missingModel.status().vectorReady,false);const degraded=await missingModel.search(query);assert.equal(degraded.mode,'keyword-only');assert.match(degraded.notice,/降级/);}finally{await missingModel.dispose();}
  f.invalidate();await assert.rejects(()=>service.verify(result.evidence),/TEXTBOOK_SOURCE_CHANGED/);
 }finally{await service.dispose();rmSync(f.dir,{recursive:true,force:true});}
});

test('corrupt vector degrades and corrupt corpus or source page cannot be cited',{timeout:90000},async()=>{
 const f=fixture();const opts={corpusRoot:f.corpus,modelDir:model,indexDir:f.index,runtimeDir:root,catalog:f.catalog,validateBook:f.validateBook};
 const service=createRetrieval(opts);
 try{
  await service.build();const result=await service.search(query);const v=join(f.index,'bge-v1.f32');const bytes=readFileSync(v);bytes[0]^=1;writeFileSync(v,bytes);
  assert.equal(service.status().vectorReady,false);assert.equal((await service.search(query)).mode,'keyword-only');
  const pagePath=join(f.corpus,'accounting.pages.json'),pages=JSON.parse(readFileSync(pagePath,'utf8'));pages.pages[0].text='被修改';pages.pages[1].text='被修改';writeFileSync(pagePath,JSON.stringify(pages));
  await assert.rejects(()=>service.verify(result.evidence),/RETRIEVAL_SOURCE_CHANGED/);
  writeFileSync(join(f.corpus,'knowledge-records.jsonl'),'tampered');await assert.rejects(()=>service.search(query),/RETRIEVAL_CORPUS_CHANGED/);
 }finally{await service.dispose();rmSync(f.dir,{recursive:true,force:true});}
});
