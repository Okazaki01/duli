import {generateKeyPairSync,createPrivateKey,createPublicKey} from 'node:crypto';
import {mkdirSync,existsSync,readFileSync,writeFileSync,copyFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
const root=resolve(process.argv[2]??'');
const expected='C:/ProgramData/DuliR2Lab/48a1d695-ad98-4920-8d8d-9cf15fad72ed';
if(process.platform!=='win32'||root.toLowerCase()!==resolve(expected).toLowerCase())throw Error('SEALED_HOST_ROOT_REQUIRED');
const envId='48a1d695-ad98-4920-8d8d-9cf15fad72ed',realm='DULI-R2-TRUST-'+envId;
const keyDir=join(root,'private','application');mkdirSync(keyDir,{recursive:true});
const save=(p,v)=>writeFileSync(p,typeof v==='string'?v:JSON.stringify(v,null,2),{mode:0o600});
const names=['floor-server','floor-observer','h-floor-writer','h-server','h-control','w-anchor-writer','w-server','w-control','e-server','e-witness'];
const keys={};
for(const name of names){
 const path=join(keyDir,name+'.pem'),pub=path+'.pub';
 if(!existsSync(path)){const pair=generateKeyPairSync('ed25519');save(path,pair.privateKey.export({type:'pkcs8',format:'pem'}));save(pub,pair.publicKey.export({type:'spki',format:'pem'}));}
 const actual=createPublicKey(createPrivateKey(readFileSync(path))).export({type:'spki',format:'pem'});
 if(readFileSync(pub,'utf8')!==actual)throw Error('SEALED_SIGNER_PAIR_MISMATCH');
 keys[name]={privateKeyPath:path,publicKey:actual};
}
const audience={floor:'floor-'+envId,anchor:'anchor-'+envId,witness:'witness-'+envId,target:'target-'+envId};
const linuxDir=role=>'/etc/duli-irw/'+role;
const material={witness:join(root,'private','deploy','witness'),anchor:join(root,'private','deploy','anchor')};
for(const p of Object.values(material))mkdirSync(p,{recursive:true});
const tls=(role,server)=>({pfxPath:linuxDir(role)+'/tls.pfx',pfxPassphrasePath:linuxDir(role)+'/tls.pass'});
const copySecret=(vm,role,name,source)=>{const dir=join(material[vm],role);mkdirSync(dir,{recursive:true});copyFileSync(source,join(dir,name));};
for(const role of ['anchor','witness','target']){
 const vm=role==='anchor'?'anchor':'witness';
 for(const [suffix,name] of [['pfx','tls.pfx'],['pass','tls.pass']])copySecret(vm,role,name,join(root,'private','tls',role+'.'+suffix));
}
for(const [vm,role,key,label] of [['anchor','anchor','h-server','signer.pem'],['anchor','anchor','h-floor-writer','floor-writer.pem'],
 ['witness','witness','w-server','signer.pem'],['witness','witness','w-anchor-writer','anchor-writer.pem'],
 ['witness','target','e-server','signer.pem'],['witness','target','e-witness','witness-client.pem']])copySecret(vm,role,label,keys[key].privateKeyPath);
copySecret('anchor','anchor','floor-ca.pem',join(root,'private','tls','floor.pem'));
copySecret('witness','witness','anchor-ca.pem',join(root,'private','tls','anchor.pem'));
copySecret('witness','target','witness-ca.pem',join(root,'private','tls','witness.pem'));
const floor={kind:'anchor',realmId:realm,audience:audience.floor,database:join(root,'private','data','floor.sqlite'),
 initializationMarkerPath:join(root,'private','floor-realm-initialized.json'),
 privateKeyPath:keys['floor-server'].privateKeyPath,pfxPath:join(root,'private','tls','floor.pfx'),pfxPassphrasePath:join(root,'private','tls','floor.pass'),
 port:9375,bind:'10.254.152.1',newRealmInitialization:true,identities:[
  {id:'h-floor-writer',publicKey:keys['h-floor-writer'].publicKey,roles:['anchor-writer']},
  {id:'floor-observer',publicKey:keys['floor-observer'].publicKey,roles:['anchor-reader']} ]};
const anchor={kind:'anchor',realmId:realm,audience:audience.anchor,database:'/var/lib/duli-irw/anchor/security.sqlite',
 privateKeyPath:linuxDir('anchor')+'/signer.pem',...tls('anchor'),port:9373,bind:'10.254.152.21',newRealmInitialization:true,
 floor:{endpoint:'https://10.254.152.1:9375/',audience:audience.floor,principal:'h-floor-writer',privateKeyPath:linuxDir('anchor')+'/floor-writer.pem',serverPublicKey:keys['floor-server'].publicKey,caPath:linuxDir('anchor')+'/floor-ca.pem'},
 identities:[{id:'w-anchor-writer',publicKey:keys['w-anchor-writer'].publicKey,roles:['anchor-writer']},
 {id:'h-control',publicKey:keys['h-control'].publicKey,roles:['anchor-control','anchor-reader']},
 {id:'floor-observer',publicKey:keys['floor-observer'].publicKey,roles:['anchor-reader']}]};
const witness={kind:'witness',realmId:realm,audience:audience.witness,database:'/var/lib/duli-irw/witness/security.sqlite',
 privateKeyPath:linuxDir('witness')+'/signer.pem',...tls('witness'),port:9372,bind:'127.0.0.1',managementBind:'10.254.152.20',newRealmInitialization:true,
 anchor:{endpoint:'https://10.254.152.21:9373/',audience:audience.anchor,principal:'w-anchor-writer',privateKeyPath:linuxDir('witness')+'/anchor-writer.pem',serverPublicKey:keys['h-server'].publicKey,caPath:linuxDir('witness')+'/anchor-ca.pem'},
 identities:[{id:'w-control',publicKey:keys['w-control'].publicKey,roles:['control']},{id:'e-witness',publicKey:keys['e-witness'].publicKey,roles:['target']}]};
const target={audience:audience.target,database:'/var/lib/duli-irw/target/effects.sqlite',privateKeyPath:linuxDir('target')+'/signer.pem',
 ...tls('target'),port:9374,bind:'127.0.0.1',managementBind:'10.254.152.20',identities:[{id:'w-control',publicKey:keys['w-control'].publicKey,roles:['control']}],
 witness:{endpoint:'https://127.0.0.1:9372/',audience:audience.witness,principal:'e-witness',privateKeyPath:linuxDir('target')+'/witness-client.pem',serverPublicKey:keys['w-server'].publicKey,caPath:linuxDir('target')+'/witness-ca.pem'}};
const hostClient=(name,peer,endpoint)=>({endpoint,audience:audience[peer],principal:name,privateKeyPath:keys[name].privateKeyPath,
 serverPublicKey:keys[{floor:'floor-server',anchor:'h-server',witness:'w-server',target:'e-server'}[peer]].publicKey,caPath:join(root,'private','tls',peer+'.pem')});
mkdirSync(join(root,'private','data'),{recursive:true});
save(join(keyDir,'floor-config.json'),floor);
save(join(material.anchor,'anchor','config.json'),anchor);save(join(material.witness,'witness','config.json'),witness);save(join(material.witness,'target','config.json'),target);
const clients={realm,audience,floor:hostClient('floor-observer','floor','https://10.254.152.1:9375/'),
 anchor:hostClient('h-control','anchor','https://10.254.152.21:9373/'),
 witness:hostClient('w-control','witness','https://10.254.152.20:9372/'),target:hostClient('w-control','target','https://10.254.152.20:9374/')};
save(join(keyDir,'host-clients.json'),clients);
const pub={environmentId:envId,realm,audience,peers:Object.fromEntries(Object.entries(keys).map(([n,k])=>[n,k.publicKey])),
 protectedHostPrivateKeys:true,privateMaterialsSentToG:false,productionReady:false};
save(join(root,'public','service-public-plan.json'),pub);
console.log(JSON.stringify({generated:true,realm,identities:names.length,hostControlKeysOutsideGuests:true}));
