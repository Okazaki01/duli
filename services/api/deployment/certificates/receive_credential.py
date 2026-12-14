#!/usr/bin/env python3
"""Receive operator-supplied DNS credentials through SSH stdin without echoing them."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

from dns_hook import TencentProvider, HookError, read_credentials, verify_directory
from certificate_manager import locked_file

DIRECTORY = Path('/etc/duli-cert')
TARGET = DIRECTORY / 'dnspod.json'
PENDING = DIRECTORY / 'dnspod.pending.json'


def receive(raw=None, *, retry=False):
    if os.geteuid() != 0 or (not retry and (not isinstance(raw, bytes) or len(raw) > 32768)):
        raise HookError('DNS_CREDENTIAL_INPUT_INVALID')
    DIRECTORY.mkdir(mode=0o700, exist_ok=True)
    verify_directory(DIRECTORY, private=True)
    with locked_file(DIRECTORY / 'credential-submit.lock'):
        if retry:
            raw = json.dumps(read_credentials(PENDING)).encode('utf-8')
        return receive_locked(raw)


def receive_locked(raw):
    descriptor, temporary = tempfile.mkstemp(prefix='.credential-', dir=DIRECTORY)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        material = read_credentials(Path(temporary))
        if TARGET.exists():
            existing = read_credentials(TARGET)
            if existing != material:
                raise HookError('DNS_CREDENTIAL_ALREADY_CONFIGURED')
        # Failed validation is retained privately for a permission correction and retry.
        os.replace(temporary, PENDING)
        provider = TencentProvider(material)
        records = provider.list_records()
        os.replace(PENDING, TARGET)
        directory_fd = os.open(DIRECTORY, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
        return {'status': 'READY', 'credentialFingerprint': hashlib.sha256(material['secretId'].encode()).hexdigest(),
                'credentialMode': 'temporary' if material.get('sessionToken') else 'persistent',
                'domainId': int(os.environ.get('DULI_DNSPOD_DOMAIN_ID', '100000000')), 'recordsRead': len(records)}
    finally:
        if Path(temporary).exists():
            Path(temporary).unlink()


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['--retry']:
            result = receive(retry=True)
        elif not sys.argv[1:]:
            result = receive(sys.stdin.buffer.read(32769))
        else:
            raise HookError('DNS_CREDENTIAL_INPUT_INVALID')
        print('DULI_RESULT=' + json.dumps(result), flush=True)
    except HookError as error:
        print('DULI_RESULT=' + json.dumps({'status': 'FAIL', 'code': error.code}), flush=True)
        sys.exit(1)
    except Exception:
        print('DULI_RESULT=' + json.dumps({'status': 'FAIL', 'code': 'DNS_CREDENTIAL_CHECK_FAILED', 'privatePendingRetained': PENDING.exists()}), flush=True)
        sys.exit(1)
