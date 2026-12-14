"""Local unit tests: no Docker, SSH, network, or real recovery repository."""

import errno
import hashlib
import importlib.util
import io
import json
import pathlib
import tarfile
import unittest
from unittest import mock


SPEC = importlib.util.spec_from_file_location('duli_export_snapshot', pathlib.Path(__file__).with_name('export_snapshot.py'))
export = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(export)
PROTOCOL = export.load_protocol()
BACKUP_ID = '11111111-2222-4333-8444-555555555555'
PASSWORD = 'a' * 64
DIGEST = '1' * 64
IMAGE_ID = 'sha256:' + '2' * 64
GENERATION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'


def metadata():
    return {'migrations': [{'version': '%03d_example.sql' % n, 'sha256': DIGEST}
                           for n in list(range(1, 41)) + [45]],
            'tables': {'identity.users': {'rows': 46, 'rls': True, 'forceRls': True, 'owner': 'postgres'}},
            'adminCodeRequired': True, 'activeAdmins': 1, 'databaseVersion': '18.6', 'versionNumber': 180006}


def manifest():
    files = [{'path': path, 'bytes': 3, 'sha256': DIGEST} for path in PROTOCOL['requiredDataFiles']]
    images = {}
    for service in ('api', 'database', 'edge'):
        images[service] = {'sourceRepoDigests': [], 'os': 'linux', 'architecture': 'amd64',
                           'imageID': IMAGE_ID, 'archiveTag': 'duli-recovery-s82/' + BACKUP_ID + ':' + service,
                           'archivePath': 'images/' + service + '.tar', 'archiveBytes': 3,
                           'archiveSha256': DIGEST}
    return {'protocol': PROTOCOL['protocol'], 'version': 1, 'backupId': BACKUP_ID,
            'createdAtUtc': '2026-11-15T01:02:03Z', 'scope': 'account-learning',
            'source': {'id': export.SOURCE_ID, 'target': export.SOURCE_TARGET, 'hostname': 'source',
                       'releaseId': 'release-1', 'apiProtocol': 'duli-account-v1', 'generation': GENERATION},
            'database': metadata(), 'images': images, 'files': files,
            'excludedDomains': PROTOCOL['excludedDomains']}


def exporter():
    return export.Exporter(PROTOCOL, BACKUP_ID, PASSWORD, 1000, 1000)


class RequestTests(unittest.TestCase):
    def test_single_line_request_and_canonical_uuid(self):
        request = json.dumps({'backupId': BACKUP_ID, 'password': PASSWORD}).encode() + b'\n'
        self.assertEqual(export.parse_request(request, BACKUP_ID), PASSWORD)
        self.assertEqual(export.parse_uuid(BACKUP_ID), BACKUP_ID)
        with self.assertRaises(export.ExportError):
            export.parse_uuid(GENERATION.upper())

    def test_rejects_extra_lines_duplicate_fields_and_size(self):
        requests = [b'{}\n{}\n', b'{}\r{}', b'x' * 4097,
                    ('{"backupId":"%s","password":"%s","password":"%s"}' %
                     (BACKUP_ID, PASSWORD, PASSWORD)).encode(),
                    json.dumps({'backupId': BACKUP_ID, 'password': PASSWORD, 'extra': 1}).encode()]
        for request in requests:
            with self.subTest(request=request[:20]), self.assertRaises(export.ExportError):
                export.parse_request(request, BACKUP_ID)

    def test_failure_protocol_does_not_echo_secrets(self):
        fake_stdin = mock.Mock(buffer=io.BytesIO(('bad ' + PASSWORD).encode()))
        output = io.StringIO()
        with mock.patch.object(export.sys, 'stdin', fake_stdin), mock.patch.object(export.sys, 'stdout', output):
            self.assertEqual(export.main(['--backup-id', BACKUP_ID]), 1)
        self.assertNotIn(PASSWORD, output.getvalue())
        line = output.getvalue().strip()
        self.assertTrue(line.startswith('DULI_RESULT='))
        self.assertEqual(json.loads(line.split('=', 1)[1])['code'], 'INVALID_REQUEST')


