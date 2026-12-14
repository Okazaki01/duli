import { generateKeyPairSync,randomUUID } from 'node:crypto';
import { mkdirSync,writeFileSync,openSync,existsSync,readFileSync,chmodSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { execFileSync,spawn } from 'node:child_process';
import { WitnessClient } from '../../packages/recovery-witness/protocol.mjs';

const [runId]=process.argv.slice(2);
if(process.platform!=='linux'||! /^[a-f0-9-]{36}$/.test(runId??''))throw Error('DEDICATED_LINUX_RUN_REQUIRED');
let input='';for await(const b of process.stdin)input+=b;
const context=JSON.parse(input),root=resolve('/home/duli/p1315-r2',runId);
if(existsSync(root))throw Error('NEW_LINUX_RUN_REQUIRED');
mkdirSync(root,{recursive:true,mode:0o700});
for(const folder of ['anchor','witness','target','keys','guest','logs'])mkdirSync(join(root,folder),{mode:0o700});
const save=(path,value)=>writeFileSync(path,typeof value==='string'?value:JSON.stringify(value),{mode:0o600});
const keys={};
for(const name of ['anchor','witness','target','anchorWriter','control','coordinator']){
  const p=generateKeyPairSync('ed25519'),path=join(root,'keys',name+'.pem');
  save(path,p.privateKey.export({type:'pkcs8',format:'pem'}));keys[name]={path,publicKey:p.publicKey.export({type:'spki',format:'pem'})};
}
const tls={};
for(const name of ['anchor','witness','target']){
  const key=join(root,'keys',name+'-tls-key.pem'),cert=join(root,'keys',name+'-tls-cert.pem');
  execFileSync('openssl',['req','-new','-x509','-newkey','rsa:2048','-noenc','-keyout',key,'-out',cert,'-days','1','-subj','/CN=DULI-R2-TEST-'+name,'-addext','subjectAltName=IP:127.0.0.1'],{stdio:'ignore'});
  chmodSync(key,0o600);tls[name]={key,cert};
}
const realm='R2-TEST-'+runId,aud={anchor:'anchor-'+runId,witness:'witness-'+runId,target:'target-'+runId};
const client=(name,peer,port)=>({endpoint:'https://127.0.0.1:'+port+'/',audience:aud[peer],principal:name==='anchorWriter'?'witness-writer':name,
  privateKeyPath:keys[name].path,serverPublicKey:keys[peer].publicKey,caPath:tls[peer].cert,timeoutMs:5000});
const identity={id:'coordinator',publicKey:keys.coordinator.publicKey,roles:['coordinator'],authority:context.authority,owner:context.owner,device:'device-test'};
const config={
  anchor:{kind:'anchor',realmId:realm,audience:aud.anchor,database:join(root,'anchor','security.sqlite'),privateKeyPath:keys.anchor.path,
    tlsKeyPath:tls.anchor.key,tlsCertPath:tls.anchor.cert,port:9373,identities:[{id:'witness-writer',publicKey:keys.anchorWriter.publicKey,roles:['anchor-writer']}],newRealmInitialization:true},
  witness:{kind:'witness',realmId:realm,audience:aud.witness,database:join(root,'witness','security.sqlite'),privateKeyPath:keys.witness.path,
    tlsKeyPath:tls.witness.key,tlsCertPath:tls.witness.cert,port:9372,anchor:client('anchorWriter','anchor',9373),identities:[identity,
      {id:'control',publicKey:keys.control.publicKey,roles:['control']},{id:'target',publicKey:keys.target.publicKey,roles:['target']}],newRealmInitialization:true},
  target:{database:join(root,'target','effects.sqlite'),privateKeyPath:keys.target.path,tlsKeyPath:tls.target.key,tlsCertPath:tls.target.cert,port:9374,
    audience:aud.target,identities:[identity,{id:'control',publicKey:keys.control.publicKey,roles:['control']}],witness:client('target','witness',9372)},
};
const control=client('control','witness',9372);save(join(root,'control-client.json'),control);
const processes={};
for(const name of ['anchor','witness','target']){
  const path=join(root,name+'-config.json');save(path,config[name]);
  const fd=openSync(join(root,'logs',name+'.log'),'wx',0o600);
  const file=name==='target'?'services/recovery-witness/effect-target.mjs':'services/recovery-witness/server.mjs';
  const p=spawn(process.execPath,[file,path,...(name==='target'?[]:['--initialize-new'])],{cwd:process.cwd(),detached:true,stdio:['ignore',fd,fd]});p.unref();processes[name]=p.pid;
  if(name!=='target'){
    const probe=new WitnessClient(name==='anchor'?client('anchorWriter','anchor',9373):control);
    let done=false;for(let i=0;i<50;i++){try{await probe.call(name==='anchor'?'anchor.head':'inspect',name==='anchor'?{realm}:{});done=true;break;}catch{await new Promise(r=>setTimeout(r,100));}}
    if(!done)throw Error('LAB_SERVICE_START_FAILED_'+name.toUpperCase());
  }
}
const admin=new WitnessClient(control),scope={authority:context.authority,owner:context.owner,device:'device-test',recoveryEpoch:1};
await admin.call('bootstrap',{...scope,mode:'local',snapshot:context.snapshot});
const decisionId=randomUUID(),targetOrigin='https://127.0.0.1:19374';
await admin.call('decision.authorize',{...scope,decisionId,businessRoot:context.businessRoot,payloadHash:context.payloadHash,target:targetOrigin,budget:1});
const registered=await new WitnessClient(client('coordinator','witness',9372)).call('intent.register',{...scope,decisionId});
const g='C:/DuliLabControl/R2/'+runId;
const guest={...client('coordinator','witness',19372),...scope,mode:'local',witnessId:runId,
  privateKeyPath:g+'/coordinator.pem',caPath:g+'/witness-ca.pem',intents:{[context.businessRoot]:registered.intentId},
  approvalHash:registered.approvalHash,effectTarget:{...client('coordinator','target',19374),privateKeyPath:g+'/coordinator.pem',caPath:g+'/target-ca.pem'}};
save(join(root,'guest','client.json'),guest);save(join(root,'guest','coordinator.pem'),readFileSync(keys.coordinator.path,'utf8'));
save(join(root,'guest','witness-ca.pem'),readFileSync(tls.witness.cert,'utf8'));save(join(root,'guest','target-ca.pem'),readFileSync(tls.target.cert,'utf8'));
save(join(root,'pids.json'),processes);
execFileSync('tar',['-cf',join(root,'guest-bundle.tar'),'-C',join(root,'guest'),'.']);chmodSync(join(root,'guest-bundle.tar'),0o600);
console.log(JSON.stringify({ready:true,runId,realm,root,processes,source:'TEST_FILE_ED25519_NOT_PRODUCTION_KMS',isolation:'Linux VM outside Windows guest snapshot; H/W/E same Linux logical domains only'}));
