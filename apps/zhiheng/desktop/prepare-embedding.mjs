import {createRequire} from 'node:module';
import {dirname,resolve,join} from 'node:path';
import {mkdir,cp,readFile,writeFile} from 'node:fs/promises';
const require=createRequire(import.meta.url),root=resolve(import.meta.dirname,'..');
async function packageRoot(entry,name){let p=dirname(entry);for(let i=0;i<5;i++,p=dirname(p)){try{const data=JSON.parse(await readFile(join(p,'package.json'),'utf8'));if(data.name===name)return p;}catch{}}throw Error('EMBEDDING_RUNTIME_PACKAGE_NOT_FOUND');}
const nodeRoot=await packageRoot(require.resolve('onnxruntime-node'),'onnxruntime-node'),nodeRequire=createRequire(join(nodeRoot,'package.json')),commonRoot=await packageRoot(nodeRequire.resolve('onnxruntime-common'),'onnxruntime-common');
const target=resolve(root,'.desktop/embedding-runtime');await mkdir(target,{recursive:true});await writeFile(join(target,'package.json'),JSON.stringify({name:'duli-local-embedding-runtime',private:true,type:'commonjs'}));
for(const [name,source]of [['onnxruntime-node',nodeRoot],['onnxruntime-common',commonRoot]]){const dest=join(target,'node_modules',name);await mkdir(dest,{recursive:true});await cp(join(source,'package.json'),join(dest,'package.json'));await cp(join(source,'dist'),join(dest,'dist'),{recursive:true});}
await cp(join(nodeRoot,'bin/napi-v6/win32/x64'),join(target,'node_modules/onnxruntime-node/bin/napi-v6/win32/x64'),{recursive:true});
console.log('Prepared Windows x64 NAPI runtime for offline CPU embeddings.');
