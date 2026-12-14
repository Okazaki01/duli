import { readFileSync,mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash,createPublicKey } from 'node:crypto';
import { DatabaseSync,backup } from 'node:sqlite';
import { WitnessClient } from '../../packages/recovery-witness/protocol.mjs';
const [runId,label]=process.argv.slice(2);
if(process.platform!=='linux'||! /^[a-f0-9-]{36}$/.test(runId??'')||! /^[a-z-]{1,30}$/.test(label??''))throw Error('LAB_QUERY_ARGUMENTS');
const root=join('/home/duli/p1315-r2',runId),control=JSON.parse(readFileSync(join(root,'control-client.json'),'utf8'));
const wConfig=JSON.parse(readFileSync(join(root,'witness-config.json'),'utf8')),targetConfig=JSON.parse(readFileSync(join(root,'target-config.json'),'utf8'));
const state=await new WitnessClient(control).call('inspect',{});
const targetClient={...control,endpoint:'https://127.0.0.1:9374/',audience:targetConfig.audience,caPath:targetConfig.tlsCertPath,
  serverPublicKey:createPublicKey(readFileSync(targetConfig.privateKeyPath)).export({type:'spki',format:'pem'})};
const stats=await new WitnessClient(targetClient).call('effect.stats',{});
const head=await new WitnessClient(wConfig.anchor).call('anchor.head',{realm:wConfig.realmId});
const directory=join(root,'evidence-'+label);mkdirSync(directory,{mode:0o700});
const databases=[];
for(const name of ['anchor','witness','target']){
  const path=join(root,name,name==='target'?'effects.sqlite':'security.sqlite'),out=join(directory,name+'.sqlite');
  const source=new DatabaseSync(path,{readOnly:true});await backup(source,out);source.close();
  const check=new DatabaseSync(out,{readOnly:true});const integrity=check.prepare('PRAGMA quick_check').get().quick_check;check.close();
  databases.push({name,path:out,sha256:createHash('sha256').update(readFileSync(out)).digest('hex'),integrity});
}
console.log(JSON.stringify({runId,label,utc:new Date().toISOString(),head,stats,authorities:state.authorities,operations:state.operations,databases}));
