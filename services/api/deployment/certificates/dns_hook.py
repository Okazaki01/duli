#!/usr/bin/env python3
"""Certbot DNS-01 hook restricted to the DULI API certificate challenge.

The hook publishes one separately owned TXT record per challenge.  It keeps a
durable journal before a remote mutation and writes only the operation UUID to
stdout.  The production entry point has fixed paths and needs a root-owned
credential file; the classes accept injected dependencies for offline tests.
"""

import contextlib
import base64
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time
import uuid


DOMAIN = 'api.duli-ai.cn'
ZONE = 'duli-ai.cn'
DOMAIN_ID = int(os.environ.get('DULI_DNSPOD_DOMAIN_ID', '100000000'))
SUBDOMAIN = '_acme-challenge.api'
FQDN = SUBDOMAIN + '.' + ZONE
RECORD_TYPE = 'TXT'
RECORD_LINE = '默认'
RECORD_TTL = 600
NAMESERVERS = ('boots.dnspod.net', 'erica.dnspod.net')
STATE_DIRECTORY = Path('/var/lib/duli-cert/dns')
CREDENTIAL_FILE = Path('/etc/duli-cert/dnspod.json')
VALUE_PATTERN = re.compile(r'^[A-Za-z0-9_-]{43}$')
MAX_JSON_BYTES = 65536
MAX_RECORDS = 10000
RECORD_FIELDS = ('id', 'name', 'type', 'value', 'remark', 'ttl', 'line', 'lineId', 'status', 'weight', 'mx')
STATES = {'PREPARED', 'PREEXISTING', 'CREATE_DISPATCHED', 'CREATE_UNKNOWN', 'CREATED',
          'ACTIVE', 'PROPAGATION_FAILED', 'CLEANUP_DISPATCHED', 'CLEANUP_UNKNOWN',
          'CONFLICT', 'CLEANED', 'CLEANED_ABSENT'}


class HookError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def utc_now():
    return dt.datetime.now(dt.timezone.utc)


