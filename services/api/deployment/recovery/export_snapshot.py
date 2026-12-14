#!/usr/bin/env python3
"""Export one account-learning recovery point to an encrypted, private repo.

The caller supplies the per-repository password on stdin.  Commands have fixed
arguments, discard stderr, and never print their environment or private data.
"""

import argparse
import ctypes
import datetime as dt
import errno
import hashlib
import json
import os
import pathlib
import re
import select
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tarfile
import time
import uuid


HERE = pathlib.Path(os.path.abspath(__file__)).parent
PROTOCOL_FILE = HERE / 'protocol.json'
SOURCE_ID = 'DULI-SH-CORE-01'
SOURCE_TARGET = os.environ.get('DULI_RECOVERY_SOURCE_TARGET', '203.0.113.10')
PROJECT = 'duli-control-nonprod'
HEX64 = re.compile(r'^[0-9a-f]{64}$')
IMAGE_ID = re.compile(r'^sha256:[0-9a-f]{64}$')
SNAPSHOT_TOKEN = re.compile(r'^[0-9A-F]{8}-[0-9A-F]{8}-[0-9]+$')
SAFE_NAME = re.compile(r'^[a-zA-Z0-9_.-]{1,100}$')
BASE_ENV = {'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            'LANG': 'C.UTF-8', 'HOME': '/root'}
MAX_JSON = 16 * 1024 * 1024
COMMAND_TIMEOUT = 900
BACKUP_TIMEOUT = 7200


class ExportError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(',', ':')).encode('utf-8')


def utc_now():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')


def parse_uuid(value):
    try:
        parsed = str(uuid.UUID(value))
    except (ValueError, TypeError, AttributeError):
        raise ExportError('INVALID_BACKUP_ID')
    if value != parsed:
        raise ExportError('INVALID_BACKUP_ID')
    return parsed


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate key')
        result[key] = value
    return result


def parse_request(raw, backup_id):
    if (len(raw) > 4096 or raw.count(b'\n') > 1 or (b'\n' in raw and not raw.endswith(b'\n'))
            or (b'\r' in raw and (not raw.endswith(b'\r\n') or b'\r' in raw[:-2]))):
        raise ExportError('INVALID_REQUEST')
    try:
        value = json.loads(raw.decode('utf-8'), object_pairs_hook=unique_object)
        if not isinstance(value, dict) or set(value) != {'backupId', 'password'}:
            raise ValueError('invalid fields')
        if value['backupId'] != backup_id or not isinstance(value['password'], str):
            raise ValueError('invalid request')
        if not HEX64.fullmatch(value['password']):
            raise ValueError('invalid password')
        return value['password']
    except (ValueError, UnicodeDecodeError, KeyError, TypeError):
        raise ExportError('INVALID_REQUEST')


def load_protocol(path=PROTOCOL_FILE):
    try:
        data = json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=unique_object)
    except (OSError, ValueError, UnicodeDecodeError):
        raise ExportError('PROTOCOL_INVALID')
    expected = {
        'protocol': 'duli-restic-recovery-v1', 'version': 1, 'sourceId': SOURCE_ID,
        'sourceTarget': SOURCE_TARGET, 'controlScope': 'account-learning',
        'resticVersion': '0.19.1', 'resticBinary': '/usr/local/lib/duli-recovery/restic',
        'stateRoot': '/srv/duli/recovery/exports', 'stagingRoot': '/srv/duli/recovery/staging',
        'transferRoot': '/home/ubuntu/duli-recovery-transfer',
        'maintenanceLock': '/var/lib/duli-maintenance/maintenance.lock',
        'manifestFile': 'recovery-manifest.json', 'maxManifestBytes': 1048576,
        'requiredDataFiles': ['database.dump', 'images/api.tar', 'images/database.tar', 'images/edge.tar'],
        'containers': {'api': 'duli-control-nonprod-api-1',
                       'database': 'duli-control-nonprod-database-1',
                       'edge': 'duli-control-nonprod-edge-1'},
        'excludedDomains': ['object-files', 'production-root', 'tls-identity', 'host-os'],
    }
    if data != expected:
        raise ExportError('PROTOCOL_INVALID')
    return data


def check_dir(path, uid=0, exact_mode=None):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or info.st_mode & 0o022:
        raise ExportError('DIRECTORY_UNSAFE')
    if exact_mode is not None and stat.S_IMODE(info.st_mode) != exact_mode:
        raise ExportError('DIRECTORY_UNSAFE')


def check_ancestors(path, ubuntu_uid=None):
    path = pathlib.Path(path)
    if not path.is_absolute() or '..' in path.parts:
        raise ExportError('DIRECTORY_UNSAFE')
    current = pathlib.Path('/')
    check_dir(current)
    for component in path.parts[1:]:
        current /= component
        uid = ubuntu_uid if ubuntu_uid is not None and current == pathlib.Path('/home/ubuntu') else 0
        check_dir(current, uid)


def ensure_root_directory(path, mode=0o700):
    path = pathlib.Path(path)
    current = pathlib.Path('/')
    for component in path.parts[1:]:
        current /= component
        try:
            current.mkdir(mode=mode if current == path else 0o755)
        except FileExistsError:
            pass
        check_dir(current, exact_mode=mode if current == path else None)


def ensure_transfer_root(path, ubuntu_uid):
    path = pathlib.Path(path)
    check_ancestors(path.parent, ubuntu_uid)
    try:
        path.mkdir(mode=0o755)
        os.chmod(path, 0o755)
    except FileExistsError:
        pass
    check_dir(path, exact_mode=0o755)


def check_regular(path, uid=0, writable_mask=0o022, max_size=None):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_mode & writable_mask
            or info.st_nlink != 1 or (max_size is not None and info.st_size > max_size)):
        raise ExportError('FILE_UNSAFE')
    return info


def digest_file(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def rename_noreplace(source, target):
    """Commit a directory without replacing a concurrently created path."""
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        renameat2 = libc.renameat2
        renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        renameat2.restype = ctypes.c_int
        result = renameat2(-100, os.fsencode(source), -100, os.fsencode(target), 1)
        if result != 0:
            number = ctypes.get_errno()
            if number == errno.EEXIST:
                raise ExportError('COMMIT_TARGET_EXISTS')
            raise OSError(number, 'renameat2 failed')
    except AttributeError:
        raise ExportError('ATOMIC_COMMIT_UNAVAILABLE')


def atomic_write(path, data, mode=0o600):
    temp = path.with_name(path.name + '.partial')
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), mode)
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, path)
        sync_dir(path.parent)
    except BaseException:
        try:
            temp.unlink()
        except OSError:
            pass
        raise


def read_json(path, limit=MAX_JSON):
    check_regular(path, max_size=limit)
    try:
        return json.loads(path.read_bytes(), object_pairs_hook=unique_object)
    except (ValueError, UnicodeDecodeError):
        raise ExportError('METADATA_INVALID')


def run_command(args, code, timeout=COMMAND_TIMEOUT, env=None, stdin=None, stdout=subprocess.PIPE):
    """Wait for our process group and kill it on timeout; never expose stderr."""
    try:
        process = subprocess.Popen(args, stdin=stdin, stdout=stdout, stderr=subprocess.DEVNULL,
                                   env=env or BASE_ENV, start_new_session=True)
    except OSError:
        raise ExportError(code)
    try:
        if stdout == subprocess.PIPE:
            chunks, length = [], 0
            deadline = time.monotonic() + timeout
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise ExportError(code + '_TIMEOUT')
                ready, _, _ = select.select([process.stdout], [], [], min(remaining, 1))
                if ready:
                    block = os.read(process.stdout.fileno(), 65536)
                    if not block:
                        break
                    length += len(block)
                    if length > MAX_JSON:
                        raise ExportError(code)
                    chunks.append(block)
                elif process.poll() is not None:
                    break
            process.wait(timeout=max(1, deadline - time.monotonic()))
            output = b''.join(chunks)
        else:
            output, _ = process.communicate(timeout=timeout)
    except BaseException as error:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.communicate()
        if isinstance(error, subprocess.TimeoutExpired):
            raise ExportError(code + '_TIMEOUT')
        raise
    if process.returncode != 0:
        raise ExportError(code)
    return output


