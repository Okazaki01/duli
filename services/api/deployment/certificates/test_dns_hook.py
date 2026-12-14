"""Offline regression checks for the fixed-scope DNS-01 hook."""

import copy
import datetime as dt
import io
import json
import os
from pathlib import Path
import tempfile
import types
import unittest
from unittest import mock
import uuid

import dns_hook as hook


VALIDATION = 'A' * 43
OTHER_VALIDATION = 'B' * 42 + 'A'
TEST_ROOT = Path(__file__).resolve().parents[4] / 'work/tasks/duli-server-s84-20261115/tmp/dns-hook-tests'


def record(record_id, name, record_type, value, *, remark='', ttl=600, line='默认', line_id='0', status='ENABLE'):
    return {'id': record_id, 'name': name, 'type': record_type, 'value': value, 'remark': remark,
            'ttl': ttl, 'line': line, 'lineId': line_id, 'status': status, 'weight': None, 'mx': None}


class FakeProvider:
    def __init__(self):
        self.records = [record(1, '@', 'A', '192.0.2.1'), record(2, 'www', 'A', '192.0.2.1'),
                        record(3, hook.SUBDOMAIN, 'TXT', 'old-existing-value')]
        self.create_calls = []
        self.delete_calls = []
        self.create_timeout = None
        self.delete_timeout = None
        self.expired = False

    def ensure_valid(self):
        if self.expired:
            raise hook.HookError('DNS_CREDENTIAL_EXPIRED')

    def list_records(self):
        self.ensure_valid()
        return copy.deepcopy(self.records)

    def create(self, value, remark):
        self.ensure_valid()
        self.create_calls.append((value, remark))
        next_id = max(item['id'] for item in self.records) + 1
        if self.create_timeout != 'before':
            self.records.append(record(next_id, hook.SUBDOMAIN, 'TXT', value, remark=remark))
        if self.create_timeout:
            raise TimeoutError('simulated provider timeout')
        return next_id

    def delete(self, record_id):
        self.ensure_valid()
        self.delete_calls.append(record_id)
        if self.delete_timeout != 'before':
            self.records = [item for item in self.records if item['id'] != record_id]
        if self.delete_timeout:
            raise TimeoutError('simulated provider timeout')


class FakePosixEnvironment:
    name = 'posix'

    def __init__(self):
        self.environ = {'CERTBOT_DOMAIN': hook.DOMAIN, 'CERTBOT_VALIDATION': VALIDATION}

    def geteuid(self):
        return 0

    def __getattr__(self, name):
        return getattr(os, name)


