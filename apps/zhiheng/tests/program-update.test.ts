import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,createHash,sign,randomUUID,randomBytes} from 'node:crypto';
import {mkdir,mkdtemp,writeFile,readFile,stat} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {programUpdateService,type ProgramUpdatePorts} from '../server/modules/program-update';
import {verifyProgramRelease,assertProgramUpgrade,programSignatureDomain} from '../server/modules/program-update/signatures';
import {compareProgramVersions,type ProgramRelease} from '../shared/program-update';
import {createApp} from '../server/app';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

const task=resolve('work/tasks/duli-p7-updates-20261117/tmp/unit');
await mkdir(task,{recursive:true});
const pair=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const spki=pair.publicKey.export({format:'der',type:'spki'});
const trust={keyId:createHash('sha256').update(spki).digest('hex'),publicKeySpki:spki.toString('base64')};
const artifact=Buffer.from('SYNTHETIC SIGNED INSTALLER BYTES');
const release:ProgramRelease={appId:'cn.zhiheng.cpa',channel:'internal-preview',platform:'win32',arch:'x64',version:'0.56.1',
  minimumSourceVersion:'0.56.0',maximumSourceVersion:'0.56.0',releaseSequence:100,issuedAt:'2026-11-17T00:00:00.000Z',notes:'合成更新验收',
  artifact:{kind:'nsis',bytes:artifact.length,sha256:createHash('sha256').update(artifact).digest('hex')}};
