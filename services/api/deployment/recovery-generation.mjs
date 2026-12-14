import { randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

// Run on the Docker host after stopping all API/edge instances and before restoring a database.
// This directory belongs to deployment control and must remain outside the restored database volume.
const [directory, project, recoveryId] = process.argv.slice(2);
if (process.argv.length !== 5 || !directory || !isAbsolute(directory) || !/^[a-z0-9][a-z0-9_.-]{0,60}$/.test(project ?? '') || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/.test(recoveryId ?? '')) throw Error('Usage: node recovery-generation.mjs <absolute-control-directory> <compose-project> <unique-recovery-id>');
const inspected = spawnSync('docker', ['ps', '--filter', 'label=com.docker.compose.project=' + project, '--format', '{{.Label "com.docker.compose.service"}}'], { encoding: 'utf8' });
if (inspected.status !== 0) throw Error('DOCKER_STATE_UNAVAILABLE');
if (inspected.stdout.trim().split(/\r?\n/).some(service => service === 'api' || service === 'edge')) throw Error('RECOVERY_SERVICES_STILL_RUNNING');
const control = resolve(directory);
const info = await lstat(control);
if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o022))) throw Error('RECOVERY_DIRECTORY_PERMISSIONS_INVALID');
const inventory = spawnSync('docker',['ps','-a','--filter','label=com.docker.compose.project='+project,'--format','{{.ID}}|{{.Label "com.docker.compose.service"}}'],{encoding:'utf8'});
if(inventory.status!==0)throw Error('DEPLOYMENT_INVENTORY_UNAVAILABLE');
const containers=inventory.stdout.trim().split(/\r?\n/).map(line=>line.split('|'));
const apis=containers.filter(([,service])=>service==='api');
if(apis.length!==1||!containers.some(([,service])=>service==='edge'))throw Error('RECOVERY_DEPLOYMENT_NOT_IDENTIFIED');
const mounts=spawnSync('docker',['inspect','--format','{{json .Mounts}}',apis[0][0]],{encoding:'utf8'});
if(mounts.status!==0)throw Error('RECOVERY_MOUNT_UNAVAILABLE');
const actualControl=await realpath(control);
if(!JSON.parse(mounts.stdout).some(mount=>mount.Type==='bind'&&mount.Destination==='/run/duli-recovery'&&mount.RW===false&&resolve(mount.Source)===actualControl))throw Error('RECOVERY_GENERATION_MOUNT_MISMATCH');
const generationFile = resolve(control, 'generation'), receiptFile = resolve(control, 'recovery-' + recoveryId + '.json');
let previous;
try { previous = (await readFile(generationFile, 'utf8')).trim(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
if (previous && !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(previous)) throw Error('PREVIOUS_GENERATION_INVALID');
const generation = randomUUID();
const receipt = { recoveryId, project, previousGeneration: previous ?? null, generation, at: new Date().toISOString(), servicesStopped: true, status: 'ROTATION_PREPARED', actionRequired: 'Restore into the selected database, recreate API and edge, verify old sessions and requests fail, then establish new sync previews.' };
// Exclusive receipt prevents accidental repeated rotation with the same recovery id.
await writeFile(receiptFile, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o644 });
const temporary = resolve(dirname(generationFile), '.generation-' + recoveryId);
await writeFile(temporary, generation + '\n', { flag: 'wx', mode: 0o444, flush: true });
await rename(temporary, generationFile);
await writeFile(resolve(control,'recovery-'+recoveryId+'-applied.json'),JSON.stringify({...receipt,status:'GENERATION_ROTATED_RESTART_REQUIRED'},null,2)+'\n',{flag:'wx',mode:0o644,flush:true});
console.log(JSON.stringify({ ...receipt, status: 'GENERATION_ROTATED_RESTART_REQUIRED', generationFile, receiptFile }));