class DatabaseTests(unittest.TestCase):
    def test_counts_are_from_same_session_and_identifiers_are_quoted(self):
        base = metadata()
        base.pop('tables')
        table = {'schema': 'x";DROP SCHEMA public;--', 'name': "a'\\b",
                 'qualifiedName': 'x";DROP SCHEMA public;--.a',
                 'rls': True, 'forceRls': False, 'owner': "owner'\\name"}
        session = mock.Mock()
        session.query.side_effect = [base, [table], {'quoted': {'rows': 1}}]
        result = export.database_metadata(session)
        self.assertEqual(result['activeAdmins'], 1)
        self.assertEqual(session.query.call_count, 3)
        query = session.query.call_args.args[0]
        self.assertIn('"x"";DROP SCHEMA public;--"."a\'\\b"', query)
        self.assertIn("E'owner''\\\\name'", query)

    def test_refuses_disabled_admin_code_and_changed_migration_set(self):
        base = metadata()
        base.pop('tables')
        table = {'schema': 'identity', 'name': 'users', 'qualifiedName': 'identity.users',
                 'rls': True, 'forceRls': True, 'owner': 'postgres'}
        for changed, code in (({'adminCodeRequired': False}, 'ADMIN_CODE_NOT_ENFORCED'),
                              ({'migrations': base['migrations'][:-1]}, 'MIGRATION_SET_CHANGED')):
            item = dict(base, **changed)
            session = mock.Mock()
            session.query.side_effect = [item, [table]]
            with self.assertRaises(export.ExportError) as context:
                export.database_metadata(session)
            self.assertEqual(context.exception.code, code)

    def test_schema_fingerprint_includes_security_and_migration_objects(self):
        for fragment in ('schema_migrations', 'relrowsecurity', 'relforcerowsecurity', 'pg_policies',
                         'pg_get_functiondef', 'pg_get_triggerdef', 'pg_get_viewdef'):
            self.assertIn(fragment, export.SCHEMA_SQL)