def command_json(args, code, **kwargs):
    try:
        return json.loads(run_command(args, code, **kwargs))
    except (ValueError, UnicodeDecodeError, TypeError):
        raise ExportError(code)


class PgSession:
    """One psql connection holds the migration lock and exported MVCC snapshot."""

    def __init__(self, container):
        self.process = subprocess.Popen(
            ['docker', 'exec', '-i', container, 'timeout', '--signal=TERM', '--kill-after=5',
             str(BACKUP_TIMEOUT), 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
             '-U', 'postgres', '-d', 'cpa_platform'],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=BASE_ENV, start_new_session=True, bufsize=0)
        self.buffer = b''

    def query(self, sql, timeout=COMMAND_TIMEOUT):
        marker = '__DULI_' + uuid.uuid4().hex + '__'
        try:
            self.process.stdin.write((sql + '\n\\echo ' + marker + '\n').encode('utf-8'))
            self.process.stdin.flush()
        except (OSError, ValueError):
            raise ExportError('DATABASE_SESSION_FAILED')
        deadline = time.monotonic() + timeout
        marker_bytes = marker.encode('ascii')
        while True:
            pos = self.buffer.find(marker_bytes + b'\n')
            if pos >= 0:
                output = self.buffer[:pos].strip()
                self.buffer = self.buffer[pos + len(marker_bytes) + 1:]
                try:
                    return json.loads(output) if output else None
                except (ValueError, UnicodeDecodeError):
                    raise ExportError('DATABASE_METADATA_INVALID')
            if len(self.buffer) > MAX_JSON:
                raise ExportError('DATABASE_METADATA_INVALID')
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ExportError('DATABASE_SESSION_TIMEOUT')
            ready, _, _ = select.select([self.process.stdout], [], [], min(remaining, 1))
            if ready:
                part = os.read(self.process.stdout.fileno(), 65536)
                if not part:
                    raise ExportError('DATABASE_SESSION_FAILED')
                self.buffer += part
            elif self.process.poll() is not None:
                raise ExportError('DATABASE_SESSION_FAILED')

    def start(self):
        result = self.query("SET statement_timeout='30s'; SELECT pg_advisory_lock(20261102); "
                            "SET statement_timeout='900s'; "
                            "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; "
                            "SELECT json_build_object('snapshot',pg_export_snapshot());", timeout=45)
        token = result.get('snapshot') if isinstance(result, dict) else None
        if not isinstance(token, str) or not SNAPSHOT_TOKEN.fullmatch(token):
            raise ExportError('DATABASE_SNAPSHOT_INVALID')
        return token

    def close(self):
        try:
            if self.process.poll() is None:
                try:
                    self.process.stdin.write(b'ROLLBACK;\n\\q\n')
                    self.process.stdin.flush()
                    self.process.wait(timeout=10)
                except (OSError, subprocess.TimeoutExpired):
                    os.killpg(self.process.pid, signal.SIGKILL)
                    self.process.wait()
        finally:
            for stream in (self.process.stdin, self.process.stdout):
                if stream:
                    stream.close()


TABLES_SQL = r"""
SELECT coalesce(json_agg(json_build_object('schema',n.nspname,'name',c.relname,
  'qualifiedName',format('%I.%I',n.nspname,c.relname),'rls',c.relrowsecurity,
  'forceRls',c.relforcerowsecurity,'owner',pg_get_userbyid(c.relowner))
  ORDER BY n.nspname,c.relname),'[]'::json)
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE c.relkind IN ('r','p') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema';
"""


# All schema components and the migration ledger are read by a single SQL
# statement.  The live recheck uses a second session, not the frozen snapshot.
SCHEMA_SQL = r"""
SELECT json_build_object('sha256',encode(sha256(convert_to(jsonb_build_object(
 'migrations',coalesce((SELECT jsonb_agg(jsonb_build_array(version,sha256) ORDER BY version) FROM public.schema_migrations),'[]'::jsonb),
 'relations',coalesce((SELECT jsonb_agg(jsonb_build_array(n.nspname,c.relname,c.relkind,c.relpersistence,c.relrowsecurity,c.relforcerowsecurity,pg_get_userbyid(c.relowner)) ORDER BY n.nspname,c.relname)
   FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','v','m','S','f')),'[]'::jsonb),
 'columns',coalesce((SELECT jsonb_agg(jsonb_build_array(n.nspname,c.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,a.attcollation::regcollation::text,pg_get_expr(d.adbin,d.adrelid)) ORDER BY n.nspname,c.relname,a.attnum)
   FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
   WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','v','m','f') AND a.attnum>0 AND NOT a.attisdropped),'[]'::jsonb),
 'constraints',coalesce((SELECT jsonb_agg(jsonb_build_array(n.nspname,c.relname,x.conname,pg_get_constraintdef(x.oid,true)) ORDER BY n.nspname,c.relname,x.conname)
   FROM pg_constraint x JOIN pg_class c ON c.oid=x.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'),'[]'::jsonb),
 'indexes',coalesce((SELECT jsonb_agg(jsonb_build_array(n.nspname,c.relname,pg_get_indexdef(c.oid)) ORDER BY n.nspname,c.relname)
   FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('i','I') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'),'[]'::jsonb),
 'policies',coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.schemaname,p.tablename,p.policyname) FROM pg_policies p WHERE p.schemaname !~ '^pg_' AND p.schemaname <> 'information_schema'),'[]'::jsonb),
 'functions',coalesce((SELECT jsonb_agg(jsonb_build_array(n.nspname,p.proname,pg_get_function_identity_arguments(p.oid),pg_get_functiondef(p.oid)) ORDER BY n.nspname,p.proname,pg_get_function_identity_arguments(p.oid))
   FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND p.prokind IN ('f','p')),'[]'::jsonb),
 'triggers',coalesce((SELECT jsonb_agg(jsonb_build_array(n.nspname,c.relname,t.tgname,pg_get_triggerdef(t.oid,true)) ORDER BY n.nspname,c.relname,t.tgname)
   FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'),'[]'::jsonb),
 'views',coalesce((SELECT jsonb_agg(jsonb_build_array(n.nspname,c.relname,pg_get_viewdef(c.oid,true)) ORDER BY n.nspname,c.relname)
   FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('v','m') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'),'[]'::jsonb),
 'sequences',coalesce((SELECT jsonb_agg(to_jsonb(s) - 'last_value' ORDER BY s.schemaname,s.sequencename) FROM pg_sequences s WHERE s.schemaname !~ '^pg_' AND s.schemaname <> 'information_schema'),'[]'::jsonb),
 'types',coalesce((SELECT jsonb_agg(jsonb_build_array(n.nspname,t.typname,t.typtype,format_type(t.typbasetype,t.typtypmod),t.typnotnull,t.typdefault,
   (SELECT coalesce(jsonb_agg(e.enumlabel ORDER BY e.enumsortorder),'[]'::jsonb) FROM pg_enum e WHERE e.enumtypid=t.oid)) ORDER BY n.nspname,t.typname)
   FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE t.typtype IN ('d','e','r') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'),'[]'::jsonb),
 'extensions',coalesce((SELECT jsonb_agg(jsonb_build_array(e.extname,e.extversion,n.nspname) ORDER BY e.extname) FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace),'[]'::jsonb)
)::text,'UTF8')),'hex'));
"""


def sql_identifier(value):
    if not isinstance(value, str) or '\x00' in value:
        raise ExportError('DATABASE_METADATA_INVALID')
    return '"' + value.replace('"', '""') + '"'


