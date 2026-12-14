#!/usr/bin/env python3
"""Bounded maintenance for the DULI-SH-CORE-01 nonproduction control plane."""

import argparse
import datetime as dt
import hashlib
import http.client
import json
import os
import pathlib
import re
import shutil
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import time
import uuid


BACKUP_ROOT = pathlib.Path('/srv/duli/control/nonprod/backups/maintenance')
STATUS_ROOT = pathlib.Path('/var/lib/duli-maintenance')
BACKUP_KEY = pathlib.Path('/srv/duli/control/nonprod/private/backup-passphrase')
LOCK_PATH = STATUS_ROOT / 'maintenance.lock'
DATABASE = 'duli-control-nonprod-database-1'
SERVICE_NAMES = {
    'edge': 'duli-control-nonprod-edge-1',
    'api': 'duli-control-nonprod-api-1',
    'database': DATABASE,
}
FILENAME = re.compile(r'^postgres-\d{8}T\d{6}Z-[a-f0-9]{32}\.dump\.enc$')
DIGEST = re.compile(r'^[a-f0-9]{64}$')


class MaintenanceError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def timestamp(value=None):
    value = value or dt.datetime.now(dt.timezone.utc)
    return value.astimezone(dt.timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')


def parse_timestamp(value):
    if not isinstance(value, str) or not value.endswith('Z'):
        raise ValueError('UTC timestamp required')
    parsed = dt.datetime.fromisoformat(value[:-1] + '+00:00')
    return parsed.astimezone(dt.timezone.utc)


def ensure_directory(path):
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or path.is_symlink() or path.resolve() != path:
        raise MaintenanceError('DIRECTORY_INVALID')
    if info.st_uid != 0 or info.st_mode & 0o077:
        raise MaintenanceError('DIRECTORY_PERMISSIONS_UNSAFE')


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def atomic_json(path, value):
    descriptor, temporary = tempfile.mkstemp(prefix='.status-', suffix='.partial', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
            json.dump(value, stream, ensure_ascii=False, sort_keys=True)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        sync_directory(path.parent)
    except BaseException:
        # A partial file is retained for a separate inspection on failure.
        raise


def digest_file(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def pipeline(first, second, output, timeout, first_code, second_code):
    source = subprocess.Popen(first, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    target = None
    try:
        target = subprocess.Popen(second, stdin=source.stdout, stdout=output, stderr=subprocess.DEVNULL)
        source.stdout.close()
        deadline = time.monotonic() + timeout
        try:
            target.wait(timeout=max(0.1, deadline - time.monotonic()))
            source.wait(timeout=max(0.1, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            raise MaintenanceError('BACKUP_TIMEOUT')
        if source.returncode and target.returncode:
            raise MaintenanceError(first_code + '_' + second_code)
        if source.returncode:
            raise MaintenanceError(first_code)
        if target.returncode:
            raise MaintenanceError(second_code)
    finally:
        for process in (source, target):
            if process is not None and process.poll() is None:
                process.kill()
                process.wait()
        if source.stdout and not source.stdout.closed:
            source.stdout.close()


def service_health(name, service):
    template = '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}'
    try:
        result = subprocess.run(['docker', 'inspect', '--format', template, name],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=12, check=True)
        value = result.stdout.strip().split('|')
        if value == ['healthy', 'duli-control-nonprod', service]:
            return 'healthy'
    except (OSError, subprocess.SubprocessError):
        pass
    return 'unhealthy'


def backup_unit_result():
    try:
        result = subprocess.run(['systemctl', 'show', '--property=Result', '--value', 'duli-control-backup.service'],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=12, check=True)
        value = result.stdout.strip()
        if value in {'success', 'exit-code', 'timeout', 'signal', 'core-dump', 'watchdog', 'oom-kill', 'resources', 'start-limit-hit'}:
            return value
    except (OSError, subprocess.SubprocessError):
        pass
    return 'unknown'


def tls_health(now):
    context = ssl.create_default_context()
    connection = socket.create_connection(('127.0.0.1', 18443), timeout=8)
    try:
        with context.wrap_socket(connection, server_hostname='api.duli-ai.cn') as channel:
            channel.settimeout(8)
            certificate = channel.getpeercert()
            fingerprint = hashlib.sha256(channel.getpeercert(binary_form=True)).hexdigest()
            expiry = dt.datetime.fromtimestamp(ssl.cert_time_to_seconds(certificate['notAfter']), dt.timezone.utc)
            channel.sendall(b'GET /api/v1/health HTTP/1.1\r\nHost: api.duli-ai.cn\r\nConnection: close\r\n\r\n')
            response = http.client.HTTPResponse(channel)
            response.begin()
            payload = response.read(8193)
            if response.status != 200 or len(payload) > 8192:
                raise MaintenanceError('API_HEALTH_INVALID')
            body = json.loads(payload)
            if not isinstance(body, dict) or body.get('status') != 'ok' or body.get('examSystem') != 'CN_CPA':
                raise MaintenanceError('API_HEALTH_INVALID')
            release = body.get('releaseId')
            if not isinstance(release, str) or not re.fullmatch(r'[A-Za-z0-9_.-]{1,100}', release):
                release = None
            return {'verified': True, 'expiresAtUtc': timestamp(expiry),
                    'daysRemaining': int((expiry - now).total_seconds() // 86400), 'releaseId': release,
                    'sha256': fingerprint}
    finally:
        connection.close()


def available_memory_bytes():
    with open('/proc/meminfo', encoding='ascii') as stream:
        for line in stream:
            if line.startswith('MemAvailable:'):
                values = line.split()
                if len(values) == 3 and values[2] == 'kB':
                    return int(values[1]) * 1024
    raise MaintenanceError('MEMORY_UNAVAILABLE')


def certificate_maintenance():
    """Refresh the dedicated certificate state, retaining bounded public metadata."""
    manager = pathlib.Path('/opt/duli-cert/renewal.py')
    if not manager.is_file():
        return {'status': 'UNKNOWN', 'issues': ['CERTIFICATE_MAINTENANCE_UNAVAILABLE']}
    try:
        result = subprocess.run(['/usr/bin/python3', str(manager), 'status'], stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=25)
        path = pathlib.Path('/var/lib/duli-cert/status.json')
        info = path.lstat()
        if result.returncode or not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_size > 262144:
            raise ValueError('Certificate maintenance status unavailable')
        value = json.loads(path.read_text(encoding='utf-8'))
        if value.get('domain') != 'api.duli-ai.cn' or value.get('status') not in {'OK','WARNING','CRITICAL'}:
            raise ValueError('Certificate maintenance status invalid')
        return value
    except (OSError, ValueError, subprocess.SubprocessError):
        return {'status': 'UNKNOWN', 'issues': ['CERTIFICATE_MAINTENANCE_UNAVAILABLE']}


def update_incidents(result, status_root):
    """Keep one active incident per issue and a bounded recovered history."""
    path = status_root / 'incidents.json'
    try:
        previous = json.loads(path.read_text(encoding='utf-8'))
        active, recovered = previous['active'], previous['recovered']
        if not isinstance(active, dict) or not isinstance(recovered, list):
            raise ValueError('Incident state invalid')
    except FileNotFoundError:
        active, recovered = {}, []
    current = set(result['issues'])
    for code in list(active):
        if code not in current:
            recovered.append({**active.pop(code), 'recoveredAtUtc': result['atUtc']})
    for code in current:
        existing = active.get(code, {'code': code, 'firstSeenAtUtc': result['atUtc']})
        active[code] = {**existing, 'lastSeenAtUtc': result['atUtc'], 'level': result['status']}
    value = {'active': active, 'recovered': recovered[-100:], 'updatedAtUtc': result['atUtc']}
    atomic_json(path, value)
    return {'active': list(active.values()), 'recentlyRecovered': recovered[-10:]}


def read_json_regular(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or path.is_symlink() or info.st_size > 16384:
        raise ValueError('Invalid metadata file')
    with path.open(encoding='utf-8') as stream:
        return json.load(stream)


def latest_backup(backup_root, status_root, now):
    try:
        manifest = read_json_regular(backup_root / 'latest.json')
        filename = manifest['file']
        size = manifest['bytes']
        digest = manifest['sha256']
        verified = parse_timestamp(manifest['verifiedAtUtc'])
        if not isinstance(filename, str) or not FILENAME.fullmatch(filename):
            raise ValueError('Invalid filename')
        if not isinstance(size, int) or isinstance(size, bool) or size <= 16:
            raise ValueError('Invalid size')
        if not isinstance(digest, str) or not DIGEST.fullmatch(digest):
            raise ValueError('Invalid digest')
        if manifest.get('verification') != 'PG_RESTORE_LIST_PASS':
            raise ValueError('Unverified archive')
        artifact = backup_root / filename
        info = artifact.lstat()
        if not stat.S_ISREG(info.st_mode) or artifact.is_symlink() or info.st_size != size:
            raise ValueError('Artifact mismatch')
        recorded = read_json_regular(backup_root / (filename + '.json'))
        if recorded != manifest:
            raise ValueError('Per-backup manifest mismatch')
        age = (now - verified).total_seconds()
        if age < -300:
            raise ValueError('Backup timestamp in future')
        backup = {'state': 'verified', 'file': filename, 'sha256': digest, 'verifiedAtUtc': timestamp(verified),
                  'ageSeconds': max(0, int(age)), 'bytes': size,
                  'integrity': 'archive-checked-on-creation; metadata-and-size-rechecked'}
    except FileNotFoundError:
        backup = {'state': 'missing'}
        verified = None
    except (OSError, ValueError, TypeError, KeyError, json.JSONDecodeError):
        backup = {'state': 'invalid'}
        verified = None
    try:
        failure = read_json_regular(status_root / 'last-backup-failure.json')
        failed = parse_timestamp(failure['atUtc'])
        if verified is None or failed > verified:
            backup['lastBackupFailed'] = True
    except FileNotFoundError:
        pass
    except (OSError, ValueError, TypeError, KeyError, json.JSONDecodeError):
        backup['failureMetadataInvalid'] = True
    return backup


def evaluate_health(services, tls, disk_free, memory_available, backup, backup_unit='success'):
    issues = []
    severity = 0

    def issue(code, level):
        nonlocal severity
        issues.append(code)
        severity = max(severity, level)

    for name in SERVICE_NAMES:
        if services.get(name) != 'healthy':
            issue('SERVICE_' + name.upper() + '_UNHEALTHY', 2)
    if not tls.get('verified'):
        issue('TLS_OR_API_UNVERIFIED', 2)
    else:
        days = tls.get('daysRemaining')
        if not isinstance(days, int):
            issue('CERTIFICATE_EXPIRY_UNKNOWN', 2)
        elif days <= 7:
            issue('CERTIFICATE_EXPIRING_CRITICAL', 2)
        elif days <= 30:
            issue('CERTIFICATE_EXPIRING', 1)
    if disk_free is None:
        issue('DISK_UNAVAILABLE', 2)
    elif disk_free < 10 * 1024**3:
        issue('DISK_CRITICAL', 2)
    elif disk_free < 20 * 1024**3:
        issue('DISK_LOW', 1)
    if memory_available is None:
        issue('MEMORY_UNAVAILABLE', 2)
    elif memory_available < 256 * 1024**2:
        issue('MEMORY_CRITICAL', 2)
    elif memory_available < 512 * 1024**2:
        issue('MEMORY_LOW', 1)
    if backup.get('state') != 'verified':
        issue('BACKUP_' + ('INVALID' if backup.get('state') == 'invalid' else 'MISSING'), 2)
    elif backup.get('ageSeconds', 0) > 72 * 3600:
        issue('BACKUP_TOO_OLD_CRITICAL', 2)
    elif backup.get('ageSeconds', 0) > 48 * 3600:
        issue('BACKUP_OLD', 1)
    if backup.get('lastBackupFailed') or backup.get('failureMetadataInvalid'):
        issue('BACKUP_LAST_RUN_FAILED_OR_UNKNOWN', 2)
    if backup_unit != 'success':
        issue('BACKUP_UNIT_FAILED_OR_UNKNOWN', 2)
    return ('OK', 'WARNING', 'CRITICAL')[severity], issues


def check(backup_root=BACKUP_ROOT, status_root=STATUS_ROOT, now=None):
    now = now or dt.datetime.now(dt.timezone.utc)
    services = {name: service_health(container, name) for name, container in SERVICE_NAMES.items()}
    try:
        tls = tls_health(now)
    except (OSError, ValueError, TypeError, KeyError, json.JSONDecodeError, ssl.SSLError, MaintenanceError, http.client.HTTPException):
        tls = {'verified': False}
    try:
        disk_free = shutil.disk_usage('/').free
    except OSError:
        disk_free = None
    try:
        memory_available = available_memory_bytes()
    except (OSError, ValueError, MaintenanceError):
        memory_available = None
    backup = latest_backup(backup_root, status_root, now)
    unit_result = backup_unit_result()
    status, issues = evaluate_health(services, tls, disk_free, memory_available, backup, unit_result)
    certificate = certificate_maintenance()
    if tls.get('verified') and certificate.get('sha256') and tls.get('sha256') != certificate['sha256']:
        certificate['issues'].append('CERTIFICATE_SERVED_PAIR_MISMATCH')
        certificate['status'] = 'CRITICAL'
    if certificate.get('status') in {'WARNING', 'CRITICAL', 'UNKNOWN'}:
        issues.extend(certificate.get('issues', []))
        if certificate.get('status') == 'CRITICAL':
            status = 'CRITICAL'
        elif status == 'OK':
            status = 'WARNING'
    result = {'operation': 'check', 'atUtc': timestamp(now), 'status': status, 'services': services,
              'tlsAndApi': tls, 'diskFreeBytes': disk_free, 'memoryAvailableBytes': memory_available,
              'backup': backup, 'backupUnitResult': unit_result, 'issues': issues,
              'certificate': certificate}
    try:
        result['incidents'] = update_incidents(result, status_root)
        atomic_json(status_root / 'status.json', result)
    except (OSError, ValueError):
        result['status'] = 'CRITICAL'
        result['issues'].append('STATUS_WRITE_FAILED')
    return result


def backup(backup_root=BACKUP_ROOT, key=BACKUP_KEY, now=None):
    now = now or dt.datetime.now(dt.timezone.utc)
    try:
        info = key.lstat()
    except OSError:
        raise MaintenanceError('BACKUP_KEY_UNAVAILABLE')
    if not stat.S_ISREG(info.st_mode) or key.is_symlink() or info.st_uid != 0 or info.st_mode & 0o077:
        raise MaintenanceError('BACKUP_KEY_PERMISSIONS_UNSAFE')
    if service_health(DATABASE, 'database') != 'healthy':
        raise MaintenanceError('DATABASE_UNHEALTHY')
    if shutil.disk_usage('/').free < 10 * 1024**3:
        raise MaintenanceError('BACKUP_DISK_CRITICAL')
    label = now.astimezone(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    filename = 'postgres-' + label + '-' + uuid.uuid4().hex + '.dump.enc'
    descriptor, partial = tempfile.mkstemp(prefix='.postgres-', suffix='.partial.enc', dir=backup_root)
    partial = pathlib.Path(partial)
    with os.fdopen(descriptor, 'wb') as encrypted:
        pipeline(['docker', 'exec', DATABASE, 'pg_dump', '-U', 'postgres', '-d', 'cpa_platform', '--format=custom'],
                 ['openssl', 'enc', '-aes-256-cbc', '-salt', '-pbkdf2', '-iter', '200000', '-pass', 'file:' + str(key)],
                 encrypted, 900, 'PG_DUMP_FAILED', 'ENCRYPT_FAILED')
        encrypted.flush()
        os.fsync(encrypted.fileno())
    if partial.stat().st_size <= 16:
        raise MaintenanceError('ENCRYPTED_BACKUP_EMPTY')
    pipeline(['openssl', 'enc', '-d', '-aes-256-cbc', '-pbkdf2', '-iter', '200000', '-pass', 'file:' + str(key), '-in', str(partial)],
             ['docker', 'exec', '-i', DATABASE, 'pg_restore', '--list'],
             subprocess.DEVNULL, 900, 'DECRYPT_FAILED', 'ARCHIVE_READ_FAILED')
    manifest = {'file': filename, 'bytes': partial.stat().st_size, 'sha256': digest_file(partial),
                'createdAtUtc': timestamp(now), 'verifiedAtUtc': timestamp(), 'verification': 'PG_RESTORE_LIST_PASS',
                'format': 'postgres-custom-aes256-cbc-pbkdf2-200000', 'scope': 'nonproduction-control-plane'}
    final = backup_root / filename
    os.link(partial, final, follow_symlinks=False)
    os.unlink(partial)
    sync_directory(backup_root)
    atomic_json(backup_root / (filename + '.json'), manifest)
    atomic_json(backup_root / 'latest.json', manifest)
    return {'operation': 'backup', 'status': 'PASS', 'atUtc': timestamp(), 'backup': manifest}


def record_failure(status_root, code):
    value = {'operation': 'backup', 'status': 'FAILED', 'atUtc': timestamp(), 'code': code}
    failure_root = status_root / 'failures'
    ensure_directory(failure_root)
    atomic_json(failure_root / ('backup-' + uuid.uuid4().hex + '.json'), value)
    atomic_json(status_root / 'last-backup-failure.json', value)
    return value


def main():
    parser = argparse.ArgumentParser()
    actions = parser.add_mutually_exclusive_group(required=True)
    actions.add_argument('--check', action='store_true')
    actions.add_argument('--backup', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    try:
        ensure_directory(STATUS_ROOT)
        ensure_directory(BACKUP_ROOT)
        import fcntl
        descriptor = os.open(LOCK_PATH, os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
            os.close(descriptor)
            raise MaintenanceError('LOCK_PERMISSIONS_UNSAFE')
        with os.fdopen(descriptor, 'r+') as lock:
            deadline = time.monotonic() + (30 if args.backup else 0)
            while True:
                try:
                    fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if args.check:
                        print(json.dumps({'operation': 'check', 'status': 'SKIPPED_LOCKED', 'atUtc': timestamp()}))
                        return 0
                    if time.monotonic() >= deadline:
                        result = record_failure(STATUS_ROOT, 'BACKUP_LOCK_TIMEOUT')
                        print(json.dumps(result, sort_keys=True))
                        return 1
                    time.sleep(0.2)
            if args.check:
                result = check()
                print(json.dumps(result, sort_keys=True))
                return 1 if result['status'] == 'CRITICAL' else 0
            try:
                result = backup()
            except Exception as error:
                code = error.code if isinstance(error, MaintenanceError) else 'BACKUP_INTERNAL_FAILURE'
                try:
                    result = record_failure(STATUS_ROOT, code)
                except Exception:
                    result = {'operation': 'backup', 'status': 'FAILED', 'atUtc': timestamp(),
                              'code': code, 'failureRecord': 'UNAVAILABLE'}
                print(json.dumps(result, sort_keys=True))
                return 1
            print(json.dumps(result, sort_keys=True))
            return 0
    except Exception as error:
        code = error.code if isinstance(error, MaintenanceError) else 'MAINTENANCE_UNAVAILABLE'
        print(json.dumps({'operation': 'check' if args.check else 'backup', 'status': 'FAILED',
                          'atUtc': timestamp(), 'code': code}, sort_keys=True))
        return 1


if __name__ == '__main__':
    sys.exit(main())