class ManifestTests(unittest.TestCase):
    def test_manifest_is_canonical_and_paths_fixed(self):
        value = manifest()
        self.assertEqual(export.validate_manifest(value, PROTOCOL, BACKUP_ID), value['files'])
        self.assertEqual(export.canonical(value), export.canonical(json.loads(export.canonical(value))))

    def test_manifest_rejects_archive_substitution_and_path_injection(self):
        for change in ('tag', 'digest', 'path', 'source'):
            value = manifest()
            if change == 'tag':
                value['images']['api']['archiveTag'] = 'shared:latest'
            elif change == 'digest':
                value['images']['edge']['archiveSha256'] = 'f' * 64
            elif change == 'path':
                value['files'][0]['path'] = '../../host'
            else:
                value['source']['target'] = 'example.invalid'
            with self.subTest(change=change), self.assertRaises(export.ExportError):
                export.validate_manifest(value, PROTOCOL, BACKUP_ID)

    def test_archive_checks_unique_tag_and_image_configuration_digest(self):
        config = b'{"architecture":"amd64"}'
        image_id = 'sha256:' + hashlib.sha256(config).hexdigest()
        tag = 'duli-recovery-s82/' + BACKUP_ID + ':api'

        def image_archive(tags):
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode='w') as archive:
                for name, data in [('manifest.json', json.dumps([{'Config': 'config.json', 'RepoTags': tags,
                                                                  'Layers': []}]).encode()),
                                   ('config.json', config)]:
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    archive.addfile(info, io.BytesIO(data))
            buffer.seek(0)
            return tarfile.open(fileobj=buffer, mode='r:')

        with mock.patch.object(export.tarfile, 'open', return_value=image_archive([tag])):
            export.verify_image_archive('ignored', tag, image_id)
        with mock.patch.object(export.tarfile, 'open', return_value=image_archive([tag, 'shared:latest'])):
            with self.assertRaises(export.ExportError):
                export.verify_image_archive('ignored', tag, image_id)

    def oci_archive(self, change=None, include_docker=True, legacy_attestation=False):
        tag = 'duli-recovery-s82/' + BACKUP_ID + ':api'
        media_type = 'application/vnd.oci.image.manifest.v1+json'
        config = b'{"architecture":"amd64","os":"linux"}'
        config_hash = hashlib.sha256(config).hexdigest()
        image_manifest = {'schemaVersion': 2, 'mediaType': media_type,
                          'config': {'mediaType': 'application/vnd.oci.image.config.v1+json',
                                     'digest': 'sha256:' + config_hash, 'size': len(config)}, 'layers': []}
        manifest_raw = export.canonical(image_manifest)
        image_id = 'sha256:' + hashlib.sha256(manifest_raw).hexdigest()
        image_descriptor = {'mediaType': media_type, 'digest': image_id, 'size': len(manifest_raw),
                            'annotations': {'io.containerd.image.name': 'docker.io/' + tag,
                                            'org.opencontainers.image.ref.name': 'api'}}
        payload = b'{"_type":"https://in-toto.io/Statement/v1"}'
        payload_hash = hashlib.sha256(payload).hexdigest()
        layer = {'mediaType': 'application/vnd.in-toto+json', 'digest': 'sha256:' + payload_hash,
                 'size': len(payload), 'annotations': {'in-toto.io/predicate-type': 'https://spdx.dev/Document'}}
        if change == 'wrong_layer_type':
            layer['mediaType'] = 'application/vnd.oci.image.layer.v1.tar+gzip'
        if change == 'missing_predicate':
            layer['annotations'] = {}
        if legacy_attestation:
            att_config_obj = {'architecture': 'unknown', 'os': 'unknown', 'config': {},
                              'rootfs': {'type': 'layers', 'diff_ids': [layer['digest']]}}
            if change == 'wrong_attestation_arch':
                att_config_obj['architecture'] = 'amd64'
            if change == 'wrong_attestation_rootfs':
                att_config_obj['rootfs']['diff_ids'] = ['sha256:' + '0' * 64]
            att_config = export.canonical(att_config_obj)
            att_config_type = 'application/vnd.oci.image.config.v1+json'
        else:
            att_config = b'{}'
            att_config_type = 'application/vnd.oci.empty.v1+json'
        att_config_hash = hashlib.sha256(att_config).hexdigest()
        attestation_obj = {'schemaVersion': 2, 'mediaType': media_type,
                           'config': {'mediaType': att_config_type, 'digest': 'sha256:' + att_config_hash,
                                      'size': len(att_config)}, 'layers': [layer]}
        if not legacy_attestation:
            attestation_obj['artifactType'] = 'application/vnd.docker.attestation.manifest.v1+json'
            attestation_obj['subject'] = {'mediaType': media_type, 'digest': image_id, 'size': len(manifest_raw)}
        if change == 'wrong_inner_subject':
            attestation_obj['subject'] = {'mediaType': media_type, 'digest': 'sha256:' + '0' * 64,
                                          'size': len(manifest_raw)}
        attestation = export.canonical(attestation_obj)
        attestation_hash = hashlib.sha256(attestation).hexdigest()
        attestation_descriptor = {'mediaType': media_type, 'digest': 'sha256:' + attestation_hash,
                                  'size': len(attestation),
                                  'annotations': {'io.containerd.manifest.subject': image_id}}
        if not legacy_attestation:
            attestation_descriptor['artifactType'] = 'application/vnd.docker.attestation.manifest.v1+json'
        index = {'schemaVersion': 2, 'mediaType': 'application/vnd.oci.image.index.v1+json',
                 'manifests': [image_descriptor, attestation_descriptor]}
        docker_manifest = [{'Config': 'blobs/sha256/' + config_hash, 'RepoTags': [tag], 'Layers': []}]
        blobs = {'blobs/sha256/' + config_hash: config,
                 'blobs/sha256/' + image_id[7:]: manifest_raw,
                 'blobs/sha256/' + attestation_hash: attestation,
                 'blobs/sha256/' + att_config_hash: att_config,
                 'blobs/sha256/' + payload_hash: payload}
        if change == 'foreign_tag':
            image_descriptor['annotations']['io.containerd.image.name'] = 'docker.io/foreign:api'
        elif change == 'short_tag_only':
            del image_descriptor['annotations']['io.containerd.image.name']
        elif change == 'extra_tag':
            docker_manifest[0]['RepoTags'].append('shared:latest')
        elif change == 'manifest_corrupt':
            blobs['blobs/sha256/' + image_id[7:]] = manifest_raw + b' '
        elif change == 'config_corrupt':
            blobs['blobs/sha256/' + config_hash] = b'x' * len(config)
        elif change == 'config_mismatch':
            docker_manifest[0]['Config'] = 'blobs/sha256/' + '0' * 64
        elif change == 'duplicate_target':
            index['manifests'].append(dict(image_descriptor))
        elif change == 'unrelated_attestation':
            attestation_descriptor['annotations']['io.containerd.manifest.subject'] = 'sha256:' + '0' * 64
        elif change == 'conflicting_subject':
            attestation_descriptor['annotations']['vnd.docker.reference.digest'] = 'sha256:' + '0' * 64
        elif change == 'tagged_attestation':
            attestation_descriptor['annotations']['org.opencontainers.image.ref.name'] = 'shared'
        elif change == 'attestation_corrupt':
            blobs['blobs/sha256/' + attestation_hash] = b'x' * len(attestation)
        elif change == 'attestation_layer_corrupt':
            blobs['blobs/sha256/' + payload_hash] = b'x' * len(payload)
        elif change == 'null_tags':
            docker_manifest[0]['RepoTags'] = None
        entries = [('index.json', export.canonical(index)),
                   ('oci-layout', b'{"imageLayoutVersion":"1.0.0"}')]
        if include_docker:
            entries.append(('manifest.json', export.canonical(docker_manifest)))
        entries.extend(blobs.items())
        if change == 'duplicate_config':
            entries.append(('blobs/sha256/' + config_hash, config))
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode='w') as archive:
            for name, raw in entries:
                info = tarfile.TarInfo(name)
                info.size = len(raw)
                archive.addfile(info, io.BytesIO(raw))
        buffer.seek(0)
        return tag, image_id, tarfile.open(fileobj=buffer, mode='r:')

    def test_oci_manifest_image_id_and_config_digest_chain(self):
        for change, include_docker in ((None, True), (None, False), ('null_tags', True)):
            tag, image_id, archive = self.oci_archive(change, include_docker)
            with self.subTest(change=change, include_docker=include_docker), \
                 mock.patch.object(export.tarfile, 'open', return_value=archive):
                export.verify_image_archive('ignored', tag, image_id)

    def test_oci_rejects_wrong_tags_and_ambiguous_descriptors(self):
        for change in ('foreign_tag', 'short_tag_only', 'extra_tag', 'duplicate_target',
                       'unrelated_attestation', 'tagged_attestation'):
            tag, image_id, archive = self.oci_archive(change)
            with self.subTest(change=change), mock.patch.object(export.tarfile, 'open', return_value=archive):
                with self.assertRaises(export.ExportError):
                    export.verify_image_archive('ignored', tag, image_id)

    def test_oci_rejects_modified_blobs_and_docker_config_mismatch(self):
        for change in ('manifest_corrupt', 'config_corrupt', 'config_mismatch',
                       'attestation_corrupt', 'duplicate_config'):
            tag, image_id, archive = self.oci_archive(change)
            with self.subTest(change=change), mock.patch.object(export.tarfile, 'open', return_value=archive):
                with self.assertRaises(export.ExportError):
                    export.verify_image_archive('ignored', tag, image_id)

    def test_legacy_attestation_with_bound_unknown_platform_is_accepted(self):
        tag, image_id, archive = self.oci_archive(legacy_attestation=True)
        with mock.patch.object(export.tarfile, 'open', return_value=archive):
            export.verify_image_archive('ignored', tag, image_id)

    def test_legacy_attestation_rejects_unbound_or_forged_metadata(self):
        for change in ('unrelated_attestation', 'conflicting_subject', 'tagged_attestation',
                       'wrong_inner_subject', 'wrong_layer_type', 'missing_predicate',
                       'wrong_attestation_arch', 'wrong_attestation_rootfs', 'attestation_corrupt',
                       'attestation_layer_corrupt'):
            tag, image_id, archive = self.oci_archive(change, legacy_attestation=True)
            with self.subTest(change=change), mock.patch.object(export.tarfile, 'open', return_value=archive):
                with self.assertRaises(export.ExportError):
                    export.verify_image_archive('ignored', tag, image_id)


