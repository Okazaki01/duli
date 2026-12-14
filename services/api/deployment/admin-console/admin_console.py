#!/usr/bin/python3
"""Loopback-only DULI host panel. No third-party Python packages required."""
import argparse
import datetime as dt
import hmac
import http.client
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import socket
import socketserver
import struct
import subprocess
import threading
import time
import uuid
from urllib.parse import parse_qsl, urlsplit
from knowledge_signin import KnowledgeSignIn, START as KNOWLEDGE_START

BASE = Path(__file__).resolve().parent
API_SOCKET = '/run/duli-admin-api/control.sock'
API_KEY = '/etc/duli-control-admin/api.key'
LAUNCHER_SOCKET = '/run/duli-control-admin/launcher.sock'
HELPER = '/usr/local/libexec/duli-control-admin-helper'
HOST_PATTERN = re.compile(r'^duli-admin\.localhost:([0-9]{1,5})$', re.I)
MAX_BODY = 4096
SESSION_SECONDS = 3600
BOOTSTRAP_SECONDS = 60


class APIError(Exception):
    def __init__(self, status=None):
        self.status = status


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__('localhost', timeout=3)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


class APIClient:
    def request(self, method, path, body=None):
        try:
            key = Path(API_KEY).read_text(encoding='ascii').strip()
            if not re.fullmatch(r'[0-9a-fA-F]{32,256}', key):
                raise APIError()
            payload = None if body is None else json.dumps(body, separators=(',', ':')).encode('utf-8')
            if payload is not None and len(payload) > MAX_BODY:
                raise APIError()
            conn = UnixHTTPConnection(API_SOCKET)
            try:
                conn.request(method, path, body=payload, headers={'Authorization': 'Bearer ' + key,
                             'Content-Type': 'application/json', 'Accept': 'application/json'})
                response = conn.getresponse()
                data = response.read(65537)
                if response.status < 200 or response.status >= 300:
                    raise APIError(response.status)
                if len(data) > 65536:
                    raise APIError()
                result = json.loads(data)
                if not isinstance(result, dict):
                    raise APIError()
                return result
            finally:
                conn.close()
        except (OSError, UnicodeError, ValueError, http.client.HTTPException) as exc:
            raise APIError() from exc


