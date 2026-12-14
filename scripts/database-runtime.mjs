import {nativePostgres} from './native-postgres.mjs';
import pg from 'pg';
import {randomBytes,createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,readdir,access} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createServer} from 'node:net';
import {spawn} from 'node:child_process';

export async function freePort(){const server=createServer();await new Promise((yes,no)=>server.once('error',no).listen(0,'127.0.0.1',yes));const p=server.address().port;await new Promise(r=>server.close(r));return p;}
async function exists(path){try{await access(path);return true;}catch{return false;}}
// DPAPI protects persisted development credentials under the current Windows account.
function dpapi(mode,text){
 if(process.platform!=='win32')throw new Error('Local bootstrap requires Windows DPAPI; use explicit database URLs on other platforms');
 const expression=mode==='encrypt'?"$v=[Console]::In.ReadToEnd(); ConvertTo-SecureString $v -AsPlainText -Force | ConvertFrom-SecureString":"$v=[Console]::In.ReadToEnd(); $s=ConvertTo-SecureString $v; [System.Net.NetworkCredential]::new('', $s).Password";
 const childEnv={...process.env};for(const key of Object.keys(childEnv))if(key.toLowerCase()==='psmodulepath')delete childEnv[key];
 return new Promise((yes,no)=>{const p=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',expression],{windowsHide:true,env:childEnv,stdio:['pipe','pipe','pipe']});let output='';p.stdout.on('data',b=>output+=b);p.on('error',no);p.on('exit',code=>code===0?yes(output.trim()):no(new Error('DPAPI operation failed')));p.stdin.end(text);});
}
export async function migrate(admin){
 await admin.query('SELECT pg_advisory_lock(20261102)');
 try{
  await admin.query('CREATE TABLE IF NOT EXISTS public.schema_migrations(version text PRIMARY KEY,sha256 text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');
  const dir=resolve('services/api/migrations');
  for(const name of (await readdir(dir)).filter(x=>x.endsWith('.sql')).sort()){
   const sql=await readFile(join(dir,name),'utf8'),digest=createHash('sha256').update(sql).digest('hex');
   const old=await admin.query('SELECT sha256 FROM public.schema_migrations WHERE version=$1',[name]);
   if(old.rowCount){if(old.rows[0].sha256!==digest)throw new Error('Applied migration checksum mismatch: '+name);continue;}
   await admin.query('BEGIN');
   try{await admin.query(sql);await admin.query('INSERT INTO public.schema_migrations(version,sha256) VALUES($1,$2)',[name,digest]);await admin.query('COMMIT');}
   catch(e){await admin.query('ROLLBACK');throw e;}
  }
 }finally{await admin.query('SELECT pg_advisory_unlock(20261102)');}
}
export async function startDatabase({directory,ephemeral=false}={}){
 const root=resolve(directory??'.local/p1-runtime');await mkdir(root,{recursive:true});
 const credentialPath=join(root,'credentials.dpapi');
 let credentials;
 if(await exists(credentialPath))credentials=JSON.parse(await dpapi('decrypt',await readFile(credentialPath,'utf8')));
 else{credentials={admin:randomBytes(24).toString('hex'),identity:randomBytes(24).toString('hex'),app:randomBytes(24).toString('hex'),worker:randomBytes(24).toString('hex'),objectKey:randomBytes(32).toString('hex')};await writeFile(credentialPath,await dpapi('encrypt',JSON.stringify(credentials)),{flag:'wx'});}
 // Separate coordinator login: never distribute its credential to child Workers or to the outbox role.
 const schedCredentialPath=join(root,'scheduler-credentials.dpapi');
 if(await exists(schedCredentialPath))credentials.scheduler=await dpapi('decrypt',await readFile(schedCredentialPath,'utf8'));
 else{const candidate=randomBytes(24).toString('hex');await writeFile(schedCredentialPath,await dpapi('encrypt',candidate),{flag:'wx'});credentials.scheduler=candidate;}
 const port=await freePort();
 const instance=await nativePostgres({databaseDir:join(root,'postgres'),password:credentials.admin,port});
 if(!await exists(join(root,'postgres','PG_VERSION')))await instance.initialise();
 await instance.start();
 const admin=new pg.Client({host:'127.0.0.1',port,user:'postgres',password:credentials.admin,database:'postgres'});
 try{
  await admin.connect();
  for(const role of ['identity','app','worker','scheduler']){
   const name='cpa_'+role;
   const found=await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[name]);
   // Role names are fixed and generated passwords are hexadecimal, not user input.
   if(!found.rowCount)await admin.query(`CREATE ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${credentials[role]}'`);
  }
  const found=await admin.query("SELECT 1 FROM pg_database WHERE datname='cpa_platform'");
  if(!found.rowCount)await admin.query('CREATE DATABASE cpa_platform');
 }catch(e){await admin.end().catch(()=>{});await instance.stop();throw e;}
 await admin.end();
 const migrationClient=new pg.Client({host:'127.0.0.1',port,user:'postgres',password:credentials.admin,database:'cpa_platform'});
 await migrationClient.connect();
 try{await migrate(migrationClient);}catch(e){await migrationClient.end();await instance.stop();throw e;}
 const url=role=>`postgresql://cpa_${role}:${credentials[role]}@127.0.0.1:${port}/cpa_platform`;
 let stopped=false;
 return {env:{IDENTITY_DATABASE_URL:url('identity'),APP_DATABASE_URL:url('app'),WORKER_DATABASE_URL:url('worker'),SCHEDULER_DATABASE_URL:url('scheduler'),OBJECT_ENCRYPTION_KEY:credentials.objectKey,OBJECT_DIRECTORY:join(root,'objects')},admin:migrationClient,root,stop:async()=>{if(stopped)return;stopped=true;await migrationClient.end();await instance.stop();}};
}
