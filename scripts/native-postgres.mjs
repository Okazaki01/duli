import {cp,mkdir,access,writeFile,unlink,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
async function exists(p){try{await access(p);return true;}catch{return false;}}
function run(exe,args){return new Promise((yes,no)=>{const p=spawn(exe,args,{windowsHide:true,stdio:['ignore','ignore','pipe']});let message='';p.stderr.on('data',b=>message+=b);p.once('error',no);p.once('exit',code=>code===0?yes():no(new Error(`PostgreSQL ${exe.split(/[\\/]/).pop()} failed (${code}): ${message.slice(-1500)}`)));});}
export async function nativePostgres({databaseDir,password,port}){
 // Windows PostgreSQL cannot initialise when its binary/library path contains CJK.
 // Cache only the project's pinned runtime in the normal per-user app-data location.
 const version=JSON.parse(await readFile(resolve('node_modules/@embedded-postgres/windows-x64/package.json'),'utf8')).version;
 const native=join(process.env.LOCALAPPDATA,'CPA-LearningPlatform','runtime','postgres-'+version);
 if(!/^[\x00-\x7F]+$/.test(native))throw new Error('PostgreSQL binary cache needs an ASCII path');
 if(!await exists(join(native,'.complete'))){await mkdir(native,{recursive:true});await cp(resolve('node_modules/@embedded-postgres/windows-x64/native'),native,{recursive:true,force:false});await writeFile(join(native,'.complete'),version,{flag:'wx'});}
 const ctl=join(native,'bin','pg_ctl.exe');
 return {
  async initialise(){
   const pw=join(native,'init-'+randomUUID()+'.tmp');await writeFile(pw,password,{flag:'wx'});
   try{await run(join(native,'bin','initdb.exe'),['-D',databaseDir,'-U','postgres','--pwfile='+pw,'--auth=scram-sha-256','--encoding=UTF8','--locale=C']);}
   finally{await unlink(pw);}
  },
  async start(){await run(ctl,['-D',databaseDir,'-l',join(databaseDir,'server.log'),'-o',`-p ${port} -h 127.0.0.1`,'-w','start']);},
  async stop(){await run(ctl,['-D',databaseDir,'-m','fast','-w','stop']);}
 };
}
