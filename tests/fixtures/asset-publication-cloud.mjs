import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { dirname, join, resolve, sep, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WitnessClient } from '../../packages/recovery-witness/protocol.mjs';
import { createAssetEnvironment } from './asset-publication-environment.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const taskRoot = resolve(workspace, process.env.DULI_PUBLICATION_TEST_TASK ?? 'work/tasks/duli-server-s42-20261110');
if (!taskRoot.startsWith(resolve(workspace, 'work/tasks') + sep)) throw new Error('CLOUD_TASK_SCOPE_INVALID');
const evidence = join(taskRoot, 'evidence');
const image = 'sha256:37823bd074eb5f32311aa364fcaa2a68587db4816d56f300dc160e2f117e9557';
const task = basename(taskRoot);
if (!/^duli-server-s4[0-9](?:-r[1-9][0-9]*)?-[0-9]{8}$/.test(task)) throw new Error('CLOUD_TASK_SCOPE_INVALID');
const files = [
  'services/recovery-witness/server.mjs', 'services/recovery-witness/model.mjs',
  'services/recovery-witness/ledger.mjs', 'services/recovery-witness/asset-publication.mjs',
  'services/recovery-witness/schema.sql', 'services/asset-publication/server.mjs',
  'services/asset-publication/gateway.mjs', 'packages/recovery-witness/protocol.mjs',
  'packages/recovery-witness/asset-publication.mjs', 'packages/recovery-witness/exact-object.mjs', 'packages/recovery-witness/asset-acceptance.mjs',
  'packages/recovery-witness/cos-policy.mjs',
];
const sshOptions = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// stdout and stderr are deliberately not attached to errors or operation logs:
// SSH banners, SDK diagnostics and remote commands can contain sensitive data.
function program(command, args, { input, timeout = 45000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const timer = setTimeout(() => { child.kill(); done(new Error('CLOUD_COMMAND_TIMEOUT')); }, timeout);
    const done = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) reject(error); else resolvePromise(value);
    };
    child.once('error', () => done(new Error('CLOUD_COMMAND_FAILED')));
    child.stdout.on('data', part => { if (stdout.length < 2_000_000) stdout += part.toString(); });
    child.stderr.on('data', part => { if (stderr.length < 100_000) stderr += part.toString(); });
    child.once('close', code => code === 0 ? done(null, stdout) : done(new Error('CLOUD_COMMAND_FAILED')));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
const ssh = (command, input) => program('ssh', [...sshOptions, 'duli', command], { input });
const scp = (sources, destination) => program('scp', [...sshOptions, ...sources, `duli:${destination}`]);

async function freeLocalPort() {
  const server = createServer();
  await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
  const port = server.address().port;
  await new Promise((yes, no) => server.close(error => error ? no(error) : yes()));
  return port;
}
async function localOpen(port) {
  return await new Promise(resolvePromise => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(250);
    socket.once('connect', () => { socket.destroy(); resolvePromise(true); });
    socket.once('error', () => resolvePromise(false));
    socket.once('timeout', () => { socket.destroy(); resolvePromise(false); });
  });
}
function jsonMarker(output, marker) {
  const at = output.lastIndexOf(marker);
  if (at < 0) throw new Error('CLOUD_RESPONSE_INVALID');
  try { return JSON.parse(output.slice(at + marker.length).trim().split(/\r?\n/)[0]); }
  catch { throw new Error('CLOUD_RESPONSE_INVALID'); }
}