class RepositoryTests(unittest.TestCase):
    def test_password_only_in_restic_child_environment_and_read_only_has_no_lock(self):
        item = exporter()
        with mock.patch.object(export, 'run_command', return_value=b'{}') as run:
            item.restic(item.repo, 'snapshots', '--json')
        args = run.call_args.args[0]
        self.assertIn('--no-lock', args)
        self.assertNotIn(PASSWORD, args)
        self.assertEqual(run.call_args.kwargs['env']['RESTIC_PASSWORD'], PASSWORD)
        self.assertNotIn('RESTIC_PASSWORD', export.BASE_ENV)

    def test_unique_snapshot_host_tag_and_absolute_root_required(self):
        item = exporter()
        snapshot = {'id': DIGEST, 'hostname': export.SOURCE_ID, 'paths': [str(item.stage)],
                    'tags': ['duli-s82:' + BACKUP_ID]}
        item.restic_json = mock.Mock(side_effect=[{'id': DIGEST}, [snapshot]])
        with mock.patch.object(export, 'check_private_tree'):
            self.assertEqual(item.repository_details(item.repo), (DIGEST, DIGEST))
        for snapshots in ([snapshot, snapshot], [dict(snapshot, paths=['/other'])],
                          [dict(snapshot, tags=['other'])]):
            item.restic_json = mock.Mock(side_effect=[{'id': DIGEST}, snapshots])
            with mock.patch.object(export, 'check_private_tree'), self.assertRaises(export.ExportError):
                item.repository_details(item.repo)

    def test_completed_retry_authenticates_then_returns_original_receipt(self):
        item = exporter()
        item.prepare_job = mock.Mock()
        item.existing_receipt = mock.Mock(return_value={'status': 'EXPORTED'})
        item.clean_tags = mock.Mock()
        item.create_snapshot = mock.Mock()
        with mock.patch.object(pathlib.Path, 'exists', return_value=True):
            self.assertEqual(item.execute(), {'status': 'EXPORTED'})
        item.existing_receipt.assert_called_once()
        item.create_snapshot.assert_not_called()

    def test_wrong_password_cannot_trigger_tag_cleanup_or_backup(self):
        item = exporter()
        item.prepare_job = mock.Mock()
        item.existing_receipt = mock.Mock(side_effect=export.ExportError('PASSWORD_OR_REPOSITORY_INVALID'))
        item.clean_tags = mock.Mock()
        item.create_snapshot = mock.Mock()
        with mock.patch.object(pathlib.Path, 'exists', return_value=True), self.assertRaises(export.ExportError):
            item.execute()
        item.clean_tags.assert_not_called()
        item.create_snapshot.assert_not_called()

    def test_recovery_revalidates_every_content_file(self):
        item = exporter()
        item.repository_details = mock.Mock(return_value=(DIGEST, DIGEST))
        raw = export.canonical(manifest())
        item.restic = mock.Mock(side_effect=[b'', raw])
        item.verify_restic_file = mock.Mock()
        result = item.recover_snapshot(item.repo)
        self.assertEqual(result[3], hashlib.sha256(raw).hexdigest())
        self.assertEqual(item.verify_restic_file.call_count, 4)
        self.assertEqual(item.restic.call_args_list[0].args[1:3], ('check', '--read-data'))

    def test_recovery_rejects_noncanonical_manifest(self):
        item = exporter()
        item.repository_details = mock.Mock(return_value=(DIGEST, DIGEST))
        item.restic = mock.Mock(side_effect=[b'', json.dumps(manifest()).encode()])
        item.verify_restic_file = mock.Mock()
        with self.assertRaises(export.ExportError):
            item.recover_snapshot(item.repo)
        item.verify_restic_file.assert_not_called()

    def test_existing_spool_is_verified_and_not_rewritten(self):
        item = exporter()
        inventory_files = [{'path': 'config', 'bytes': 3, 'sha256': DIGEST}]
        item.check_spool = mock.Mock()
        with mock.patch.object(export, 'files_inventory', return_value=inventory_files), \
             mock.patch.object(pathlib.Path, 'exists', return_value=True), \
             mock.patch.object(export, 'atomic_write') as write:
            digest, size = item.make_spool()
        self.assertEqual(size, 3)
        self.assertEqual(digest, hashlib.sha256(export.canonical({'backupId': BACKUP_ID, 'files': inventory_files})).hexdigest())
        item.check_spool.assert_called_once()
        write.assert_not_called()

    def test_new_export_records_cleanup_and_inventory_before_success(self):
        item = exporter()
        events = []
        item.prepare_job = mock.Mock()
        item.create_snapshot = mock.Mock(return_value=(DIGEST, DIGEST, manifest(), DIGEST))
        item.clean_tags = mock.Mock(side_effect=lambda: events.append('tags'))
        item.make_spool = mock.Mock(side_effect=lambda: (events.append('spool') or (DIGEST, 12)))
        def clean(*args):
            events.append('plaintext')
            return True
        def write(*args):
            events.append('receipt')
        with mock.patch.object(pathlib.Path, 'exists', return_value=False), \
             mock.patch.object(export, 'clean_stage', side_effect=clean), \
             mock.patch.object(export, 'atomic_write', side_effect=write):
            receipt = item.execute()
        self.assertEqual(events, ['tags', 'spool', 'plaintext', 'receipt'])
        self.assertEqual(receipt['status'], 'EXPORTED')
        self.assertEqual(receipt['plaintextCleanup'], 'REMOVED')
        self.assertEqual(receipt['inventorySha256'], DIGEST)

    def test_failed_plaintext_removal_is_reported_in_receipt(self):
        item = exporter()
        item.prepare_job = mock.Mock()
        item.create_snapshot = mock.Mock(return_value=(DIGEST, DIGEST, manifest(), DIGEST))
        item.clean_tags = mock.Mock()
        item.make_spool = mock.Mock(return_value=(DIGEST, 12))
        with mock.patch.object(pathlib.Path, 'exists', return_value=False), \
             mock.patch.object(export, 'clean_stage', return_value=False), \
             mock.patch.object(export, 'atomic_write'):
            receipt = item.execute()
        self.assertEqual(receipt['plaintextCleanup'], 'RETAINED_REQUIRES_ATTENTION')


