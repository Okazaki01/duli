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
import receive_receiver as receiver


class ReceiverTests(unittest.TestCase):
    def setUp(self):
        self.root = Path('/root/duli-work/tasks/duli-server-s86-20261115/receiver') / str(uuid.uuid4())
        self.root.mkdir(parents=True, mode=0o700)
        self.old_umask = os.umask(0o077)
        self.target = mock.patch.object(receiver, 'SETTINGS', self.root / 'receiver.json')
        self.pending = mock.patch.object(receiver, 'PENDING', self.root / 'receiver.pending.json')
        self.target.start()
        self.pending.start()
        self.material = {'endpoint': 'https://receiver.example.test/write', 'bearerToken': 'synthetic-token-1234567890'}

    def tearDown(self):
        self.target.stop()
        self.pending.stop()
        os.umask(self.old_umask)
        shutil.rmtree(self.root)

    def test_acceptance_activates_only_verified_receiver(self):
        with mock.patch.object(receiver, 'send_packet', return_value=204):
            result = receiver.receive(json.dumps(self.material).encode())
        self.assertEqual(result['status'], 'READY')
        self.assertFalse(receiver.PENDING.exists())
        self.assertEqual(receiver.SETTINGS.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(receiver.SETTINGS.read_text()), self.material)

    def test_failed_probe_retains_private_pending_and_retry(self):
        with mock.patch.object(receiver, 'send_packet', side_effect=receiver.ExportError('ALERT_HTTP_401')):
            with self.assertRaises(receiver.ExportError):
                receiver.receive(json.dumps(self.material).encode())
        self.assertFalse(receiver.SETTINGS.exists())
        self.assertTrue(receiver.PENDING.exists())
        with mock.patch.object(receiver, 'send_packet', return_value=204):
            self.assertEqual(receiver.receive(retry=True)['status'], 'READY')

    def test_different_active_receiver_is_preserved(self):
        with mock.patch.object(receiver, 'send_packet', return_value=204):
            receiver.receive(json.dumps(self.material).encode())
            other = {**self.material, 'bearerToken': 'another-synthetic-token-123456'}
            with self.assertRaises(receiver.ExportError):
                receiver.receive(json.dumps(other).encode())
        self.assertEqual(json.loads(receiver.SETTINGS.read_text()), self.material)

    def test_receiver_output_contains_no_credential(self):
        with mock.patch.object(receiver, 'send_packet', return_value=204):
            result = receiver.receive(json.dumps(self.material).encode())
        text = json.dumps(result)
        self.assertNotIn(self.material['bearerToken'], text)
        self.assertNotIn(self.material['endpoint'], text)


if __name__ == '__main__':
    unittest.main()
