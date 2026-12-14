import {generateKeyPairSync,createHash,createPrivateKey,createPublicKey,sign} from 'node:crypto';
import {readFile,writeFile,mkdir,rename,stat,rmdir} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const args=process.argv.slice(2),command=args.shift();
function option(name){const index=args.indexOf(name);if(index<0||!args[index+1])throw Error('PUBLISHER_OPTION_REQUIRED_'+name.slice(2).toUpperCase().replaceAll('-','_'));return args[index+1];}
const directory=resolve(option('--directory'));
const publicPath=resolve(dirname(fileURLToPath(import.meta.url)),'program-trust.json');
const powershell=join(process.env.SystemRoot??'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
const utf8='[Text.Encoding]::UTF8';
function dpapi(value,protect){
  if(process.platform!=='win32')throw Error('PUBLISHER_WINDOWS_REQUIRED');
  const source=protect?'$bytes='+utf8+'.GetBytes([Console]::In.ReadToEnd());':'$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd());';
  const operation=protect?'[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser))':utf8+'.GetString([Security.Cryptography.ProtectedData]::Unprotect($bytes,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser))';
  const result=spawnSync(powershell,['-NoProfile','-NonInteractive','-Command','[void][Reflection.Assembly]::LoadWithPartialName("System.Security"); $entropy='+utf8+'.GetBytes("DULI_PROGRAM_RELEASE_V1"); '+source+operation],{input:value,encoding:'utf8',windowsHide:true,maxBuffer:65536});
  if(result.status!==0||!result.stdout.trim())throw Error('PUBLISHER_DPAPI_UNAVAILABLE');
  return result.stdout.trim();
}
async function digest(path){const hash=createHash('sha256');for await(const bytes of createReadStream(path))hash.update(bytes);return hash.digest('hex');}
async function atomicJson(path,value){const temporary=path+'.'+process.pid+'.tmp';await writeFile(temporary,JSON.stringify(value,null,2),{flag:'wx',flush:true});await rename(temporary,path);}
async function loadIdentity(checkPublic=true){
  const metadata=JSON.parse(await readFile(join(directory,'publisher.dpapi.json'),'utf8'));
  const privateKey=createPrivateKey({key:Buffer.from(dpapi(metadata.privateKeyDpapi,false),'base64'),type:'pkcs8',format:'der'});
  const publicKeySpki=createPublicKey(privateKey).export({type:'spki',format:'der'}).toString('base64');
  const keyId=createHash('sha256').update(Buffer.from(publicKeySpki,'base64')).digest('hex');
  if(metadata.keyId!==keyId||metadata.publicKeySpki!==publicKeySpki)throw Error('PUBLISHER_IDENTITY_MISMATCH');
  if(checkPublic){const trusted=JSON.parse(await readFile(publicPath,'utf8'));
    if(trusted.keyId!==keyId||trusted.publicKeySpki!==publicKeySpki)throw Error('PUBLISHER_TRUST_MISMATCH');}
  return {privateKey,keyId,publicKeySpki};
}
try {
  if(command==='init'){
    if(process.platform!=='win32')throw Error('PUBLISHER_WINDOWS_REQUIRED');
    await mkdir(directory,{recursive:true});
    const sidResult=spawnSync(powershell,['-NoProfile','-NonInteractive','-Command','[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],{encoding:'utf8',windowsHide:true});
    const sid=sidResult.stdout.trim();if(sidResult.status!==0||!/^S-1-5-[\d-]+$/.test(sid))throw Error('PUBLISHER_OWNER_UNAVAILABLE');
    const permissions=spawnSync('icacls.exe',[directory,'/inheritance:r','/grant:r',`*${sid}:(OI)(CI)F`,'*S-1-5-18:(OI)(CI)F'],{windowsHide:true,stdio:'ignore'});
    if(permissions.status!==0)throw Error('PUBLISHER_PERMISSIONS_FAILED');
    let existing;
    try{existing=await loadIdentity(false);}catch(error){if(error.code!=='ENOENT')throw error;}
    if(existing){
      let trusted;try{trusted=JSON.parse(await readFile(publicPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
      if(trusted&&(trusted.keyId!==existing.keyId||trusted.publicKeySpki!==existing.publicKeySpki))throw Error('PUBLISHER_TRUST_MISMATCH');
      if(!trusted)await writeFile(publicPath,JSON.stringify({keyId:existing.keyId,publicKeySpki:existing.publicKeySpki},null,2)+'\n',{flag:'wx',flush:true});
      console.log(JSON.stringify({status:'REUSED',keyId:existing.keyId,publicPath}));
    }else{
    try{await stat(publicPath);throw Error('PUBLISHER_PRIVATE_IDENTITY_REQUIRED');}catch(error){if(error.code!=='ENOENT')throw error;}
    const pair=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    const publicKeySpki=pair.publicKey.export({type:'spki',format:'der'}).toString('base64');
    const keyId=createHash('sha256').update(Buffer.from(publicKeySpki,'base64')).digest('hex');
    const privateKeyDpapi=dpapi(pair.privateKey.export({type:'pkcs8',format:'der'}).toString('base64'),true);
    await writeFile(join(directory,'publisher.dpapi.json'),JSON.stringify({schemaVersion:1,keyId,publicKeySpki,privateKeyDpapi}),{flag:'wx',flush:true});
    await writeFile(publicPath,JSON.stringify({keyId,publicKeySpki},null,2)+'\n',{flag:'wx',flush:true});
    console.log(JSON.stringify({status:'INITIALIZED',keyId,privateCustody:'DPAPI CurrentUser; owner and SYSTEM directory ACL',publicPath}));
    }
  }else if(command==='sign'){
    const identity=await loadIdentity();
    const releaseRoot=resolve(option('--release-directory'));
    const version=option('--version'),minimumSourceVersion=option('--minimum-source'),maximumSourceVersion=option('--maximum-source');
    const validVersion=/^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;
    if(![version,minimumSourceVersion,maximumSourceVersion].every(value=>validVersion.test(value)))throw Error('PUBLISHER_VERSION_INVALID');
    const notes=await readFile(resolve(option('--notes-file')),'utf8');
    if(!notes.trim()||notes.length>8000)throw Error('PUBLISHER_NOTES_INVALID');
    const installer=join(releaseRoot,`Duli-${version}-Setup.exe`),bytes=(await stat(installer)).size;
    if(bytes<=0||bytes>1073741824)throw Error('PUBLISHER_ARTIFACT_SIZE');
    const sha256=await digest(installer);
    const lock=join(directory,'signing.lock');await mkdir(lock);
    try{
      let last=0;try{last=JSON.parse(await readFile(join(directory,'sequence.json'),'utf8')).sequence;}catch(error){if(error.code!=='ENOENT')throw error;}
      if(!Number.isSafeInteger(last)||last<0)throw Error('PUBLISHER_SEQUENCE_INVALID');
      const releaseSequence=Math.max(Date.now(),last+1);
      await atomicJson(join(directory,'sequence.json'),{sequence:releaseSequence});
      const payload={appId:'cn.zhiheng.cpa',channel:'internal-preview',platform:'win32',arch:'x64',version,releaseSequence,
        issuedAt:new Date().toISOString(),minimumSourceVersion,maximumSourceVersion,notes,
        artifact:{kind:'nsis',bytes,sha256}};
      const encoded=Buffer.from(JSON.stringify(payload),'utf8');if(encoded.length>16000)throw Error('PUBLISHER_PAYLOAD_TOO_LARGE');
      const signature=sign('sha256',Buffer.concat([Buffer.from('DULI_PROGRAM_RELEASE_V1\0','utf8'),encoded]),{key:identity.privateKey,dsaEncoding:'ieee-p1363'});
      const manifest={schemaVersion:1,keyId:identity.keyId,payloadBase64:encoded.toString('base64url'),signatureBase64:signature.toString('base64url')};
      const manifestPath=join(releaseRoot,`Duli-${version}-Update.json`);await atomicJson(manifestPath,manifest);
      console.log(JSON.stringify({status:'SIGNED',version,keyId:identity.keyId,releaseSequence,artifactSha256:sha256,manifestPath}));
    }finally{await rmdir(lock);}
  }else throw Error('PUBLISHER_COMMAND_INVALID');
}catch(error){console.error(/^[A-Z][A-Z0-9_-]+$/.test(error.message)?error.message:'PUBLISHER_OPERATION_FAILED');process.exitCode=1;}
