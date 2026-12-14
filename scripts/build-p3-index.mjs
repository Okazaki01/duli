// Run with: node --import tsx scripts/build-p3-index.mjs [corpusRoot] [modelDir] [indexDir] [textbookRoot]
import { createHash } from 'node:crypto';
import { readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { createRetrieval } from '../apps/zhiheng/server/modules/retrieval/index.ts';

const corpusRoot=resolve(process.argv[2]??'data/private/cpa-2026');
const modelDir=resolve(process.argv[3]??'assets/models/bge-small-zh-v1.5');
const indexDir=resolve(process.argv[4]??'data/private/cpa-2026/p3-index');
const textbookRoot=resolve(process.argv[5]??'官方资产库/2026-注册会计师官方教材');
const catalog=JSON.parse(readFileSync('apps/zhiheng/server/modules/cpa-learning/textbook-catalog.json','utf8'));
const checked=new Map();
function validateBook(id){
 const book=catalog.books.find(b=>b.id===id);if(!book)throw Error('TEXTBOOK_NOT_FOUND');const file=resolve(textbookRoot,book.filename),rel=relative(textbookRoot,file);
 if(!rel||rel.startsWith('..')||isAbsolute(rel))throw Error('TEXTBOOK_SOURCE_UNAVAILABLE');
 const s=statSync(file),stamp=`${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
 if(checked.get(id)!==stamp){if(createHash('sha256').update(readFileSync(file)).digest('hex')!==book.sha256)throw Error('TEXTBOOK_SOURCE_CHANGED');checked.set(id,stamp);}
}
const service=createRetrieval({corpusRoot,modelDir,indexDir,catalog,validateBook});
const controller=new AbortController();process.once('SIGINT',()=>controller.abort());
const interval=setInterval(()=>{const s=service.status();console.log(`progress ${s.progress.completed}/${s.progress.total}`);},10000);
try{
 console.log('starting',service.status());const t=Date.now(),status=await service.build(controller.signal);
 const meta=JSON.parse(readFileSync(join(indexDir,'bge-v1.json'),'utf8'));
 const report={status,elapsedMs:Date.now()-t,model:meta.modelSha256,tokenizer:meta.tokenizerSha256,dimension:meta.dimensions,records:meta.count,windows:meta.windowCount,totalTokens:meta.totalTokens,coveredTokens:meta.coveredTokens,reusedFirstWindows:meta.reusedFirstWindows,truncated:meta.truncated,maxTokens:meta.maxTokens,windowOverlap:meta.windowOverlap,windowAlgorithm:meta.windowAlgorithm,pooling:meta.pooling,sourceVersion:meta.sourceVersion,catalogSha256:meta.catalogSha256,corpusSha256:meta.corpusSha256,vectorSha256:meta.vectorSha256,buildMs:meta.buildMs,device:'CPU',batchSize:8,intraOpThreads:2,modelsFineTuned:false};
 const output=resolve('work/tasks/duli-p3-20261106/evidence/retrieval/build.json');mkdirSync(resolve(output,'..'),{recursive:true});writeFileSync(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
}finally{clearInterval(interval);await service.dispose();}