class State:
    def __init__(self, api=None, clock=time.monotonic):
        self.api = api or APIClient()
        self.clock = clock
        self.lock = threading.RLock()
        self.session_lock = threading.RLock()
        self.bootstrap_tokens = {}
        self.login_attempts = {}
        self.sessions = {}
        self.marker = None
        self.status = None
        self.codes = {}
        self.pending = {}
        self.pending_settings = {}

    def bootstrap(self):
        with self.session_lock:
            now = self.clock()
            self.bootstrap_tokens = {k: v for k, v in self.bootstrap_tokens.items() if v > now}
            token = secrets.token_urlsafe(32)
            self.bootstrap_tokens[token] = now + BOOTSTRAP_SECONDS
            expires = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=BOOTSTRAP_SECONDS)
            return {'status': 'READY', 'bootstrapToken': token, 'expiresAt': expires.isoformat()}

    def exchange(self, token):
        with self.session_lock:
            if not isinstance(token, str) or len(token) > 100:
                return None
            expires = self.bootstrap_tokens.pop(token, None)
            if expires is None or expires <= self.clock():
                return None
            return self.new_session()

    def new_session(self, actor=None):
        with self.session_lock:
            now = self.clock()
            self.sessions = {sid: row for sid, row in self.sessions.items() if row['expires'] > now}
            if len(self.sessions) >= 32:
                return None
            sid, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
            self.sessions[sid] = {'csrf': csrf, 'expires': now + SESSION_SECONDS, 'actor': actor}
            return sid, csrf

    def web_login(self, address, credentials):
        with self.session_lock:
            now = self.clock()
            self.login_attempts = {key: row for key, row in self.login_attempts.items() if row[0] > now}
            until, count = self.login_attempts.get(address, (now + 600, 0))
            if count >= 8:
                raise APIError(429)
            self.login_attempts[address] = (until, count + 1)
        actor = self.api.request('POST', '/v1/web/login', credentials)['actor']
        with self.session_lock:
            self.login_attempts.pop(address, None)
        return self.new_session(actor)

    def session(self, sid):
        with self.session_lock:
            session = self.sessions.get(sid)
            if not session or session['expires'] <= self.clock():
                self.sessions.pop(sid, None)
                return None
            return session

    def logout(self, sid):
        with self.session_lock:
            self.sessions.pop(sid, None)

    def apply_status(self, status):
        marker = (status.get('bootId'), status.get('generation'))
        if marker[0] is None or marker[1] is None or not isinstance(status.get('admins'), list):
            raise APIError()
        if self.marker is not None and marker != self.marker:
            self.codes.clear()
            self.pending.clear()
            self.pending_settings.clear()
            with self.session_lock:
                self.sessions.clear()
        self.marker, self.status = marker, status
        admins = {a.get('id'): a for a in status['admins'] if isinstance(a, dict) and a.get('id')}
        for owner, cached in list(self.codes.items()):
            if not self.matches(admins.get(owner), cached):
                self.codes.pop(owner, None)
        for owner, pending in list(self.pending.items()):
            admin = admins.get(owner)
            if not admin or any(admin.get(k) != pending.get(k) for k in
                                ('settingsRevision', 'roleRevision', 'credentialRevision')):
                self.pending.pop(owner, None)
                continue
            challenge = admin.get('challenge') or {}
            if (isinstance(challenge, dict) and challenge.get('id') == pending['challengeId']
                    and challenge.get('status') in ('CONSUMED', 'EXPIRED')):
                self.pending.pop(owner, None)
        return admins

    def refresh(self):
        with self.lock:
            status = self.api.request('GET', '/v1/status')
            return self.apply_status(status)

    def matches(self, admin, cached):
        if not admin or self.clock() >= cached['deadline']:
            return False
        challenge = admin.get('challenge') or {}
        return (isinstance(challenge, dict) and challenge.get('id') == cached['challengeId']
                and ((challenge.get('status') == 'ACTIVE' and challenge.get('available') is True)
                     or (challenge.get('status') == 'RESERVED' and challenge.get('available') is False))
                and challenge.get('consumed') is False
                and isinstance(challenge.get('remainingMs'), (int, float)) and challenge['remainingMs'] > 0
                and all(admin.get(k) == cached.get(k) for k in ('settingsRevision', 'roleRevision', 'credentialRevision')))

    def cache_confirmed(self, admin, pending, challenge):
        remaining = challenge.get('remainingMs')
        if (challenge.get('id', challenge.get('challengeId')) != pending['challengeId']
                or challenge.get('available') is not True or not isinstance(remaining, (int, float))
                or remaining <= 0 or any(admin.get(k) != pending.get(k) for k in
                                          ('settingsRevision', 'roleRevision', 'credentialRevision'))):
            return False
        if 'consumed' in challenge and challenge['consumed'] is not False:
            return False
        self.codes[admin['id']] = {**pending, 'deadline': self.clock() + min(remaining / 1000, 300)}
        self.pending.pop(admin['id'], None)
        return True

    def codes_for_display(self, sid):
        with self.lock:
            admins = self.refresh()
            if not self.session(sid):
                raise PermissionError()
            rows = []
            for owner, admin in admins.items():
                if not self.session(sid):
                    raise PermissionError()
                settings_pending = self.pending_settings.get(owner)
                if settings_pending:
                    if (admin.get('intervalSeconds') == settings_pending['intervalSeconds'] and
                            admin.get('settingsRevision') != settings_pending['expectedSettingsRevision']):
                        self.pending_settings.pop(owner, None)
                        self.codes.pop(owner, None)
                        self.pending.pop(owner, None)
                    else:
                        rows.append({'id': owner, 'displayName': str(admin.get('displayName', ''))[:200],
                                     'loginName': str(admin.get('loginName', ''))[:200],
                                     'intervalSeconds': admin.get('intervalSeconds'), 'code': None,
                                     'remainingMs': 0, 'pending': True, 'settingsPending': True})
                        continue
                cached = self.codes.get(owner)
                pending = self.pending.get(owner)
                challenge = admin.get('challenge') or {}
                if pending and isinstance(challenge, dict):
                    if challenge.get('status') == 'ACTIVE' and self.cache_confirmed(admin, pending, challenge):
                        cached, pending = self.codes[owner], None
                status = challenge.get('status') if isinstance(challenge, dict) else None
                issue_allowed = (not challenge or status in ('CONSUMED', 'EXPIRED', 'STALE') or
                                 (status == 'ACTIVE' and challenge.get('available') is True
                                  and challenge.get('consumed') is False))
                if not cached and not pending and issue_allowed:
                    pending = {'challengeId': str(uuid.uuid4()), 'code': f'{secrets.randbelow(100000000):08d}',
                               **{k: admin.get(k) for k in ('settingsRevision', 'roleRevision', 'credentialRevision')}}
                    self.pending[owner] = pending
                if not cached and pending and issue_allowed:
                    try:
                        result = self.api.request('POST', '/v1/issue', {'ownerId': owner,
                                                  'challengeId': pending['challengeId'], 'code': pending['code'],
                                                  'expectedSettingsRevision': pending['settingsRevision']})
                        if (result.get('bootId'), result.get('generation')) != self.marker:
                            self.refresh()
                            if not self.session(sid):
                                raise PermissionError()
                        elif result.get('ownerId') == owner and self.cache_confirmed(admin, pending, result):
                            cached, pending = self.codes[owner], None
                    except APIError as error:
                        if error.status is not None and 400 <= error.status < 500:
                            self.pending.pop(owner, None)
                            pending = None
                    # An indeterminate result is queried before retrying the identical id/code.
                remaining_ms = max(0, int((cached['deadline'] - self.clock()) * 1000)) if cached else 0
                checking = status == 'RESERVED'
                rows.append({'id': owner, 'displayName': str(admin.get('displayName', ''))[:200],
                             'loginName': str(admin.get('loginName', ''))[:200],
                             'intervalSeconds': admin.get('intervalSeconds'),
                             'code': cached['code'] if cached and remaining_ms and not checking else None,
                             'remainingMs': remaining_ms, 'pending': bool(pending),
                             'checking': checking, 'locked': status == 'LOCKED',
                             'blocked': not issue_allowed and not checking})
            return {'enforced': self.status.get('enforced') is True, 'admins': rows}

    def change_settings(self, sid, owner, interval):
        with self.lock:
            admins = self.refresh()
            if not self.session(sid):
                raise PermissionError()
            admin = admins.get(owner)
            if not admin or isinstance(interval, bool) or not isinstance(interval, int) or not 15 <= interval <= 300:
                raise ValueError()
            expected = admin.get('settingsRevision')
            previous = self.pending_settings.get(owner)
            if previous:
                if admin.get('intervalSeconds') == previous['intervalSeconds'] and expected != previous['expectedSettingsRevision']:
                    self.pending_settings.pop(owner, None)
                    self.codes.pop(owner, None)
                    self.pending.pop(owner, None)
                    if interval == previous['intervalSeconds']:
                        return
                elif interval != previous['intervalSeconds']:
                    raise APIError()
            body = previous if previous and owner in self.pending_settings else {
                'ownerId': owner, 'intervalSeconds': interval, 'expectedSettingsRevision': expected,
                'operationId': str(uuid.uuid4())}
            self.pending_settings[owner] = body
            self.codes.pop(owner, None)
            self.pending.pop(owner, None)
            try:
                result = self.api.request('POST', '/v1/settings', body)
                if result.get('intervalSeconds') != interval or result.get('settingsRevision') is None:
                    raise APIError()
            except APIError as error:
                if error.status is not None and 400 <= error.status < 500:
                    self.pending_settings.pop(owner, None)
                raise
            self.pending_settings.pop(owner, None)
            self.codes.pop(owner, None)
            self.pending.pop(owner, None)