class CleanupTests(unittest.TestCase):
    def test_corrupt_tag_journal_cannot_authorize_cleanup(self):
        item = exporter()
        marker = {'backupId': BACKUP_ID, 'protocol': PROTOCOL['protocol']}
        stored = {'shared:latest': IMAGE_ID}
        with mock.patch.object(pathlib.Path, 'mkdir', side_effect=FileExistsError), \
             mock.patch.object(pathlib.Path, 'exists', autospec=True, side_effect=lambda path: path.name == 'owned-tags.json'), \
             mock.patch.object(pathlib.Path, 'is_symlink', return_value=False), \
             mock.patch.object(export, 'check_dir'), \
             mock.patch.object(export, 'read_json', side_effect=[marker, stored]):
            with self.assertRaises(export.ExportError) as context:
                item.prepare_job()
        self.assertEqual(context.exception.code, 'TAG_OWNERSHIP_INVALID')
        self.assertEqual(item.tags, {})

    def test_commit_never_overwrites_existing_target(self):
        function = mock.Mock(return_value=-1)
        library = mock.Mock(renameat2=function)
        with mock.patch.object(export.ctypes, 'CDLL', return_value=library), \
             mock.patch.object(export.ctypes, 'get_errno', return_value=errno.EEXIST):
            with self.assertRaises(export.ExportError) as context:
                export.rename_noreplace('/tmp/partial', '/tmp/existing')
        self.assertEqual(context.exception.code, 'COMMIT_TARGET_EXISTS')
        self.assertEqual(function.call_args.args[-1], 1)

    def test_unknown_plaintext_is_preserved(self):
        stage = mock.MagicMock()
        stage.exists.return_value = True
        unknown = pathlib.Path('unrecognized.private')
        stage.iterdir.return_value = [unknown]
        with mock.patch.object(export, 'check_dir'):
            self.assertFalse(export.clean_stage(stage, PROTOCOL))
        stage.rmdir.assert_not_called()

    def test_only_matching_owned_tag_can_be_removed(self):
        item = exporter()
        tag = item.archive_tag('api')
        item.tags = {tag: IMAGE_ID}
        item.write_tags = mock.Mock()
        with mock.patch.object(export, 'tag_id', return_value='sha256:' + '3' * 64), \
             mock.patch.object(export, 'run_command') as run:
            with self.assertRaises(export.ExportError):
                item.clean_tags()
            run.assert_not_called()
        with mock.patch.object(export, 'tag_id', return_value=IMAGE_ID), \
             mock.patch.object(export, 'run_command') as run:
            item.clean_tags()
        self.assertEqual(run.call_args.args[0], ['docker', 'image', 'rm', tag])
        self.assertEqual(item.tags, {})

    def test_collision_does_not_save_or_overwrite_tag(self):
        item = exporter()
        item.stage = mock.MagicMock()
        identities = {service: {'imageId': IMAGE_ID} for service in ('api', 'database', 'edge')}
        with mock.patch.object(export, 'image_details', return_value={}), \
             mock.patch.object(export, 'tag_id', return_value='sha256:' + '3' * 64), \
             mock.patch.object(export, 'run_command') as run:
            with self.assertRaises(export.ExportError):
                item.make_images(identities)
        run.assert_not_called()


if __name__ == '__main__':
    unittest.main()
