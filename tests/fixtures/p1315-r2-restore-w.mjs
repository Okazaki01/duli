import {readFileSync,existsSync,mkdirSync,copyFileSync,renameSync,chownSync,chmodSync,lstatSync,realpathSync,openSync,fsyncSync,closeSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {WitnessClient} from '../../packages/recovery-witness/protocol.mjs';
import {fullHistory} from '../../services/recovery-witness/ledger.mjs';
if(process.platform!=='linux'||process.getuid()!==0||process.argv.length!==2)throw Error('FIXED_ROOT_RESTORE_ONLY');
const config=JSON.parse(readFileSync('/etc/duli-irw/witness/config.json','utf8'));
if(config.database!=='/var/lib/duli-irw/witness/security.sqlite')throw Error('RESTORE_DATABASE_SCOPE');
const directory=dirname(config.database),d=lstatSync(directory);
if(!d.isDirectory()||d.isSymbolicLink()||realpathSync(directory)!==directory)throw Error('RESTORE_DIRECTORY_TYPE');
for(const suffix of ['','-wal','-shm'])if(existsSync(config.database+suffix)){
 const st=lstatSync(config.database+suffix);if(!st.isFile()||st.isSymbolicLink())throw Error('RESTORE_FILE_TYPE');
}
execFileSync('/usr/bin/systemctl',['stop','duli-irw-witness.service'],{stdio:'ignore'});
const history=await fullHistory(new WitnessClient(config.anchor),config.realmId);
const archive=join('/var/lib/duli-irw-archives',randomUUID());mkdirSync(archive,{mode:0o700});
for(const suffix of ['','-wal','-shm'])if(existsSync(config.database+suffix))copyFileSync(config.database+suffix,join(archive,'original.sqlite'+suffix));
if(lstatSync(archive).dev!==d.dev)throw Error('RESTORE_ATOMIC_FILESYSTEM_REQUIRED');
const next=join(archive,'reconstructed.sqlite');
const db=new DatabaseSync(next);db.exec(readFileSync('/opt/duli-irw/services/recovery-witness/schema.sql','utf8'));
db.exec('BEGIN IMMEDIATE');
db.prepare('INSERT INTO service_meta VALUES(?,?)').run('realm',config.realmId);
for(const b of history)db.prepare('INSERT INTO batches VALUES(?,?,?,?,?,?)').run(b.seq,b.previousHash,b.hash,b.commandKey,b.requestHash,JSON.stringify(b.payload));
db.exec('COMMIT;PRAGMA journal_mode=DELETE;');
db.close();
const uid=Number(execFileSync('/usr/bin/id',['-u','irw-witness'],{encoding:'utf8'}).trim()),gid=Number(execFileSync('/usr/bin/id',['-g','irw-witness'],{encoding:'utf8'}).trim());
chownSync(next,uid,gid);
chmodSync(next,0o600);
// Preserve all original files before replacing the stopped service's mirror.
for(const suffix of ['-wal','-shm'])if(existsSync(config.database+suffix))renameSync(config.database+suffix,join(archive,'stopped-current.sqlite'+suffix));
renameSync(next,config.database);
const parent=openSync(directory,'r');try{fsyncSync(parent);}finally{closeSync(parent);}
execFileSync('/usr/bin/systemctl',['start','duli-irw-witness.service'],{stdio:'ignore'});
// Use the pre-existing target read-only discovery role; no control or H administration key is installed on W.
const target=JSON.parse(readFileSync('/etc/duli-irw/target/config.json','utf8'));
const probe=new WitnessClient({...target.witness,timeoutMs:1500});
let confirmed=false;
for(let i=0;i<40;i++){
 try{await probe.call('identity.public',{id:'restore-readiness-'+randomUUID()});}
 catch(e){if(e.code==='UNKNOWN_SIGNING_IDENTITY'){confirmed=true;break;}}
 await new Promise(yes=>setTimeout(yes,250));
}
if(!confirmed)throw Error('RESTORE_SIGNED_STARTUP_UNCONFIRMED');
execFileSync('/usr/bin/systemctl',['is-active','--quiet','duli-irw-witness.service'],{stdio:'ignore'});
console.log(JSON.stringify({mirrorReconstructed:true,authorityReadmissionRequired:true,historyEntries:history.length,signedApplicationStartupConfirmed:true,lock:'root-owned-exclusive-flock'}));
