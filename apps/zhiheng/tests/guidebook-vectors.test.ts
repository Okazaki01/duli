import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {guidebooksService,guidebookFiles} from '../server/modules/guidebooks';
import {LocalEmbedding,modelDimension,modelSha256,tokenizerSha256} from '../server/modules/retrieval/embedding';

const workspaceRoot=resolve(import.meta.dirname,'../../..');
const tempRoot=resolve(workspaceRoot,'work/tasks/duli-books-20261121/tmp/vectors/tests');
const modelDir=resolve(workspaceRoot,'assets/models/bge-small-zh-v1.5');
const runtimeDir=resolve(workspaceRoot,'apps/zhiheng/.desktop/embedding-runtime');
const hash=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');

test('checks source, index digest, page boundaries and real BGE search',async t=>{
  if(!existsSync(join(modelDir,'onnx','model_quantized.onnx'))||!existsSync(join(runtimeDir,'package.json')))return t.skip('local model runtime unavailable');
  const root=join(tempRoot,randomBytes(8).toString('hex')),sourceRoot=join(root,'source'),indexDir=join(root,'index');
  const id='dongao-upper',source=join(sourceRoot,guidebookFiles[id]);
  mkdirSync(sourceRoot,{recursive:true});mkdirSync(indexDir,{recursive:true});
  const sourceBytes=Buffer.from('synthetic document for index checks');
  writeFileSync(source,sourceBytes);
  const sourceSha256=hash(sourceBytes),directory=id+'-'+sourceSha256.slice(0,16)+'-'+modelSha256.slice(0,8),dir=join(indexDir,directory);
  mkdirSync(dir);
  const pageText='固定资产折旧方法包含年限平均法和工作量法。';
  const pages=JSON.stringify({page:1,text:pageText,quality:'pdf-text'})+'\n';
  const windows=JSON.stringify({page:1,start:0,end:pageText.length})+'\n';
  const model=await LocalEmbedding.create(modelDir,runtimeDir);
  const encoded=await model.embed([pageText],'passage');await model.dispose();
  const vector=Buffer.alloc(modelDimension*4);encoded.vectors[0].forEach((v,i)=>vector.writeFloatLE(v,i*4));
  writeFileSync(join(dir,'pages.jsonl'),pages);writeFileSync(join(dir,'windows.jsonl'),windows);writeFileSync(join(dir,'vectors.f32'),vector);
  writeFileSync(join(dir,'manifest.json'),JSON.stringify({version:1,bookId:id,filename:guidebookFiles[id],sourceSha256,sourceBytes:sourceBytes.length,
    modelSha256,tokenizerSha256,dimensions:modelDimension,pages:1,indexedPages:1,windows:1,pagesSha256:hash(pages),windowsSha256:hash(windows),vectorSha256:hash(vector)}));
  writeFileSync(join(indexDir,id+'.json'),JSON.stringify({directory}));
  const service=guidebooksService({sourceRoot,indexDir,modelDir,runtimeDir});
  try{
    assert.equal(service.status().books.find(b=>b.bookId===id)?.ready,true);
    const [hit]=await service.search({bookId:id,query:'资产如何计提折旧',limit:1});
    assert.equal(hit.page,1);assert.equal(hit.snippet,pageText);assert.equal(hit.sourceSha256,sourceSha256);assert(Number.isFinite(hit.score));
    await assert.rejects(service.search({bookId:id,query:'短'}),/GUIDEBOOK_QUERY_INVALID/);
    const abort=new AbortController();abort.abort();
    await assert.rejects(service.search({bookId:id,query:'固定资产'},abort.signal),/REQUEST_CANCELLED/);
    const changed=Buffer.from(sourceBytes);changed[0]^=1;writeFileSync(source,changed);
    assert.equal(service.status().books.find(b=>b.bookId===id)?.reason,'GUIDEBOOK_SOURCE_CHANGED');
    writeFileSync(source,sourceBytes);
    assert.equal(service.status().books.find(b=>b.bookId===id)?.ready,true);
    const tampered=Buffer.from(readFileSync(join(dir,'vectors.f32')));tampered[0]^=1;
    writeFileSync(join(dir,'vectors.f32'),tampered);
    assert.equal(service.status().books.find(b=>b.bookId===id)?.reason,'GUIDEBOOK_INDEX_CHANGED');
  }finally{await service.dispose();}
  await assert.rejects(service.search({bookId:id,query:'固定资产'}),/GUIDEBOOK_SERVICE_CLOSED/);
});
