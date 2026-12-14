"""Linux-only synthetic verification of the SSH temporary-identity receiver."""
import contextlib
import datetime
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import shutil
import stat
import sys
import tempfile
from unittest.mock import patch

source = pathlib.Path(sys.argv[1]).resolve(strict=True)
workspace = pathlib.Path(sys.argv[2]).resolve(strict=True)
spec = importlib.util.spec_from_file_location('cos_receiver', source)
receiver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(receiver)
root = pathlib.Path(tempfile.mkdtemp(prefix='receiver-synthetic-', dir=workspace))
receiver.ROOT = root
private = root / 'private'
private.mkdir(mode=0o700)
runtime = private / 'sts-runtime'
runtime.mkdir(mode=0o500)
os.chown(runtime, 1000, 1000)
results = []


def response(lifetime=3600, identity='first'):
    seconds = int(datetime.datetime.now(datetime.timezone.utc).timestamp()) + lifetime
    return {'Response': {'Credentials': {'TmpSecretId': 'synthetic-id-' + identity, 'TmpSecretKey': 'synthetic-key', 'Token': 'synthetic-token'},
            'ExpiredTime': seconds, 'Expiration': datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc).isoformat(), 'RequestId': 'synthetic-' + identity}}


def submit(value):
    raw = value if isinstance(value, bytes) else json.dumps(value).encode('utf-8')
    output = io.StringIO()
    with patch.object(sys, 'stdin', type('SyntheticInput', (), {'buffer': io.BytesIO(raw)})()), contextlib.redirect_stdout(output):
        try:
            receiver.receive()
        except SystemExit:
            pass
    text = output.getvalue()
    assert all(secret not in text for secret in ['synthetic-key', 'synthetic-token', 'synthetic-id-'])
    return json.loads(text)


def check(name, action):
    action()
    results.append({'name': name, 'status': 'PASS'})


try:
    def install():
        value = submit(response())
        assert value['status'] == 'READY'
        assert stat.S_IMODE(os.stat(runtime / 'sts.json').st_mode) == 0o400
        assert os.stat(runtime / 'sts.json').st_uid == 1000
    check('a genuine one-hour-shaped response is installed without a fixed fifteen-minute constraint', install)

    def validate():
        original = (runtime / 'sts.json').read_bytes()
        samples = [response(30), response(8000), response()]
        samples[-1]['Response']['Expiration'] = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=2)).isoformat()
        no_token = response()
        no_token['Response']['Credentials']['Token'] = ''
        no_request = response()
        del no_request['Response']['RequestId']
        for item in samples + [no_token, no_request, b'x' * 65537]:
            assert submit(item)['status'] == 'REJECTED'
            assert (runtime / 'sts.json').read_bytes() == original
    check('invalid, expired, mismatched and oversized responses leave the selected identity intact', validate)

    def replace():
        with (runtime / 'sts.json').open('rb') as old:
            before = old.read()
            assert submit(response(7200, 'second'))['status'] == 'READY'
            old.seek(0)
            assert old.read() == before
            assert (runtime / 'sts.json').read_bytes() != before
        assert not list(runtime.glob('.sts-*'))
    check('directory-mounted replacement preserves old handles while fresh opens select the new identity', replace)

    def failure():
        original = (runtime / 'sts.json').read_bytes()
        with patch.object(os, 'replace', side_effect=OSError('synthetic replacement failure')):
            try:
                submit(response(3600, 'third'))
            except OSError:
                pass
        assert (runtime / 'sts.json').read_bytes() == original
        assert not list(runtime.glob('.sts-*'))
    check('replacement failure cleans the temporary file and retains the prior identity', failure)

    def uncertain():
        real_fsync = os.fsync
        def fail_directory(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                raise OSError('synthetic directory durability failure')
            return real_fsync(fd)
        with patch.object(os, 'fsync', side_effect=fail_directory):
            value = submit(response(3600, 'uncertain'))
        assert value == {'status': 'UNKNOWN', 'code': 'STS_INSTALL_DURABILITY_UNKNOWN'}
    check('a failure after atomic installation reports an unknown durability result', uncertain)
finally:
    if not root.is_relative_to(workspace) or root == workspace:
        raise RuntimeError('SYNTHETIC_CLEANUP_OUTSIDE_WORKSPACE')
    shutil.rmtree(root)

print(json.dumps({'status': 'PASS', 'results': results, 'synthetic': True, 'credentialValuesPrinted': False}))
