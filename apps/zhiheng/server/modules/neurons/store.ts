import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { buildNeuronGraph } from './graph';
import { parseMemoryExport, subjectOf } from './import';
import { seal } from '../model-gateway/security';
import type { MemoryRecord, NeuronGraph } from '../../../shared/neurons';
import type { createStore } from '../../storage';

type Source = {key:string; file:string; sha256:string; ids:string[]};
type Snapshot = NeuronGraph & {sources:Source[]};
const digest=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
type PathEnvironment = { platform:string; appData?:string; home:string };
export function neuronDirectory(dataPath:string, environment:PathEnvironment = {
  platform:process.platform,appData:process.env.APPDATA,home:homedir()
}) {
  if(dataPath===':memory:')return null;
  const standard=environment.platform==='win32' && environment.appData &&
    resolve(dataPath).toLowerCase()===resolve(environment.appData,'ZhihengCPA','data','study.db').toLowerCase();
  return standard ? join(environment.home,'.duli','memory') : join(dirname(resolve(dataPath)),'neurons');
}
export function migrateNeuronFiles(sourceDir:string,destinationDir:string) {
  for(const name of ['memory.json','sessions.graph.json']){
    const source=join(sourceDir,name),destination=join(destinationDir,name);
    if(!existsSync(source)||existsSync(destination))continue;
    const bytes=readFileSync(source);
    // Only complete JSON files may be published as authoritative.
    JSON.parse(bytes.toString('utf8'));
    mkdirSync(destinationDir,{recursive:true});
    const temporary=join(destinationDir,'.migration-'+randomUUID()+'.tmp');
    try{
      writeFileSync(temporary,bytes,{flag:'wx',mode:0o600,flush:true});
      if(digest(readFileSync(source))!==digest(bytes))throw Error('NEURON_MIGRATION_CHANGED');
      try{linkSync(temporary,destination);}
      catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
    }finally{rmSync(temporary,{force:true});}
  }
}
function writeJson(file:string,data:unknown) {
  mkdirSync(dirname(file),{recursive:true});
  const tmp=file+'.'+randomUUID()+'.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(data),{flag:'wx',mode:0o600,flush:true});
    renameSync(tmp,file);
  } finally {rmSync(tmp,{force:true});}
}
export function neuronStore(dataPath:string, store: ReturnType<typeof createStore>, key:Buffer,
  loadChats:()=>Promise<MemoryRecord[]>, loadLearning?:()=>MemoryRecord[]) {
  const dir = neuronDirectory(dataPath) ?? '';
  const file = join(dir,'memory.json');
  const liveFile=join(dir,'sessions.graph.json');
  const ephemeral=dataPath===':memory:';
  const migrations=store.scope<{done:true}>('neurons.directory-migration');
  const blank:Snapshot={...buildNeuronGraph([]),sources:[]};
  let temporary=blank;
  function read():Snapshot {
    if(ephemeral)return temporary;
    if(!existsSync(file))return blank;
    const value=JSON.parse(readFileSync(file,'utf8'));
    if(value.version!==1 || !Array.isArray(value.sources)||!Array.isArray(value.nodes)||!Array.isArray(value.edges))throw Error('NEURON_STORAGE');
    return value;
  }
  async function state(input?:{key:string;file:string;text:string}) {
    const chats=await loadChats();
    for(const chat of chats){
      const terms=['财务成本管理','经济法','税法','会计','审计','公司战略与风险管理','财管','战略'].filter(term=>chat.body.includes(term));
      const explicit=Array.from(chat.body.matchAll(/(?:^|\s)#([\p{L}\p{N}_-]{2,48})/gu),match=>match[1]);
      chat.keywords=[...new Set([...terms,...explicit])];
      chat.subject=subjectOf('',terms);
    }
    // Serialize file read-modify-replace across app instances through the profile database.
    return store.transaction(()=>{
      const oldDir=join(dirname(resolve(dataPath)),'neurons');
      if(!ephemeral && resolve(dir)!==resolve(oldDir) && !migrations.get(dir)){
        migrateNeuronFiles(oldDir,dir);
        migrations.put(dir,{done:true});
      }
      let saved=read();
      if(input){
        const hash=digest(input.text);
        const previous=saved.sources.find(s=>s.key===input.key);
        if(previous?.sha256!==hash){
          const records=parseMemoryExport(input.text,input.file,input.key);
          const oldIds=new Set(previous?.ids);
          const remain=saved.nodes.filter(n=>n.kind==='memory'&&!oldIds.has(n.id));
          const sources=[...saved.sources.filter(s=>s.key!==input.key),{key:input.key,file:input.file,sha256:hash,ids:records.map(r=>r.id)}];
          if(sources.reduce((sum,s)=>sum+s.ids.length,0)>10000)throw Error('NEURON_SIZE');
          saved={...buildNeuronGraph([...remain,...records]),sources};
        }
      }
      const learning=loadLearning?.()??[];
      const learnedIds=new Set(learning.map(record=>record.id));
      const learnedConversations=new Set(learning.map(record=>record.conversationId).filter(Boolean));
      const legacy=chats.filter(chat=>!learnedIds.has(chat.id)&&(!chat.conversationId||!learnedConversations.has(chat.conversationId)));
      const dynamic=[...legacy,...learning];
      const graph=dynamic.length?buildNeuronGraph([...saved.nodes.filter(n=>n.kind==='memory'),...dynamic]):saved;
      if(input){
        if(ephemeral){temporary=saved;store.scope<Snapshot>('neurons.import.cache').put('snapshot',saved);}
        else writeJson(file,saved);
      }
      if(dynamic.length && !ephemeral){
        const serialized=JSON.stringify(graph),revision=digest(serialized);
        const existing=existsSync(liveFile)?JSON.parse(readFileSync(liveFile,'utf8')):null;
        if(existing?.revision!==revision)writeJson(liveFile,{version:1,revision,sealed:seal(serialized,key,'neurons-v1')});
      }else if(!ephemeral && existsSync(liveFile))rmSync(liveFile);
      return {version:graph.version,nodes:graph.nodes,edges:graph.edges,stats:graph.stats,
        sources:saved.sources.map(({ids,...s})=>({...s,count:ids.length})),storage:dynamic.length?liveFile:file};
    });
  }
  return {
    state:()=>state(),
    importFile:(name:string,text:string)=>{const file=basename(name);return state({file,key:'file:'+file,text});},
    readCodex:()=>{
      const file=join(homedir(),'.codex','memories','MEMORY.md');
      if(!existsSync(file))throw Error('NEURON_NO_CODEX');
      return state({file,key:'codex:MEMORY.md',text:readFileSync(file,'utf8')});
    }
  };
}
