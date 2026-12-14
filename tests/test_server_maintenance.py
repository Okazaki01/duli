import datetime as dt
import importlib.util
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
MODULE_PATH = ROOT / 'services/api/deployment/maintenance/duli_control_maintenance.py'
SPEC = importlib.util.spec_from_file_location('duli_control_maintenance', MODULE_PATH)
maintenance = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(maintenance)
TASK_TMP = ROOT / 'work/tasks/duli-server-s5-s8-20261109/tmp/maintenance-tests'
NOW = dt.datetime(2026, 11, 9, 8, 0, 0, tzinfo=dt.timezone.utc)
GIB = 1024 ** 3
MIB = 1024 ** 2


def healthy_services():
    return {name: 'healthy' for name in maintenance.SERVICE_NAMES}


class HealthEvaluationTests(unittest.TestCase):
    def evaluate(self, **changes):
        values = {'services': healthy_services(), 'tls': {'verified': True, 'daysRemaining': 90},
                  'disk_free': 57 * GIB, 'memory_available': 2 * GIB,
                  'backup': {'state': 'verified', 'ageSeconds': 3600}}
        values.update(changes)
        return maintenance.evaluate_health(**values)

    def test_healthy_current_backup_returns_ok(self):
        self.assertEqual(self.evaluate(), ('OK', []))

    def test_thresholds_distinguish_warning_and_critical(self):
        self.assertEqual(self.evaluate(tls={'verified': True, 'daysRemaining': 30})[0], 'WARNING')
        self.assertEqual(self.evaluate(tls={'verified': True, 'daysRemaining': 7})[0], 'CRITICAL')
        self.assertEqual(self.evaluate(disk_free=19 * GIB, memory_available=400 * MIB)[0], 'WARNING')
        self.assertEqual(self.evaluate(disk_free=9 * GIB)[0], 'CRITICAL')
        self.assertEqual(self.evaluate(memory_available=200 * MIB)[0], 'CRITICAL')
        self.assertEqual(self.evaluate(backup={'state': 'verified', 'ageSeconds': 49 * 3600})[0], 'WARNING')
        self.assertEqual(self.evaluate(backup={'state': 'verified', 'ageSeconds': 73 * 3600})[0], 'CRITICAL')

    def test_unhealthy_missing_and_failed_unit_are_critical(self):
        services = healthy_services()
        services['api'] = 'unhealthy'
        status, issues = self.evaluate(services=services, tls={'verified': False},
                                       backup={'state': 'missing'}, backup_unit='timeout')
        self.assertEqual(status, 'CRITICAL')
        self.assertIn('SERVICE_API_UNHEALTHY', issues)
        self.assertIn('TLS_OR_API_UNVERIFIED', issues)
        self.assertIn('BACKUP_MISSING', issues)
        self.assertIn('BACKUP_UNIT_FAILED_OR_UNKNOWN', issues)

    def test_prior_failed_backup_stays_critical_until_newer_verified_success(self):
        status, issues = self.evaluate(backup={'state': 'verified', 'ageSeconds': 10, 'lastBackupFailed': True})
        self.assertEqual(status, 'CRITICAL')
        self.assertIn('BACKUP_LAST_RUN_FAILED_OR_UNKNOWN', issues)

    def test_container_requires_expected_compose_labels_and_health(self):
        good = mock.Mock(stdout='healthy|duli-control-nonprod|api\n')
        wrong = mock.Mock(stdout='healthy|another-project|api\n')
        with mock.patch.object(maintenance.subprocess, 'run', return_value=good):
            self.assertEqual(maintenance.service_health('expected-name', 'api'), 'healthy')
        with mock.patch.object(maintenance.subprocess, 'run', return_value=wrong):
            self.assertEqual(maintenance.service_health('expected-name', 'api'), 'unhealthy')

    def test_backup_unit_result_unknown_and_nonzero_are_fail_closed(self):
        with mock.patch.object(maintenance.subprocess, 'run', return_value=mock.Mock(stdout='timeout\n')):
            self.assertEqual(maintenance.backup_unit_result(), 'timeout')
        with mock.patch.object(maintenance.subprocess, 'run', side_effect=OSError()):
            self.assertEqual(maintenance.backup_unit_result(), 'unknown')

    def test_tls_check_uses_expected_sni_host_and_real_health_payload(self):
        connection = mock.MagicMock()
        channel = mock.MagicMock()
        channel.__enter__.return_value = channel
        channel.getpeercert.return_value = {'notAfter': 'Feb  7 00:45:41 2027 GMT'}
        context = mock.Mock()
        context.wrap_socket.return_value = channel
        response = mock.Mock(status=200)
        response.read.return_value = b'{"status":"ok","examSystem":"CN_CPA","releaseId":"s1s3-20261109-01"}'
        with mock.patch.object(maintenance.socket, 'create_connection', return_value=connection), \
             mock.patch.object(maintenance.ssl, 'create_default_context', return_value=context), \
             mock.patch.object(maintenance.http.client, 'HTTPResponse', return_value=response):
            result = maintenance.tls_health(NOW)
        context.wrap_socket.assert_called_once_with(connection, server_hostname='api.duli-ai.cn')
        self.assertIn(b'Host: api.duli-ai.cn\r\n', channel.sendall.call_args.args[0])
        self.assertTrue(result['verified'])
        self.assertEqual(result['releaseId'], 's1s3-20261109-01')
        self.assertEqual(result['expiresAtUtc'], '2027-02-07T00:45:41.000000Z')

    def test_tls_check_rejects_wrong_health_body(self):
        connection = mock.MagicMock()
        channel = mock.MagicMock()
        channel.__enter__.return_value = channel
        channel.getpeercert.return_value = {'notAfter': 'Feb  7 00:45:41 2027 GMT'}
        context = mock.Mock()
        context.wrap_socket.return_value = channel
        response = mock.Mock(status=200)
        for payload in [b'{"status":"ok","examSystem":"WRONG"}', b'[]', b'null']:
            response.read.return_value = payload
            with mock.patch.object(maintenance.socket, 'create_connection', return_value=connection), \
                 mock.patch.object(maintenance.ssl, 'create_default_context', return_value=context), \
                 mock.patch.object(maintenance.http.client, 'HTTPResponse', return_value=response):
                with self.assertRaises(maintenance.MaintenanceError) as caught:
                    maintenance.tls_health(NOW)
            self.assertEqual(caught.exception.code, 'API_HEALTH_INVALID')


