"""Connect the private WeKnora web console to the existing DULI web session."""
import hmac
from pathlib import Path
import secrets
import threading
import time
from urllib.parse import urlencode

CLIENT_ID = 'duli-weknora'
CALLBACK = 'https://kb.duli-ai.cn/api/v1/auth/oidc/callback'
START = 'https://kb.duli-ai.cn/api/v1/auth/oidc/start'


class KnowledgeSignIn:
    def __init__(self, entry_file, state):
        self.secret = Path(entry_file).read_text(encoding='ascii').strip()
        self.state = state
        self.lock = threading.Lock()
        self.codes = {}
        self.tokens = {}

    def put(self, records, session):
        with self.lock:
            now = time.monotonic()
            for key in [key for key, value in records.items() if value[0] <= now]:
                del records[key]
            if len(records) >= 32:
                raise ValueError('sign-in busy')
            token = secrets.token_urlsafe(32)
            records[token] = (now + 60, session)
            return token

    def take(self, records, token):
        with self.lock:
            record = records.pop(token, None)
        if not record or time.monotonic() >= record[0]:
            raise ValueError('expired sign-in')
        session = self.state.session(record[1])
        if not session or not session['actor']:
            raise ValueError('expired admin session')
        self.state.api.request('POST', '/v1/web/authorize', session['actor'])
        return record[1], session['actor']

    def authorize(self, values, session):
        if (values.get('client_id') != CLIENT_ID or values.get('redirect_uri') != CALLBACK
                or values.get('response_type') != 'code' or not values.get('state')
                or len(values['state']) > 2048):
            raise ValueError('invalid sign-in request')
        code = self.put(self.codes, session)
        return CALLBACK + '?' + urlencode({'code': code, 'state': values['state']})

    def exchange(self, values):
        if (values.get('client_id') != CLIENT_ID or values.get('redirect_uri') != CALLBACK
                or values.get('grant_type') != 'authorization_code'
                or not hmac.compare_digest(values.get('client_secret', ''), self.secret)):
            raise ValueError('invalid OAuth client')
        session, _ = self.take(self.codes, values.get('code'))
        return {'access_token': self.put(self.tokens, session), 'token_type': 'Bearer', 'expires_in': 60}

    def userinfo(self, token):
        _, actor = self.take(self.tokens, token)
        return {'sub': actor['ownerId'], 'email': 'knowledge-admin@duli.invalid',
                'email_verified': True, 'name': '独砺运维'}