class Handler(BaseHTTPRequestHandler):
    server_version = 'DuliAdmin'
    sys_version = ''

    def log_message(self, *args):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(8)

    def headers_safe(self, content_type, length, status=200, extra=None):
        self.send_response(status)
        for k, v in {'Content-Type': content_type, 'Content-Length': str(length),
                     'Cache-Control': 'no-store', 'Pragma': 'no-cache', 'X-Content-Type-Options': 'nosniff',
                     'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
                     'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"}.items():
            self.send_header(k, v)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()

    def json(self, value, status=200, extra=None):
        data = json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        self.headers_safe('application/json; charset=utf-8', len(data), status, extra)
        self.wfile.write(data)

    def redirect(self, location):
        self.headers_safe('text/plain', 0, 303, {'Location': location})

    def permitted_host(self):
        values = self.headers.get_all('Host', [])
        if self.server.web_origin:
            allowed = [self.server.web_host]
            if self.server.web_origin == 'https://api.duli-ai.cn':
                allowed.append('admin.duli-ai.cn')
            return len(values) == 1 and values[0] in allowed
        match = HOST_PATTERN.fullmatch(values[0]) if len(values) == 1 else None
        return bool(match and 1 <= int(match.group(1)) <= 65535)

    def origin_ok(self):
        origins = self.headers.get_all('Origin', [])
        scheme = 'https://' if self.server.web_origin else 'http://'
        return self.permitted_host() and origins == [scheme + self.headers['Host']]

    def cookie_name(self):
        return '__Secure-duli_hk_admin' if self.server.web_origin else 'duli_admin_session'

    def session_cookie(self, sid, age=SESSION_SECONDS):
        scope = '/admin/; Secure' if self.server.web_origin else '/'
        return f'{self.cookie_name()}={sid}; Path={scope}; HttpOnly; SameSite=Strict; Max-Age={age}'

    def sid(self):
        try:
            c = cookies.SimpleCookie()
            c.load(self.headers.get('Cookie', ''))
            name = self.cookie_name()
            return c[name].value if name in c else ''
        except cookies.CookieError:
            return ''

    def authenticated(self, require_csrf=True):
        sid = self.sid()
        session = self.server.state.session(sid)
        if not session:
            return None
        if require_csrf and not hmac.compare_digest(self.headers.get('X-CSRF-Token', ''), session['csrf']):
            return None
        if self.server.web_origin:
            try:
                self.server.state.api.request('POST', '/v1/web/authorize', session['actor'])
            except APIError as exc:
                if exc.status != 401:
                    raise
                self.server.state.logout(sid)
                return None
        return sid

    def body(self):
        lengths = self.headers.get_all('Content-Length', [])
        if len(lengths) != 1 or not lengths[0].isdigit() or self.headers.get('Transfer-Encoding'):
            raise ValueError()
        n = int(lengths[0])
        if not 0 < n <= MAX_BODY or self.headers.get_content_type() != 'application/json':
            raise ValueError()
        obj = json.loads(self.rfile.read(n))
        if not isinstance(obj, dict):
            raise ValueError()
        return obj

    def do_GET(self):
        if not self.permitted_host():
            return self.json({'error': 'HOST'}, 403)
        parsed = urlsplit(self.path)
        signin = self.server.knowledge
        if signin and parsed.path in ('/knowledge-auth/authorize', '/knowledge-auth/userinfo'):
            try:
                if parsed.path.endswith('/authorize'):
                    sid = self.authenticated(False)
                    if sid is None:
                        return self.redirect('/admin/?continue=knowledge')
                    return self.redirect(signin.authorize(dict(parse_qsl(parsed.query)), sid))
                authorization = self.headers.get('Authorization', '')
                if not authorization.startswith('Bearer '):
                    raise ValueError()
                return self.json(signin.userinfo(authorization[7:]))
            except (ValueError, APIError):
                return self.json({'error': 'OAUTH_REJECTED'}, 401)
        assets = {'/': ('index.html', 'text/html; charset=utf-8'),
                  '/app.js': ('app.js', 'text/javascript; charset=utf-8'),
                  '/style.css': ('style.css', 'text/css; charset=utf-8')}
        if parsed.path in assets:
            filename, mime = assets[parsed.path]
            data = (BASE / filename).read_bytes()
            self.headers_safe(mime, len(data))
            return self.wfile.write(data)
        if self.path == '/api/config':
            return self.json({'webLogin': bool(self.server.web_origin), 'knowledgeStart': KNOWLEDGE_START if signin else None})
        try:
            if self.path == '/api/session':
                sid = self.authenticated(False) if self.headers.get('X-Requested-With') == 'DuliAdmin' else None
                session = self.server.state.session(sid) if sid else None
                return self.json({'csrf': session['csrf']}) if session else self.json({'error': 'SESSION'}, 401)
            if not self.authenticated():
                return self.json({'error': 'SESSION'}, 401)
            if self.path == '/api/snapshot':
                return self.collect(['snapshot'])
            if self.path in ('/api/logs/api', '/api/logs/edge', '/api/logs/database', '/api/logs/check', '/api/logs/backup'):
                return self.collect(['logs', self.path.rsplit('/', 1)[1]])
        except APIError:
            return self.json({'error': 'PLATFORM_UNAVAILABLE_OR_PENDING'}, 503)
        return self.json({'error': 'NOT_FOUND'}, 404)

    def collect(self, args):
        try:
            result = self.server.collect(args)
            return self.json(result)
        except (OSError, ValueError, subprocess.SubprocessError):
            return self.json({'error': 'COLLECTION_UNAVAILABLE'}, 503)

    def do_POST(self):
        if self.path == '/knowledge-auth/token' and self.server.knowledge and self.permitted_host():
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= MAX_BODY or self.headers.get_content_type() != 'application/x-www-form-urlencoded':
                    raise ValueError()
                form = dict(parse_qsl(self.rfile.read(length).decode('utf-8')))
                return self.json(self.server.knowledge.exchange(form))
            except (ValueError, APIError):
                return self.json({'error': 'invalid_grant'}, 400)
        if not self.permitted_host() or not self.origin_ok():
            return self.json({'error': 'ORIGIN'}, 403)
        try:
            body = self.body()
            state = self.server.state
            if self.path == '/api/login' and self.server.web_origin:
                address = self.headers.get('X-Real-IP', self.client_address[0])
                exchange = state.web_login(address, body)
                if not exchange:
                    return self.json({'error': 'SESSION_LIMIT'}, 503)
                sid, csrf = exchange
                return self.json({'csrf': csrf}, extra={'Set-Cookie': self.session_cookie(sid)})
            if self.path == '/api/bootstrap' and not self.server.web_origin:
                exchange = self.server.state.exchange(body.get('token'))
                if not exchange:
                    return self.json({'error': 'BOOTSTRAP'}, 401)
                sid, csrf = exchange
                return self.json({'csrf': csrf}, extra={'Set-Cookie': self.session_cookie(sid)})
            sid = self.authenticated()
            if not sid:
                return self.json({'error': 'SESSION'}, 401)
            if self.path == '/api/logout':
                self.server.state.logout(sid)
                return self.json({'ok': True}, extra={'Set-Cookie': self.session_cookie('', 0)})
            if self.path == '/api/accounts' and self.server.web_origin:
                return self.json(state.api.request('POST', '/v1/web/accounts', body))
            if self.path == '/api/feedback-inbox' and self.server.web_origin:
                source, offset = body.get('source','all'), body.get('offset',0)
                if source not in ('all','website','software') or type(offset) is not int or not 0 <= offset <= 99999999:
                    raise ValueError()
                conn = UnixHTTPConnection('/var/lib/duli-feedback-reader/inbox.sock')
                try:
                    conn.request('GET', f'/inbox?source={source}&offset={offset}')
                    response = conn.getresponse()
                    if response.status != 200:
                        raise APIError()
                    return self.json(json.loads(response.read(1048576)))
                except (OSError, http.client.HTTPException) as exc:
                    raise APIError() from exc
                finally:
                    conn.close()
            if self.path == '/api/client-access' and self.server.web_origin:
                session = state.session(sid)
                if not session:
                    return self.json({'error': 'SESSION'}, 401)
                return self.json(state.api.request('POST', '/v1/web/access', {**body, 'actor': session['actor']}))
            if self.path == '/api/codes':
                return self.json(self.server.state.codes_for_display(sid))
            if self.path == '/api/settings':
                self.server.state.change_settings(sid, body.get('ownerId'), body.get('intervalSeconds'))
                return self.json({'ok': True})
            return self.json({'error': 'NOT_FOUND'}, 404)
        except PermissionError:
            return self.json({'error': 'SESSION'}, 401)
        except (ValueError, TypeError, UnicodeError, json.JSONDecodeError):
            return self.json({'error': 'INPUT'}, 400)
        except APIError as exc:
            if exc.status in (400, 401, 429):
                return self.json({'error': 'REQUEST_REJECTED'}, exc.status)
            return self.json({'error': 'PLATFORM_UNAVAILABLE_OR_PENDING'}, 503)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 16

    def __init__(self, address, state, web_origin=None, knowledge_key=None):
        self.state = state
        self.web_origin = web_origin
        self.web_host = urlsplit(web_origin).netloc if web_origin else None
        self.knowledge = KnowledgeSignIn(knowledge_key, state) if knowledge_key and web_origin else None
        self.collect_lock = threading.Lock()
        self.snapshot_cache = (0, None)
        self.slots = threading.BoundedSemaphore(12)
        super().__init__(address, Handler)

    def process_request(self, request, address):
        if not self.slots.acquire(blocking=False):
            request.close()
            return
        try:
            super().process_request(request, address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()

    def collect(self, args):
        with self.collect_lock:
            if args == ['snapshot'] and self.snapshot_cache[0] > time.monotonic():
                return self.snapshot_cache[1]
            proc = subprocess.run(['/usr/bin/sudo', '-n', HELPER, *args], stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=40, check=True)
            if len(proc.stdout) > 262144:
                raise ValueError()
            result = json.loads(proc.stdout)
            if args == ['snapshot']:
                self.snapshot_cache = (time.monotonic() + 5, result)
            return result


class LauncherHandler(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(3)
        _, uid, _ = struct.unpack('3i', self.connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
        if uid != 0 or self.rfile.readline(32) != b'bootstrap\n':
            return
        self.wfile.write((json.dumps(self.server.state.bootstrap(), separators=(',', ':')) + '\n').encode('ascii'))


if hasattr(socketserver, 'ThreadingUnixStreamServer'):
    class LauncherServer(socketserver.ThreadingUnixStreamServer):
        daemon_threads = True
        allow_reuse_address = False
else:
    # Windows is supported for synthetic tests only; deployment is Linux.
    LauncherServer = None


def bootstrap_cli():
    if os.geteuid() != 0:
        raise SystemExit('root required')
    try:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(5)
        with sock:
            sock.connect(LAUNCHER_SOCKET)
            sock.sendall(b'bootstrap\n')
            data = bytearray()
            while not data.endswith(b'\n') and len(data) <= 2048:
                chunk = sock.recv(2048 - len(data))
                if not chunk:
                    break
                data.extend(chunk)
            result = json.loads(data)
            if result.get('status') != 'READY':
                raise ValueError()
            print(json.dumps(result, separators=(',', ':')))
    except (OSError, ValueError, UnicodeError):
        raise SystemExit('bootstrap unavailable')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--bootstrap', action='store_true')
    args = parser.parse_args()
    if args.bootstrap:
        return bootstrap_cli()
    if os.geteuid() == 0:
        raise SystemExit('run the service as duli-admin, not root')
    state = State()
    httpd = Server(('127.0.0.1', 19090), state, os.environ.get('DULI_ADMIN_WEB_ORIGIN'),
                   os.environ.get('DULI_KNOWLEDGE_SSO_KEY_FILE'))
    # Bind HTTP first, so a second instance cannot replace the live launch socket.
    try:
        os.unlink(LAUNCHER_SOCKET)
    except FileNotFoundError:
        pass
    launcher = LauncherServer(LAUNCHER_SOCKET, LauncherHandler)
    os.chmod(LAUNCHER_SOCKET, 0o600)
    launcher.state = state
    threading.Thread(target=launcher.serve_forever, daemon=True).start()

    def monitor():
        while True:
            try:
                state.refresh()
            except APIError:
                pass
            time.sleep(1)
    threading.Thread(target=monitor, daemon=True).start()
    httpd.serve_forever(poll_interval=0.5)


if __name__ == '__main__':
    main()
