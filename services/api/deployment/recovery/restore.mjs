import { randomUUID, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { docker, run, requireThat, privateDirectory, atomicJson, uuidPattern } from './windows-common.mjs';
import { verifyPackage } from './backup.mjs';
import { checkRestoredBusiness, requestLocalApi } from './drill-checks.mjs';

async function dock(args, options) { return (await run(docker, args, options)).toString('utf8').trim(); }
async function dockJson(args) { return JSON.parse(await dock(args)); }
export async function checkLocalDocker() {
  requireThat(!process.env.DOCKER_HOST || /^npipe:\/\//.test(process.env.DOCKER_HOST), 'REMOTE_DOCKER_REJECTED');
  let endpoint, info;
  try { endpoint = await dock(['context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}']); }
  catch { throw Error('DOCKER_DESKTOP_NOT_READY'); }
  requireThat(/^"npipe:\/\//.test(endpoint), 'REMOTE_DOCKER_REJECTED');
  try { info = await dockJson(['info', '--format', '{{json .}}']); }
  catch { throw Error('DOCKER_DESKTOP_NOT_READY'); }
  requireThat(info.OSType === 'linux' && ['x86_64', 'amd64'].includes(info.Architecture), 'DOCKER_PLATFORM_UNSUPPORTED');
  return { endpoint: JSON.parse(endpoint), platform: 'linux/amd64' };
}
export async function restoreDrill(directory, workRoot, { progress = console.log, exercise } = {}) {
  await checkLocalDocker();
  const drillId = randomUUID(), prefix = 'duli-s82-' + drillId, label = 'cn.duli.recovery=' + drillId;
  const temporary = join(resolve(workRoot), drillId);
  await privateDirectory(temporary);
  const data = join(temporary, 'decoded');
  const resources = [];
  const createdTags = [];
  let result, failure;
  const create = async (type, args) => {
    const name = type === 'container' ? args[args.indexOf('--name') + 1] : args.at(-1);
    const resource = { type, name };
    resources.push(resource);
    const commandArgs = type === 'container' ? [args[0], '--pull=never', ...args.slice(1)] : args;
    const id = await dock(commandArgs);
    requireThat(/^[a-zA-Z0-9_.-]+$/.test(id), 'DOCKER_RESOURCE_ID_INVALID');
    resource.id = id;
    return id;
  };
  try {
    progress('正在核对备份并解密到受保护的临时目录。');
    const { manifest, sealed } = await verifyPackage(directory, { outputDirectory: data, progress });
    // All authenticated bytes are verified before any Docker image or database write.
    for (const service of ['api', 'database', 'edge']) {
      const image = manifest.images[service];
      const old = await dock(['image', 'ls', '--filter', 'reference=' + image.archiveTag, '--format', '{{.ID}}']);
      requireThat(!old, 'RECOVERY_IMAGE_TAG_ALREADY_PRESENT');
      const existingIds = (await dock(['image', 'ls', '--all', '--no-trunc', '--quiet'])).split(/\r?\n/);
      const preexisting = existingIds.includes(image.imageID);
      if (preexisting) {
        const original = (await dockJson(['image', 'inspect', image.imageID]))[0];
        requireThat(original.RepoTags?.length > 0, 'EXISTING_DANGLING_IMAGE_REQUIRES_TAG');
      }
      createdTags.push({ tag: image.archiveTag, imageID: image.imageID, preexisting });
      await dock(['image', 'load', '--input', join(data, image.archivePath)], { timeout: 600000 });
      const inspected = (await dockJson(['image', 'inspect', image.archiveTag]))[0];
      requireThat(inspected.Id === image.imageID && inspected.Os === 'linux' && inspected.Architecture === 'amd64', 'LOADED_IMAGE_ID_MISMATCH');
    }
    const network = await create('network', ['network', 'create', '--internal', '--label', label, prefix]);
    const volume = await create('volume', ['volume', 'create', '--label', label, prefix + '-pg']);
    const objectVolume = await create('volume', ['volume', 'create', '--label', label, prefix + '-objects']);
    const controlVolume = await create('volume', ['volume', 'create', '--label', label, prefix + '-control']);
    const generation = randomUUID(), pgSecret = join(temporary, 'pg-secret');
    await mkdir(pgSecret);
    const credentials = Object.fromEntries(['postgres', 'identity', 'app', 'worker', 'scheduler', 'adminKey', 'objectKey'].map(key => [key, randomBytes(32).toString('hex')]));
    await writeFile(join(pgSecret, 'postgres-password'), credentials.postgres, { flag: 'wx' });
    // Docker Desktop exposes Windows bind files as 0777. Create the separate
    // generation/key volume inside Linux so the normal API permission check holds.
    const initializeControl = `
      const fs = require('node:fs');
      let input = '';
      process.stdin.on('data', chunk => { input += chunk; });
      process.stdin.on('end', () => {
        const files = JSON.parse(input);
        for (const [name, value] of Object.entries(files)) {
          fs.writeFileSync('/control/' + name, value + '\\n', { flag: 'wx', mode: 0o444 });
          fs.chmodSync('/control/' + name, 0o444);
        }
        fs.chmodSync('/control', 0o555);
        process.stdout.write('CONTROL_READY');
      });
    `;
    const controlInit = await create('container', ['create','--name',prefix+'-control-init','--label',label,'--network','none',
      '--interactive','--user','0','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','128m','--pids-limit','32',
      '--mount','type=volume,src='+controlVolume+',dst=/control','--entrypoint','node',manifest.images.api.imageID,'-e',initializeControl]);
    requireThat(await dock(['start','--attach','--interactive',controlInit], { input: JSON.stringify({ generation, 'admin.key': credentials.adminKey }) }) === 'CONTROL_READY', 'CONTROL_VOLUME_INITIALIZATION_FAILED');
    const database = await create('container', ['create', '--name', prefix + '-pg', '--label', label, '--network', network,
      '--network-alias', 'database', '--memory', '768m', '--memory-swap', '768m', '--cpus', '1', '--pids-limit', '128',
      '--security-opt', 'no-new-privileges', '--log-opt', 'max-size=10m', '--log-opt', 'max-file=2',
      '--mount', 'type=volume,src=' + volume + ',dst=/var/lib/postgresql',
      '--mount', 'type=bind,src=' + pgSecret + ',dst=/run/duli-recovery,readonly',
      '-e', 'POSTGRES_DB=cpa_platform', '-e', 'POSTGRES_PASSWORD_FILE=/run/duli-recovery/postgres-password',
      manifest.images.database.imageID, 'postgres', '-c', 'shared_buffers=128MB', '-c', 'max_connections=32', '-c', 'max_parallel_workers_per_gather=0']);
    await dock(['start', database]);
    const sql = async statement => {
      const raw = await dock(['exec', '-i', database, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'cpa_platform'], { input: statement });
      return raw;
    };
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try { await sql('SELECT 1;'); ready = true; break; } catch { await new Promise(accept => setTimeout(accept, 500)); }
    }
    requireThat(ready, 'RESTORE_DATABASE_NOT_READY');
    for (const role of ['identity', 'app', 'worker', 'scheduler']) {
      await sql(`CREATE ROLE cpa_${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${credentials[role]}';`);
    }
    // Migration 020 grants fixed capabilities to this non-login role.
    // pg_dump preserves its object ACLs but omits cluster-level role creation.
    await sql('CREATE ROLE cpa_protected NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS;');
    progress('正在恢复数据库，随后核对全部表及权限。');
    await dock(['exec', '-i', database, 'pg_restore', '-U', 'postgres', '-d', 'cpa_platform', '--exit-on-error', '--single-transaction'],
      { input: createReadStream(join(data, 'database.dump')), timeout: 600000 });
    const migrations = JSON.parse(await sql("SELECT json_agg(json_build_object('version',version,'sha256',sha256) ORDER BY version) FROM public.schema_migrations;"));
    requireThat(isDeepStrictEqual(migrations, manifest.database.migrations), 'RESTORED_MIGRATIONS_MISMATCH');
    const tableQueries = Object.keys(manifest.database.tables).map(name => {
      requireThat(/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/.test(name), 'TABLE_NAME_INVALID');
      return `SELECT '${name}' AS name,json_build_object('rows',(SELECT count(*) FROM ${name}), 'rls',relrowsecurity,'forceRls',relforcerowsecurity,'owner',pg_get_userbyid(relowner)) AS value FROM pg_class WHERE oid='${name}'::regclass`;
    });
    const tables = JSON.parse(await sql('SELECT json_object_agg(name,value) FROM (' + tableQueries.join(' UNION ALL ') + ') checked_tables;'));
    requireThat(isDeepStrictEqual(tables, manifest.database.tables), 'RESTORED_TABLES_MISMATCH');
    const roles = JSON.parse(await sql("SELECT json_agg(json_build_object('name',rolname,'superuser',rolsuper,'createRole',rolcreaterole,'createDb',rolcreatedb,'bypassRls',rolbypassrls,'inherit',rolinherit) ORDER BY rolname) FROM pg_roles WHERE rolname IN ('cpa_identity','cpa_app','cpa_worker','cpa_scheduler');"));
    requireThat(roles.length === 4 && roles.every(role => !role.superuser && !role.createRole && !role.createDb && !role.bypassRls && !role.inherit), 'RESTORED_ROLE_PRIVILEGES_INVALID');
    requireThat(await sql("SELECT NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE roleid=pg_roles.oid OR member=pg_roles.oid) FROM pg_roles WHERE rolname='cpa_protected';") === 't', 'PROTECTED_ROLE_PRIVILEGES_INVALID');
    requireThat(await sql("SELECT has_table_privilege('cpa_app','learning.notes','SELECT') AND NOT has_table_privilege('cpa_app','identity.users','SELECT');") === 't', 'RESTORED_APP_GRANTS_INVALID');
    requireThat(await sql('SELECT enforced FROM governance.admin_login_policy WHERE singleton;') === 't', 'ADMIN_POLICY_NOT_RESTORED');
    const envFile = join(temporary, 'api.env');
    const env = { NODE_ENV: 'production', PORT: '4317', API_BIND_ADDRESS: '0.0.0.0', PUBLIC_ORIGIN: 'https://recovery.duli.invalid',
      DULI_CONTROL_SCOPE: 'account-learning', DULI_SYNC_GENERATION_FILE: '/run/duli-recovery/generation',
      DULI_ADMIN_CONTROL_KEY_FILE: '/run/duli-recovery/admin.key', DULI_ADMIN_CONTROL_SOCKET: '/tmp/admin.sock',
      OBJECT_ENCRYPTION_KEY: credentials.objectKey, OBJECT_DIRECTORY: '/var/lib/duli/objects', DISABLE_WORKER: '1',
      SCHEDULER_DATABASE_URL: '', DULI_OFFICE_SANDBOX: 'off', NODE_OPTIONS: '--max-old-space-size=384', UV_THREADPOOL_SIZE: '2' };
    for (const role of ['identity', 'app', 'worker']) env[role.toUpperCase() + '_DATABASE_URL'] = `postgresql://cpa_${role}:${credentials[role]}@database:5432/cpa_platform`;
    await writeFile(envFile, Object.entries(env).map(([key, value]) => key + '=' + value).join('\n') + '\n', { flag: 'wx' });
    const apiArgs = ['create', '--name', prefix + '-api', '--label', label, '--network', network,
      '--env-file', envFile, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m', '--mount', 'type=volume,src=' + controlVolume + ',dst=/run/duli-recovery,readonly',
      '--mount', 'type=volume,src=' + objectVolume + ',dst=/var/lib/duli',
      '--memory', '768m', '--memory-swap', '768m', '--cpus', '1.5', '--pids-limit', '128',
      '--log-opt', 'max-size=10m', '--log-opt', 'max-file=2', manifest.images.api.imageID];
    const api = await create('container', apiArgs);
    await dock(['start', api]);
    let apiState, health;
    for (let i = 0; i < 60; i++) {
      apiState = (await dockJson(['inspect', api]))[0];
      if (!apiState.State.Running) {
        const logs = await dock(['logs','--tail','20',api], { includeStderr: true, allowFailure: true });
        const probeArgs = [...apiArgs]; probeArgs[probeArgs.indexOf('--name') + 1] = prefix + '-startup-check';
        probeArgs.push('node', '-e', `
          require('./services/api/src/main.js').createApplication().then(async runtime => {
            await runtime.close();
            process.stdout.write('STARTUP_OK');
            process.exit(0);
          }).catch(error => {
            process.stdout.write('DULI_STARTUP_ERROR=' + JSON.stringify({ message: error.message, code: error.code }));
            process.exit(1);
          });
        `);
        const probe = await create('container', probeArgs);
        const diagnostic = await dock(['start','--attach',probe], { includeStderr: true, allowFailure: true });
        const error = Error('RESTORE_API_EXITED_BEFORE_PORT_READY');
        error.diagnostic = JSON.stringify({ exitCode: apiState.State.ExitCode, runtimeError: apiState.State.Error, startupLog: logs.slice(-12000), diagnostic: diagnostic.slice(-4096) });
        for (const value of Object.values(credentials)) error.diagnostic = error.diagnostic.replaceAll(value,'[REDACTED]');
        throw error;
      }
      try { const response = await requestLocalApi(dock,api,'/health');
        if (response.status === 200) { health = response.body; break; }
      } catch {}
      await new Promise(accept => setTimeout(accept, 500));
    }
    requireThat(health?.syncGeneration === generation && generation !== manifest.source.generation && health.releaseId === manifest.source.releaseId, 'RESTORED_API_HEALTH_INVALID');
    const mountedFiles = JSON.parse(await dock(['exec', api, 'node', '-e', "process.stdout.write(JSON.stringify(require('node:fs').readdirSync('/run/duli-recovery').sort()))"]));
    requireThat(isDeepStrictEqual(mountedFiles, ['admin.key','generation']), 'API_CONTROL_MOUNT_CONTAINS_EXTRA_SECRETS');
    const net = (await dockJson(['network', 'inspect', network]))[0];
    const dbState = (await dockJson(['inspect', database]))[0];
    requireThat(net.Internal === true && !Object.values(dbState.NetworkSettings.Ports ?? {}).some(Boolean) &&
      !Object.values(apiState.NetworkSettings.Ports ?? {}).some(Boolean) &&
      Object.keys(apiState.NetworkSettings.Networks).length === 1 && Object.keys(dbState.NetworkSettings.Networks).length === 1 &&
      !apiState.HostConfig.Privileged && apiState.HostConfig.ReadonlyRootfs && apiState.Mounts.every(m => !m.Destination.includes('docker.sock')),
    'RESTORE_ISOLATION_INVALID');
    const context = { api, database, sql, dock, generation, manifest, credentials };
    const business = await checkRestoredBusiness(context);
    const extra = exercise ? await exercise(context) : {};
    result = { status: 'RESTORE_DRILL_PASS', drillId, backupId: sealed.backupId, generation,
      sourceGeneration: manifest.source.generation, releaseId: manifest.source.releaseId, migrations: migrations.length,
      tablesVerified: Object.keys(tables).length, users: tables['identity.users'].rows,
      adminCodeRequired: true, rolesVerified: roles.length + 1, containerLoopbackOnly: true, publishedPorts: 0, noEgress: true,
      packageOnlyImages: true, atUtc: new Date().toISOString(), ...business, ...extra };
  } catch (error) { failure = error; }
  finally {
    const cleanup = [];
    for (const item of resources.reverse()) {
      try {
        const inventoryArgs = item.type === 'container' ? ['ps', '--all', '--format', '{{.Names}}'] : [item.type, 'ls', '--format', '{{.Name}}'];
        const names = (await dock(inventoryArgs)).split(/\r?\n/);
        if (!names.includes(item.name)) { cleanup.push({ ...item, removed: true, alreadyAbsent: true }); continue; }
        const inspected = (await dockJson([item.type, 'inspect', item.name]))[0];
        const labels = item.type === 'container' ? inspected.Config.Labels : inspected.Labels;
        requireThat(labels?.['cn.duli.recovery'] === drillId, 'CLEANUP_RESOURCE_LABEL_MISMATCH');
        requireThat(!item.id || (inspected.Id ?? inspected.Name) === item.id, 'CLEANUP_RESOURCE_ID_MISMATCH');
        await dock(item.type === 'container' ? ['rm', '--force', '--volumes', item.name] : [item.type, 'rm', item.name]);
        cleanup.push({ ...item, removed: true });
      } catch { cleanup.push({ ...item, removed: false }); }
    }
    for (const item of createdTags) {
      try {
        const exists = await dock(['image', 'ls', '--filter', 'reference=' + item.tag, '--format', '{{.ID}}']);
        if (exists) {
          const actual = (await dockJson(['image', 'inspect', item.tag]))[0];
          requireThat(actual.Id === item.imageID, 'CLEANUP_IMAGE_ID_MISMATCH');
          requireThat(!item.preexisting || actual.RepoTags.some(tag => tag !== item.tag), 'CLEANUP_EXISTING_IMAGE_LAST_TAG');
          await dock(['image', 'rm', item.tag]);
        }
        cleanup.push({ type: 'private-image-tag', ...item, removed: true });
      } catch { cleanup.push({ type: 'private-image-tag', ...item, removed: false }); }
    }
    // Delete only this invocation's verified UUID directory under the selected work root.
    requireThat(uuidPattern.test(drillId) && temporary === join(resolve(workRoot), drillId), 'CLEANUP_PATH_INVALID');
    try { await rm(temporary, { recursive: true, force: true }); cleanup.push({ type: 'private-plaintext', removed: true }); }
    catch { cleanup.push({ type: 'private-plaintext', removed: false }); }
    const complete = cleanup.every(item => item.removed);
    await atomicJson(join(resolve(workRoot), 'drill-' + drillId + '.json'), {
      ...(result ?? { status: 'FAIL', drillId, code: /^[A-Z0-9_.-]+$/.test(failure?.message ?? '') ? failure.message : 'DRILL_FAILED' }),
      ...(!complete ? { status: 'CLEANUP_REQUIRED' } : {}), cleanup });
    if (!complete) throw Error('RESTORE_CLEANUP_REQUIRES_ATTENTION');
  }
  if (failure) throw failure;
  return result;
}
