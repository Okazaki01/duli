#!/usr/bin/env python3
"""Publish a verified certificate pair and reconcile interrupted publications."""

import argparse
import contextlib
import datetime as dt
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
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


DOMAIN = 'api.duli-ai.cn'
TLS_ROOT = Path('/srv/duli/control/nonprod/tls')
ACME_ROOT = Path('/srv/duli/control/nonprod/acme/config')
STATE_ROOT = Path('/var/lib/duli-cert')
MAINTENANCE_LOCK = Path('/var/lib/duli-maintenance/maintenance.lock')
EDGE = 'duli-control-nonprod-edge-1'
UUID = re.compile(r'^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$')


class CertificateError(Exception):
    pass


def utc_now():
    return dt.datetime.now(dt.timezone.utc).isoformat().replace('+00:00', 'Z')


def require(condition, code):
    if not condition:
        raise CertificateError(code)


def command(args, *, input_bytes=None, timeout=25):
    try:
        result = subprocess.run(args, input=input_bytes, capture_output=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError):
        raise CertificateError('CERTIFICATE_COMMAND_UNAVAILABLE')
    require(result.returncode == 0, 'CERTIFICATE_COMMAND_FAILED')
    return result.stdout


def check_directory(path, group=None):
    require(path.is_absolute() and path.resolve() == path, 'CERTIFICATE_DIRECTORY_UNSAFE')
    for directory in [path, *path.parents]:
        info = directory.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022, 'CERTIFICATE_DIRECTORY_UNSAFE')
    if group is not None:
        require(path.stat().st_gid == group, 'CERTIFICATE_DIRECTORY_GROUP_INVALID')


def ordinary_file(path, max_bytes=1024 * 1024):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1 and
            not info.st_mode & 0o022 and info.st_size <= max_bytes, 'CERTIFICATE_FILE_UNSAFE')
    return info


def atomic_json(path, value):
    descriptor, temporary = tempfile.mkstemp(prefix='.' + path.name + '-', dir=path.parent)
    with os.fdopen(descriptor, 'w', encoding='utf-8') as output:
        json.dump(value, output, ensure_ascii=False, sort_keys=True)
        output.write('\n')
        output.flush()
        os.fsync(output.fileno())
    os.replace(temporary, path)
    sync_directory(path.parent)


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


@contextlib.contextmanager
def locked_file(path, timeout=35):
    descriptor = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(descriptor)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1 and not info.st_mode & 0o077, 'CERTIFICATE_LOCK_UNSAFE')
        deadline = time.monotonic() + timeout
        while True:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                require(time.monotonic() < deadline, 'CERTIFICATE_LOCK_BUSY')
                time.sleep(0.1)
        yield
    finally:
        os.close(descriptor)


def certificate_metadata(cert, key, *, domain=DOMAIN, ca_file=None):
    ordinary_file(cert)
    ordinary_file(key)
    command(['openssl', 'x509', '-in', str(cert), '-noout', '-checkend', '0'])
    command(['openssl', 'x509', '-in', str(cert), '-noout', '-checkhost', domain])
    names = command(['openssl', 'x509', '-in', str(cert), '-noout', '-ext', 'subjectAltName']).decode('ascii')
    require(set(re.findall(r'DNS:([^,\s]+)', names)) == {domain} and 'IP Address:' not in names, 'CERTIFICATE_DOMAIN_NOT_APPROVED')
    certificate_key = command(['openssl', 'x509', '-in', str(cert), '-pubkey', '-noout'])
    private_public = command(['openssl', 'pkey', '-in', str(key), '-pubout'])
    require(certificate_key == private_public, 'CERTIFICATE_KEY_MISMATCH')
    verify = ['openssl', 'verify', '-purpose', 'sslserver', '-verify_hostname', domain]
    if ca_file:
        verify += ['-CAfile', str(ca_file)]
    verify += ['-untrusted', str(cert), str(cert)]
    command(verify)
    der = command(['openssl', 'x509', '-in', str(cert), '-outform', 'DER'])
    expiry = command(['openssl', 'x509', '-in', str(cert), '-enddate', '-noout']).decode('ascii').strip().split('=', 1)[1]
    expires = dt.datetime.fromtimestamp(ssl.cert_time_to_seconds(expiry), dt.timezone.utc)
    return {'sha256': hashlib.sha256(der).hexdigest(), 'expiresAtUtc': expires.isoformat().replace('+00:00', 'Z'), 'domain': domain}


