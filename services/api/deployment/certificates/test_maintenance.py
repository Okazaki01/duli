import datetime as dt
import contextlib
import importlib.util
import json
from pathlib import Path
import shutil
import sys
import types
import unittest
from unittest import mock
import uuid

HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE))
import renewal

spec=importlib.util.spec_from_file_location('duli_maintenance',HERE.parent/'maintenance'/'duli_control_maintenance.py')
maintenance=importlib.util.module_from_spec(spec)
spec.loader.exec_module(maintenance)
ROOT=Path(__file__).resolve().parents[4]/'work/tasks/duli-server-s84-20261115/tmp/maintenance-tests'


class MaintenanceTests(unittest.TestCase):
    def setUp(self):
        self.directory=ROOT/str(uuid.uuid4());self.directory.mkdir(parents=True)

    def tearDown(self):
        shutil.rmtree(self.directory)

    def test_incidents_update_without_duplicates_and_record_recovery(self):
        first={'atUtc':'2026-11-15T00:00:00Z','status':'WARNING','issues':['CERTIFICATE_RENEWAL_FAILED']}
        maintenance.update_incidents(first,self.directory)
        second={**first,'atUtc':'2026-11-15T00:05:00Z'}
        state=maintenance.update_incidents(second,self.directory)
        self.assertEqual(len(state['active']),1)
        self.assertEqual(state['active'][0]['firstSeenAtUtc'],first['atUtc'])
        self.assertEqual(state['active'][0]['lastSeenAtUtc'],second['atUtc'])
        recovered=maintenance.update_incidents({'atUtc':'2026-11-15T00:10:00Z','status':'OK','issues':[]},self.directory)
        self.assertEqual(recovered['active'],[])
        self.assertEqual(recovered['recentlyRecovered'][0]['recoveredAtUtc'],'2026-11-15T00:10:00Z')

    def test_prepared_dns_intents_are_not_unresolved_remote_effects(self):
        directory=self.directory/'dns';directory.mkdir()
        (directory/'operation-one.json').write_text(json.dumps({'status':'PREPARED','operationId':'one'}))
        (directory/'operation-two.json').write_text(json.dumps({'status':'CREATE_UNKNOWN','operationId':'two'}))
        with mock.patch.object(renewal,'safe_json',side_effect=lambda path:json.loads(path.read_text())):
            rows=renewal.pending_dns(self.directory)
        self.assertEqual(rows,[{'operationId':'two','status':'CREATE_UNKNOWN'}])

    def certificate_state(self,days,state='VERIFIED',age=0,timer=True):
        record={'state':state,'mode':'force','updatedAtUtc':(dt.datetime.now(dt.timezone.utc)-dt.timedelta(seconds=age)).isoformat().replace('+00:00','Z')}
        credential=types.SimpleNamespace(lstat=lambda:types.SimpleNamespace(st_mode=0o100600,st_uid=0,st_nlink=1))
        with mock.patch.object(renewal,'STATE_ROOT',self.directory),mock.patch.object(renewal,'certificate_public',return_value={'daysRemaining':days,'expiresAtUtc':'2027-02-13T00:00:00Z','sha256':'a'*64}),mock.patch.object(renewal,'pending_dns',return_value=[]),mock.patch.object(renewal,'safe_json',return_value=record),mock.patch.object(renewal,'CREDENTIAL',credential),mock.patch.object(renewal.subprocess,'run',return_value=types.SimpleNamespace(returncode=0 if timer else 1)):
            (self.directory/'renewal.json').write_text('{}')
            return renewal.status()

    def test_expiry_thresholds_are_visible(self):
        self.assertEqual(self.certificate_state(89)['status'],'OK')
        self.assertIn('CERTIFICATE_EXPIRING',self.certificate_state(20)['issues'])
        self.assertEqual(self.certificate_state(3)['status'],'CRITICAL')

    def test_failed_interrupted_and_disabled_timer_are_visible(self):
        self.assertIn('CERTIFICATE_RENEWAL_FAILED',self.certificate_state(89,state='FAILED')['issues'])
        self.assertIn('CERTIFICATE_RENEWAL_INTERRUPTED',self.certificate_state(89,state='ISSUING',age=1300)['issues'])
        self.assertIn('CERTIFICATE_RENEWAL_TIMER_INACTIVE',self.certificate_state(89,timer=False)['issues'])

    def test_not_due_timer_republishes_an_already_issued_lineage(self):
        class Publisher:
            def __init__(self):self.active='old';self.published=0
            def locks(self):return contextlib.nullcontext()
            def reconcile(self):pass
            def current(self):return 'current'
            def metadata(self,version):return {'sha256':self.active}
            def publish(self,cert,key):self.active='new';self.published+=1
            def probe(self,expected):
                if self.active!=expected:raise renewal.CertificateError('SERVED_PAIR_NOT_ALIGNED')
                return {'sha256':expected,'freshConnection':True}
            def reload(self):pass
        publisher=Publisher()
        with mock.patch.object(renewal,'STATE_ROOT',self.directory),mock.patch.object(renewal,'CertificatePublisher',return_value=publisher),mock.patch.object(renewal,'locked_file',return_value=contextlib.nullcontext()),mock.patch.object(renewal,'certificate_public',return_value={'daysRemaining':89,'sha256':'new'}),mock.patch.object(renewal,'status',return_value={'status':'OK'}):
            result=renewal.renew('normal')
        self.assertEqual(publisher.published,1)
        self.assertTrue(result['deploymentRepaired'])
        self.assertEqual(result['served']['sha256'],'new')
        self.assertEqual(result['result'],'NOT_DUE')

    def test_lineage_publish_failure_does_not_clear_failure_with_not_due(self):
        class Publisher:
            def locks(self):return contextlib.nullcontext()
            def reconcile(self):pass
            def current(self):return 'current'
            def metadata(self,version):return {'sha256':'old'}
            def publish(self,cert,key):raise renewal.CertificateError('SYNTHETIC_PUBLICATION_FAILED')
        with mock.patch.object(renewal,'STATE_ROOT',self.directory),mock.patch.object(renewal,'CertificatePublisher',return_value=Publisher()),mock.patch.object(renewal,'locked_file',return_value=contextlib.nullcontext()),mock.patch.object(renewal,'certificate_public',return_value={'daysRemaining':89,'sha256':'new'}),mock.patch.object(renewal,'status',return_value={'status':'WARNING'}):
            result=renewal.renew('normal')
        self.assertEqual(result['state'],'FAILED')
        self.assertEqual(result['result'],'SYNTHETIC_PUBLICATION_FAILED')


if __name__=='__main__':
    unittest.main()
