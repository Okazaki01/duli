import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run=promisify(execFile);
const commit='75c43b069aac4d136ba6bc1122f995fedcfd2781';
const originalCommit='7999e1d3359715c523056ef9478215996d62a620';
const licenseCommit='c086741f5e117b7b8ce1745ea00b6c262f281a01';
const files=[
 {path:'onnx/model_quantized.onnx',sha256:'15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc'},
 {path:'config.json',git:'d590a6643f5dcdd0cfb0477e3c291488c16fc2d7'},
 {path:'tokenizer.json',git:'cdb3043fc938fc918c06e66cf704c2ba58f88747'},
 {path:'tokenizer_config.json',git:'3a59388f0fd1bd22dec2ce7902c1be8e1fb84107'},
 {path:'special_tokens_map.json',git:'a8b3208c2884c4efb86e49300fdd3dc877220cdf'},
 {path:'vocab.txt',git:'ca4f9781030019ab9b253c6dcb8c7878b6dc87a5'},
 {path:'BAAI-model-card.md',url:`https://huggingface.co/BAAI/bge-small-zh-v1.5/resolve/${originalCommit}/README.md`,git:'20e39cd51a31d3afb1d003a9a4239f527530b1c0'},
 {path:'LICENSE-FlagEmbedding',url:`https://raw.githubusercontent.com/FlagOpen/FlagEmbedding/${licenseCommit}/LICENSE`,sha256:'587a673933425dbc36ec61268d3b954051b2d3ef3c9b322ede357976055ffdd5'},
];
const root=resolve(process.argv[2]??'assets/models/bge-small-zh-v1.5');
const sha256=data=>createHash('sha256').update(data).digest('hex');
const gitHash=data=>createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
async function valid(path,item){try{const b=await readFile(path);return (!item.sha256||sha256(b)===item.sha256)&&(!item.git||gitHash(b)===item.git);}catch{return false;}}
const manifest=[];
for(const item of files){
 const target=join(root,item.path);await mkdir(dirname(target),{recursive:true});
 if(!await valid(target,item)){
  const url=item.url??`https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/${commit}/${item.path}`;
  const temp=target+'.download';
  try{await run(process.platform==='win32'?'curl.exe':'curl',['--fail','--silent','--show-error','--location','--retry','2','--connect-timeout','20','--max-time','300','--output',temp,url],{maxBuffer:65536});
   if(!await valid(temp,item))throw Error(`INTEGRITY_MISMATCH: ${item.path}`);await rename(temp,target);
  }finally{await rm(temp,{force:true});}
 }
 const data=await readFile(target);manifest.push({path:item.path,size:data.length,sha256:sha256(data),gitBlobSha1:item.git??null,source:item.url??`https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/${commit}/${item.path}`});
 console.log(`${item.path}: ${data.length} bytes SHA256 ${sha256(data)}`);
}
await writeFile(join(root,'manifest.json'),JSON.stringify({model:'Xenova/bge-small-zh-v1.5',modelCommit:commit,upstream:'BAAI/bge-small-zh-v1.5',upstreamCommit:originalCommit,license:'MIT (as declared by the upstream model card)',licenseNote:'Upstream model repository has no standalone LICENSE file; LICENSE-FlagEmbedding is the MIT license from the fixed FlagOpen/FlagEmbedding code repository.',files:manifest},null,2)+'\n');
