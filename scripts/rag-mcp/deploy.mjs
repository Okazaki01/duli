import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync, unlinkSync, statSync} from 'node:fs';
import {resolve,join,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import YAML from 'yaml';

const root=fileURLToPath(new URL('../../',import.meta.url));
const task=resolve(process.argv[2] || join(root,'work/tasks/duli-access-20261123'));
const build=join(root,'services/knowledge/rag-mcp'), scratch=join(task,'tmp','mcp-release');
const registry=process.env.DULI_RAG_REGISTRY||'registry.example.com/duli/duli-rag-mcp';
const evidence=join(task,'evidence','mcp-deployment.json');
mkdirSync(scratch,{recursive:true}); mkdirSync(join(task,'evidence'),{recursive:true});
const args=['-T','-o','BatchMode=yes','-o','ConnectTimeout=10','-o','LogLevel=ERROR'];
const run=(cmd,argv,opts={})=>execFileSync(cmd,argv,{encoding:'utf8',windowsHide:true,
  stdio:['ignore','pipe','pipe'],maxBuffer:8*1024*1024,...opts}).trim();
const remote=(cmd)=>run('ssh',[...args,process.env.DULI_SSH_HOST||'duli-server',cmd]);
const hash=b=>createHash('sha256').update(b).digest('hex');
function runBuild() {
  run('docker',['build','--platform','linux/amd64','-t','duli-internal-rag:1.0.0',build],{timeout:240000});
  const id=run('docker',['image','inspect','--format','{{.Id}}','duli-internal-rag:1.0.0']);
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw Error('unexpected local image identity');
  return id;
}
let stage='';
try {
  const id=runBuild(), tag=registry+':pilot-'+id.slice(7,23);
  run('docker',['tag',id,tag]);
  // OpenSSH derives the signing fingerprint during normal authentication. Only this public fingerprint is retained.
  const handshake=execFileSyncSafeTrace();
  const archive=join(scratch,'image.tar');
  run('docker',['save','-o',archive,tag],{timeout:120000});
  const imageBytes=statSync(archive).size;
  stage=remote('umask 077 && mktemp -d /tmp/duli-rag-release.XXXXXXXX');
  if (!/^\/tmp\/duli-rag-release\.[a-zA-Z0-9]+$/.test(stage)) throw Error('unexpected server staging directory');
  console.log('Uploading the Windows-built image');
  run('scp',['-q','-o','BatchMode=yes',archive,'duli:'+stage+'/image.tar'],{timeout:300000});
  remote('sudo -n docker load -i '+stage+'/image.tar');
  remote('sudo -n docker push '+tag);
  const ref=remote('sudo -n docker image inspect --format \'{{range .RepoDigests}}{{println .}}{{end}}\' '+tag).split(/\s+/)
    .find(x=>x.startsWith(registry+'@sha256:')&&/sha256:[a-f0-9]{64}$/.test(x));
  if (!ref) throw Error('TCR immutable digest missing');
  const compose=YAML.parse(readFileSync(join(build,'compose.yaml'),'utf8'));
  const service=compose.services['duli-rag']; delete service.build; service.image=ref;
  writeFileSync(join(scratch,'compose.json'),JSON.stringify(compose,null,2)+'\n');
  const inputs=[join(scratch,'compose.json'),join(build,'bridge.py'),join(root,'scripts/rag-mcp/install.sh')];
  for (const file of inputs.slice(1)) writeFileSync(join(scratch,basename(file)),readFileSync(file,'utf8').replace(/\r\n/g,'\n'));
  const files=inputs.map(p=>basename(p));
  writeFileSync(join(scratch,'files.sha256'),files.map(n=>hash(readFileSync(join(scratch,n)))+'  '+n).join('\n')+'\n');
  run('scp',['-q','-o','BatchMode=yes',...files.concat('files.sha256').map(n=>join(scratch,n)),'duli:'+stage+'/']);
  const result=remote('sudo -n sh '+stage+'/install.sh '+stage+' '+ref+' '+handshake);
  if (!result.includes('health=healthy network=none readonly=true') || !result.includes('socket_mode=660')) throw Error('server health or isolation mismatch');
  writeFileSync(evidence,JSON.stringify({at:new Date().toISOString(),host:'DULI-SH-CORE-01',localImageId:id,
    tag,ref,imageBytes,sshPrincipal:'duli-rag-reader',result},null,2)+'\n');
  console.log(ref+'\n'+result);
  unlinkSync(archive);
} catch(error) {
  // An SSH banner can include an ephemeral login URL. Print only tool errors needed to diagnose deployment.
  const errors=String(error.stderr??'').split(/\r?\n/).filter(s=>/denied|unauthorized|error|not found|refused|unhealthy|failed|existing reader|key not uniquely|restrictions/i.test(s)&&!s.includes('://')).slice(-8);
  console.error('MCP deployment failed:',errors.join('\n')||String(error.message??error).split('\n')[0]);process.exitCode=1;
} finally {
  if (/^\/tmp\/duli-rag-release\.[a-zA-Z0-9]+$/.test(stage)) {
    try {remote('cd '+stage+' && rm -f -- image.tar bridge.py install.sh files.sha256 compose.json && cd / && rmdir '+stage);}
    catch {console.error('Server staging cleanup pending: '+stage);process.exitCode=1;}
  }
}

function execFileSyncSafeTrace() {
  // Spawn, capture in memory and immediately discard SSH diagnostics; do not save raw debug output.
  const {stderr,status}=spawnSync('ssh',['-T','-vvv','-o','ControlMaster=no','-o','ControlPath=none','-o','BatchMode=yes','duli','true'],
    {encoding:'utf8',windowsHide:true,timeout:20000});
  const fingerprint=/sign_and_send_pubkey: signing using [^\s]+ (SHA256:[A-Za-z0-9+/]+)/.exec(stderr)?.[1];
  if (status!==0||!fingerprint) throw Error('could not match the existing maintenance public identity');
  return fingerprint;
}
