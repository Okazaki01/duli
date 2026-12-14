"""Synthetic tests: no network beyond loopback, no Docker or real credentials."""
import concurrent.futures
import copy
import http.client
import importlib.machinery
import importlib.util
import json
from pathlib import Path
import threading
import unittest

import admin_console as panel

helper_path = Path(__file__).with_name('duli-admin-helper')
loader = importlib.machinery.SourceFileLoader('synthetic_helper', str(helper_path))
spec = importlib.util.spec_from_loader(loader.name, loader)
helper = importlib.util.module_from_spec(spec)
loader.exec_module(helper)


class FakeClock:
    def __init__(self): self.value = 1000.0
    def __call__(self): return self.value


class FakeAPI:
    def __init__(self):
        self.issues = []
        self.unknown_issue = False
        self.omit_commit = False
        self.unknown_settings = False
        self.settings_calls = []
        self.data = {'generation': 1, 'bootId': 'boot-1', 'enforced': True, 'admins': [
            {'id': 'owner-1', 'displayName': '管理员', 'loginName': 'admin', 'intervalSeconds': 30,
             'settingsRevision': 1, 'roleRevision': 1, 'credentialRevision': 1, 'challenge': None}]}

    def request(self, method, path, body=None):
        if path == '/v1/status':
            return copy.deepcopy(self.data)
        admin = self.data['admins'][0]
        if path == '/v1/issue':
            self.issues.append(copy.deepcopy(body))
            if not self.omit_commit:
                admin['challenge'] = {'id': body['challengeId'], 'available': True,
                                      'consumed': False, 'status': 'ACTIVE', 'remainingMs': 30000}
            if self.unknown_issue:
                raise panel.APIError()
            return {'challengeId': body['challengeId'], 'ownerId': body['ownerId'], 'available': True,
                    'remainingMs': 30000, 'generation': self.data['generation'], 'bootId': self.data['bootId']}
        if path == '/v1/settings':
            self.settings_calls.append(copy.deepcopy(body))
            if not self.omit_commit:
                admin['intervalSeconds'] = body['intervalSeconds']
                admin['settingsRevision'] += 1
            if self.unknown_settings:
                raise panel.APIError()
            return {'intervalSeconds': body['intervalSeconds'], 'settingsRevision': admin['settingsRevision']}
        raise AssertionError(path)


