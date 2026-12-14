#!/usr/bin/env python3
"""Receive a user-issued temporary COS identity through SSH standard input."""
import datetime
import json
import os
import pathlib
import stat
import sys
import tempfile

ROOT = pathlib.Path('/srv/duli/control/cos-acceptance/s41')


def reject(code, status='REJECTED'):
    print(json.dumps({'status': status, 'code': code}), flush=True)
    raise SystemExit(1)


def receive():
    if os.geteuid() != 0:
        reject('ROOT_RECEIVER_REQUIRED')
    raw = sys.stdin.buffer.read(65537)
    if len(raw) > 65536:
        reject('STS_RESPONSE_TOO_LARGE')
    value = json.loads(raw)
    response = value['Response']
    credentials = response['Credentials']
    if any(not isinstance(credentials.get(key), str) or not credentials[key].strip() for key in ['TmpSecretId', 'TmpSecretKey', 'Token']):
        reject('STS_RESPONSE_SHAPE_INVALID')
    seconds = response['ExpiredTime']
    if not isinstance(seconds, int) or isinstance(seconds, bool):
        reject('STS_EXPIRY_INVALID')
    expires = datetime.datetime.fromisoformat(response['Expiration'].replace('Z', '+00:00'))
    if expires.utcoffset() is None or int(expires.timestamp()) != seconds:
        reject('STS_EXPIRY_FIELDS_MISMATCH')
    remaining = seconds - int(datetime.datetime.now(datetime.timezone.utc).timestamp())
    if remaining < 120:
        reject('STS_EXPIRES_TOO_SOON')
    if remaining > 7330:
        reject('STS_DURATION_EXCEEDS_ACCEPTANCE_WINDOW')
    request_id = response.get('RequestId')
    if not isinstance(request_id, str) or not request_id.strip():
        reject('STS_ISSUER_REQUEST_ID_REQUIRED')
    root = ROOT.resolve(strict=True)
    if root != ROOT or not stat.S_ISDIR(os.lstat(root / 'private').st_mode):
        reject('STS_RECEIVER_ROOT_INVALID')
    runtime = root / 'private/sts-runtime'
    info = os.lstat(runtime)
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != 1000:
        reject('STS_RUNTIME_DIRECTORY_INVALID')
    if os.path.islink(runtime / 'sts.json'):
        reject('STS_TARGET_SYMLINK_REJECTED')
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', dir=runtime, prefix='.sts-', delete=False) as handle:
            temporary = handle.name
            json.dump(value, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.chown(temporary, 1000, 1000)
        os.chmod(temporary, 0o400)
        os.replace(temporary, runtime / 'sts.json')
        temporary = None
        try:
            directory = os.open(runtime, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        except OSError:
            reject('STS_INSTALL_DURABILITY_UNKNOWN', 'UNKNOWN')
    finally:
        if temporary is not None:
            pathlib.Path(temporary).unlink(missing_ok=True)
    print(json.dumps({'status': 'READY', 'expiresAtUtc': expires.isoformat(), 'remainingSeconds': remaining}), flush=True)


if __name__ == '__main__':
    try:
        receive()
    except SystemExit:
        raise
    except Exception:
        reject('STS_RESPONSE_INVALID_OR_WRITE_FAILED')
