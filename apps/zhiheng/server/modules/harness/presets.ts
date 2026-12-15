import {createHash,randomUUID} from 'node:crypto';
import {existsSync,linkSync,lstatSync,mkdirSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {builtInPresets,previousBuiltInEditions,presetFields,presetFile,presetIdSchema,type AgentPreset,type PresetLibrary,type PresetSnapshot} from '../../../shared/agent-presets';

export function presetSnapshot(preset:AgentPreset):PresetSnapshot{
  const value=presetFile.parse(preset);
  return {...value,digest:createHash('sha256').update(JSON.stringify(value)).digest('hex')};
}
function readJson(file:string){
  const stat=lstatSync(file);
  if(!stat.isFile()||stat.size>256*1024)throw Error('PRESET_FILE_INVALID');
  return JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
}
function saveJson(file:string,value:unknown,create=false){
  const temp=file+'.'+randomUUID()+'.tmp';
  writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
  try{
    if(create){try{linkSync(temp,file);}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}}
    else renameSync(temp,file);
  }finally{if(existsSync(temp))unlinkSync(temp);}
}
/** The file library is read afresh when preparing a new session. Tests may use an isolated memory library. */
export function agentPresetLibrary(directory:string|null){
  const memory=new Map<string,AgentPreset>(builtInPresets.map(p=>[p.id,structuredClone(p)]));
  let defaultId=builtInPresets[0].id;
  if(directory){
    mkdirSync(directory,{recursive:true});
    for(const p of builtInPresets){
      const path=join(directory,p.id+'.json');
      if(!existsSync(path)){saveJson(path,p,true);continue;}
      const previousMatches=previousBuiltInEditions.flatMap(edition=>edition.filter(item=>item.id===p.id));
      let current:PresetSnapshot;
      try{current=presetSnapshot(readJson(path));}catch{continue;}
      if(previousMatches.some(previous=>current.digest===presetSnapshot(previous).digest))saveJson(path,p);
    }
    const path=join(directory,'settings.json');if(!existsSync(path))saveJson(path,{defaultId},true);
  }
  function get(id:string){
    presetIdSchema.parse(id);
    if(id==='settings')throw Error('PRESET_NOT_FOUND');
    if(!directory){const p=memory.get(id);if(!p)throw Error('PRESET_NOT_FOUND');return presetSnapshot(p);}
    const path=join(directory,id+'.json');if(!existsSync(path))throw Error('PRESET_NOT_FOUND');
    try{const p=presetSnapshot(readJson(path));if(p.id!==id)throw Error();return p;}catch{throw Error('PRESET_FILE_INVALID');}
  }
  function configuredDefault(){
    if(!directory)return defaultId;
    try{return z.strictObject({defaultId:presetIdSchema}).parse(readJson(join(directory,'settings.json'))).defaultId;}
    catch{throw Error('PRESET_DEFAULT_INVALID');}
  }
  function list():PresetLibrary{
    const invalidFiles:string[]=[], presets:PresetSnapshot[]=[];
    const ids=directory?readdirSync(directory).filter(n=>n.endsWith('.json')&&n!=='settings.json').map(n=>n.slice(0,-5)):[...memory.keys()];
    for(const id of ids){try{presets.push(get(id));}catch{invalidFiles.push(id+'.json');}}
    const order=(id:string)=>{const n=builtInPresets.findIndex(p=>p.id===id);return n<0?builtInPresets.length:n;};
    presets.sort((a,b)=>order(a.id)-order(b.id)||a.name.localeCompare(b.name,'zh'));
    let selected='';try{selected=configuredDefault();}catch{invalidFiles.push('settings.json');}
    return {presets,defaultId:selected,directory:directory??'',invalidFiles};
  }
  return {get,list,default:()=>get(configuredDefault()),
    setDefault(id:string){get(id);if(directory)saveJson(join(directory,'settings.json'),{defaultId:id});else defaultId=id;return list();},
    save(raw:unknown,id?:string){
      const {expectedDigest,...fields}=presetFields.extend({expectedDigest:z.string().optional()}).parse(raw);
      if(id && builtInPresets.some(p=>p.id===id))throw Error('PRESET_BUILTIN');
      const previous=id?get(id):undefined;
      if(previous && previous.digest!==expectedDigest)throw Error('PRESET_CHANGED');
      const p:AgentPreset={...fields,id:previous?.id??'user-'+randomUUID(),revision:(previous?.revision??0)+1};
      if(directory)saveJson(join(directory,p.id+'.json'),p);else memory.set(p.id,p);
      return presetSnapshot(p);
    },
  };
}
