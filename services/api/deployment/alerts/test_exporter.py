import base64
import datetime as dt
import json
import os
from pathlib import Path
import shutil
import sys
import unittest
from unittest import mock
import uuid

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'certificates'))
import alert_exporter as exporter

TASK = HERE.parents[3] / 'work/tasks/duli-server-s86-20261115'
ROOT = Path(os.environ.get('DULI_ALERT_TEST_ROOT', str(TASK / 'tmp/exporter-tests')))
NOW = 1794225600


def utc(seconds):
    return dt.datetime.fromtimestamp(seconds, dt.timezone.utc).isoformat().replace('+00:00', 'Z')


def healthy():
    return {'atUtc': utc(NOW - 30), 'status': 'OK',
        'services': {'api': 'healthy', 'database': 'healthy', 'edge': 'healthy'},
        'certificate': {'status': 'OK'}, 'tlsAndApi': {'verified': True, 'daysRemaining': 89},
        'backup': {'state': 'verified', 'verifiedAtUtc': utc(NOW - 3600)}, 'backupUnitResult': 'success'}


def values(document):
    return {(name, dimensions.get('service', '')): value
        for name, dimensions, value in exporter.project_health(document, NOW)}


class ExporterTests(unittest.TestCase):
    def setUp(self):
        self.root = ROOT / str(uuid.uuid4())
        self.root.mkdir(parents=True, mode=0o700)
        self.source = self.root / 'source.json'
        self.settings = self.root / 'receiver.json'
        self.write(self.source, healthy())
        self.write(self.settings, {'endpoint': 'https://receiver.example.test/api/v1/write', 'bearerToken': 'synthetic-token-for-test-only'})

    def tearDown(self):
        shutil.rmtree(self.root)

    def write(self, path, value):
        path.write_text(json.dumps(value))
        path.chmod(0o600)

    def test_healthy_has_exact_bounded_series(self):
        result = values(healthy())
        self.assertEqual(len(result), 10)
        self.assertEqual(result['duli_control_severity', ''], 0)
        self.assertEqual(result['duli_control_source_valid', ''], 1)

    def test_service_fault_overrides_claimed_ok(self):
        document = healthy()
        document['services']['api'] = 'unhealthy'
        result = values(document)
        self.assertEqual(result['duli_control_service_fault', 'api'], 1)
        self.assertEqual(result['duli_control_severity', ''], 2)

    def test_certificate_failure_and_expiry(self):
        for field, replacement in [('certificate', {'status': 'WARNING'}), ('tlsAndApi', {'verified': True, 'daysRemaining': 30})]:
            document = healthy()
            document[field] = replacement
            self.assertEqual(values(document)['duli_control_certificate_fault', ''], 1)

    def test_backup_age_is_recalculated(self):
        document = healthy()
        document['backup'].update(verifiedAtUtc=utc(NOW - 49 * 3600), ageSeconds=0)
        self.assertEqual(values(document)['duli_control_backup_fault', ''], 1)

    def test_backup_service_failure(self):
        document = healthy()
        document['backupUnitResult'] = 'exit-code'
        self.assertEqual(values(document)['duli_control_backup_fault', ''], 1)

    def test_stale_and_future_checks(self):
        for offset in [-901, 301]:
            document = healthy()
            document['atUtc'] = utc(NOW + offset)
            self.assertEqual(values(document)['duli_control_check_stale', ''], 1)

    def test_missing_and_invalid_document(self):
        for document in [None, [], {}, {'status': 'OK', 'atUtc': 'yesterday'}]:
            self.assertEqual(values(document)['duli_control_severity', ''], 2)

    def test_private_content_is_not_projected(self):
        document = healthy()
        document.update(notes='PRIVATE_NOTE', secret='PRIVATE_TOKEN', logs=['PRIVATE_LOG'])
        text = json.dumps(exporter.project_health(document, NOW))
        self.assertNotIn('PRIVATE', text)

    def test_receiver_https_and_private_http(self):
        config = exporter.validate_settings(exporter.read_root_json(self.settings))
        self.assertTrue(config['endpoint'].startswith('https://'))
        config.update(endpoint='http://10.2.3.4:9090/api/v1/write', allowPrivateHttp=True)
        exporter.validate_settings(config)

    def test_receiver_rejects_unapproved_plaintext_or_metadata(self):
        for endpoint in ['http://receiver.example.test/write', 'http://169.254.169.254/write',
                         'http://127.0.0.1/write', 'https://token@example.test/write',
                         'https://example.test/write?token=private']:
            with self.assertRaises(exporter.ExportError):
                exporter.validate_settings({'endpoint': endpoint, 'bearerToken': 'test-token-value-1234', 'allowPrivateHttp': True})

    def test_file_permissions_and_links_rejected(self):
        self.settings.chmod(0o644)
        with self.assertRaises(exporter.ExportError):
            exporter.read_root_json(self.settings)
        self.settings.chmod(0o600)
        link = self.root / 'symlink.json'
        link.symlink_to(self.settings)
        with self.assertRaises(OSError):
            exporter.read_root_json(link)
        hard = self.root / 'hardlink.json'
        os.link(self.settings, hard)
        with self.assertRaises(exporter.ExportError):
            exporter.read_root_json(self.settings)

    def test_transient_retries_use_identical_packet_and_timestamp(self):
        packets = []
        def sender(settings, packet):
            packets.append(packet)
            if len(packets) < 3:
                raise exporter.ExportError('ALERT_HTTP_503')
            return 204
        result = exporter.export_once(self.source, self.settings, self.root, NOW, sender, lambda _: None)
        self.assertEqual(result['status'], 'ACCEPTED')
        self.assertEqual(result['attempts'], 3)
        self.assertNotIn('code', result)
        self.assertEqual(packets, [packets[0]] * 3)

    def test_auth_rejection_has_no_retry(self):
        sender = mock.Mock(side_effect=exporter.ExportError('ALERT_HTTP_401'))
        result = exporter.export_once(self.source, self.settings, self.root, NOW, sender, lambda _: None)
        self.assertEqual(result['status'], 'FAILED')
        self.assertEqual(sender.call_count, 1)

    def test_clock_rollback_rejects_before_send(self):
        sender = mock.Mock(return_value=204)
        exporter.export_once(self.source, self.settings, self.root, NOW, sender)
        with self.assertRaises(exporter.ExportError):
            exporter.export_once(self.source, self.settings, self.root, NOW - 1, sender)
        self.assertEqual(sender.call_count, 1)

    def test_locked_sender_does_not_publish(self):
        sender = mock.Mock(return_value=204)
        with exporter.locked_file(self.root / 'send.lock'):
            with self.assertRaises(Exception):
                exporter.export_once(self.source, self.settings, self.root, NOW, sender)
        sender.assert_not_called()

    def test_redirect_is_not_followed(self):
        handler = exporter.NoRedirect()
        self.assertIsNone(handler.redirect_request(None, None, 302, '', {}, 'https://other.example.test'))

    def test_wire_fixture_saved_for_independent_decoder(self):
        packet = exporter.encode_remote_write(exporter.project_health(healthy(), NOW), NOW * 1000)
        evidence = TASK / 'evidence'
        evidence.mkdir(parents=True, exist_ok=True)
        (evidence / 'wire-fixture.json').write_text(json.dumps({'packet': base64.b64encode(packet).decode(),
            'timestamp': NOW * 1000, 'expected': exporter.project_health(healthy(), NOW)}))


if __name__ == '__main__':
    unittest.main()