def utc_text(value=None):
    value = value or utc_now()
    return value.astimezone(dt.timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate key')
        result[key] = value
    return result


def validate_challenge(domain, validation):
    if domain != DOMAIN or not isinstance(validation, str) or not VALUE_PATTERN.fullmatch(validation):
        raise HookError('DNS_CHALLENGE_INVALID')
    try:
        encoded = validation.encode('ascii')
        decoded = base64.urlsafe_b64decode(encoded + b'=')
        if len(decoded) != 32 or base64.urlsafe_b64encode(decoded).rstrip(b'=') != encoded:
            raise ValueError('noncanonical digest')
    except (ValueError, UnicodeError):
        raise HookError('DNS_CHALLENGE_INVALID')
    return hashlib.sha256((domain + '\0' + validation).encode('ascii')).hexdigest()


def validate_uuid(value):
    try:
        if not isinstance(value, str) or str(uuid.UUID(value)) != value:
            raise ValueError('invalid identifier')
    except (ValueError, TypeError, AttributeError):
        raise HookError('DNS_OPERATION_INVALID')
    return value


def verify_directory(path, *, require_root=True, private=False):
    """Check each existing component before opening a trusted location."""
    path = Path(os.path.abspath(path))
    current = Path(path.anchor)
    for part in path.parts[1:]:
        current /= part
        try:
            entry = current.lstat()
        except OSError:
            raise HookError('DNS_DIRECTORY_INVALID')
        if not stat.S_ISDIR(entry.st_mode) or stat.S_ISLNK(entry.st_mode):
            raise HookError('DNS_DIRECTORY_INVALID')
        if require_root and (entry.st_uid != 0 or entry.st_mode & 0o022):
            raise HookError('DNS_DIRECTORY_UNSAFE')
    if private and require_root and current.lstat().st_mode & 0o077:
        raise HookError('DNS_DIRECTORY_UNSAFE')
    return path


def read_regular(path, *, require_root=True, limit=MAX_JSON_BYTES):
    path = Path(path)
    verify_directory(path.parent, require_root=require_root)
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0)
    try:
        before = path.lstat()
        if not stat.S_ISREG(before.st_mode) or stat.S_ISLNK(before.st_mode) or before.st_nlink != 1:
            raise HookError('DNS_FILE_UNSAFE')
        descriptor = os.open(path, flags)
        try:
            opened = os.fstat(descriptor)
            if (not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1 or
                    (opened.st_dev, opened.st_ino) != (before.st_dev, before.st_ino) or
                    (require_root and (opened.st_uid != 0 or opened.st_mode & 0o077)) or
                    opened.st_size > limit):
                raise HookError('DNS_FILE_UNSAFE')
            chunks = []
            remaining = limit + 1
            while remaining:
                block = os.read(descriptor, min(remaining, 16384))
                if not block:
                    break
                chunks.append(block)
                remaining -= len(block)
            raw = b''.join(chunks)
            after = os.fstat(descriptor)
            if len(raw) > limit or (opened.st_size, opened.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                raise HookError('DNS_FILE_UNSAFE')
            return raw
        finally:
            os.close(descriptor)
    except FileNotFoundError:
        raise HookError('DNS_FILE_MISSING')
    except HookError:
        raise
    except OSError:
        raise HookError('DNS_FILE_UNAVAILABLE')


def parse_json(raw, code):
    try:
        return json.loads(raw.decode('utf-8'), object_pairs_hook=unique_object)
    except (ValueError, UnicodeError, TypeError):
        raise HookError(code)


def read_credentials(path=CREDENTIAL_FILE, *, require_root=True, now=utc_now):
    material = parse_json(read_regular(path, require_root=require_root, limit=32768), 'DNS_CREDENTIAL_INVALID')
    required = {'secretId', 'secretKey'}
    allowed = required | {'sessionToken', 'expiresAtUtc'}
    if not isinstance(material, dict) or not required <= set(material) or set(material) - allowed:
        raise HookError('DNS_CREDENTIAL_INVALID')
    for key in required:
        value = material.get(key)
        if not isinstance(value, str) or not value or len(value) > 512 or any(c in value for c in '\0\r\n'):
            raise HookError('DNS_CREDENTIAL_INVALID')
    token = material.get('sessionToken')
    if token is not None and (not isinstance(token, str) or not token or len(token) > 24000 or any(c in token for c in '\0\r\n')):
        raise HookError('DNS_CREDENTIAL_INVALID')
    expiry = material.get('expiresAtUtc')
    if token is not None and expiry is None:
        raise HookError('DNS_CREDENTIAL_EXPIRY_REQUIRED')
    if expiry is not None:
        try:
            if not isinstance(expiry, str):
                raise ValueError('invalid expiry')
            parsed = dt.datetime.fromisoformat(expiry.replace('Z', '+00:00'))
            if parsed.tzinfo is None:
                raise ValueError('timezone required')
            if now() >= parsed.astimezone(dt.timezone.utc):
                raise HookError('DNS_CREDENTIAL_EXPIRED')
        except HookError:
            raise
        except (ValueError, TypeError, OverflowError):
            raise HookError('DNS_CREDENTIAL_INVALID')
    return material


def sdk_modules():
    try:
        from tencentcloud.common import credential
        from tencentcloud.common.profile.client_profile import ClientProfile
        from tencentcloud.common.profile.http_profile import HttpProfile
        from tencentcloud.dnspod.v20210323 import dnspod_client, models
        return credential, ClientProfile, HttpProfile, dnspod_client, models
    except ImportError:
        raise HookError('DNS_SDK_UNAVAILABLE')


class TencentProvider:
    """Only the three fixed DNSPod API actions used by the hook."""

    def __init__(self, material, *, now=utc_now, modules=None):
        self.material = material
        self.now = now
        self.ensure_valid()
        credential, client_profile, http_profile, dnspod_client, self.models = modules or sdk_modules()
        sdk_credential = credential.Credential(material['secretId'], material['secretKey'], material.get('sessionToken'))
        http = http_profile()
        http.endpoint = 'dnspod.tencentcloudapi.com'
        http.reqTimeout = 20
        profile = client_profile()
        profile.httpProfile = http
        self.client = dnspod_client.DnspodClient(sdk_credential, '', profile)

    def ensure_valid(self):
        expiry = self.material.get('expiresAtUtc')
        if self.material.get('sessionToken') is not None and not expiry:
            raise HookError('DNS_CREDENTIAL_EXPIRY_REQUIRED')
        if expiry:
            try:
                parsed = dt.datetime.fromisoformat(expiry.replace('Z', '+00:00'))
                if parsed.tzinfo is None:
                    raise ValueError('timezone required')
                if self.now() >= parsed.astimezone(dt.timezone.utc):
                    raise HookError('DNS_CREDENTIAL_EXPIRED')
            except HookError:
                raise
            except (ValueError, TypeError, AttributeError):
                raise HookError('DNS_CREDENTIAL_INVALID')

    def list_records(self):
        records = []
        offset = 0
        while True:
            self.ensure_valid()
            request = self.models.DescribeRecordListRequest()
            request.Domain = ZONE
            request.DomainId = DOMAIN_ID
            request.Offset = offset
            request.Limit = 100
            request.ErrorOnEmpty = 'no'
            response = self.client.DescribeRecordList(request)
            items = response.RecordList or []
            if not isinstance(items, (list, tuple)) or len(items) > 100:
                raise HookError('DNS_PROVIDER_RESPONSE_INVALID')
            for item in items:
                records.append({
                    'id': item.RecordId, 'name': item.Name, 'type': item.Type, 'value': item.Value,
                    'remark': item.Remark or '', 'ttl': item.TTL, 'line': item.Line,
                    'lineId': item.LineId, 'status': item.Status, 'weight': item.Weight, 'mx': item.MX,
                })
            if len(records) > MAX_RECORDS:
                raise HookError('DNS_RECORD_LIST_TOO_LARGE')
            if len(items) < 100:
                return records
            offset += len(items)

    def create(self, value, remark):
        self.ensure_valid()
        validate_challenge(DOMAIN, value)
        if not isinstance(remark, str) or not re.fullmatch(r'DULI-S84-[a-f0-9-]{36}', remark):
            raise HookError('DNS_CHALLENGE_INVALID')
        validate_uuid(remark[len('DULI-S84-'):])
        request = self.models.CreateRecordRequest()
        request.Domain = ZONE
        request.DomainId = DOMAIN_ID
        request.SubDomain = SUBDOMAIN
        request.RecordType = RECORD_TYPE
        request.RecordLine = RECORD_LINE
        request.RecordLineId = '0'
        request.Value = value
        request.TTL = RECORD_TTL
        request.Status = 'ENABLE'
        request.Remark = remark
        return self.client.CreateRecord(request).RecordId

    def delete(self, record_id):
        self.ensure_valid()
        if not isinstance(record_id, int) or isinstance(record_id, bool) or record_id <= 0:
            raise HookError('DNS_OPERATION_INVALID')
        request = self.models.DeleteRecordRequest()
        request.Domain = ZONE
        request.DomainId = DOMAIN_ID
        request.RecordId = record_id
        self.client.DeleteRecord(request)


def sync_directory(path):
    if os.name == 'nt':
        return
    descriptor = os.open(path, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


class StateStore:
    def __init__(self, root=STATE_DIRECTORY, *, require_root=True, locking=True, clock=time.monotonic, sleep=time.sleep):
        self.root = verify_directory(root, require_root=require_root, private=True)
        self.require_root = require_root
        self.locking = locking
        self.clock = clock
        self.sleep = sleep

    @contextlib.contextmanager
    def lock(self):
        if not self.locking:
            yield
            return
        try:
            import fcntl
            path = self.root / '.lock'
            descriptor = os.open(path, os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
            entry = os.fstat(descriptor)
            if (not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1 or
                    (self.require_root and (entry.st_uid != 0 or entry.st_mode & 0o077))):
                os.close(descriptor)
                raise HookError('DNS_LOCK_UNSAFE')
            deadline = self.clock() + 30
            try:
                while True:
                    try:
                        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        if self.clock() >= deadline:
                            raise HookError('DNS_LOCK_TIMEOUT')
                        self.sleep(0.2)
                yield
            finally:
                os.close(descriptor)
        except ImportError:
            raise HookError('DNS_LOCK_UNAVAILABLE')

    def load(self, name):
        if not re.fullmatch(r'(?:intent-[a-f0-9]{64}|operation-[a-f0-9-]{36})\.json', name):
            raise HookError('DNS_STATE_NAME_INVALID')
        try:
            raw = read_regular(self.root / name, require_root=self.require_root)
        except HookError as error:
            if error.code == 'DNS_FILE_MISSING':
                return None
            raise
        return parse_json(raw, 'DNS_STATE_INVALID')

    def save(self, name, value):
        if not re.fullmatch(r'(?:intent-[a-f0-9]{64}|operation-[a-f0-9-]{36})\.json', name):
            raise HookError('DNS_STATE_NAME_INVALID')
        raw = (json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')) + '\n').encode('utf-8')
        if len(raw) > MAX_JSON_BYTES:
            raise HookError('DNS_STATE_TOO_LARGE')
        temporary = self.root / ('.state-' + uuid.uuid4().hex + '.partial')
        flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0)
        try:
            descriptor = os.open(temporary, flags, 0o600)
            with os.fdopen(descriptor, 'wb') as stream:
                stream.write(raw)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, self.root / name)
            sync_directory(self.root)
        except OSError:
            raise HookError('DNS_STATE_WRITE_FAILED')


def operation_filename(operation_id):
    return 'operation-' + validate_uuid(operation_id) + '.json'


def validate_record(record):
    if not isinstance(record, dict) or set(record) != set(RECORD_FIELDS):
        raise HookError('DNS_PROVIDER_RESPONSE_INVALID')
    if not isinstance(record['id'], int) or isinstance(record['id'], bool) or record['id'] <= 0:
        raise HookError('DNS_PROVIDER_RESPONSE_INVALID')
    if any(not isinstance(record[key], str) for key in ('name', 'type', 'value', 'remark', 'line', 'lineId', 'status')):
        raise HookError('DNS_PROVIDER_RESPONSE_INVALID')
    if not isinstance(record['ttl'], int) or isinstance(record['ttl'], bool) or record['ttl'] <= 0:
        raise HookError('DNS_PROVIDER_RESPONSE_INVALID')
    if any(value is not None and (not isinstance(value, int) or isinstance(value, bool)) for value in (record['weight'], record['mx'])):
        raise HookError('DNS_PROVIDER_RESPONSE_INVALID')
    return record


def authoritative_propagation(validation, *, deadline_seconds=300, interval_seconds=5,
                              clock=time.monotonic, sleep=time.sleep, query=None):
    def query_dns(server):
        result = subprocess.run(['/usr/bin/dig', '@' + server, FQDN, 'TXT', '+short', '+time=3', '+tries=1'],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=5, check=True)
        return result.stdout.splitlines()

    query = query or query_dns
    deadline = clock() + deadline_seconds
    while True:
        visible = []
        for server in NAMESERVERS:
            try:
                visible.append(('"' + validation + '"') in [line.strip() for line in query(server)])
            except (OSError, subprocess.SubprocessError, UnicodeError):
                visible.append(False)
        if all(visible):
            return
        remaining = deadline - clock()
        if remaining <= 0:
            raise HookError('DNS_PROPAGATION_TIMEOUT')
        sleep(min(interval_seconds, remaining))


class ChallengeHook:
    def __init__(self, store, provider, *, propagation=authoritative_propagation, now=utc_now):
        self.store = store
        self.provider = provider
        self.propagation = propagation
        self.now = now

    def _records(self):
        try:
            records = self.provider.list_records()
            if not isinstance(records, list) or len(records) > MAX_RECORDS:
                raise HookError('DNS_PROVIDER_RESPONSE_INVALID')
            records = [validate_record(record) for record in records]
            if len({record['id'] for record in records}) != len(records):
                raise HookError('DNS_PROVIDER_RESPONSE_INVALID')
            return records
        except HookError:
            raise
        except Exception:
            raise HookError('DNS_PROVIDER_UNAVAILABLE')

    def _save_operation(self, operation):
        operation['updatedAtUtc'] = utc_text(self.now())
        self.store.save(operation_filename(operation['operationId']), operation)

    def _load_operation(self, operation_id, intent_hash, validation):
        operation = self.store.load(operation_filename(operation_id))
        if (not isinstance(operation, dict) or operation.get('version') != 1 or
                operation.get('operationId') != operation_id or operation.get('intentHash') != intent_hash or
                operation.get('domain') != DOMAIN or operation.get('subdomain') != SUBDOMAIN or
                operation.get('validation') != validation or operation.get('status') not in STATES or
                operation.get('remark') != 'DULI-S84-' + operation_id):
            raise HookError('DNS_STATE_INVALID')
        record_id = operation.get('recordId')
        if record_id is not None and (not isinstance(record_id, int) or isinstance(record_id, bool) or record_id <= 0):
            raise HookError('DNS_STATE_INVALID')
        snapshot = operation.get('snapshot')
        if snapshot is not None:
            validate_record(snapshot)
            if snapshot['id'] != record_id:
                raise HookError('DNS_STATE_INVALID')
        return operation

    def _resolve_operation(self, intent_hash, validation):
        index_name = 'intent-' + intent_hash + '.json'
        index = self.store.load(index_name)
        if index is not None:
            if (not isinstance(index, dict) or index.get('version') != 1 or index.get('intentHash') != intent_hash or
                    not isinstance(index.get('operationId'), str)):
                raise HookError('DNS_STATE_INVALID')
            operation = self._load_operation(validate_uuid(index['operationId']), intent_hash, validation)
            if operation['status'] not in {'CLEANED', 'CLEANED_ABSENT'}:
                return operation
        operation_id = str(uuid.uuid4())
        operation = {'version': 1, 'operationId': operation_id, 'intentHash': intent_hash, 'domain': DOMAIN,
                     'subdomain': SUBDOMAIN, 'validation': validation, 'remark': 'DULI-S84-' + operation_id,
                     'status': 'PREPARED', 'recordId': None, 'snapshot': None,
                     'createdAtUtc': utc_text(self.now()), 'updatedAtUtc': utc_text(self.now())}
        # Persist the operation before the index; no DNS request occurs before both writes.
        self._save_operation(operation)
        self.store.save(index_name, {'version': 1, 'intentHash': intent_hash, 'operationId': operation_id})
        return operation

    @staticmethod
    def _matching_values(records, validation):
        return [record for record in records if record['name'].lower().rstrip('.') == SUBDOMAIN and
                record['type'].upper() == RECORD_TYPE and record['value'] == validation]

    def _mark_unknown(self, operation):
        operation['status'] = 'CREATE_UNKNOWN'
        try:
            operation['candidateIds'] = [record['id'] for record in self._matching_values(self._records(), operation['validation'])]
            operation['candidateListAvailable'] = True
        except HookError:
            operation['candidateListAvailable'] = False
        self._save_operation(operation)
        raise HookError('DNS_CREATE_UNKNOWN')

    def _find_owned(self, operation, records):
        matches = [record for record in records if record['id'] == operation['recordId']]
        if not matches:
            return None
        record = matches[0]
        if (record['name'].lower().rstrip('.') != SUBDOMAIN or record['type'].upper() != RECORD_TYPE or
                record['value'] != operation['validation'] or record['remark'] != operation['remark'] or
                record['ttl'] != RECORD_TTL or record['line'] != RECORD_LINE or record['lineId'] != '0' or
                record['status'].upper() != 'ENABLE' or
                (operation['snapshot'] is not None and record != operation['snapshot'])):
            operation['status'] = 'CONFLICT'
            self._save_operation(operation)
            raise HookError('DNS_RECORD_CHANGED')
        return record

    def authenticate(self, domain, validation):
        intent_hash = validate_challenge(domain, validation)
        with self.store.lock():
            operation = self._resolve_operation(intent_hash, validation)
            if operation['status'] in {'CREATE_DISPATCHED', 'CREATE_UNKNOWN'}:
                self._mark_unknown(operation)
            if operation['status'] in {'CLEANUP_DISPATCHED', 'CLEANUP_UNKNOWN', 'CONFLICT', 'PROPAGATION_FAILED'}:
                raise HookError('DNS_CLEANUP_REQUIRED')
            if operation['status'] in {'PREPARED', 'PREEXISTING'}:
                self.provider.ensure_valid()
                existing = self._matching_values(self._records(), validation)
                if existing:
                    operation['status'] = 'PREEXISTING'
                    self._save_operation(operation)
                    raise HookError('DNS_PREEXISTING_MATCH')
                operation['status'] = 'CREATE_DISPATCHED'
                self._save_operation(operation)
                try:
                    record_id = self.provider.create(validation, operation['remark'])
                    if not isinstance(record_id, int) or isinstance(record_id, bool) or record_id <= 0:
                        raise ValueError('missing record identifier')
                except HookError as error:
                    # The provider checks expiry before invoking the SDK.
                    if error.code == 'DNS_CREDENTIAL_EXPIRED':
                        operation['status'] = 'PREPARED'
                        self._save_operation(operation)
                        raise
                    self._mark_unknown(operation)
                except Exception:
                    self._mark_unknown(operation)
                operation['recordId'] = record_id
                operation['status'] = 'CREATED'
                self._save_operation(operation)
            self.provider.ensure_valid()
            record = self._find_owned(operation, self._records())
            if record is None:
                raise HookError('DNS_CREATED_RECORD_NOT_VISIBLE')
            if operation['snapshot'] is None:
                operation['snapshot'] = record
                self._save_operation(operation)
            try:
                self.propagation(validation)
            except Exception as error:
                operation['status'] = 'PROPAGATION_FAILED'
                self._save_operation(operation)
                try:
                    self._cleanup_owned(operation)
                except HookError:
                    raise HookError('DNS_PROPAGATION_CLEANUP_REQUIRED')
                if isinstance(error, HookError):
                    raise error
                raise HookError('DNS_PROPAGATION_FAILED')
            operation['status'] = 'ACTIVE'
            self._save_operation(operation)
            return operation['operationId']

    def _cleanup_owned(self, operation):
        if operation['status'] in {'CLEANED', 'CLEANED_ABSENT'}:
            return
        if operation['status'] == 'CONFLICT':
            raise HookError('DNS_RECORD_CHANGED')
        if operation['status'] in {'CREATE_DISPATCHED', 'CREATE_UNKNOWN', 'PREPARED', 'PREEXISTING'} or operation['recordId'] is None:
            raise HookError('DNS_CREATE_UNKNOWN')
        record = self._find_owned(operation, self._records())
        if record is None:
            if operation['snapshot'] is None:
                raise HookError('DNS_RECORD_VISIBILITY_UNKNOWN')
            operation['status'] = 'CLEANED_ABSENT'
            self._save_operation(operation)
            return
        self.provider.ensure_valid()
        previous_status = operation['status']
        operation['status'] = 'CLEANUP_DISPATCHED'
        self._save_operation(operation)
        try:
            self.provider.delete(operation['recordId'])
        except HookError as error:
            if error.code == 'DNS_CREDENTIAL_EXPIRED':
                operation['status'] = previous_status
                self._save_operation(operation)
                raise
            operation['status'] = 'CLEANUP_UNKNOWN'
            self._save_operation(operation)
            raise HookError('DNS_DELETE_UNKNOWN')
        except Exception:
            operation['status'] = 'CLEANUP_UNKNOWN'
            self._save_operation(operation)
            raise HookError('DNS_DELETE_UNKNOWN')
        operation['status'] = 'CLEANED'
        self._save_operation(operation)

    def cleanup(self, domain, validation, operation_id):
        intent_hash = validate_challenge(domain, validation)
        operation_id = validate_uuid(operation_id)
        with self.store.lock():
            operation = self._load_operation(operation_id, intent_hash, validation)
            self._cleanup_owned(operation)


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    try:
        if args not in (['auth'], ['cleanup']):
            raise HookError('DNS_ACTION_INVALID')
        if os.name != 'posix' or not hasattr(os, 'geteuid') or os.geteuid() != 0:
            raise HookError('DNS_ROOT_REQUIRED')
        domain = os.environ.get('CERTBOT_DOMAIN')
        validation = os.environ.get('CERTBOT_VALIDATION')
        validate_challenge(domain, validation)
        material = read_credentials()
        provider = TencentProvider(material)
        hook = ChallengeHook(StateStore(), provider)
        if args[0] == 'auth':
            print(hook.authenticate(domain, validation), flush=True)
        else:
            hook.cleanup(domain, validation, os.environ.get('CERTBOT_AUTH_OUTPUT', '').strip())
        return 0
    except HookError as error:
        sys.stderr.write(error.code + '\n')
    except Exception:
        sys.stderr.write('DNS_HOOK_FAILED\n')
    return 1


if __name__ == '__main__':
    sys.exit(main())
