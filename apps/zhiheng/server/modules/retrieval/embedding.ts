import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

export const modelName='Xenova/bge-small-zh-v1.5';
export const modelSha256='15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc';
export const tokenizerSha256='48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26';
export const modelDimension=512;
export const queryPrefix='为这个句子生成表示以用于检索相关文章：';
export const maxTokens=256;
export const windowOverlap=38;
export const sha256=(data:string|Uint8Array)=>createHash('sha256').update(data).digest('hex');
const isHan=(n:number)=>(n>=0x4e00&&n<=0x9fff)||(n>=0x3400&&n<=0x4dbf)||(n>=0x20000&&n<=0x2a6df)||(n>=0x2a700&&n<=0x2b73f)||(n>=0x2b740&&n<=0x2b81f)||(n>=0x2b820&&n<=0x2ceaf)||(n>=0xf900&&n<=0xfaff)||(n>=0x2f800&&n<=0x2fa1f);
const punctuation=(s:string)=>{const n=s.codePointAt(0)!;return (n>=33&&n<=47)||(n>=58&&n<=64)||(n>=91&&n<=96)||(n>=123&&n<=126)||/\p{P}/u.test(s);};

export class BertTokenizer {
 private vocab:Map<string,number>;
 constructor(tokenizerJson:Uint8Array){
  if(sha256(tokenizerJson)!==tokenizerSha256)throw Error('EMBEDDING_TOKENIZER_INTEGRITY');
  const t=JSON.parse(Buffer.from(tokenizerJson).toString('utf8'));
  if(t.normalizer?.type!=='BertNormalizer'||t.normalizer.lowercase!==false||t.normalizer.handle_chinese_chars!==true||t.model?.type!=='WordPiece')throw Error('EMBEDDING_TOKENIZER_UNSUPPORTED');
  this.vocab=new Map(Object.entries(t.model.vocab).map(([key,value])=>[key,Number(value)]));
  if(this.vocab.get('[PAD]')!==0||this.vocab.get('[UNK]')!==100||this.vocab.get('[CLS]')!==101||this.vocab.get('[SEP]')!==102)throw Error('EMBEDDING_TOKENIZER_UNSUPPORTED');
 }
 private tokenize(text:string):{id:number;start:number;end:number}[]{
  type Character={char:string;start:number;end:number};const words:Character[][]=[];let current:Character[]=[];let offset=0;
  const flush=()=>{if(current.length){words.push(current);current=[];}};
  for(const c of text){const start=offset;offset+=c.length;const cp=c.codePointAt(0)!;if(cp===0||cp===0xfffd||(/\p{C}/u.test(c)&&!/[\t\n\r]/.test(c)))continue;
   if(/\s/u.test(c)){flush();continue;}const v={char:c,start,end:offset};if(isHan(cp)||punctuation(c)){flush();words.push([v]);}else current.push(v);
  }flush();
  const pieces:{id:number;start:number;end:number}[]=[];
  for(const chars of words){if(chars.length>100){pieces.push({id:100,start:chars[0].start,end:chars.at(-1)!.end});continue;}
   let start=0;const result:typeof pieces=[];let bad=false;
   while(start<chars.length){let end=chars.length,id:number|undefined;while(end>start){const piece=(start?'##':'')+chars.slice(start,end).map(v=>v.char).join('');id=this.vocab.get(piece);if(id!==undefined)break;end--;}
    if(id===undefined){bad=true;break;}result.push({id,start:chars[start].start,end:chars[end-1].end});start=end;
   }
   if(bad)pieces.push({id:100,start:chars[0].start,end:chars.at(-1)!.end});else pieces.push(...result);
  }
  return pieces;
 }
 encode(text:string,limit=maxTokens):{ids:number[];truncated:boolean}{
  if(!Number.isInteger(limit)||limit<3||limit>512)throw Error('EMBEDDING_LENGTH_INVALID');const pieces=this.tokenize(text);
  return {ids:[101,...pieces.slice(0,limit-2).map(p=>p.id),102],truncated:pieces.length>limit-2};
 }
 windows(text:string):{windows:{ids:number[];startOffset:number;endOffset:number;tokenStart:number;tokenEnd:number}[];tokenCount:number}{
  const pieces=this.tokenize(text),width=maxTokens-2,step=width-windowOverlap,windows:{ids:number[];startOffset:number;endOffset:number;tokenStart:number;tokenEnd:number}[]=[];
  if(!pieces.length)return {windows:[{ids:[101,102],startOffset:0,endOffset:text.length,tokenStart:0,tokenEnd:0}],tokenCount:0};
  for(let start=0;start<pieces.length;start+=step){const end=Math.min(pieces.length,start+width),slice=pieces.slice(start,end);windows.push({ids:[101,...slice.map(p=>p.id),102],startOffset:slice[0].start,endOffset:slice[slice.length-1].end,tokenStart:start,tokenEnd:end});if(end===pieces.length)break;}
  return {windows,tokenCount:pieces.length};
 }
}