class HookTests(unittest.TestCase):
    def setUp(self):
        TEST_ROOT.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(prefix='case-', dir=TEST_ROOT)
        self.root = Path(self.temporary.name)
        self.store = hook.StateStore(self.root, require_root=False, locking=False)
        self.provider = FakeProvider()
        self.engine = hook.ChallengeHook(self.store, self.provider, propagation=lambda value: None)

    def tearDown(self):
        self.temporary.cleanup()

    def current_operation(self, validation=VALIDATION):
        digest = hook.validate_challenge(hook.DOMAIN, validation)
        index = self.store.load('intent-' + digest + '.json')
        return self.store.load(hook.operation_filename(index['operationId']))

    def test_rejects_wrong_domain_or_invalid_validation_before_provider_access(self):
        for domain, value in [('other.example', VALIDATION), (hook.DOMAIN, 'too-short'),
                              (hook.DOMAIN, 'A' * 42 + '='), (hook.DOMAIN, 'A' * 42 + 'B'), (hook.DOMAIN, None)]:
            with self.subTest(domain=domain, value=value), self.assertRaisesRegex(hook.HookError, 'DNS_CHALLENGE_INVALID'):
                self.engine.authenticate(domain, value)
        self.assertEqual(self.provider.create_calls, [])
        self.assertEqual(list(self.root.iterdir()), [])

    def test_created_record_is_the_only_record_cleaned_and_cleanup_is_idempotent(self):
        before = copy.deepcopy(self.provider.records)
        operation_id = self.engine.authenticate(hook.DOMAIN, VALIDATION)
        self.assertEqual(str(uuid.UUID(operation_id)), operation_id)
        operation = self.current_operation()
        self.assertEqual(operation['status'], 'ACTIVE')
        created_id = operation['recordId']
        self.engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)
        self.engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)
        self.assertEqual(self.provider.records, before)
        self.assertEqual(self.provider.delete_calls, [created_id])
        self.assertEqual(self.current_operation()['status'], 'CLEANED')

    def test_auth_retry_reuses_the_same_owned_record(self):
        operation_id = self.engine.authenticate(hook.DOMAIN, VALIDATION)
        retried_id = self.engine.authenticate(hook.DOMAIN, VALIDATION)
        self.assertEqual(operation_id, retried_id)
        self.assertEqual(len(self.provider.create_calls), 1)
        self.engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)

    def test_new_attempt_after_cleanup_has_a_new_id_and_old_cleanup_is_harmless(self):
        first = self.engine.authenticate(hook.DOMAIN, VALIDATION)
        self.engine.cleanup(hook.DOMAIN, VALIDATION, first)
        second = self.engine.authenticate(hook.DOMAIN, VALIDATION)
        self.assertNotEqual(first, second)
        second_id = self.current_operation()['recordId']
        previous_deletes = len(self.provider.delete_calls)
        self.engine.cleanup(hook.DOMAIN, VALIDATION, first)
        self.assertTrue(any(item['id'] == second_id for item in self.provider.records))
        self.assertEqual(len(self.provider.delete_calls), previous_deletes)
        self.engine.cleanup(hook.DOMAIN, VALIDATION, second)
        self.assertEqual(len(self.provider.delete_calls), previous_deletes + 1)

    def test_historical_matching_value_is_never_claimed_or_deleted(self):
        self.provider.records.append(record(77, hook.SUBDOMAIN, 'TXT', VALIDATION, remark='someone-else'))
        with self.assertRaisesRegex(hook.HookError, 'DNS_PREEXISTING_MATCH'):
            self.engine.authenticate(hook.DOMAIN, VALIDATION)
        operation = self.current_operation()
        self.assertEqual(operation['status'], 'PREEXISTING')
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREATE_UNKNOWN'):
            self.engine.cleanup(hook.DOMAIN, VALIDATION, operation['operationId'])
        self.assertTrue(any(item['id'] == 77 for item in self.provider.records))
        self.assertEqual(self.provider.delete_calls, [])
        self.assertEqual(self.provider.create_calls, [])

    def test_create_timeout_with_candidate_is_retained_and_never_recreated_or_deleted(self):
        self.provider.create_timeout = 'after'
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREATE_UNKNOWN'):
            self.engine.authenticate(hook.DOMAIN, VALIDATION)
        operation = self.current_operation()
        self.assertEqual(operation['status'], 'CREATE_UNKNOWN')
        self.assertEqual(len(operation['candidateIds']), 1)
        self.assertIsNone(operation['recordId'])
        self.provider.create_timeout = None
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREATE_UNKNOWN'):
            self.engine.authenticate(hook.DOMAIN, VALIDATION)
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREATE_UNKNOWN'):
            self.engine.cleanup(hook.DOMAIN, VALIDATION, operation['operationId'])
        self.assertEqual(len(self.provider.create_calls), 1)
        self.assertEqual(self.provider.delete_calls, [])

    def test_create_timeout_without_candidate_also_does_not_retry_the_write(self):
        self.provider.create_timeout = 'before'
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREATE_UNKNOWN'):
            self.engine.authenticate(hook.DOMAIN, VALIDATION)
        self.assertEqual(self.current_operation()['candidateIds'], [])
        self.provider.create_timeout = None
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREATE_UNKNOWN'):
            self.engine.authenticate(hook.DOMAIN, VALIDATION)
        self.assertEqual(len(self.provider.create_calls), 1)

    def test_modified_owned_record_is_preserved_even_if_later_reverted(self):
        operation_id = self.engine.authenticate(hook.DOMAIN, VALIDATION)
        operation = self.current_operation()
        owned = next(item for item in self.provider.records if item['id'] == operation['recordId'])
        old_value = owned['value']
        owned['value'] = OTHER_VALIDATION
        with self.assertRaisesRegex(hook.HookError, 'DNS_RECORD_CHANGED'):
            self.engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)
        owned['value'] = old_value
        with self.assertRaisesRegex(hook.HookError, 'DNS_RECORD_CHANGED'):
            self.engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)
        self.assertEqual(self.provider.delete_calls, [])
        self.assertEqual(self.current_operation()['status'], 'CONFLICT')

    def test_modified_name_type_ttl_status_line_and_remark_are_preserved(self):
        for field, changed in [('name', 'www'), ('type', 'A'), ('ttl', 300), ('status', 'DISABLE'),
                               ('lineId', '10=1'), ('remark', 'new-owner')]:
            with self.subTest(field=field):
                state_dir = self.root / field
                state_dir.mkdir()
                provider = FakeProvider()
                engine = hook.ChallengeHook(hook.StateStore(state_dir, require_root=False, locking=False), provider,
                                            propagation=lambda value: None)
                operation_id = engine.authenticate(hook.DOMAIN, VALIDATION)
                owned = next(item for item in provider.records if item['id'] == 4)
                owned[field] = changed
                with self.assertRaisesRegex(hook.HookError, 'DNS_RECORD_CHANGED'):
                    engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)
                self.assertEqual(provider.delete_calls, [])

    def test_delete_timeout_after_server_commit_reconciles_absence_without_second_delete(self):
        operation_id = self.engine.authenticate(hook.DOMAIN, VALIDATION)
        self.provider.delete_timeout = 'after'
        with self.assertRaisesRegex(hook.HookError, 'DNS_DELETE_UNKNOWN'):
            self.engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)
        self.assertEqual(self.current_operation()['status'], 'CLEANUP_UNKNOWN')
        self.provider.delete_timeout = None
        self.engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)
        self.assertEqual(self.current_operation()['status'], 'CLEANED_ABSENT')
        self.assertEqual(self.provider.delete_calls, [4])

    def test_delete_timeout_before_commit_retries_only_the_same_checked_record(self):
        operation_id = self.engine.authenticate(hook.DOMAIN, VALIDATION)
        self.provider.delete_timeout = 'before'
        with self.assertRaisesRegex(hook.HookError, 'DNS_DELETE_UNKNOWN'):
            self.engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)
        self.provider.delete_timeout = None
        self.engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)
        self.assertEqual(self.provider.delete_calls, [4, 4])
        self.assertEqual(self.current_operation()['status'], 'CLEANED')

    def test_expiry_before_delete_preserves_known_owned_record_for_retry(self):
        class ExpireBeforeDelete(FakeProvider):
            def delete(self, record_id):
                self.expired = True
                return super().delete(record_id)
        provider = ExpireBeforeDelete()
        engine = hook.ChallengeHook(self.store, provider, propagation=lambda value: None)
        operation_id = engine.authenticate(hook.DOMAIN, VALIDATION)
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREDENTIAL_EXPIRED'):
            engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)
        self.assertEqual(self.current_operation()['status'], 'ACTIVE')
        self.assertEqual(provider.delete_calls, [])
        self.assertTrue(any(item['id'] == 4 for item in provider.records))

    def test_propagation_failure_cleans_its_owned_record(self):
        def failed(value):
            raise hook.HookError('DNS_PROPAGATION_TIMEOUT')
        self.engine.propagation = failed
        with self.assertRaisesRegex(hook.HookError, 'DNS_PROPAGATION_TIMEOUT'):
            self.engine.authenticate(hook.DOMAIN, VALIDATION)
        self.assertEqual(self.provider.delete_calls, [4])
        self.assertEqual(self.current_operation()['status'], 'CLEANED')

    def test_propagation_failure_with_unknown_cleanup_is_preserved(self):
        self.engine.propagation = lambda value: (_ for _ in ()).throw(hook.HookError('DNS_PROPAGATION_TIMEOUT'))
        self.provider.delete_timeout = 'before'
        with self.assertRaisesRegex(hook.HookError, 'DNS_PROPAGATION_CLEANUP_REQUIRED'):
            self.engine.authenticate(hook.DOMAIN, VALIDATION)
        self.assertEqual(self.current_operation()['status'], 'CLEANUP_UNKNOWN')

    def test_corrupt_index_stops_before_any_remote_mutation(self):
        operation_id = self.engine.authenticate(hook.DOMAIN, VALIDATION)
        digest = hook.validate_challenge(hook.DOMAIN, VALIDATION)
        (self.root / ('intent-' + digest + '.json')).write_text('{"invalid":', encoding='utf-8')
        with self.assertRaisesRegex(hook.HookError, 'DNS_STATE_INVALID'):
            self.engine.authenticate(hook.DOMAIN, VALIDATION)
        self.assertEqual(len(self.provider.create_calls), 1)
        self.engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)

    def test_expiry_before_create_remains_retryable_without_unknown_state(self):
        class ExpireBeforeCreate(FakeProvider):
            def create(self, value, remark):
                self.expired = True
                return super().create(value, remark)
        provider = ExpireBeforeCreate()
        engine = hook.ChallengeHook(self.store, provider, propagation=lambda value: None)
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREDENTIAL_EXPIRED'):
            engine.authenticate(hook.DOMAIN, VALIDATION)
        self.assertEqual(self.current_operation()['status'], 'PREPARED')
        self.assertEqual(provider.create_calls, [])

    def test_expiry_after_create_persists_ownership_before_failure(self):
        class ExpireAfterCreate(FakeProvider):
            def create(self, value, remark):
                created = super().create(value, remark)
                self.expired = True
                return created
        provider = ExpireAfterCreate()
        engine = hook.ChallengeHook(self.store, provider, propagation=lambda value: None)
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREDENTIAL_EXPIRED'):
            engine.authenticate(hook.DOMAIN, VALIDATION)
        operation = self.current_operation()
        self.assertEqual(operation['status'], 'CREATED')
        self.assertEqual(operation['recordId'], 4)
        provider.expired = False
        operation_id = engine.authenticate(hook.DOMAIN, VALIDATION)
        self.assertEqual(operation_id, operation['operationId'])
        self.assertEqual(len(provider.create_calls), 1)
        engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)

    def test_cleanup_requires_matching_operation_and_validation(self):
        operation_id = self.engine.authenticate(hook.DOMAIN, VALIDATION)
        with self.assertRaisesRegex(hook.HookError, 'DNS_STATE_INVALID'):
            self.engine.cleanup(hook.DOMAIN, OTHER_VALIDATION, operation_id)
        with self.assertRaisesRegex(hook.HookError, 'DNS_OPERATION_INVALID'):
            self.engine.cleanup(hook.DOMAIN, VALIDATION, 'not-a-uuid')
        self.assertEqual(self.provider.delete_calls, [])
        self.engine.cleanup(hook.DOMAIN, VALIDATION, operation_id)

    def test_cli_emits_only_the_operation_id_and_cleanup_is_silent(self):
        fake_os = FakePosixEnvironment()
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(hook, 'os', fake_os), mock.patch.object(hook, 'read_credentials', return_value={}), \
             mock.patch.object(hook, 'TencentProvider', return_value=self.provider), \
             mock.patch.object(hook, 'StateStore', return_value=self.store), \
             mock.patch.object(hook, 'ChallengeHook', return_value=self.engine), \
             mock.patch.object(hook, 'sync_directory', return_value=None), \
             mock.patch.object(hook.sys, 'stdout', out), mock.patch.object(hook.sys, 'stderr', err):
            self.assertEqual(hook.main(['auth']), 0)
            operation_id = out.getvalue().strip()
            self.assertEqual(str(uuid.UUID(operation_id)), operation_id)
            self.assertEqual(err.getvalue(), '')
            fake_os.environ['CERTBOT_AUTH_OUTPUT'] = operation_id
            out.seek(0)
            out.truncate(0)
            self.assertEqual(hook.main(['cleanup']), 0)
            self.assertEqual(out.getvalue(), '')
            self.assertEqual(err.getvalue(), '')

    def test_cli_sanitizes_provider_failure_and_validation_fails_before_credential_read(self):
        fake_os = FakePosixEnvironment()
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(hook, 'os', fake_os), mock.patch.object(hook, 'read_credentials', return_value={}) as read, \
             mock.patch.object(hook, 'TencentProvider', return_value=self.provider), \
             mock.patch.object(hook, 'StateStore', return_value=self.store), \
             mock.patch.object(hook, 'ChallengeHook', return_value=self.engine), \
             mock.patch.object(hook, 'sync_directory', return_value=None), \
             mock.patch.object(hook.sys, 'stdout', out), mock.patch.object(hook.sys, 'stderr', err):
            self.provider.create_timeout = 'before'
            self.assertEqual(hook.main(['auth']), 1)
            self.assertEqual(out.getvalue(), '')
            self.assertEqual(err.getvalue(), 'DNS_CREATE_UNKNOWN\n')
            read.reset_mock()
            err.seek(0)
            err.truncate(0)
            fake_os.environ['CERTBOT_DOMAIN'] = 'unrelated.example'
            self.assertEqual(hook.main(['auth']), 1)
            self.assertEqual(err.getvalue(), 'DNS_CHALLENGE_INVALID\n')
            read.assert_not_called()


