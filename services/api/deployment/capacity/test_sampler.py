import os
from pathlib import Path
import tempfile
import time
import types
import unittest
from unittest import mock
import uuid
import sample_control


class SamplerGuardTests(unittest.TestCase):
    def setUp(self):
        task_directory = Path(__file__).resolve().parents[4] / 'work/tasks/duli-server-s85-20261115/tmp/sampler-tests'
        task_directory.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=task_directory)
        self.directory = Path(self.temporary.name)
        self.sample = self.directory / 'samples.jsonl'
        self.sample.write_text('{}\n')
        self.run_id = uuid.uuid4()
        self.process = mock.patch.object(sample_control.subprocess, 'run', return_value=types.SimpleNamespace(returncode=0))
        self.runner = self.process.start()

    def tearDown(self):
        self.process.stop()
        self.temporary.cleanup()

    def test_active_fresh_sampler_passes(self):
        sample_control.check_sampler(self.directory, self.run_id)

    def test_inactive_sampler_rejects_even_with_fresh_file(self):
        self.runner.return_value.returncode = 3
        with self.assertRaises(RuntimeError):
            sample_control.check_sampler(self.directory, self.run_id)

    def test_stale_and_future_heartbeat_reject(self):
        for offset in [-30, 30]:
            stamp = time.time() + offset
            os.utime(self.sample, (stamp, stamp))
            with self.assertRaises(RuntimeError):
                sample_control.check_sampler(self.directory, self.run_id)

    def test_stop_request_rejects(self):
        (self.directory / 'stop-request.json').write_text('{}')
        with self.assertRaises(RuntimeError):
            sample_control.check_sampler(self.directory, self.run_id)

    def test_empty_or_missing_sample_rejects(self):
        self.sample.write_text('')
        with self.assertRaises(RuntimeError):
            sample_control.check_sampler(self.directory, self.run_id)
        self.sample.unlink()
        with self.assertRaises(OSError):
            sample_control.check_sampler(self.directory, self.run_id)


if __name__ == '__main__':
    unittest.main()