class CertificatePublisher:
    def __init__(self, tls_root=TLS_ROOT, state_root=STATE_ROOT, *, ca_file=None, edge=EDGE, probe=None, maintenance_lock=MAINTENANCE_LOCK):
        self.tls_root = Path(tls_root)
        self.state_root = Path(state_root)
        self.ca_file = ca_file
        self.edge = edge
        self.probe_override = probe
        self.maintenance_lock = Path(maintenance_lock)
        self.state_root.mkdir(mode=0o700, parents=True, exist_ok=True)
        check_directory(self.state_root)
        check_directory(self.tls_root, 101)
        self.versions = self.tls_root / 'versions'
        if not self.versions.exists():
            self.versions.mkdir(mode=0o750)
            os.chown(self.versions, 0, 101)
            os.chmod(self.versions, 0o750)
        check_directory(self.versions, 101)

    @contextlib.contextmanager
    def locks(self):
        with locked_file(self.state_root / 'publish.lock'):
            with locked_file(self.maintenance_lock):
                yield

    def current(self):
        path = self.tls_root / 'current'
        if not path.exists() and not path.is_symlink():
            return None
        require(path.is_symlink(), 'CERTIFICATE_CURRENT_NOT_LINK')
        target = os.readlink(path)
        parts = Path(target).parts
        require(len(parts) == 2 and parts[0] == 'versions' and UUID.fullmatch(parts[1]), 'CERTIFICATE_CURRENT_UNSAFE')
        check_directory(self.tls_root / target, 101)
        return parts[1]

    def switch(self, version):
        require(UUID.fullmatch(version), 'CERTIFICATE_VERSION_INVALID')
        check_directory(self.versions / version, 101)
        temporary = self.tls_root / ('.current-' + str(uuid.uuid4()))
        os.symlink('versions/' + version, temporary)
        os.replace(temporary, self.tls_root / 'current')
        sync_directory(self.tls_root)

    def stage(self, cert, key):
        version = str(uuid.uuid4())
        directory = self.versions / version
        directory.mkdir(mode=0o750)
        os.chown(directory, 0, 101)
        os.chmod(directory, 0o750)
        for name, source in [('fullchain.pem', cert), ('privkey.pem', key)]:
            ordinary_file(Path(source))
            destination = directory / name
            with Path(source).open('rb') as reader, destination.open('xb') as writer:
                shutil.copyfileobj(reader, writer)
                writer.flush()
                os.fsync(writer.fileno())
            os.chown(destination, 0, 101)
            os.chmod(destination, 0o640)
        metadata = certificate_metadata(directory / 'fullchain.pem', directory / 'privkey.pem', ca_file=self.ca_file)
        atomic_json(directory / 'certificate.json', {'version': version, 'createdAtUtc': utc_now(), **metadata})
        os.chown(directory / 'certificate.json', 0, 101)
        os.chmod(directory / 'certificate.json', 0o640)
        sync_directory(directory)
        sync_directory(self.versions)
        return version, metadata

    def inspect_edge(self):
        raw = command(['docker', 'inspect', '--format', '{{.Id}}|{{.State.Running}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}', self.edge]).decode().strip().split('|')
        require(len(raw) == 4 and raw[1:] == ['true', 'duli-control-nonprod', 'edge'] and re.fullmatch(r'[a-f0-9]{64}', raw[0]), 'CERTIFICATE_EDGE_IDENTITY_INVALID')
        return raw[0]

    def reload(self):
        container = self.inspect_edge()
        command(['docker', 'exec', container, 'nginx', '-t'])
        command(['docker', 'exec', container, 'nginx', '-s', 'reload'])

    def probe(self, expected):
        if self.probe_override:
            return self.probe_override(expected)
        context = ssl.create_default_context(cafile=self.ca_file)
        deadline = time.monotonic() + 15
        while True:
            try:
                with socket.create_connection(('127.0.0.1', 18443), timeout=4) as connection:
                    with context.wrap_socket(connection, server_hostname=DOMAIN) as channel:
                        fingerprint = hashlib.sha256(channel.getpeercert(binary_form=True)).hexdigest()
                        require(fingerprint == expected, 'CERTIFICATE_SERVED_FINGERPRINT_MISMATCH')
                        channel.sendall(('GET /api/v1/health HTTP/1.1\r\nHost: ' + DOMAIN + '\r\nConnection: close\r\n\r\n').encode('ascii'))
                        response = http.client.HTTPResponse(channel)
                        response.begin()
                        payload = response.read(8193)
                        require(response.status == 200 and len(payload) <= 8192, 'CERTIFICATE_API_HEALTH_FAILED')
                        value = json.loads(payload)
                        require(value.get('status') == 'ok' and value.get('examSystem') == 'CN_CPA' and value.get('controlScope') == 'account-learning', 'CERTIFICATE_API_HEALTH_FAILED')
                        return {'sha256': fingerprint, 'releaseId': value.get('releaseId'), 'freshConnection': True}
            except (OSError, ValueError, CertificateError, http.client.HTTPException):
                if time.monotonic() >= deadline:
                    raise CertificateError('CERTIFICATE_SERVED_VERIFICATION_FAILED')
                time.sleep(0.3)

    def metadata(self, version):
        directory = self.versions / version
        check_directory(directory, 101)
        return certificate_metadata(directory / 'fullchain.pem', directory / 'privkey.pem', ca_file=self.ca_file)

    def record(self, operation):
        operation['updatedAtUtc'] = utc_now()
        atomic_json(self.state_root / 'publication.json', operation)
        operations = self.state_root / 'publications'
        operations.mkdir(mode=0o700, exist_ok=True)
        check_directory(operations)
        sync_directory(self.state_root)
        atomic_json(operations / (operation['operationId'] + '.json'), operation)

    def reconcile(self):
        path = self.state_root / 'publication.json'
        if not path.exists():
            return
        ordinary_file(path)
        operation = json.loads(path.read_text())
        if operation.get('state') not in {'PREPARED', 'SWITCHED', 'ROLLING_BACK', 'RECOVERY_REQUIRED'}:
            return
        previous = operation.get('previousVersion')
        candidate = operation.get('candidateVersion')
        require(isinstance(previous, str) and UUID.fullmatch(previous) and isinstance(candidate, str) and UUID.fullmatch(candidate), 'CERTIFICATE_RECOVERY_RECORD_INVALID')
        current = self.current()
        require(current in {previous, candidate}, 'CERTIFICATE_CURRENT_CHANGED_EXTERNALLY')
        selected = current
        try:
            metadata = self.metadata(selected)
        except CertificateError:
            selected = candidate if current == previous else previous
            metadata = self.metadata(selected)
        self.switch(selected)
        self.reload()
        served = self.probe(metadata['sha256'])
        operation.update(state='VERIFIED' if selected == candidate else 'ROLLED_BACK',
                         result='INTERRUPTED_PUBLICATION_RECOVERED', served=served)
        self.record(operation)

    def initialize_existing(self):
        with self.locks():
            current = self.current()
            if current:
                return {'status': 'PASS', 'version': current, **self.metadata(current)}
            version, metadata = self.stage(self.tls_root / 'fullchain.pem', self.tls_root / 'privkey.pem')
            self.switch(version)
            return {'status': 'PASS', 'version': version, **metadata}

    def publish(self, cert, key):
        with self.locks():
            self.reconcile()
            previous = self.current()
            require(previous is not None, 'CERTIFICATE_LAYOUT_NOT_INITIALIZED')
            version, metadata = self.stage(Path(cert), Path(key))
            operation = {'operationId': str(uuid.uuid4()), 'startedAtUtc': utc_now(), 'previousVersion': previous,
                         'candidateVersion': version, 'candidate': metadata, 'state': 'PREPARED'}
            self.record(operation)
            try:
                self.switch(version)
                operation['state'] = 'SWITCHED'
                self.record(operation)
                self.reload()
                served = self.probe(metadata['sha256'])
            except Exception:
                operation['state'] = 'ROLLING_BACK'
                self.record(operation)
                try:
                    self.switch(previous)
                    self.reload()
                    self.probe(self.metadata(previous)['sha256'])
                    operation.update(state='ROLLED_BACK', result='CANDIDATE_REJECTED')
                except Exception:
                    operation.update(state='RECOVERY_REQUIRED', result='ROLLBACK_VERIFICATION_FAILED')
                self.record(operation)
                raise CertificateError(operation['result'])
            operation.update(state='VERIFIED', result='PASS', served=served)
            self.record(operation)
            return {'status': 'PASS', 'version': version, **metadata, 'served': served}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['initialize', 'publish'])
    args = parser.parse_args()
    try:
        require(os.geteuid() == 0, 'CERTIFICATE_ROOT_REQUIRED')
        os.umask(0o077)
        publisher = CertificatePublisher()
        if args.action == 'initialize':
            result = publisher.initialize_existing()
        else:
            expected = ACME_ROOT / 'live' / DOMAIN
            require(os.environ.get('RENEWED_LINEAGE') == str(expected), 'CERTIFICATE_LINEAGE_NOT_APPROVED')
            cert, key = (expected / 'fullchain.pem').resolve(strict=True), (expected / 'privkey.pem').resolve(strict=True)
            require(cert.parent == (ACME_ROOT / 'archive' / DOMAIN) and key.parent == cert.parent, 'CERTIFICATE_LINEAGE_NOT_APPROVED')
            result = publisher.publish(cert, key)
        print(json.dumps(result, sort_keys=True))
        return 0
    except Exception as error:
        code = str(error) if isinstance(error, CertificateError) else 'CERTIFICATE_PUBLICATION_FAILED'
        print(json.dumps({'status': 'FAIL', 'code': code}), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
