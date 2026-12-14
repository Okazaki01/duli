import { readFile,mkdir,access } from 'node:fs/promises';
import { resolve,join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync,backup } from 'node:sqlite';
const [runId]=process.argv.slice(2);
if(process.platform!=='win32'||process.env.COMPUTERNAME!=='DULI-FAULTLAB'||! /^[a-f0-9-]{36}$/.test(runId??''))throw Error('OWNED_GUEST_REQUIRED');
const root=resolve('C:/DuliLab/work/tasks/duli-p1315-r2/tmp',runId),control=resolve('C:/DuliLabControl/R2',runId);
const context=JSON.parse(await readFile(join(control,'context.json'),'utf8'));
if(resolve(context.data)!==join(root,'data'))throw Error('OWNED_DATA_PATH_MISMATCH');
await mkdir(join(control,'export'),{recursive:true});
const target=join(control,'export','hub-after-failure.sqlite');
let exists=false;try{await access(target);exists=true;}catch(e){if(e.code!=='ENOENT')throw e;}
if(!exists){const db=new DatabaseSync(join(context.data,'hub','hub.db'),{readOnly:true});await backup(db,target);db.close();}
const check=new DatabaseSync(target,{readOnly:true});
const result={runId,path:target,sha256:createHash('sha256').update(await readFile(target)).digest('hex'),integrity:check.prepare('PRAGMA quick_check').get().quick_check,
  tasks:check.prepare('SELECT id,status,revision,epoch FROM sched_tasks ORDER BY id').all(),effects:check.prepare('SELECT effect_key,state FROM sched_effects').all()};check.close();
console.log(JSON.stringify(result));