function envelope(payload:unknown=release,domain=programSignatureDomain){
  const bytes=Buffer.from(JSON.stringify(payload));
  return {schemaVersion:1 as const,keyId:trust.keyId,payloadBase64:bytes.toString('base64url'),
    signatureBase64:sign('sha256',Buffer.concat([domain,bytes]),{key:pair.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url')};
}
async function fixture(patch:Partial<ProgramUpdatePorts>={},authorize=()=>{}){
  const directory=await mkdtemp(join(task,'case-')),source=join(directory,'source.exe'),root=join(directory,'updates');
  await writeFile(source,artifact);
  let selected=0,committed=0,cancelled=0;
  const ports:ProgramUpdatePorts={root,trust,pickInstaller:async()=>{selected++;return source;},
    prepareInstall:async()=>({commit(){committed++;},cancel(){cancelled++;}}),...patch};
  return {service:programUpdateService('0.56.0',ports,authorize),ports,source,root,
    counts:()=>({selected,committed,cancelled})};
}

test('program signatures pin the publisher and domain and compare canonical versions',()=>{
  assert.equal(verifyProgramRelease(envelope(),trust).release.version,'0.56.1');
  assert.equal(compareProgramVersions('0.10.0','0.9.9'),1);
  assert.throws(()=>verifyProgramRelease({...envelope(),keyId:'a'.repeat(64)},trust),/PROGRAM_SIGNATURE_INVALID/);
  assert.throws(()=>verifyProgramRelease(envelope({...release,notes:'改动'}),{...trust,keyId:'b'.repeat(64)}),/PROGRAM_SIGNATURE_INVALID/);
  const tampered=envelope();tampered.payloadBase64=Buffer.from(JSON.stringify({...release,notes:'unsigned change'})).toString('base64url');
  assert.throws(()=>verifyProgramRelease(tampered,trust),/PROGRAM_SIGNATURE_INVALID/);
  assert.throws(()=>verifyProgramRelease(envelope(release,Buffer.from('OTHER_PURPOSE')),trust),/PROGRAM_SIGNATURE_INVALID/);
  assert.throws(()=>verifyProgramRelease(envelope({...release,channel:'production'}),trust));
  assert.throws(()=>verifyProgramRelease(envelope({...release,command:'SYNTHETIC_UNTRUSTED_COMMAND'}),trust));
  assert.throws(()=>assertProgramUpgrade(release,'0.56.1'),/PROGRAM_VERSION_INCOMPATIBLE/);
  assert.throws(()=>assertProgramUpgrade(release,'0.55.0'),/PROGRAM_VERSION_INCOMPATIBLE/);
  assert.throws(()=>compareProgramVersions('0.056.0','0.56.0'));
});

test('preparation streams exact signed bytes, replays without another picker and persists across restart',async()=>{
  const f=await fixture(),operationId=randomUUID();
  const value=await f.service.prepare({manifest:envelope(),operationId});
  assert.equal(value.candidate?.state,'verified');
  assert.ok((await readFile(join(f.root,value.candidate!.id,'installer.exe'))).equals(artifact));
  assert.equal((await f.service.prepare({manifest:envelope(),operationId})).candidate?.id,value.candidate?.id);
  assert.equal(f.counts().selected,1);
  f.service.close();
  const restarted=programUpdateService('0.56.0',f.ports,()=>{});
  assert.equal((await restarted.snapshot()).candidate?.state,'verified');
  assert.equal(f.counts().committed,0);
  restarted.close();
});

test('wrong bytes and revoked authorization clean partial data and never advance the accepted sequence',async()=>{
  const wrong=await fixture();await writeFile(wrong.source,Buffer.alloc(artifact.length,1));
  await assert.rejects(wrong.service.prepare({manifest:envelope(),operationId:randomUUID()}),/PROGRAM_FILE_MISMATCH/);
  const failed=(await wrong.service.snapshot()).candidate!;
  assert.equal(failed.state,'failed');
  await assert.rejects(stat(join(wrong.root,failed.id,'installer.exe.part')));
  assert.equal(JSON.parse(await readFile(join(wrong.root,'state.json'),'utf8')).maximumSequence,0);
  let checks=0;const revoked=await fixture({},()=>{if(++checks===2)throw Error('FOUNDER_CHANGED');});
  await assert.rejects(revoked.service.prepare({manifest:envelope(),operationId:randomUUID()}),/FOUNDER_CHANGED/);
  assert.equal((await revoked.service.snapshot()).candidate?.state,'failed');
  assert.equal(revoked.counts().committed,0);wrong.service.close();revoked.service.close();
});

test('concurrent preparation and different prepared candidates cannot silently replace a pending choice',async()=>{
  let resolvePicker:(path:string|null)=>void=()=>{};
  const f=await fixture({pickInstaller:()=>new Promise(accept=>{resolvePicker=accept;})});
  const pending=f.service.prepare({manifest:envelope(),operationId:randomUUID()});
  await new Promise(accept=>setImmediate(accept));
  await assert.rejects(f.service.prepare({manifest:envelope(),operationId:randomUUID()}),/PROGRAM_UPDATE_BUSY/);
  resolvePicker(f.source);await pending;
  await assert.rejects(f.service.prepare({manifest:envelope({...release,releaseSequence:101}),operationId:randomUUID()}),/PROGRAM_CANDIDATE_CHANGED/);
  await f.service.dismiss();
  await assert.rejects(f.service.prepare({manifest:envelope({...release,releaseSequence:99}),operationId:randomUUID()}),/PROGRAM_SEQUENCE_CHANGED/);
  f.service.close();
});

test('handoff requires current authority, is idempotent and completion needs target runtime and matching receipt',async()=>{
  const f=await fixture(),prepared=await f.service.prepare({manifest:envelope(),operationId:randomUUID()});
  const input={candidateId:prepared.candidate!.id,operationId:randomUUID(),acknowledge:true};
  const handing=await f.service.install(input);await f.service.install(input);
  assert.equal(f.counts().committed,1);
  const directory=join(f.root,input.candidateId);
  await writeFile(join(directory,'result.json'),JSON.stringify({nonce:handing.candidate!.nonce,state:'installer-finished',exitCode:0}));
  f.service.close();
  const old=programUpdateService('0.56.0',f.ports,()=>{});
  assert.equal((await old.snapshot()).candidate?.state,'awaiting-verification');old.close();
  const target=programUpdateService('0.56.1',f.ports,()=>{});
  assert.equal((await target.snapshot()).candidate?.state,'completed');target.close();
});

test('revocation during helper preparation cancels handoff and mismatched result stays unknown',async()=>{
  let permitted=true,cancelled=0,committed=0;
  const f=await fixture({prepareInstall:async()=>{permitted=false;return {commit(){committed++;},cancel(){cancelled++;}};}},()=>{if(!permitted)throw Error('FOUNDER_CHANGED');});
  const prepared=await f.service.prepare({manifest:envelope(),operationId:randomUUID()});
  await assert.rejects(f.service.install({candidateId:prepared.candidate!.id,operationId:randomUUID(),acknowledge:true}),/FOUNDER_CHANGED/);
  assert.equal(cancelled,1);assert.equal(committed,0);assert.equal((await f.service.snapshot()).candidate?.state,'verified');f.service.close();
  const saved=JSON.parse(await readFile(join(f.root,'state.json'),'utf8'));
  saved.candidate.state='handoff';saved.candidate.nonce='a'.repeat(64);
  await writeFile(join(f.root,'state.json'),JSON.stringify(saved));
  await writeFile(join(f.root,prepared.candidate!.id,'result.json'),JSON.stringify({nonce:'b'.repeat(64),state:'installer-finished',exitCode:0}));
  const restarted=programUpdateService('0.56.1',f.ports,()=>{});
  assert.equal((await restarted.snapshot()).candidate?.state,'unknown');restarted.close();
});

test('copy interruption recovers as an explicit failed preparation without launching',async()=>{
  const f=await fixture(),prepared=await f.service.prepare({manifest:envelope(),operationId:randomUUID()});f.service.close();
  const state=JSON.parse(await readFile(join(f.root,'state.json'),'utf8'));
  state.candidate.state='copying';await writeFile(join(f.root,'state.json'),JSON.stringify(state));
  await writeFile(join(f.root,prepared.candidate!.id,'installer.exe.part'),Buffer.from('partial'));
  const restarted=programUpdateService('0.56.0',f.ports,()=>{});
  assert.equal((await restarted.snapshot()).candidate?.code,'PROGRAM_UPDATE_INTERRUPTED');
  await assert.rejects(stat(join(f.root,prepared.candidate!.id,'installer.exe.part')));
  assert.equal(f.counts().committed,0);restarted.close();
});

test('status refresh observes a late installer receipt without repeating execution',async()=>{
  const f=await fixture(),prepared=await f.service.prepare({manifest:envelope(),operationId:randomUUID()});
  const handing=await f.service.install({candidateId:prepared.candidate!.id,operationId:randomUUID(),acknowledge:true});
  f.service.close();
  const reopened=programUpdateService('0.56.0',f.ports,()=>{});
  assert.equal((await reopened.snapshot()).candidate?.state,'unknown');
  await writeFile(join(f.root,prepared.candidate!.id,'result.json'),JSON.stringify({nonce:handing.candidate!.nonce,state:'installer-finished',exitCode:0}));
  assert.equal((await reopened.snapshot()).candidate?.state,'awaiting-verification');
  assert.equal(f.counts().committed,1);reopened.close();
});

test('discard and install share one mutation gate and preserve the committed candidate state',async()=>{
  const f=await fixture(),prepared=await f.service.prepare({manifest:envelope(),operationId:randomUUID()});
  const discarding=f.service.dismiss();
  await assert.rejects(f.service.install({candidateId:prepared.candidate!.id,operationId:randomUUID(),acknowledge:true}),/PROGRAM_UPDATE_BUSY/);
  await discarding;
  assert.equal(f.counts().committed,0);
  assert.equal((await f.service.snapshot()).candidate,null);
  assert.equal(JSON.parse(await readFile(join(f.root,'state.json'),'utf8')).candidate,null);
  f.service.close();
});

test('a restarted client preserves unknown handoff while the native installer remains locked',{skip:process.platform!=='win32'},async()=>{
  const f=await fixture(),prepared=await f.service.prepare({manifest:envelope(),operationId:randomUUID()});
  await f.service.install({candidateId:prepared.candidate!.id,operationId:randomUUID(),acknowledge:true});f.service.close();
  const reopened=programUpdateService('0.56.0',f.ports,()=>{});
  assert.equal((await reopened.snapshot()).candidate?.state,'unknown');
  const script="$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()));$f=[IO.File]::Open($p,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);[Console]::Out.WriteLine('READY');[Console]::Out.Flush();[Console]::In.ReadLine()|Out-Null;$f.Dispose()";
  const child=spawn(join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,stdio:['pipe','pipe','ignore']});
  child.stdin.on('error',()=>{});
  const lines=createInterface({input:child.stdout});
  try{
    await new Promise<void>((accept,reject)=>{const timer=setTimeout(()=>reject(Error('TEST_FILE_LOCK_TIMEOUT')),5000);child.once('error',reject);child.once('exit',()=>{clearTimeout(timer);reject(Error('TEST_FILE_LOCK_EXIT'));});lines.on('line',line=>{if(line==='READY'){clearTimeout(timer);accept();}});
      child.stdin.write(Buffer.from(join(f.root,prepared.candidate!.id,'installer.exe')).toString('base64')+'\n');});
    await assert.rejects(reopened.dismiss(),/PROGRAM_UPDATE_BUSY/);
    assert.equal((await reopened.snapshot()).candidate?.state,'unknown');
    assert.equal(JSON.parse(await readFile(join(f.root,'state.json'),'utf8')).candidate.id,prepared.candidate!.id);
  }finally{child.stdin.end('\n');await new Promise<void>(accept=>child.once('exit',()=>accept()));lines.close();reopened.close();}
});

test('program update API retains desktop, origin and browser execution boundaries',async()=>{
  const f=await fixture(),token=randomBytes(32).toString('hex');
  const app=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:54394,desktopToken:token,programUpdates:f.ports,runtimeInfo:{version:'0.56.0',packaged:true}});
  const headers={host:'127.0.0.1:54394',origin:'http://127.0.0.1:54394','x-desktop-session':token};
  try{
    assert.equal((await app.inject('/api/release/update/status')).statusCode,401);
    const body={manifest:envelope(),operationId:randomUUID()};
    assert.equal((await app.inject({method:'POST',url:'/api/release/update/prepare',headers:{...headers,origin:'https://other.example'},payload:body})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url:'/api/release/update/prepare',headers,payload:body})).json().candidate.state,'verified');
  }finally{await app.close();f.service.close();}
  const browser=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:54395,programUpdates:f.ports});
  try{assert.equal((await browser.inject({url:'/api/release/update/status',headers:{host:'127.0.0.1:54395'}})).json().available,false);}
  finally{await browser.close();}
});