def sql_literal(value):
    if not isinstance(value, str) or '\x00' in value:
        raise ExportError('DATABASE_METADATA_INVALID')
    return "E'" + value.replace('\\', '\\\\').replace("'", "''") + "'"


def database_metadata(session):
    base = session.query("""SELECT json_build_object(
      'migrations',coalesce((SELECT json_agg(json_build_object('version',version,'sha256',sha256) ORDER BY version) FROM public.schema_migrations),'[]'::json),
      'adminCodeRequired',(SELECT enforced FROM governance.admin_login_policy WHERE singleton),
      'activeAdmins',(SELECT count(*) FROM governance.role_grants WHERE active),
      'databaseVersion',current_setting('server_version'),
      'versionNumber',current_setting('server_version_num')::integer);""")
    tables = session.query(TABLES_SQL)
    if not isinstance(base, dict) or base.get('adminCodeRequired') is not True:
        raise ExportError('ADMIN_CODE_NOT_ENFORCED')
    if (not isinstance(base.get('activeAdmins'), int) or base['activeAdmins'] < 1
            or not isinstance(base.get('migrations'), list) or not base['migrations']
            or not isinstance(tables, list) or not tables):
        raise ExportError('DATABASE_METADATA_INVALID')
    for migration in base['migrations']:
        if (not isinstance(migration, dict) or not isinstance(migration.get('version'), str)
                or not HEX64.fullmatch(migration.get('sha256', ''))):
            raise ExportError('DATABASE_METADATA_INVALID')
    versions = [re.match(r'^(\d{3})_.+\.sql$', item['version']) for item in base['migrations']]
    if (len(versions) != 41 or any(match is None for match in versions)
            or {int(match.group(1)) for match in versions} != set(range(1, 41)) | {45}):
        raise ExportError('MIGRATION_SET_CHANGED')
    branches = []
    for table in tables:
        if not isinstance(table, dict) or not isinstance(table.get('qualifiedName'), str):
            raise ExportError('DATABASE_METADATA_INVALID')
        identifier = sql_identifier(table.get('schema')) + '.' + sql_identifier(table.get('name'))
        value = {k: table.get(k) for k in ('rls', 'forceRls', 'owner')}
        if not isinstance(value['rls'], bool) or not isinstance(value['forceRls'], bool) or not isinstance(value['owner'], str):
            raise ExportError('DATABASE_METADATA_INVALID')
        branches.append('SELECT ' + sql_literal(table['qualifiedName']) + ' AS name, '
                        + "json_build_object('rows',(SELECT count(*) FROM " + identifier + '),'
                        + "'rls'," + ('true' if value['rls'] else 'false') + ",'forceRls',"
                        + ('true' if value['forceRls'] else 'false') + ",'owner',"
                        + sql_literal(value['owner']) + ') AS value')
    base['tables'] = session.query('SELECT json_object_agg(name,value) FROM (' + ' UNION ALL '.join(branches) + ') t;')
    if not isinstance(base['tables'], dict) or len(base['tables']) != len(tables):
        raise ExportError('DATABASE_METADATA_INVALID')
    return base


def schema_hash(value):
    result = value.get('sha256') if isinstance(value, dict) else None
    if not isinstance(result, str) or not HEX64.fullmatch(result):
        raise ExportError('SCHEMA_FINGERPRINT_INVALID')
    return result


def live_schema_hash(container):
    value = command_json(['docker', 'exec', container, 'timeout', '--signal=TERM', '--kill-after=5',
                          '900', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres',
                          '-d', 'cpa_platform', '-c', SCHEMA_SQL], 'SCHEMA_RECHECK_FAILED')
    return schema_hash(value)


def inspect_container(name, service):
    fmt = ('{{json .Id}}|{{json .Image}}|{{json .State.Status}}|'
           '{{if .State.Health}}{{json .State.Health.Status}}{{else}}"none"{{end}}|'
           '{{json (index .Config.Labels "com.docker.compose.project")}}|'
           '{{json (index .Config.Labels "com.docker.compose.service")}}')
    raw = run_command(['docker', 'inspect', '--format', fmt, name], 'CONTAINER_INSPECT_FAILED', timeout=20)
    try:
        fields = [json.loads(part) for part in raw.decode('utf-8').strip().split('|')]
        cid, image_id, state, health, project, label_service = fields
    except (ValueError, UnicodeDecodeError):
        raise ExportError('CONTAINER_IDENTITY_INVALID')
    if (not isinstance(cid, str) or not HEX64.fullmatch(cid) or not isinstance(image_id, str)
            or not IMAGE_ID.fullmatch(image_id) or state != 'running' or health != 'healthy'
            or project != PROJECT or label_service != service):
        raise ExportError('CONTAINER_IDENTITY_INVALID')
    return {'containerId': cid, 'imageId': image_id}


def inspect_all(protocol):
    return {service: inspect_container(name, service) for service, name in protocol['containers'].items()}


def health():
    value = command_json(['curl', '--disable', '--noproxy', '*', '--fail', '--silent', '--show-error',
                          '--max-time', '15', '--connect-to', 'api.duli-ai.cn:443:127.0.0.1:18443',
                          'https://api.duli-ai.cn/api/v1/health'], 'TLS_HEALTH_FAILED', timeout=20)
    if not isinstance(value, dict) or value.get('status') != 'ok' or value.get('examSystem') != 'CN_CPA':
        raise ExportError('TLS_HEALTH_INVALID')
    release = value.get('releaseId')
    generation = value.get('syncGeneration')
    if (not isinstance(release, str) or not SAFE_NAME.fullmatch(release)
            or value.get('apiProtocol') != 'duli-account-v1'
            or value.get('controlScope') != 'account-learning'):
        raise ExportError('TLS_HEALTH_INVALID')
    try:
        if str(uuid.UUID(generation)) != generation:
            raise ValueError('generation')
    except (ValueError, TypeError, AttributeError):
        raise ExportError('TLS_HEALTH_INVALID')
    return {'releaseId': release, 'apiProtocol': value['apiProtocol'], 'generation': generation}


def image_details(image_id):
    fmt = '{{json .Id}}|{{json .Os}}|{{json .Architecture}}|{{json .RepoDigests}}'
    raw = run_command(['docker', 'image', 'inspect', '--format', fmt, image_id], 'IMAGE_INSPECT_FAILED', timeout=30)
    try:
        result_id, operating_system, architecture, digests = [json.loads(x) for x in raw.decode().strip().split('|')]
    except (ValueError, UnicodeDecodeError):
        raise ExportError('IMAGE_INSPECT_FAILED')
    if (result_id != image_id or not isinstance(operating_system, str)
            or not isinstance(architecture, str) or not SAFE_NAME.fullmatch(operating_system)
            or not SAFE_NAME.fullmatch(architecture) or not isinstance(digests, (list, type(None)))):
        raise ExportError('IMAGE_INSPECT_FAILED')
    if digests and any(not isinstance(d, str) or not re.fullmatch(r'[^\s]+@sha256:[0-9a-f]{64}', d) for d in digests):
        raise ExportError('IMAGE_INSPECT_FAILED')
    return {'sourceRepoDigests': sorted(digests or []), 'os': operating_system,
            'architecture': architecture, 'imageID': image_id}


def tag_id(tag):
    raw = run_command(['docker', 'image', 'ls', '--no-trunc', '--filter', 'reference=' + tag,
                       '--format', '{{.Repository}}:{{.Tag}}|{{.ID}}'], 'IMAGE_TAG_LOOKUP_FAILED', timeout=30)
    lines = raw.decode('utf-8').splitlines()
    matches = [line.split('|', 1)[1] for line in lines if line.split('|', 1)[0] == tag and '|' in line]
    if len(matches) > 1 or (matches and not IMAGE_ID.fullmatch(matches[0])):
        raise ExportError('IMAGE_TAG_LOOKUP_FAILED')
    return matches[0] if matches else None


