"""Private, loopback-only DeepTutor host for the Duli classroom.

The parent receives the short-lived control token over the private stdout pipe.
The official engine owns its persistent conversation store under DEEPTUTOR_HOME.
"""
import importlib.metadata
import importlib.util
import hashlib
import json
import os
import socket
import sys
from pathlib import Path

os.environ['AUTH_ENABLED'] = 'true'
os.environ['AUTH_TOKEN_EXPIRE_HOURS'] = '24'
os.environ['PYTHONUTF8'] = '1'

if importlib.metadata.version('deeptutor') != '1.7.4' or importlib.metadata.version('deeptutor-server') != '1.7.4':
    raise RuntimeError('DEEPTUTOR_VERSION_MISMATCH')

# The allowlist is derived from the fixed upstream Git tree, then checked
# against the official 1.7.4 core/server wheels before the engine is imported.
manifest = json.loads(Path(__file__).with_name('classroom-engine-manifest.json').read_text(encoding='utf-8'))
if manifest['commit'] != '341af371bf8143b2da3569084edf8e6cb46d7404':
    raise RuntimeError('DEEPTUTOR_MANIFEST_INVALID')
spec = importlib.util.find_spec('deeptutor')
if spec is None or not spec.origin:
    raise RuntimeError('DEEPTUTOR_NOT_FOUND')
package_root = Path(spec.origin).resolve().parent.parent
allowed = manifest['files']
suffixes = {'.py', '.yaml', '.json', '.md', '.j2', '.jinja', '.sh', '.ts', '.tsx', '.mjs'}
present = {p.relative_to(package_root).as_posix() for p in (package_root / 'deeptutor').rglob('*') if p.is_file() and p.suffix in suffixes}
if present != set(allowed):
    raise RuntimeError('DEEPTUTOR_COMPONENT_SET_MISMATCH')
for name, expected in allowed.items():
    if hashlib.sha256((package_root / name).read_bytes()).hexdigest() != expected:
        raise RuntimeError('DEEPTUTOR_COMPONENT_HASH_MISMATCH')

config = json.loads(sys.stdin.readline())
from deeptutor.services.config.model_catalog import get_model_catalog_service
catalog_service = get_model_catalog_service()
catalog = catalog_service.load()
catalog['services']['llm'] = {
    'active_profile_id': 'duli-classroom', 'active_model_id': 'duli-model',
    'profiles': [{'id': 'duli-classroom', 'name': 'Duli classroom',
                  'binding': 'openai', 'api_format': 'openai',
                  'base_url': config['bridge_url'], 'api_key': config['bridge_token'],
                  'models': [{'id': 'duli-model', 'name': 'Duli', 'model': 'duli-classroom',
                              'capabilities': {'tools': False}}]}],
}
catalog_service.save(catalog)

from deeptutor.services.auth import create_token
from deeptutor.api.main import app
from starlette.responses import JSONResponse
import uvicorn

# Prevent bootstrap registration and unrelated HTTP surfaces from being used.
# WebSocket authorization remains the upstream JWT validation.
@app.middleware('http')
async def classroom_surface(request, call_next):
    if request.url.path != '/health/ready':
        return JSONResponse({'detail': 'classroom surface only'}, status_code=404)
    return await call_next(request)

control_token = create_token('local', 'admin', 'local-admin')
sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.bind(('127.0.0.1', 0))
sock.listen(128)
print('DULI_CLASSROOM_READY:' + json.dumps({'port': sock.getsockname()[1], 'token': control_token}), flush=True)
server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', access_log=False, log_level='warning'))
server.run(sockets=[sock])
