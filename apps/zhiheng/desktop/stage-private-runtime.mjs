import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import profile from '../../../packages/knowledge-retrieval/bge-m3-profile.json' with {type:'json'};

const stage=resolve(import.meta.dirname,'../.desktop/private-knowledge');
const version='weknora-lite-0.9.0';
const runtime=process.env.DULI_WEKNORA_BUILD_DIR??join(homedir(),'.duli/runtimes',version);
const model=process.env.DULI_BGE_M3_BUILD_DIR??join(homedir(),'.duli/models/bge-m3');
for(const file of Object.keys(profile.files)){
  const source=join(model,file), target=join(stage,'bge-m3',file), hash=createHash('sha256');
  for await(const chunk of createReadStream(source))hash.update(chunk);
  if(hash.digest('hex')!==profile.files[file])throw Error('BGE-M3 checksum mismatch: '+file);
  await mkdir(dirname(target),{recursive:true});
  await cp(source,target);
}
await cp(resolve(import.meta.dirname,'../../../assets/models/bge-small-zh-v1.5/LICENSE-FlagEmbedding'),join(stage,'bge-m3/LICENSE-FlagEmbedding'));
await writeFile(join(stage,'bge-m3/model-source.json'),JSON.stringify(profile,null,2));
const files=['WeKnora-lite.exe','web','config','migrations','jieba','licenses','LICENSE','THIRD_PARTY_NOTICES.md'];
for(const name of await readdir(runtime))if(name.endsWith('.dll'))files.push(name);
for(const file of files)await cp(join(runtime,file),join(stage,version,file),{recursive:true});
console.log('Staged the native Windows workbench and verified local embedding model.');