def verify_image_archive(path, tag, image_id):
    """Verify a legacy Docker archive or an OCI index and its descriptor chain."""
    try:
        with tarfile.open(path, 'r:') as archive:
            members = archive.getmembers()

            def read_member(name, limit):
                found = [m for m in members if m.name == name]
                if len(found) != 1 or not found[0].isfile() or found[0].size > limit:
                    raise ValueError('archive member')
                stream = archive.extractfile(found[0])
                if stream is None:
                    raise ValueError('archive member')
                with stream:
                    return stream.read()

            def read_json_member(name, limit):
                return json.loads(read_member(name, limit), object_pairs_hook=unique_object)

            def is_expected_tag(name):
                return name in (tag, 'docker.io/' + tag, 'index.docker.io/' + tag)

            def check_tags(tags, allow_empty=False):
                if allow_empty and tags in (None, []):
                    return
                if not isinstance(tags, list) or len(tags) != 1 or not is_expected_tag(tags[0]):
                    raise ValueError('unexpected tag')

            def read_descriptor(descriptor):
                if not isinstance(descriptor, dict):
                    raise ValueError('descriptor')
                digest, size = descriptor.get('digest'), descriptor.get('size')
                if (not isinstance(digest, str) or not IMAGE_ID.fullmatch(digest)
                        or type(size) is not int or size <= 0 or size > 10485760):
                    raise ValueError('descriptor')
                blob = read_member('blobs/sha256/' + digest[7:], 10485760)
                if len(blob) != size or 'sha256:' + hashlib.sha256(blob).hexdigest() != digest:
                    raise ValueError('descriptor digest')
                return blob

            def verify_payload(descriptor):
                """Hash an attestation layer without buffering the layer in memory."""
                if not isinstance(descriptor, dict):
                    raise ValueError('attestation layer')
                digest, size = descriptor.get('digest'), descriptor.get('size')
                if (not isinstance(digest, str) or not IMAGE_ID.fullmatch(digest)
                        or type(size) is not int or size <= 0):
                    raise ValueError('attestation layer')
                found = [m for m in members if m.name == 'blobs/sha256/' + digest[7:]]
                if len(found) != 1 or not found[0].isfile() or found[0].size != size:
                    raise ValueError('attestation layer')
                stream = archive.extractfile(found[0])
                if stream is None:
                    raise ValueError('attestation layer')
                hasher = hashlib.sha256()
                with stream:
                    for block in iter(lambda: stream.read(1024 * 1024), b''):
                        hasher.update(block)
                if 'sha256:' + hasher.hexdigest() != digest:
                    raise ValueError('attestation layer digest')

            manifest_members = [m for m in members if m.name == 'manifest.json']
            index_members = [m for m in members if m.name == 'index.json']
            if len(manifest_members) > 1 or len(index_members) > 1:
                raise ValueError('duplicate manifest')
            docker_manifest = None
            if manifest_members:
                docker_manifest = read_json_member('manifest.json', 1048576)
                if (not isinstance(docker_manifest, list) or len(docker_manifest) != 1
                        or not isinstance(docker_manifest[0], dict)):
                    raise ValueError('docker manifest')
                docker_manifest = docker_manifest[0]

            if not index_members:
                if docker_manifest is None:
                    raise ValueError('missing manifest')
                check_tags(docker_manifest.get('RepoTags'))
                config = docker_manifest.get('Config')
                if (not isinstance(config, str) or not config or config.startswith('/')
                        or '..' in pathlib.PurePosixPath(config).parts):
                    raise ValueError('config path')
                config_raw = read_member(config, 10485760)
                if 'sha256:' + hashlib.sha256(config_raw).hexdigest() != image_id:
                    raise ValueError('legacy image ID')
                return

            index = read_json_member('index.json', 1048576)
            if (not isinstance(index, dict) or index.get('schemaVersion') != 2
                    or index.get('mediaType') not in (None, 'application/vnd.oci.image.index.v1+json')
                    or not isinstance(index.get('manifests'), list)):
                raise ValueError('OCI index')
            descriptors = index['manifests']
            targets = [d for d in descriptors if isinstance(d, dict) and d.get('digest') == image_id]
            if len(targets) != 1:
                raise ValueError('OCI image ID')
            target = targets[0]
            image_types = {'application/vnd.oci.image.manifest.v1+json',
                           'application/vnd.docker.distribution.manifest.v2+json'}
            if target.get('mediaType') not in image_types or target.get('artifactType') is not None:
                raise ValueError('OCI image descriptor')
            annotations = target.get('annotations', {})
            if not isinstance(annotations, dict):
                raise ValueError('OCI annotations')
            full_name = annotations.get('io.containerd.image.name')
            reference = annotations.get('org.opencontainers.image.ref.name')
            if full_name is not None and not is_expected_tag(full_name):
                raise ValueError('OCI image name')
            if reference is not None and reference != tag.rsplit(':', 1)[-1] and not is_expected_tag(reference):
                raise ValueError('OCI reference')
            # A bare reference such as "edge" is not enough to bind the repo.
            if not is_expected_tag(full_name) and not is_expected_tag(reference):
                raise ValueError('OCI image tag missing')
            for descriptor in descriptors:
                if descriptor is target:
                    continue
                if not isinstance(descriptor, dict):
                    raise ValueError('OCI descriptor')
                extra_annotations = descriptor.get('annotations', {})
                if (not isinstance(extra_annotations, dict)
                        or 'io.containerd.image.name' in extra_annotations
                        or 'org.opencontainers.image.ref.name' in extra_annotations):
                    raise ValueError('OCI extra tag')
                subjects = [extra_annotations[key] for key in ('io.containerd.manifest.subject',
                            'vnd.docker.reference.digest') if key in extra_annotations]
                if not subjects or any(subject != image_id for subject in subjects):
                    raise ValueError('OCI extra image')
                attestation_type = 'application/vnd.docker.attestation.manifest.v1+json'
                descriptor_type = descriptor.get('artifactType')
                reference_type = extra_annotations.get('vnd.docker.reference.type')
                if (descriptor.get('mediaType') not in image_types
                        or descriptor_type not in (None, attestation_type)
                        or reference_type not in (None, 'attestation-manifest')):
                    raise ValueError('OCI attestation descriptor')
                attestation = json.loads(read_descriptor(descriptor), object_pairs_hook=unique_object)
                if (not isinstance(attestation, dict) or attestation.get('schemaVersion') != 2
                        or attestation.get('mediaType') != descriptor['mediaType']
                        or attestation.get('artifactType') not in (None, attestation_type)):
                    raise ValueError('OCI attestation manifest')
                subject = attestation.get('subject')
                if subject is not None and (not isinstance(subject, dict) or subject.get('digest') != image_id
                                            or subject.get('mediaType') != target['mediaType']
                                            or subject.get('size') != target['size']):
                    raise ValueError('OCI attestation subject')
                layers = attestation.get('layers')
                if not isinstance(layers, list) or not layers:
                    raise ValueError('OCI attestation layers')
                for layer in layers:
                    if not isinstance(layer, dict) or layer.get('mediaType') != 'application/vnd.in-toto+json':
                        raise ValueError('OCI attestation layer')
                    layer_annotations = layer.get('annotations')
                    predicate = layer_annotations.get('in-toto.io/predicate-type') if isinstance(layer_annotations, dict) else None
                    if not isinstance(predicate, str) or not predicate.startswith('https://') or len(predicate) > 2048:
                        raise ValueError('OCI attestation predicate')
                    verify_payload(layer)
                config = attestation.get('config')
                if not isinstance(config, dict):
                    raise ValueError('OCI attestation config')
                attestation_config = json.loads(read_descriptor(config), object_pairs_hook=unique_object)
                if descriptor_type == attestation_type or attestation.get('artifactType') == attestation_type:
                    if (descriptor_type != attestation_type or attestation.get('artifactType') != attestation_type
                            or subject is None or config.get('mediaType') != 'application/vnd.oci.empty.v1+json'
                            or attestation_config != {}):
                        raise ValueError('OCI attestation config')
                else:
                    rootfs = attestation_config.get('rootfs') if isinstance(attestation_config, dict) else None
                    if (config.get('mediaType') != 'application/vnd.oci.image.config.v1+json'
                            or not isinstance(attestation_config, dict)
                            or attestation_config.get('architecture') != 'unknown'
                            or attestation_config.get('os') != 'unknown' or not isinstance(rootfs, dict)
                            or rootfs.get('type') != 'layers'
                            or rootfs.get('diff_ids') != [layer['digest'] for layer in layers]):
                        raise ValueError('OCI legacy attestation config')
            image_manifest = json.loads(read_descriptor(target), object_pairs_hook=unique_object)
            if (not isinstance(image_manifest, dict) or image_manifest.get('schemaVersion') != 2
                    or image_manifest.get('mediaType') != target['mediaType']):
                raise ValueError('OCI image manifest')
            config = image_manifest.get('config')
            if (not isinstance(config, dict) or config.get('mediaType') not in
                    {'application/vnd.oci.image.config.v1+json', 'application/vnd.docker.container.image.v1+json'}):
                raise ValueError('OCI config descriptor')
            read_descriptor(config)
            if docker_manifest is not None:
                check_tags(docker_manifest.get('RepoTags'), allow_empty=True)
                if docker_manifest.get('Config') != 'blobs/sha256/' + config['digest'][7:]:
                    raise ValueError('OCI and Docker config mismatch')
    except (OSError, ValueError, TypeError, KeyError, AttributeError, tarfile.TarError):
        raise ExportError('IMAGE_ARCHIVE_INVALID')