type Ort=typeof import('onnxruntime-node');
export class LocalEmbedding {
 private constructor(private readonly ort:Ort,private readonly session:import('onnxruntime-node').InferenceSession,readonly tokenizer:BertTokenizer){}
 static async create(modelDir:string,runtimeDir?:string){
  const model=readFileSync(join(modelDir,'onnx','model_quantized.onnx'));
  if(sha256(model)!==modelSha256)throw Error('EMBEDDING_MODEL_INTEGRITY');
  const tokenizer=new BertTokenizer(readFileSync(join(modelDir,'tokenizer.json')));
  const require=createRequire(resolve(runtimeDir??process.cwd(),'package.json'));
  const ort=require('onnxruntime-node') as Ort;
  const session=await ort.InferenceSession.create(model,{executionProviders:['cpu'],intraOpNumThreads:2,interOpNumThreads:1,graphOptimizationLevel:'all'});
  return new LocalEmbedding(ort,session,tokenizer);
 }
 async embed(texts:string[],kind:'query'|'passage',signal?:AbortSignal){
  if(signal?.aborted)throw Error('REQUEST_CANCELLED');if(!texts.length)return {vectors:[] as Float32Array[],truncated:0};
  if(texts.length>8)throw Error('EMBEDDING_BATCH_TOO_LARGE');
  const encoded=texts.map(text=>this.tokenizer.encode((kind==='query'?queryPrefix:'')+text));
  const vectors=await this.embedEncoded(encoded.map(e=>e.ids),signal);
  return {vectors,truncated:encoded.filter(e=>e.truncated).length};
 }
 async embedEncoded(encoded:number[][],signal?:AbortSignal):Promise<Float32Array[]>{
  if(signal?.aborted)throw Error('REQUEST_CANCELLED');if(!encoded.length)return [];if(encoded.length>8||encoded.some(e=>e.length>maxTokens||e.length<2))throw Error('EMBEDDING_BATCH_TOO_LARGE');
  const width=Math.max(...encoded.map(e=>e.length)),batch=encoded.length;
  const ids=new BigInt64Array(batch*width),mask=new BigInt64Array(batch*width),types=new BigInt64Array(batch*width);
  encoded.forEach((e,i)=>e.forEach((id,j)=>{ids[i*width+j]=BigInt(id);mask[i*width+j]=1n;}));
  const feeds:Record<string,import('onnxruntime-node').Tensor>={input_ids:new this.ort.Tensor('int64',ids,[batch,width]),attention_mask:new this.ort.Tensor('int64',mask,[batch,width])};
  if(this.session.inputNames.includes('token_type_ids'))feeds.token_type_ids=new this.ort.Tensor('int64',types,[batch,width]);
  const result=await this.session.run(feeds);if(signal?.aborted)throw Error('REQUEST_CANCELLED');
  const output=result.last_hidden_state??result[Object.keys(result)[0]];
  if(!output||output.dims.length!==3||Number(output.dims[0])!==batch||Number(output.dims[2])!==modelDimension)throw Error('EMBEDDING_OUTPUT_INVALID');
  const data=output.data as Float32Array,vectors:Float32Array[]=[];
  for(let i=0;i<batch;i++){const v=new Float32Array(modelDimension);let norm=0;for(let d=0;d<modelDimension;d++){const value=data[i*width*modelDimension+d];if(!Number.isFinite(value))throw Error('EMBEDDING_OUTPUT_INVALID');v[d]=value;norm+=value*value;}norm=Math.sqrt(norm);if(norm<1e-12)throw Error('EMBEDDING_OUTPUT_INVALID');for(let d=0;d<modelDimension;d++)v[d]/=norm;vectors.push(v);}
  return vectors;
 }
 async dispose(){await this.session.release();}
}