/** New test realm only. The local Anchor remains separate from the CVM Witness. */
export async function createCloudAssetEnvironment(owner = randomUUID(), options = {}) {
  const stsDirectory = options.stsDirectory ?? '/srv/duli/control/cos-acceptance/s41/private/sts-runtime';
  if (!['/srv/duli/control/cos-acceptance/s41/private/sts-runtime',
    '/srv/duli/control/cos-acceptance/s43/private/sts-runtime'].includes(stsDirectory))
    throw new Error('CLOUD_STS_SCOPE_INVALID');
  const local = await createAssetEnvironment(owner);
  try { await local.stopWitness(); }
  catch { await local.close(); throw new Error('CLOUD_LOCAL_STOP_FAILED'); }
  const realm = local.realm;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(realm)) {
    await local.close(); throw new Error('CLOUD_REALM_INVALID');
  }
  const name = `publication-s42-${realm}`;
  const root = `/srv/duli/control/publication-tests/${realm}`;
  const stage = `/home/ubuntu/duli-staging/s42-${realm}`;
  let tunnel, tunnelExit, tunnelFailure, forward, closed = false, closing, started = false;
  const cloud = { name, root, stage, forward: null };
  const log = async (code, status, metadata = {}) => appendFile(join(evidence, 'cloud-operations.jsonl'),
    JSON.stringify({ code, status, realm, image, metadata }) + '\n');
  const mark = async (code, fn, metadata = {}) => {
    try { const result = await fn(); await log(code, 'OK', metadata); return result; }
    catch (error) { await log(code, 'FAILED', metadata); throw error; }
  };

  const containerStatus = async () => {
    const script = `import json,subprocess,sys\nn=sys.argv[1]; realm=sys.argv[2]\nr=subprocess.run(['sudo','-n','docker','inspect','--type','container',n],capture_output=True,text=True)\nif r.returncode:\n if 'No such' in r.stderr: print('S42_STATUS_'+json.dumps('ABSENT'))\n else: sys.exit(1)\nelse:\n x=json.loads(r.stdout)[0]; l=x['Config'].get('Labels') or {}\n if x['Name']!='/'+n or l.get('cn.duli.task')!='${task}' or l.get('cn.duli.realm')!=realm: sys.exit(2)\n print('S42_STATUS_'+json.dumps('RUNNING' if x['State']['Running'] else 'STOPPED'))`;
    return jsonMarker(await ssh(`python3 -c ${quote(script)} ${quote(name)} ${quote(realm)}`), 'S42_STATUS_');
  };
  const removeContainer = async () => {
    const status = await containerStatus();
    if (status === 'RUNNING') await ssh(`sudo -n docker stop --time 10 ${quote(name)}`);
    if (status !== 'ABSENT') await ssh(`sudo -n docker rm ${quote(name)}`);
    started = false;
  };
  const stopTunnel = async () => {
    if (!tunnel) return;
    if (tunnel.exitCode === null && !tunnel.killed) tunnel.kill();
    const exited = await Promise.race([tunnelExit.then(() => true), pause(5000).then(() => false)]);
    if (!exited) { tunnel.kill('SIGKILL'); await Promise.race([tunnelExit, pause(3000)]); }
    if (tunnel.exitCode === null && !tunnel.signalCode) throw new Error('CLOUD_TUNNEL_STOP_FAILED');
    tunnel = null;
  };
  const cleanupKeys = async () => {
    // Only these freshly generated test files in this UUID's directories are removed.
    const keyNames = ['witness-signing-key.pem', 'witness-tls-key.pem', 'anchorWriter-signing-key.pem', 'target-signing-key.pem'];
    const paths = keyNames.flatMap(key => [`${stage}/private/${key}`, `${root}/private/keys/${key}`]);
    paths.push(`${stage}/private/config.json`, `${root}/private/config.json`);
    await ssh(`sudo -n rm -f -- ${paths.map(quote).join(' ')}`);
  };
  const close = () => closing ??= (async () => {
    if (closed) return;
    closed = true;
    let failed = false;
    for (const [code, action] of [['CONTAINER_CLEANUP', removeContainer], ['TUNNEL_CLEANUP', stopTunnel],
      ['TEST_KEYS_CLEANUP', cleanupKeys], ['LOCAL_ENV_CLEANUP', local.close]]) {
      try { await mark(code, action); }
      catch {
        try { await mark(`${code}_RETRY`, action); } catch { failed = true; }
      }
    }
    if (failed) throw new Error('CLOUD_CLEANUP_FAILED');
  })();

  const startContainer = async initialize => {
    const args = [
      'sudo', '-n', 'docker', 'run', '-d', '--name', name,
      '--label', `cn.duli.task=${task}`, '--label', `cn.duli.realm=${realm}`,
      '--network', 'host', '--read-only', '--user', '1000:1000', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--memory', '256m', '--memory-swap', '256m',
      '--cpus', '0.5', '--pids-limit', '64',
      '--mount', `type=bind,src=${root}/runtime,dst=/app/publication-runtime,readonly`,
      '--mount', `type=bind,src=${root}/private/keys,dst=/run/keys,readonly`,
      '--mount', `type=bind,src=${root}/private/config.json,dst=/run/config.json,readonly`,
      '--mount', `type=bind,src=${root}/data,dst=/data`,
      '--mount', `type=bind,src=${root}/evidence,dst=/evidence`,
      '--mount', `type=bind,src=${stsDirectory},dst=/run/duli-sts,readonly`,
      '--entrypoint', 'node', image, '/app/publication-runtime/services/asset-publication/server.mjs', '/run/config.json',
    ];
    if (initialize) args.push('--initialize-new');
    await ssh(args.map(quote).join(' '));
    started = true;
  };
  let assetClients;
  const waitWitness = async expectedBehind => {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (tunnelFailure || tunnel?.exitCode !== null || tunnel?.signalCode) throw new Error('CLOUD_TUNNEL_FAILED');
      try {
        await assetClients.business.call('asset.lookup', { realm, owner, intentId: randomUUID() });
        throw new Error('CLOUD_PROBE_UNEXPECTED_SUCCESS');
      } catch (error) {
        if (!expectedBehind && error?.code === 'ASSET_INTENT_NOT_FOUND') return;
        if (expectedBehind && error?.code === 'WITNESS_BEHIND_TRUSTED_ANCHOR') return;
        if (error?.code !== 'WITNESS_UNAVAILABLE') throw new Error('CLOUD_WITNESS_PROBE_FAILED');
      }
      await pause(250);
    }
    throw new Error('CLOUD_WITNESS_START_TIMEOUT');
  };
  const validateIsolation = async () => {
    const script = `import json,os,stat,subprocess,sys\nn,realm,root,image,stage,sts=sys.argv[1:]\nx=json.loads(subprocess.run(['docker','inspect','--type','container',n],capture_output=True,text=True,check=True).stdout)[0]\nh=x['HostConfig']; c=x['Config']; labels=c.get('Labels') or {}\nassert x['Image']==image and x['State']['Running'] and labels.get('cn.duli.task')=='${task}' and labels.get('cn.duli.realm')==realm\nassert c['User']=='1000:1000' and h['NetworkMode']=='host' and h['ReadonlyRootfs'] and 'ALL' in h['CapDrop']\nassert any(z.startswith('no-new-privileges') for z in h['SecurityOpt'])\nassert h['Memory']==268435456 and h['MemorySwap']==268435456 and h['NanoCpus']==500000000 and h['PidsLimit']==64\nm={v['Destination']:v for v in x['Mounts']}\nfor dst,source,rw in [('/app/publication-runtime',root+'/runtime',False),('/run/keys',root+'/private/keys',False),('/run/config.json',root+'/private/config.json',False),('/data',root+'/data',True),('/evidence',root+'/evidence',True),('/run/duli-sts',sts,False)]:\n assert m[dst]['Source']==source and m[dst]['RW']==rw\nfor path,uid,mode in [(root,0,0o700),(root+'/private',0,0o700),(root+'/private/keys',1000,0o500),(root+'/data',1000,0o700),(root+'/evidence',1000,0o700),(stage+'/private',1000,0o700)]:\n v=os.stat(path); assert v.st_uid==uid and stat.S_IMODE(v.st_mode)==mode\nfor key in ('witness-signing-key.pem','witness-tls-key.pem','anchorWriter-signing-key.pem','target-signing-key.pem'):\n v=os.stat(root+'/private/keys/'+key); assert v.st_uid==1000 and stat.S_IMODE(v.st_mode)==0o400\nfor p in (19081,19082):\n a=subprocess.run(['ss','-H','-ltn','sport','=',':'+str(p)],capture_output=True,text=True,check=True).stdout.splitlines()\n assert len(a)==1 and a[0].split()[3]=='127.0.0.1:'+str(p)`;
    await ssh(`sudo -n python3 -c ${quote(script)} ${[name, realm, root, image, stage, stsDirectory].map(quote).join(' ')}`);
  };

  const snapshot = async () => {
    if (closed || !started) throw new Error('CLOUD_NOT_RUNNING');
    const script = `import {DatabaseSync,backup} from 'node:sqlite';const d=new DatabaseSync('/data/witness.sqlite',{readOnly:true});try{await backup(d,'/data/before.sqlite')}finally{d.close()}`;
    await mark('SNAPSHOT', () => ssh(`sudo -n docker exec ${quote(name)} node --input-type=module -e ${quote(script)}`));
  };
  const restore = async () => {
    if (closed || !started) throw new Error('CLOUD_NOT_RUNNING');
    await mark('RESTORE_STOP', removeContainer);
    const archive = `/evidence/before-restore-${randomUUID()}.sqlite`;
    const script = `import {DatabaseSync,backup} from 'node:sqlite';const d=new DatabaseSync('/data/witness.sqlite',{readOnly:true});try{await backup(d,${JSON.stringify(archive)})}finally{d.close()}`;
    const auditArgs = ['sudo', '-n', 'docker', 'run', '--rm', '--label', `cn.duli.task=${task}`, '--label', `cn.duli.realm=${realm}`,
      '--network', 'none', '--read-only', '--user', '1000:1000',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '256m', '--memory-swap', '256m',
      '--cpus', '0.5', '--pids-limit', '64', '--mount', `type=bind,src=${root}/data,dst=/data`,
      '--mount', `type=bind,src=${root}/evidence,dst=/evidence`, '--entrypoint', 'node', image, '--input-type=module', '-e', script];
    await mark('RESTORE_AUDIT_BACKUP', () => ssh(auditArgs.map(quote).join(' ')), { archive });
    await mark('RESTORE_DATABASE', async () => {
      await ssh(`sudo -n test -f ${quote(`${root}/data/before.sqlite`)}`);
      await ssh(`sudo -n rm -f -- ${quote(`${root}/data/witness.sqlite-wal`)} ${quote(`${root}/data/witness.sqlite-shm`)}`);
      await ssh(`sudo -n install -m 0600 -o 1000 -g 1000 ${quote(`${root}/data/before.sqlite`)} ${quote(`${root}/data/witness.sqlite`)}`);
      await startContainer(false);
      await waitWitness(true);
      await validateIsolation();
    });
  };

  try {
    await mark('REMOTE_PREFLIGHT', async () => {
      const check = `import socket,subprocess,sys\ns=[]\nfor p in (19081,19082):\n x=socket.socket(); x.bind(('127.0.0.1',p)); s.append(x)\nsubprocess.run(['sudo','-n','docker','image','inspect',sys.argv[1]],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True)\nsubprocess.run(['sudo','-n','test','-d',sys.argv[2]],check=True)`;
      await ssh(`python3 -c ${quote(check)} ${quote(image)} ${quote(stsDirectory)}`);
    });

    await mark('STAGE_DIRECTORIES', async () => {
      const privateDirs = [stage, `${stage}/private`, `${stage}/runtime`, `${stage}/runtime/services`,
        `${stage}/runtime/services/recovery-witness`, `${stage}/runtime/services/asset-publication`,
        `${stage}/runtime/packages`, `${stage}/runtime/packages/recovery-witness`];
      await ssh(`sudo -n install -d -m 0700 -o ubuntu -g ubuntu ${privateDirs.map(quote).join(' ')}`);
      await ssh(`sudo -n install -d -m 0700 -o root -g root ${quote(root)} ${quote(`${root}/private`)}`);
      await ssh(`sudo -n install -d -m 0500 -o 1000 -g 1000 ${quote(`${root}/private/keys`)}`);
      await ssh(`sudo -n install -d -m 0700 -o 1000 -g 1000 ${quote(`${root}/data`)} ${quote(`${root}/evidence`)}`);
      await ssh(`sudo -n install -d -m 0755 -o root -g root ${['runtime', 'runtime/services', 'runtime/services/recovery-witness',
        'runtime/services/asset-publication', 'runtime/packages', 'runtime/packages/recovery-witness'].map(p => quote(`${root}/${p}`)).join(' ')}`);
    });

    await mark('STAGE_FILES', async () => {
      const keys = [local.keys.witness.privateKeyPath, local.paths.witnessTlsKey, local.keys.anchorWriter.privateKeyPath,
        local.keys.target.privateKeyPath, local.paths.witnessTlsCert, local.paths.anchorCa, local.paths.witnessCa];
      await scp(keys, `${stage}/private/`);
      for (const dir of ['services/recovery-witness', 'services/asset-publication', 'packages/recovery-witness'])
        await scp(files.filter(path => path.startsWith(dir + '/')).map(path => join(workspace, path)), `${stage}/runtime/${dir}/`);
      const cfg = structuredClone(local.configs.witness);
      Object.assign(cfg, { database: '/data/witness.sqlite', port: 19082, bind: '127.0.0.1',
        privateKeyPath: '/run/keys/witness-signing-key.pem', tlsKeyPath: '/run/keys/witness-tls-key.pem',
        tlsCertPath: '/run/keys/witness-tls-cert.pem', initializationMarkerPath: '/data/realm-created.json' });
      Object.assign(cfg.anchor, { endpoint: 'https://127.0.0.1:19081/', privateKeyPath: '/run/keys/anchorWriter-signing-key.pem', caPath: '/run/keys/anchor-ca.pem' });
      const writeConfig = `import pathlib,sys\np=pathlib.Path(sys.argv[1]); p.write_bytes(sys.stdin.buffer.read()); p.chmod(0o600)`;
      await ssh(`python3 -c ${quote(writeConfig)} ${quote(`${stage}/private/config.json`)}`, Buffer.from(JSON.stringify(cfg)));
      for (const source of keys) {
        const filename = source.split(/[\\/]/).at(-1);
        await ssh(`sudo -n install -m 0400 -o 1000 -g 1000 ${quote(`${stage}/private/${filename}`)} ${quote(`${root}/private/keys/${filename}`)}`);
      }
      await ssh(`sudo -n install -m 0400 -o 1000 -g 1000 ${quote(`${stage}/private/config.json`)} ${quote(`${root}/private/config.json`)}`);
      for (const file of files)
        await ssh(`sudo -n install -m 0444 -o root -g root ${quote(`${stage}/runtime/${file}`)} ${quote(`${root}/runtime/${file}`)}`);
    });

    await mark('RUNTIME_MANIFEST', async () => {
      const manifest = [];
      for (const file of files) {
        const sha256 = createHash('sha256').update(await readFile(join(workspace, file))).digest('hex');
        const output = await ssh(`sudo -n sha256sum ${quote(`${root}/runtime/${file}`)}`);
        if (!output.includes(sha256 + '  ' + `${root}/runtime/${file}`)) throw new Error('CLOUD_RUNTIME_HASH_MISMATCH');
        manifest.push({ file, sha256 });
      }
      await writeFile(join(evidence, 'cloud-runtime-manifest.json'), JSON.stringify({ realm, image, files: manifest }, null, 2) + '\n');
    }, { files: files.length });

    await mark('SSH_TUNNEL', async () => {
      forward = await freeLocalPort();
      cloud.forward = forward;
      tunnel = spawn('ssh', ['-N', ...sshOptions, '-o', 'ExitOnForwardFailure=yes',
        '-L', `127.0.0.1:${forward}:127.0.0.1:19082`,
        '-R', `127.0.0.1:19081:127.0.0.1:${local.configs.anchor.port}`, 'duli'],
      { windowsHide: true, stdio: 'ignore' });
      tunnelExit = new Promise(resolvePromise => {
        tunnel.once('error', () => { tunnelFailure = true; resolvePromise(); });
        tunnel.once('exit', () => resolvePromise());
      });
      for (let attempt = 0; attempt < 80; attempt++) {
        if (tunnelFailure || tunnel.exitCode !== null) throw new Error('CLOUD_TUNNEL_FAILED');
        if (await localOpen(forward)) return;
        await pause(100);
      }
      throw new Error('CLOUD_TUNNEL_FAILED');
    });

    const endpoint = `https://127.0.0.1:${forward}/`;
    const client = config => new WitnessClient({ ...config, endpoint });
    assetClients = { decision: client(local.configs.adminClient), coordinator: client(local.configs.coordinatorClient),
      business: client(local.configs.recoveredClient), gateway: client(local.configs.targetClient) };
    await mark('WITNESS_START', async () => { await startContainer(true); await waitWitness(false); }, { name, port: 19082 });
    await mark('WITNESS_ISOLATION', validateIsolation);

    const remote = async (codeFile, args = []) => {
      const path = resolve(codeFile), allowed = resolve(taskRoot, 'tmp') + sep;
      if (!path.startsWith(allowed) || !/^cloud-[a-z0-9-]+\.py$/.test(path.slice(allowed.length)) ||
          !Array.isArray(args) || args.some(value => typeof value !== 'string')) throw new Error('CLOUD_HELPER_INPUT_INVALID');
      return ssh(`python3 - ${args.map(quote).join(' ')}`, await readFile(path));
    };
    const clients = { ...local.clients, admin: assetClients.decision, coordinator: assetClients.coordinator,
      recovered: assetClients.business, target: assetClients.gateway };
    const configs = { ...local.configs, adminClient: { ...local.configs.adminClient, endpoint },
      coordinatorClient: { ...local.configs.coordinatorClient, endpoint }, recoveredClient: { ...local.configs.recoveredClient, endpoint },
      targetClient: { ...local.configs.targetClient, endpoint } };
    return { ...local, owner, realm, cloud, configs, clients, admin: clients.admin, client: clients.coordinator, assetClients,
      stopWitness: async () => { if (started) await mark('WITNESS_STOP', removeContainer); },
      startWitness: async () => {
        if (closed) throw new Error('CLOUD_NOT_RUNNING');
        if (!started) await mark('WITNESS_RESTART', async () => { await startContainer(false); await waitWitness(false); await validateIsolation(); });
      },
      snapshot, restore, remote, close,
      dispose: async () => { await close(); await local.dispose(); } };
  } catch (error) {
    try { await close(); } catch { throw new Error('CLOUD_SETUP_CLEANUP_FAILED'); }
    throw error;
  }
}