def files_inventory(root):
    """Return a sorted inventory; refuse links, unsafe owners and special files."""
    result = []
    check_dir(root)
    for directory, dirs, files in os.walk(root, followlinks=False):
        base = pathlib.Path(directory)
        for name in dirs:
            check_dir(base / name)
        for name in files:
            path = base / name
            info = check_regular(path)
            relative = path.relative_to(root).as_posix()
            result.append({'path': relative, 'bytes': info.st_size, 'sha256': digest_file(path)})
    result.sort(key=lambda item: item['path'])
    return result


def check_private_tree(root):
    check_dir(root, exact_mode=0o700)
    for directory, dirs, files in os.walk(root, followlinks=False):
        base = pathlib.Path(directory)
        for name in dirs:
            check_dir(base / name)
        for name in files:
            check_regular(base / name)


def remove_managed_tree(root, allowed_uid=0):
    """Delete only an authenticated job-owned tree, rejecting all links/special files."""
    check_dir(root, allowed_uid)
    for directory, dirs, files in os.walk(root, topdown=False, followlinks=False):
        base = pathlib.Path(directory)
        for name in files:
            path = base / name
            check_regular(path)
            path.unlink()
        for name in dirs:
            path = base / name
            check_dir(path)
            path.rmdir()
    root.rmdir()


def clean_stage(stage, protocol):
    if not stage.exists() and not stage.is_symlink():
        return True
    try:
        check_dir(stage, exact_mode=0o700)
        root_names = {protocol['manifestFile'], protocol['manifestFile'] + '.partial',
                      'database.dump', 'database.dump.partial', 'images'}
        if any(p.name not in root_names for p in stage.iterdir()):
            return False
        images = stage / 'images'
        if images.exists() or images.is_symlink():
            check_dir(images, exact_mode=0o700)
            allowed = {s + '.tar' + suffix for s in ('api', 'database', 'edge') for suffix in ('', '.partial')}
            if any(p.name not in allowed for p in images.iterdir()):
                return False
            for path in images.iterdir():
                check_regular(path)
            for path in images.iterdir():
                path.unlink()
            images.rmdir()
        for path in stage.iterdir():
            check_regular(path)
        for path in stage.iterdir():
            path.unlink()
        stage.rmdir()
        return True
    except (OSError, ExportError):
        return False


def validate_manifest(manifest, protocol, backup_id):
    expected_keys = {'protocol', 'version', 'backupId', 'createdAtUtc', 'scope', 'source',
                     'database', 'images', 'files', 'excludedDomains'}
    if (not isinstance(manifest, dict) or set(manifest) != expected_keys
            or manifest['protocol'] != protocol['protocol'] or manifest['version'] != 1
            or manifest['backupId'] != backup_id or manifest['scope'] != protocol['controlScope']
            or manifest['excludedDomains'] != protocol['excludedDomains']):
        raise ExportError('MANIFEST_INVALID')
    try:
        created = dt.datetime.fromisoformat(manifest['createdAtUtc'].replace('Z', '+00:00'))
        if not manifest['createdAtUtc'].endswith('Z') or created.utcoffset() != dt.timedelta(0):
            raise ValueError('timestamp')
        source = manifest['source']
        if (set(source) != {'id', 'target', 'hostname', 'releaseId', 'apiProtocol', 'generation'}
                or source['id'] != SOURCE_ID or source['target'] != SOURCE_TARGET
                or not SAFE_NAME.fullmatch(source['hostname']) or not SAFE_NAME.fullmatch(source['releaseId'])
                or source['apiProtocol'] != 'duli-account-v1'
                or str(uuid.UUID(source['generation'])) != source['generation']):
            raise ValueError('source')
        database = manifest['database']
        if (not isinstance(database, dict) or database.get('adminCodeRequired') is not True
                or not isinstance(database.get('activeAdmins'), int) or database['activeAdmins'] < 1
                or not isinstance(database.get('migrations'), list) or not isinstance(database.get('tables'), dict)
                or not isinstance(database.get('databaseVersion'), str)
                or not isinstance(database.get('versionNumber'), int)):
            raise ValueError('database')
        entries = manifest['files']
        if (not isinstance(entries, list) or len(entries) != len(protocol['requiredDataFiles'])
                or any(not isinstance(item, dict) for item in entries)
                or [item.get('path') for item in entries] != protocol['requiredDataFiles']):
            raise ValueError('files')
        for item in entries:
            if (set(item) != {'path', 'bytes', 'sha256'} or type(item['bytes']) is not int
                    or item['bytes'] <= 0 or not HEX64.fullmatch(item['sha256'])):
                raise ValueError('file')
        images = manifest['images']
        if not isinstance(images, dict) or set(images) != {'api', 'database', 'edge'}:
            raise ValueError('images')
        by_path = {item['path']: item for item in entries}
        for service, item in images.items():
            if (not isinstance(item, dict) or set(item) != {'sourceRepoDigests', 'os', 'architecture', 'imageID',
                    'archiveTag', 'archivePath', 'archiveBytes', 'archiveSha256'}
                    or not IMAGE_ID.fullmatch(item['imageID'])
                    or not isinstance(item['sourceRepoDigests'], list)
                    or any(not isinstance(d, str) or not re.fullmatch(r'[^\s]+@sha256:[0-9a-f]{64}', d) for d in item['sourceRepoDigests'])
                    or not SAFE_NAME.fullmatch(item['os']) or not SAFE_NAME.fullmatch(item['architecture'])
                    or item['archiveTag'] != 'duli-recovery-s82/' + backup_id + ':' + service
                    or item['archivePath'] != 'images/' + service + '.tar'):
                raise ValueError('image')
            file = by_path[item['archivePath']]
            if item['archiveBytes'] != file['bytes'] or item['archiveSha256'] != file['sha256']:
                raise ValueError('image content')
    except (TypeError, ValueError, KeyError, AttributeError):
        raise ExportError('MANIFEST_INVALID')
    return entries