class CredentialAndDnsTests(unittest.TestCase):
    def setUp(self):
        TEST_ROOT.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(prefix='credentials-', dir=TEST_ROOT)
        self.root = Path(self.temporary.name)
        self.now = dt.datetime(2030, 1, 1, 0, 0, tzinfo=dt.timezone.utc)

    def tearDown(self):
        self.temporary.cleanup()

    def test_token_and_expiry_are_forwarded_to_the_official_sdk(self):
        path = self.root / 'credential.json'
        material = {'secretId': 'synthetic-id', 'secretKey': 'synthetic-key', 'sessionToken': 'synthetic-token',
                    'expiresAtUtc': '2030-01-01T00:05:00Z'}
        path.write_text(json.dumps(material), encoding='utf-8')
        read = hook.read_credentials(path, require_root=False, now=lambda: self.now)
        observed = {}
        class Credential:
            def __init__(self, identity, key, token=None):
                observed['tokenMatched'] = token == material['sessionToken']
        class Profile:
            pass
        class Http:
            pass
        class Client:
            def __init__(self, credential, region, profile):
                observed['endpointPinned'] = profile.httpProfile.endpoint == 'dnspod.tencentcloudapi.com'
                observed['timeoutBounded'] = profile.httpProfile.reqTimeout == 20
        modules = (types.SimpleNamespace(Credential=Credential), Profile, Http,
                   types.SimpleNamespace(DnspodClient=Client), types.SimpleNamespace())
        provider = hook.TencentProvider(read, now=lambda: self.now, modules=modules)
        self.assertTrue(observed['tokenMatched'])
        self.assertTrue(observed['endpointPinned'])
        self.assertTrue(observed['timeoutBounded'])
        provider.now = lambda: self.now + dt.timedelta(minutes=5)
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREDENTIAL_EXPIRED'):
            provider.ensure_valid()

    def test_short_lived_credential_requires_expiry_and_rejects_expired_value(self):
        path = self.root / 'credential.json'
        path.write_text(json.dumps({'secretId': 'id', 'secretKey': 'key', 'sessionToken': 'token'}), encoding='utf-8')
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREDENTIAL_EXPIRY_REQUIRED'):
            hook.read_credentials(path, require_root=False, now=lambda: self.now)
        path.write_text(json.dumps({'secretId': 'id', 'secretKey': 'key', 'sessionToken': 'token',
                                    'expiresAtUtc': '2030-01-01T00:00:00Z'}), encoding='utf-8')
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREDENTIAL_EXPIRED'):
            hook.read_credentials(path, require_root=False, now=lambda: self.now)

    def test_provider_rejects_missing_expiry_even_for_direct_construction(self):
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREDENTIAL_EXPIRY_REQUIRED'):
            hook.TencentProvider({'secretId': 'id', 'secretKey': 'key', 'sessionToken': 'token'}, now=lambda: self.now)

    def test_sdk_requests_are_fixed_to_the_certificate_domain_and_txt_record(self):
        observed = {}
        class Credential:
            def __init__(self, identity, key, token=None): pass
        class Profile: pass
        class Http: pass
        class Client:
            def __init__(self, credential, region, profile): pass
            def DescribeRecordList(self, request):
                observed['list'] = vars(request).copy()
                return types.SimpleNamespace(RecordList=[])
            def CreateRecord(self, request):
                observed['create'] = vars(request).copy()
                return types.SimpleNamespace(RecordId=42)
            def DeleteRecord(self, request):
                observed['delete'] = vars(request).copy()
        models = types.SimpleNamespace(DescribeRecordListRequest=types.SimpleNamespace,
                                       CreateRecordRequest=types.SimpleNamespace,
                                       DeleteRecordRequest=types.SimpleNamespace)
        modules = (types.SimpleNamespace(Credential=Credential), Profile, Http,
                   types.SimpleNamespace(DnspodClient=Client), models)
        provider = hook.TencentProvider({'secretId': 'id', 'secretKey': 'key'}, now=lambda: self.now, modules=modules)
        self.assertEqual(provider.list_records(), [])
        operation_id = str(uuid.uuid4())
        self.assertEqual(provider.create(VALIDATION, 'DULI-S84-' + operation_id), 42)
        provider.delete(42)
        self.assertEqual(observed['list'], {'Domain': hook.ZONE, 'DomainId': hook.DOMAIN_ID,
                                             'Offset': 0, 'Limit': 100, 'ErrorOnEmpty': 'no'})
        self.assertEqual(observed['create'], {'Domain': hook.ZONE, 'DomainId': hook.DOMAIN_ID,
            'SubDomain': hook.SUBDOMAIN, 'RecordType': 'TXT', 'RecordLine': '默认', 'RecordLineId': '0',
            'Value': VALIDATION, 'TTL': 600, 'Status': 'ENABLE', 'Remark': 'DULI-S84-' + operation_id})
        self.assertEqual(observed['delete'], {'Domain': hook.ZONE, 'DomainId': hook.DOMAIN_ID, 'RecordId': 42})
        with self.assertRaisesRegex(hook.HookError, 'DNS_CHALLENGE_INVALID'):
            provider.create('short', 'DULI-S84-' + operation_id)
        with self.assertRaisesRegex(hook.HookError, 'DNS_OPERATION_INVALID'):
            provider.delete(-1)

    def test_hardlinked_credential_file_is_rejected(self):
        path = self.root / 'credential.json'
        other = self.root / 'second-name.json'
        path.write_text(json.dumps({'secretId': 'id', 'secretKey': 'key'}), encoding='utf-8')
        os.link(path, other)
        with self.assertRaisesRegex(hook.HookError, 'DNS_FILE_UNSAFE'):
            hook.read_credentials(path, require_root=False, now=lambda: self.now)

    def test_sdk_lists_all_pages_so_changed_record_ids_remain_observable(self):
        observed = []
        class Credential:
            def __init__(self, identity, key, token=None): pass
        class Profile: pass
        class Http: pass
        class Client:
            def __init__(self, credential, region, profile): pass
            def DescribeRecordList(self, request):
                observed.append(request.Offset)
                first = request.Offset + 1
                count = 100 if request.Offset == 0 else 1
                items = [types.SimpleNamespace(RecordId=index, Name='example', Type='TXT', Value='sample',
                    Remark=None, TTL=600, Line='默认', LineId='0', Status='ENABLE', Weight=None, MX=None)
                    for index in range(first, first + count)]
                return types.SimpleNamespace(RecordList=items)
        models = types.SimpleNamespace(DescribeRecordListRequest=types.SimpleNamespace)
        modules = (types.SimpleNamespace(Credential=Credential), Profile, Http,
                   types.SimpleNamespace(DnspodClient=Client), models)
        provider = hook.TencentProvider({'secretId': 'id', 'secretKey': 'key'}, now=lambda: self.now, modules=modules)
        records = provider.list_records()
        self.assertEqual(observed, [0, 100])
        self.assertEqual(len(records), 101)
        self.assertEqual(records[-1]['id'], 101)

    def test_credentials_reject_duplicate_keys_and_unexpected_fields(self):
        path = self.root / 'credential.json'
        path.write_text('{"secretId":"id","secretId":"other","secretKey":"key"}', encoding='utf-8')
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREDENTIAL_INVALID'):
            hook.read_credentials(path, require_root=False, now=lambda: self.now)
        path.write_text(json.dumps({'secretId': 'id', 'secretKey': 'key', 'extra': 'no'}), encoding='utf-8')
        with self.assertRaisesRegex(hook.HookError, 'DNS_CREDENTIAL_INVALID'):
            hook.read_credentials(path, require_root=False, now=lambda: self.now)

    def test_both_authoritative_nameservers_must_report_the_exact_value(self):
        class Clock:
            seconds = 0
            def now(self): return self.seconds
            def sleep(self, seconds): self.seconds += seconds
        clock = Clock()
        calls = []
        def query(server):
            calls.append(server)
            if server == hook.NAMESERVERS[0] or clock.seconds >= 5:
                return ['"' + VALIDATION + '"']
            return ['"' + OTHER_VALIDATION + '"']
        hook.authoritative_propagation(VALIDATION, deadline_seconds=12, interval_seconds=5,
                                       clock=clock.now, sleep=clock.sleep, query=query)
        self.assertEqual(clock.seconds, 5)
        self.assertEqual(set(calls), set(hook.NAMESERVERS))

    def test_authoritative_timeout_is_bounded(self):
        class Clock:
            seconds = 0
            def now(self): return self.seconds
            def sleep(self, seconds): self.seconds += seconds
        clock = Clock()
        with self.assertRaisesRegex(hook.HookError, 'DNS_PROPAGATION_TIMEOUT'):
            hook.authoritative_propagation(VALIDATION, deadline_seconds=7, interval_seconds=5,
                                           clock=clock.now, sleep=clock.sleep, query=lambda server: [])
        self.assertEqual(clock.seconds, 7)


if __name__ == '__main__':
    unittest.main()