class BackupMetadataTests(unittest.TestCase):
    def setUp(self):
        TASK_TMP.mkdir(parents=True, exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(dir=TASK_TMP)
        self.root = Path(self.tmp.name)
        self.backups = self.root / 'backups'
        self.status = self.root / 'status'
        self.backups.mkdir()
        self.status.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def fixture(self, when=NOW - dt.timedelta(hours=1)):
        name = 'postgres-20261109T070000Z-' + 'a' * 32 + '.dump.enc'
        artifact = self.backups / name
        artifact.write_bytes(b'Encrypted synthetic backup' * 2)
        manifest = {'file': name, 'bytes': artifact.stat().st_size, 'sha256': 'a' * 64,
                    'verifiedAtUtc': maintenance.timestamp(when), 'verification': 'PG_RESTORE_LIST_PASS'}
        (self.backups / 'latest.json').write_text(json.dumps(manifest), encoding='utf-8')
        (self.backups / (name + '.json')).write_text(json.dumps(manifest), encoding='utf-8')
        return artifact, manifest

    def test_age_uses_verified_timestamp_and_not_file_mtime(self):
        self.fixture(NOW - dt.timedelta(hours=49))
        value = maintenance.latest_backup(self.backups, self.status, NOW)
        self.assertEqual(value['state'], 'verified')
        self.assertEqual(value['ageSeconds'], 49 * 3600)

    def test_missing_metadata_and_truncated_file_never_look_verified(self):
        self.assertEqual(maintenance.latest_backup(self.backups, self.status, NOW)['state'], 'missing')
        artifact, _ = self.fixture()
        artifact.write_bytes(b'truncated')
        self.assertEqual(maintenance.latest_backup(self.backups, self.status, NOW)['state'], 'invalid')

    def test_invalid_json_filename_future_time_and_mismatched_manifest_rejected(self):
        artifact, manifest = self.fixture()
        latest = self.backups / 'latest.json'
        for change in [
            {'file': '../outside.dump.enc'},
            {'verifiedAtUtc': maintenance.timestamp(NOW + dt.timedelta(minutes=6))},
            {'verification': 'UNVERIFIED'},
            {'sha256': 'not-a-digest'},
        ]:
            latest.write_text(json.dumps({**manifest, **change}), encoding='utf-8')
            self.assertEqual(maintenance.latest_backup(self.backups, self.status, NOW)['state'], 'invalid')
        latest.write_text('{', encoding='utf-8')
        self.assertEqual(maintenance.latest_backup(self.backups, self.status, NOW)['state'], 'invalid')
        self.assertTrue(artifact.exists())

    def test_failure_marker_order_does_not_erase_history(self):
        self.fixture(NOW - dt.timedelta(hours=1))
        marker = self.status / 'last-backup-failure.json'
        marker.write_text(json.dumps({'atUtc': maintenance.timestamp(NOW - dt.timedelta(minutes=5))}), encoding='utf-8')
        self.assertTrue(maintenance.latest_backup(self.backups, self.status, NOW)['lastBackupFailed'])
        marker.write_text(json.dumps({'atUtc': maintenance.timestamp(NOW - dt.timedelta(hours=2))}), encoding='utf-8')
        self.assertNotIn('lastBackupFailed', maintenance.latest_backup(self.backups, self.status, NOW))
        self.assertTrue(marker.exists())

    def test_backup_publishes_only_after_verification_and_keeps_matching_metadata(self):
        key = mock.MagicMock()
        key.lstat.return_value = mock.Mock(st_mode=stat.S_IFREG | 0o600, st_uid=0)
        key.is_symlink.return_value = False
        calls = []

        def fake_pipeline(first, second, output, timeout, first_code, second_code):
            calls.append((first_code, second_code))
            if first_code == 'PG_DUMP_FAILED':
                output.write(b'encrypted-synthetic-bytes' * 3)
            else:
                self.assertEqual(first_code, 'DECRYPT_FAILED')
                self.assertTrue(Path(first[first.index('-in') + 1]).exists())

        with mock.patch.object(maintenance, 'service_health', return_value='healthy'), \
             mock.patch.object(maintenance.shutil, 'disk_usage', return_value=mock.Mock(free=57 * GIB)), \
             mock.patch.object(maintenance, 'pipeline', side_effect=fake_pipeline), \
             mock.patch.object(maintenance, 'sync_directory'):
            result = maintenance.backup(self.backups, key, NOW)
        self.assertEqual(result['status'], 'PASS')
        self.assertEqual(len(calls), 2)
        latest = json.loads((self.backups / 'latest.json').read_text(encoding='utf-8'))
        self.assertEqual(latest['verification'], 'PG_RESTORE_LIST_PASS')
        self.assertEqual(maintenance.digest_file(self.backups / latest['file']), latest['sha256'])
        self.assertEqual(maintenance.latest_backup(self.backups, self.status, dt.datetime.now(dt.timezone.utc))['state'], 'verified')

    def test_failed_archive_verification_retains_encrypted_partial_and_previous_manifest(self):
        _, original = self.fixture()
        key = mock.MagicMock()
        key.lstat.return_value = mock.Mock(st_mode=stat.S_IFREG | 0o600, st_uid=0)
        key.is_symlink.return_value = False

        def fake_pipeline(first, second, output, timeout, first_code, second_code):
            if first_code == 'PG_DUMP_FAILED':
                output.write(b'encrypted-synthetic-bytes' * 3)
            else:
                raise maintenance.MaintenanceError('ARCHIVE_READ_FAILED')

        with mock.patch.object(maintenance, 'service_health', return_value='healthy'), \
             mock.patch.object(maintenance.shutil, 'disk_usage', return_value=mock.Mock(free=57 * GIB)), \
             mock.patch.object(maintenance, 'pipeline', side_effect=fake_pipeline):
            with self.assertRaises(maintenance.MaintenanceError) as caught:
                maintenance.backup(self.backups, key, NOW)
        self.assertEqual(caught.exception.code, 'ARCHIVE_READ_FAILED')
        self.assertEqual(json.loads((self.backups / 'latest.json').read_text(encoding='utf-8')), original)
        self.assertEqual(len(list(self.backups.glob('.postgres-*.partial.enc'))), 1)


class PipelineTests(unittest.TestCase):
    def test_streaming_pipeline_preserves_bytes(self):
        with tempfile.TemporaryFile() as output:
            maintenance.pipeline([sys.executable, '-c', 'import sys;sys.stdout.buffer.write(b"synthetic")'],
                                 [sys.executable, '-c', 'import sys;sys.stdout.buffer.write(sys.stdin.buffer.read().upper())'],
                                 output, 10, 'SOURCE_FAILED', 'TARGET_FAILED')
            output.seek(0)
            self.assertEqual(output.read(), b'SYNTHETIC')

    def test_source_and_target_failures_use_sanitized_codes(self):
        for first, second, expected in [
            ([sys.executable, '-c', 'raise SystemExit(3)'], [sys.executable, '-c', 'import sys;sys.stdin.buffer.read()'], 'SOURCE_FAILED'),
            ([sys.executable, '-c', 'import sys;sys.stdout.buffer.write(b"x")'], [sys.executable, '-c', 'import sys;sys.stdin.buffer.read();raise SystemExit(4)'], 'TARGET_FAILED'),
            ([sys.executable, '-c', 'raise SystemExit(3)'], [sys.executable, '-c', 'import sys;sys.stdin.buffer.read();raise SystemExit(4)'], 'SOURCE_FAILED_TARGET_FAILED'),
        ]:
            with self.assertRaises(maintenance.MaintenanceError) as caught:
                maintenance.pipeline(first, second, maintenance.subprocess.DEVNULL, 10, 'SOURCE_FAILED', 'TARGET_FAILED')
            self.assertEqual(caught.exception.code, expected)

    def test_timed_out_children_are_stopped(self):
        with self.assertRaises(maintenance.MaintenanceError) as caught:
            maintenance.pipeline([sys.executable, '-c', 'import time;time.sleep(5)'],
                                 [sys.executable, '-c', 'import sys;sys.stdin.buffer.read()'],
                                 maintenance.subprocess.DEVNULL, 0.3, 'SOURCE_FAILED', 'TARGET_FAILED')
        self.assertEqual(caught.exception.code, 'BACKUP_TIMEOUT')


if __name__ == '__main__':
    unittest.main()