class Exporter:
    def __init__(self, protocol, backup_id, password, ubuntu_uid, ubuntu_gid):
        self.protocol, self.backup_id, self.password = protocol, backup_id, password
        self.uid, self.gid = ubuntu_uid, ubuntu_gid
        self.job = pathlib.Path(protocol['stateRoot']) / backup_id
        self.stage = pathlib.Path(protocol['stagingRoot']) / backup_id
        self.spool = pathlib.Path(protocol['transferRoot']) / backup_id
        self.repo = self.job / 'repository'
        self.partial_repo = self.job / 'repository.partial'
        self.tags_file = self.job / 'owned-tags.json'
        self.tags = {}
        self.owned = False

    def restic(self, repo, *args, code='RESTIC_FAILED', timeout=COMMAND_TIMEOUT, stdout=subprocess.PIPE):
        env = dict(BASE_ENV)
        env['RESTIC_PASSWORD'] = self.password
        readonly = ['--no-lock'] if args and args[0] in {'cat', 'snapshots', 'dump', 'check'} else []
        return run_command([self.protocol['resticBinary'], '--no-cache', *readonly, '-r', str(repo), *args],
                           code, timeout=timeout, env=env, stdout=stdout)

    def restic_json(self, repo, *args, code='RESTIC_FAILED', timeout=COMMAND_TIMEOUT):
        try:
            return json.loads(self.restic(repo, *args, code=code, timeout=timeout))
        except (ValueError, UnicodeDecodeError, TypeError):
            raise ExportError(code)

    def repository_details(self, repo):
        check_private_tree(repo)
        config = self.restic_json(repo, 'cat', 'config', code='PASSWORD_OR_REPOSITORY_INVALID')
        repository_id = config.get('id') if isinstance(config, dict) else None
        if not isinstance(repository_id, str) or not HEX64.fullmatch(repository_id):
            raise ExportError('REPOSITORY_INVALID')
        snapshots = self.restic_json(repo, 'snapshots', '--json', code='PASSWORD_OR_REPOSITORY_INVALID')
        if not isinstance(snapshots, list):
            raise ExportError('REPOSITORY_INVALID')
        if not snapshots:
            return repository_id, None
        if len(snapshots) != 1 or not isinstance(snapshots[0], dict):
            raise ExportError('SNAPSHOT_NOT_UNIQUE')
        snapshot = snapshots[0]
        snapshot_id = snapshot.get('id')
        if (not isinstance(snapshot_id, str) or not HEX64.fullmatch(snapshot_id)
                or snapshot.get('hostname') != SOURCE_ID
                or snapshot.get('paths') != [str(self.stage)]
                or snapshot.get('tags') != ['duli-s82:' + self.backup_id]):
            raise ExportError('SNAPSHOT_INVALID')
        return repository_id, snapshot_id

    def prepare_job(self):
        try:
            self.job.mkdir(mode=0o700)
            atomic_write(self.job / 'owner.json', canonical({'backupId': self.backup_id, 'protocol': self.protocol['protocol']}))
        except FileExistsError:
            pass
        check_dir(self.job, exact_mode=0o700)
        owner_partial = self.job / 'owner.json.partial'
        if owner_partial.exists() or owner_partial.is_symlink():
            expected = {'backupId': self.backup_id, 'protocol': self.protocol['protocol']}
            if (self.job / 'owner.json').exists():
                if read_json(self.job / 'owner.json') != expected:
                    raise ExportError('JOB_OWNERSHIP_INVALID')
                check_regular(owner_partial)
                owner_partial.unlink()
            elif read_json(owner_partial) == expected:
                os.replace(owner_partial, self.job / 'owner.json')
            else:
                raise ExportError('JOB_OWNERSHIP_INVALID')
        if read_json(self.job / 'owner.json') != {'backupId': self.backup_id, 'protocol': self.protocol['protocol']}:
            raise ExportError('JOB_OWNERSHIP_INVALID')
        self.owned = True
        for filename in ('owned-tags.json.partial', 'receipt.json.partial'):
            partial = self.job / filename
            if partial.exists() or partial.is_symlink():
                check_regular(partial)
                partial.unlink()
        if self.tags_file.is_symlink():
            raise ExportError('TAG_OWNERSHIP_INVALID')
        if self.tags_file.exists():
            stored_tags = read_json(self.tags_file)
            if not isinstance(stored_tags, dict):
                raise ExportError('TAG_OWNERSHIP_INVALID')
            for tag, image_id in stored_tags.items():
                if (tag not in {self.archive_tag(s) for s in self.protocol['containers']}
                        or not isinstance(image_id, str) or not IMAGE_ID.fullmatch(image_id)):
                    raise ExportError('TAG_OWNERSHIP_INVALID')
            self.tags = stored_tags

    def archive_tag(self, service):
        return 'duli-recovery-s82/' + self.backup_id + ':' + service

    def write_tags(self):
        atomic_write(self.tags_file, canonical(self.tags))

    def clean_tags(self):
        for tag, image_id in list(self.tags.items()):
            current = tag_id(tag)
            if current == image_id:
                run_command(['docker', 'image', 'rm', tag], 'IMAGE_TAG_CLEANUP_FAILED', timeout=60,
                            stdout=subprocess.DEVNULL)
            elif current is not None:
                raise ExportError('IMAGE_TAG_CHANGED')
            del self.tags[tag]
            self.write_tags()

    def make_images(self, identities):
        result = {}
        image_dir = self.stage / 'images'
        image_dir.mkdir(mode=0o700)
        for service in ('api', 'database', 'edge'):
            image_id = identities[service]['imageId']
            details = image_details(image_id)
            tag = self.archive_tag(service)
            current = tag_id(tag)
            if current is not None and current != image_id:
                raise ExportError('IMAGE_TAG_COLLISION')
            if current is None:
                run_command(['docker', 'image', 'tag', image_id, tag], 'IMAGE_TAG_FAILED', timeout=60,
                            stdout=subprocess.DEVNULL)
                self.tags[tag] = image_id
                self.write_tags()
            if tag_id(tag) != image_id:
                raise ExportError('IMAGE_TAG_CHANGED')
            partial = image_dir / (service + '.tar.partial')
            final = image_dir / (service + '.tar')
            run_command(['docker', 'image', 'save', '--output', str(partial), tag], 'IMAGE_SAVE_FAILED',
                        timeout=BACKUP_TIMEOUT, stdout=subprocess.DEVNULL)
            check_regular(partial)
            verify_image_archive(partial, tag, image_id)
            os.replace(partial, final)
            details.update({'archiveTag': tag, 'archivePath': 'images/' + service + '.tar',
                            'archiveBytes': final.stat().st_size, 'archiveSha256': digest_file(final)})
            result[service] = details
        return result

    def dump_database(self, container, snapshot):
        partial = self.stage / 'database.dump.partial'
        fd = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o600)
        with os.fdopen(fd, 'wb') as stream:
            run_command(['docker', 'exec', container, 'timeout', '--signal=TERM', '--kill-after=5',
                         '900', 'pg_dump', '-U', 'postgres', '-d', 'cpa_platform', '--format=custom',
                         '--snapshot=' + snapshot], 'DATABASE_DUMP_FAILED', timeout=920, stdout=stream)
            stream.flush()
            os.fsync(stream.fileno())
        with partial.open('rb') as stream:
            run_command(['docker', 'exec', '-i', container, 'timeout', '--signal=TERM', '--kill-after=5',
                         '900', 'pg_restore', '--list'], 'DATABASE_ARCHIVE_INVALID', timeout=920,
                        stdin=stream, stdout=subprocess.DEVNULL)
        os.replace(partial, self.stage / 'database.dump')

    def create_snapshot(self):
        check_resource_budget()
        if not clean_stage(self.stage, self.protocol):
            raise ExportError('PLAINTEXT_STAGE_UNSAFE')
        self.stage.mkdir(mode=0o700)
        before_ids = inspect_all(self.protocol)
        before_health = health()
        container = self.protocol['containers']['database']
        session = None
        try:
            session = PgSession(container)
            snapshot = session.start()
            metadata = database_metadata(session)
            initial_schema = schema_hash(session.query(SCHEMA_SQL))
            self.dump_database(container, snapshot)
            images = self.make_images(before_ids)
            if inspect_all(self.protocol) != before_ids or health() != before_health:
                raise ExportError('SOURCE_CHANGED')
            if live_schema_hash(container) != initial_schema:
                raise ExportError('SCHEMA_CHANGED')
        finally:
            if session:
                session.close()
        source = {'id': SOURCE_ID, 'target': SOURCE_TARGET, 'hostname': socket.gethostname(), **before_health}
        if not SAFE_NAME.fullmatch(source['hostname']):
            raise ExportError('SOURCE_HOSTNAME_INVALID')
        files = []
        for relative in self.protocol['requiredDataFiles']:
            path = self.stage / relative
            info = check_regular(path)
            files.append({'path': relative, 'bytes': info.st_size, 'sha256': digest_file(path)})
        manifest = {'protocol': self.protocol['protocol'], 'version': 1, 'backupId': self.backup_id,
                    'createdAtUtc': utc_now(), 'scope': self.protocol['controlScope'], 'source': source,
                    'database': metadata, 'images': images, 'files': files,
                    'excludedDomains': self.protocol['excludedDomains']}
        validate_manifest(manifest, self.protocol, self.backup_id)
        raw = canonical(manifest)
        if len(raw) > self.protocol['maxManifestBytes']:
            raise ExportError('MANIFEST_TOO_LARGE')
        atomic_write(self.stage / self.protocol['manifestFile'], raw)
        self.restic(self.partial_repo, 'init', '--repository-version', '2', code='RESTIC_INIT_FAILED',
                    stdout=subprocess.DEVNULL)
        self.restic(self.partial_repo, 'backup', str(self.stage), '--host', SOURCE_ID,
                    '--tag', 'duli-s82:' + self.backup_id, code='RESTIC_BACKUP_FAILED',
                    timeout=BACKUP_TIMEOUT, stdout=subprocess.DEVNULL)
        repository_id, snapshot_id = self.repository_details(self.partial_repo)
        if snapshot_id is None:
            raise ExportError('SNAPSHOT_INVALID')
        self.restic(self.partial_repo, 'check', '--read-data', code='RESTIC_CHECK_FAILED',
                    timeout=BACKUP_TIMEOUT, stdout=subprocess.DEVNULL)
        rename_noreplace(self.partial_repo, self.repo)
        sync_dir(self.job)
        return repository_id, snapshot_id, manifest, hashlib.sha256(raw).hexdigest()

    def recover_snapshot(self, repo):
        repository_id, snapshot_id = self.repository_details(repo)
        if snapshot_id is None:
            return None
        self.restic(repo, 'check', '--read-data', code='RESTIC_CHECK_FAILED',
                    timeout=BACKUP_TIMEOUT, stdout=subprocess.DEVNULL)
        raw = self.restic(repo, 'dump', snapshot_id, str(self.stage / self.protocol['manifestFile']),
                          code='RESTIC_MANIFEST_FAILED')
        if len(raw) > self.protocol['maxManifestBytes']:
            raise ExportError('MANIFEST_TOO_LARGE')
        try:
            manifest = json.loads(raw, object_pairs_hook=unique_object)
        except (ValueError, UnicodeDecodeError):
            raise ExportError('MANIFEST_INVALID')
        if canonical(manifest) != raw:
            raise ExportError('MANIFEST_INVALID')
        entries = validate_manifest(manifest, self.protocol, self.backup_id)
        for entry in entries:
            self.verify_restic_file(repo, snapshot_id, entry)
        if repo == self.partial_repo:
            rename_noreplace(self.partial_repo, self.repo)
            sync_dir(self.job)
        return repository_id, snapshot_id, manifest, hashlib.sha256(raw).hexdigest()

    def verify_restic_file(self, repo, snapshot_id, entry):
        env = dict(BASE_ENV)
        env['RESTIC_PASSWORD'] = self.password
        args = [self.protocol['resticBinary'], '--no-cache', '--no-lock', '-r', str(repo), 'dump', snapshot_id,
                str(self.stage / entry['path'])]
        try:
            process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                       env=env, start_new_session=True, bufsize=0)
        except OSError:
            raise ExportError('RESTIC_CONTENT_FAILED')
        digest, count = hashlib.sha256(), 0
        deadline = time.monotonic() + BACKUP_TIMEOUT
        try:
            while True:
                left = deadline - time.monotonic()
                if left <= 0:
                    raise ExportError('RESTIC_CONTENT_TIMEOUT')
                ready, _, _ = select.select([process.stdout], [], [], min(left, 1))
                if ready:
                    block = os.read(process.stdout.fileno(), 1024 * 1024)
                    if not block:
                        break
                    count += len(block)
                    if count > entry['bytes']:
                        raise ExportError('RESTIC_CONTENT_MISMATCH')
                    digest.update(block)
                elif process.poll() is not None:
                    break
            if process.wait(timeout=max(1, deadline - time.monotonic())) != 0:
                raise ExportError('RESTIC_CONTENT_FAILED')
            if count != entry['bytes'] or digest.hexdigest() != entry['sha256']:
                raise ExportError('RESTIC_CONTENT_MISMATCH')
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
            process.stdout.close()

    def make_spool(self):
        inventory = {'backupId': self.backup_id, 'files': files_inventory(self.repo)}
        raw = canonical(inventory)
        if not inventory['files']:
            raise ExportError('REPOSITORY_INVALID')
        digest = hashlib.sha256(raw).hexdigest()
        if self.spool.exists() or self.spool.is_symlink():
            self.check_spool(inventory, digest)
            return digest, sum(item['bytes'] for item in inventory['files'])
        check_resource_budget()
        partial = self.spool.with_name(self.spool.name + '.partial')
        if partial.exists() or partial.is_symlink():
            # Only the private, explicitly named partial of this job can be rebuilt.
            owner = partial.lstat().st_uid
            if owner not in (0, self.uid):
                raise ExportError('SPOOL_UNSAFE')
            remove_managed_tree(partial, owner)
        partial.mkdir(mode=0o700)
        destination = partial / 'repository'
        destination.mkdir(mode=0o700)
        for directory, dirs, files in os.walk(self.repo, followlinks=False):
            src = pathlib.Path(directory)
            dst = destination / src.relative_to(self.repo)
            for name in dirs:
                check_dir(src / name)
                (dst / name).mkdir(mode=0o700)
            for name in files:
                source = src / name
                check_regular(source)
                target = dst / name
                with source.open('rb') as inp, target.open('xb') as out:
                    shutil.copyfileobj(inp, out, 1024 * 1024)
                    out.flush()
                    os.fsync(out.fileno())
                os.chmod(target, 0o444)
        atomic_write(partial / 'inventory.json', raw, mode=0o600)
        os.chmod(partial / 'inventory.json', 0o444)
        if files_inventory(destination) != inventory['files']:
            raise ExportError('SPOOL_COPY_MISMATCH')
        for directory, _, _ in os.walk(destination, topdown=False):
            os.chmod(directory, 0o555)
            sync_dir(pathlib.Path(directory))
        os.chown(partial, self.uid, self.gid)
        os.chmod(partial, 0o700)
        rename_noreplace(partial, self.spool)
        sync_dir(self.spool.parent)
        self.check_spool(inventory, digest)
        return digest, sum(item['bytes'] for item in inventory['files'])

    def check_spool(self, inventory, digest):
        check_dir(self.spool, self.uid, 0o700)
        if {p.name for p in self.spool.iterdir()} != {'repository', 'inventory.json'}:
            raise ExportError('SPOOL_INVALID')
        raw_path = self.spool / 'inventory.json'
        check_regular(raw_path, max_size=MAX_JSON)
        if stat.S_IMODE(raw_path.lstat().st_mode) != 0o444:
            raise ExportError('SPOOL_INVALID')
        raw = raw_path.read_bytes()
        if hashlib.sha256(raw).hexdigest() != digest or raw != canonical(inventory):
            raise ExportError('SPOOL_INVALID')
        if files_inventory(self.spool / 'repository') != inventory['files']:
            raise ExportError('SPOOL_INVALID')
        for directory, dirs, files in os.walk(self.spool / 'repository', followlinks=False):
            if stat.S_IMODE(pathlib.Path(directory).lstat().st_mode) != 0o555:
                raise ExportError('SPOOL_INVALID')
            for name in files:
                if stat.S_IMODE((pathlib.Path(directory) / name).lstat().st_mode) != 0o444:
                    raise ExportError('SPOOL_INVALID')

    def existing_receipt(self):
        receipt = read_json(self.job / 'receipt.json')
        repository_id, snapshot_id = self.repository_details(self.repo)
        if (not isinstance(receipt, dict) or receipt.get('status') != 'EXPORTED'
                or receipt.get('backupId') != self.backup_id or receipt.get('protocol') != self.protocol['protocol']
                or receipt.get('repositoryId') != repository_id or receipt.get('snapshotId') != snapshot_id
                or receipt.get('rootPath') != str(self.stage) or receipt.get('spoolPath') != str(self.spool)):
            raise ExportError('RECEIPT_INVALID')
        expected = {'backupId': self.backup_id, 'files': files_inventory(self.repo)}
        self.check_spool(expected, receipt.get('inventorySha256'))
        if receipt.get('repoBytes') != sum(item['bytes'] for item in expected['files']):
            raise ExportError('RECEIPT_INVALID')
        return receipt

    def execute(self):
        self.prepare_job()
        if ((self.job / 'receipt.json').is_symlink() or self.repo.is_symlink()
                or self.partial_repo.is_symlink()):
            raise ExportError('REPOSITORY_STATE_INVALID')
        if (self.job / 'receipt.json').exists():
            receipt = self.existing_receipt()
            self.clean_tags()
            return receipt
        if self.repo.exists() and self.partial_repo.exists():
            raise ExportError('REPOSITORY_STATE_INVALID')
        recovered = None
        if self.repo.exists():
            recovered = self.recover_snapshot(self.repo)
            if recovered is None:
                raise ExportError('REPOSITORY_STATE_INVALID')
        elif self.partial_repo.exists():
            check_dir(self.partial_repo)
            if (self.partial_repo / 'config').exists():
                recovered = self.recover_snapshot(self.partial_repo)
            if recovered is None:
                remove_managed_tree(self.partial_repo)
        if recovered is None:
            recovered = self.create_snapshot()
        repository_id, snapshot_id, manifest, manifest_sha = recovered
        self.clean_tags()
        inventory_sha, repo_bytes = self.make_spool()
        removed = clean_stage(self.stage, self.protocol)
        source = manifest.get('source')
        created = manifest.get('createdAtUtc')
        if (not isinstance(source, dict) or source.get('id') != SOURCE_ID or source.get('target') != SOURCE_TARGET
                or not isinstance(created, str)):
            raise ExportError('MANIFEST_INVALID')
        receipt = {'status': 'EXPORTED', 'protocol': self.protocol['protocol'], 'backupId': self.backup_id,
                   'source': source, 'repositoryId': repository_id, 'snapshotId': snapshot_id,
                   'manifestSha256': manifest_sha, 'rootPath': str(self.stage), 'spoolPath': str(self.spool),
                   'inventorySha256': inventory_sha, 'repoBytes': repo_bytes, 'createdAtUtc': created,
                   'plaintextCleanup': 'REMOVED' if removed else 'RETAINED_REQUIRES_ATTENTION'}
        atomic_write(self.job / 'receipt.json', canonical(receipt))
        return receipt