class Tests(unittest.TestCase):
    def setUp(self):
        self.clock, self.api = FakeClock(), FakeAPI()
        self.state = panel.State(self.api, self.clock)
        token = self.state.bootstrap()['bootstrapToken']
        self.sid, self.csrf = self.state.exchange(token)

    def test_token_session_ttl_and_single_use(self):
        token = self.state.bootstrap()['bootstrapToken']
        self.assertIsNotNone(self.state.exchange(token))
        self.assertIsNone(self.state.exchange(token))
        token = self.state.bootstrap()['bootstrapToken']
        self.clock.value += 60
        self.assertIsNone(self.state.exchange(token))
        self.clock.value += 3540
        self.assertIsNone(self.state.session(self.sid))

    def test_concurrency_consumption_revision_and_generation(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            rows = list(pool.map(lambda _: self.state.codes_for_display(self.sid)['admins'][0], range(12)))
        self.assertEqual(len(self.api.issues), 1)
        self.assertEqual(len({r['code'] for r in rows}), 1)
        self.assertRegex(rows[0]['code'], r'^\d{8}$')
        self.api.data['admins'][0]['challenge'].update({'consumed': True, 'available': False, 'status': 'CONSUMED'})
        self.state.codes_for_display(self.sid)
        self.assertEqual(len(self.api.issues), 2)
        self.api.data['admins'][0]['roleRevision'] += 1
        self.state.codes_for_display(self.sid)
        self.assertEqual(len(self.api.issues), 3)
        self.api.data['admins'][0]['credentialRevision'] += 1
        self.state.codes_for_display(self.sid)
        self.assertEqual(len(self.api.issues), 4)
        self.clock.value += 31
        self.state.codes_for_display(self.sid)
        self.assertEqual(len(self.api.issues), 5)
        self.state.change_settings(self.sid, 'owner-1', 45)
        self.state.codes_for_display(self.sid)
        self.assertEqual(len(self.api.issues), 6)
        self.api.data['generation'] += 1
        with self.assertRaises(PermissionError):
            self.state.codes_for_display(self.sid)
        self.assertIsNone(self.state.session(self.sid))
        self.assertFalse(self.state.codes)

    def test_unknown_confirmation_and_no_reissue_while_unresolved(self):
        self.api.unknown_issue = True
        first = self.state.codes_for_display(self.sid)['admins'][0]
        self.assertIsNone(first['code'])
        self.assertTrue(first['pending'])
        confirmed = self.state.codes_for_display(self.sid)['admins'][0]
        self.assertEqual(confirmed['code'], self.api.issues[0]['code'])
        self.assertEqual(len(self.api.issues), 1)
        self.api.data['admins'][0]['challenge'].update({'consumed': True, 'available': False, 'status': 'CONSUMED'})
        self.api.omit_commit = True
        first = self.state.codes_for_display(self.sid)['admins'][0]
        self.assertIsNone(first['code'])
        self.state.codes_for_display(self.sid)
        self.assertEqual(len(self.api.issues), 3)
        self.assertEqual(self.api.issues[1], self.api.issues[2])

    def test_stale_status_for_unconfirmed_commit_retries_same_challenge(self):
        self.api.unknown_issue = True
        self.assertTrue(self.state.codes_for_display(self.sid)['admins'][0]['pending'])
        challenge = self.api.data['admins'][0]['challenge']
        challenge.update({'status': 'STALE', 'available': False, 'remainingMs': 0})
        self.api.unknown_issue = False
        self.state.codes_for_display(self.sid)
        self.assertEqual(len(self.api.issues), 2)
        self.assertEqual(self.api.issues[0], self.api.issues[1])

    def test_reserved_keeps_cached_code_and_unknown_state_pauses(self):
        first = self.state.codes_for_display(self.sid)['admins'][0]
        challenge = self.api.data['admins'][0]['challenge']
        challenge.update({'available': False, 'status': 'RESERVED'})
        reserved = self.state.codes_for_display(self.sid)['admins'][0]
        self.assertTrue(reserved['checking'])
        self.assertIsNone(reserved['code'])
        self.assertEqual(len(self.api.issues), 1)
        challenge.update({'available': True, 'status': 'ACTIVE'})
        self.assertEqual(self.state.codes_for_display(self.sid)['admins'][0]['code'], first['code'])
        challenge.update({'available': False, 'status': 'FUTURE_UNKNOWN'})
        paused = self.state.codes_for_display(self.sid)['admins'][0]
        self.assertTrue(paused['blocked'])
        self.assertIsNone(paused['code'])
        self.assertEqual(len(self.api.issues), 1)
        challenge.update({'available': False, 'status': 'LOCKED'})
        locked = self.state.codes_for_display(self.sid)['admins'][0]
        self.assertTrue(locked['locked'])
        self.assertIsNone(locked['code'])
        self.assertEqual(len(self.api.issues), 1)
        challenge.update({'available': False, 'status': 'STALE'})
        self.state.codes_for_display(self.sid)
        self.assertEqual(len(self.api.issues), 2)

    def test_unconfirmed_setting_pauses_codes_until_observed(self):
        self.state.codes_for_display(self.sid)
        self.api.unknown_settings = True
        self.api.omit_commit = True
        with self.assertRaises(panel.APIError):
            self.state.change_settings(self.sid, 'owner-1', 45)
        row = self.state.codes_for_display(self.sid)['admins'][0]
        self.assertTrue(row['settingsPending'])
        self.assertIsNone(row['code'])
        self.assertEqual(len(self.api.issues), 1)
        with self.assertRaises(panel.APIError):
            self.state.change_settings(self.sid, 'owner-1', 45)
        self.assertEqual(self.api.settings_calls[0], self.api.settings_calls[1])
        self.api.data['admins'][0].update({'intervalSeconds': 45, 'settingsRevision': 2})
        self.api.omit_commit = False
        self.state.codes_for_display(self.sid)
        self.assertEqual(len(self.api.issues), 2)

    def test_http_host_origin_csrf_and_logout(self):
        server = panel.Server(('127.0.0.1', 0), self.state)
        server.collect = lambda args: {'ok': True}
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_port
        host = f'duli-admin.localhost:{port}'
        origin = 'http://' + host

        def request(method, path, body=None, headers=None):
            connection = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
            payload = None if body is None else json.dumps(body)
            h = {'Host': host}
            if body is not None: h['Content-Type'] = 'application/json'
            h.update(headers or {})
            connection.request(method, path, body=payload, headers=h)
            response = connection.getresponse(); raw = response.read()
            result = response.status, dict(response.getheaders()), json.loads(raw)
            connection.close()
            return result

        try:
            self.assertEqual(request('GET', '/api/session', headers={'Host': 'example.com'})[0], 403)
            self.assertEqual(request('POST', '/api/bootstrap', {'token': 'fake'}, {'Origin': 'http://evil.test'})[0], 403)
            token = self.state.bootstrap()['bootstrapToken']
            status, headers, data = request('POST', '/api/bootstrap', {'token': token}, {'Origin': origin})
            self.assertEqual(status, 200)
            self.assertIn('HttpOnly', headers['Set-Cookie'])
            self.assertIn('SameSite=Strict', headers['Set-Cookie'])
            cookie = headers['Set-Cookie'].split(';')[0]
            self.assertEqual(request('GET', '/api/snapshot', headers={'Cookie': cookie})[0], 401)
            auth = {'Cookie': cookie, 'X-CSRF-Token': data['csrf']}
            self.assertEqual(request('GET', '/api/snapshot', headers=auth)[0], 200)
            self.assertEqual(request('POST', '/api/logout', {}, {**auth, 'Origin': 'http://evil.test'})[0], 403)
            self.assertEqual(request('POST', '/api/logout', {}, {**auth, 'Origin': origin})[0], 200)
            self.assertEqual(request('GET', '/api/snapshot', headers=auth)[0], 401)
        finally:
            server.shutdown(); server.server_close(); thread.join()

    def test_log_redaction(self):
        text = ('password="a\\"b" token=abcdefgh Authorization: Bearer qwerty\n'
                'postgres://alice:secret@db/name\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----')
        result = helper.redact(text)
        for secret in ('a\\"b', 'abcdefgh', 'qwerty', ':secret@', '\nabc\n'):
            self.assertNotIn(secret, result)
        self.assertIn('[REDACTED]', result)


if __name__ == '__main__':
    unittest.main()