def acquire_lock(path):
    import fcntl
    check_ancestors(path.parent)
    fd = os.open(path, os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077 or info.st_nlink != 1:
        os.close(fd)
        raise ExportError('MAINTENANCE_LOCK_UNSAFE')
    deadline = time.monotonic() + 30
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except BlockingIOError:
            if time.monotonic() >= deadline:
                os.close(fd)
                raise ExportError('MAINTENANCE_LOCK_TIMEOUT')
            time.sleep(0.2)


def check_resource_budget():
    if shutil.disk_usage('/').free < 10 * 1024**3:
        raise ExportError('DISK_CRITICAL')
    with open('/proc/meminfo', encoding='ascii') as stream:
        for line in stream:
            if line.startswith('MemAvailable:'):
                values = line.split()
                if len(values) == 3 and values[2] == 'kB' and int(values[1]) * 1024 >= 256 * 1024**2:
                    return
                break
    raise ExportError('MEMORY_CRITICAL')


def main(argv=None):
    class QuietParser(argparse.ArgumentParser):
        def error(self, message):
            raise ExportError('INVALID_REQUEST')
    parser = QuietParser(add_help=False)
    parser.add_argument('--backup-id', required=True)
    exporter = None
    lock = None
    cleanup = 'REMOVED'
    handlers = {}
    try:
        args = parser.parse_args(argv)
        backup_id = parse_uuid(args.backup_id)
        password = parse_request(sys.stdin.buffer.read(4097), backup_id)
        if os.geteuid() != 0:
            raise ExportError('ROOT_REQUIRED')
        def interrupted(signum, frame):
            raise ExportError('EXPORT_INTERRUPTED')
        for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            handlers[signum] = signal.signal(signum, interrupted)
        os.umask(0o077)
        check_ancestors(HERE)
        check_regular(pathlib.Path(os.path.abspath(__file__)))
        check_regular(PROTOCOL_FILE, max_size=16384)
        protocol = load_protocol()
        restic = pathlib.Path(protocol['resticBinary'])
        check_ancestors(restic.parent)
        check_regular(restic)
        version = run_command([str(restic), 'version'], 'RESTIC_VERSION_INVALID', timeout=15)
        if not version.startswith(b'restic 0.19.1 '):
            raise ExportError('RESTIC_VERSION_INVALID')
        import pwd
        account = pwd.getpwnam('ubuntu')
        ensure_root_directory(pathlib.Path(protocol['stateRoot']))
        ensure_root_directory(pathlib.Path(protocol['stagingRoot']))
        ensure_transfer_root(pathlib.Path(protocol['transferRoot']), account.pw_uid)
        lock = acquire_lock(pathlib.Path(protocol['maintenanceLock']))
        exporter = Exporter(protocol, backup_id, password, account.pw_uid, account.pw_gid)
        receipt = exporter.execute()
        print('DULI_RESULT=' + canonical(receipt).decode('utf-8'), flush=True)
        return 0
    except SystemExit:
        print('DULI_RESULT={"code":"INVALID_REQUEST","status":"FAIL"}', flush=True)
        return 1
    except BaseException as error:
        code = error.code if isinstance(error, ExportError) else 'EXPORT_INTERNAL_FAILURE'
        if isinstance(error, OSError) and error.errno == 28:
            code = 'DISK_FULL'
        if exporter is not None and exporter.owned and code != 'PASSWORD_OR_REPOSITORY_INVALID':
            try:
                exporter.clean_tags()
            except Exception:
                pass
            cleanup = 'REMOVED' if clean_stage(exporter.stage, exporter.protocol) else 'RETAINED_REQUIRES_ATTENTION'
        elif exporter is not None and (exporter.stage.exists() or exporter.stage.is_symlink()):
            cleanup = 'RETAINED_REQUIRES_ATTENTION'
        result = {'status': 'FAIL', 'code': code, 'plaintextCleanup': cleanup}
        print('DULI_RESULT=' + canonical(result).decode('utf-8'), flush=True)
        return 1
    finally:
        if lock is not None:
            os.close(lock)
        for signum, handler in handlers.items():
            signal.signal(signum, handler)


if __name__ == '__main__':
    sys.exit(main())
