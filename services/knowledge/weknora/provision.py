#!/usr/bin/env python3
"""Configure the private WeKnora instance from its Ubuntu host."""
import concurrent.futures
import json
import os
from pathlib import Path
import secrets
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4

BASE = 'http://127.0.0.1:19092/api/v1'
MODEL = 'duli-bge-m3'
MODEL_ORIGIN = 'http://duli-embedding:8087/v1'
ADMIN_FILE = Path('admin-settings.json')
CATALOG = Path('published-library.json')


class RequestError(Exception):
    def __init__(self, path, status, code):
        super().__init__(f'{path.split("?")[0]}: HTTP {status} ({code})')


def call(method, path, data=None, *, token=None, api_key=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    if api_key:
        headers['X-API-Key'] = api_key
    body = json.dumps(data).encode() if data is not None else None
    try:
        with urlopen(Request(BASE + path, data=body, method=method, headers=headers), timeout=24) as response:
            return json.load(response)
    except HTTPError as error:
        try:
            code = (json.load(error).get('error') or {}).get('code', 'ERROR')
        except (ValueError, AttributeError):
            code = 'ERROR'
        raise RequestError(path, error.code, code) from None


def login():
    if not ADMIN_FILE.exists():
        credentials = {'email': 'knowledge-admin@duli.invalid', 'password': 'D1a-' + secrets.token_hex(12)}
        ADMIN_FILE.write_text(json.dumps(credentials), encoding='utf-8')
        call('POST', '/auth/register', {**credentials, 'username': 'duli-owner'})
    credentials = json.loads(ADMIN_FILE.read_text())
    return call('POST', '/auth/login', credentials)


def ensure_model(token):
    tested = call('POST', '/initialization/embedding/test',
        {'source': 'remote', 'modelName': MODEL, 'baseUrl': MODEL_ORIGIN, 'apiKey': 'local-runtime',
         'provider': 'openai', 'dimension': 1024}, token=token)
    payload = tested['data']
    if not payload.get('available') or payload.get('dimension') != 1024:
        raise RuntimeError('WEKNORA_MODEL_TEST_FAILED')
    items = call('GET', '/models', token=token)['data']
    for model in items:
        if model['name'] == MODEL and model['type'] == 'Embedding':
            return model['id']
    return call('POST', '/models', {'name': MODEL, 'display_name': '独砺 BGE-M3',
         'type': 'Embedding', 'source': 'remote',
         'parameters': {'base_url': MODEL_ORIGIN, 'api_key': 'local-runtime', 'provider': 'openai',
                        'embedding_parameters': {'dimension': 1024}}}, token=token)['data']['id']


def create_base(name, model, token):
    settings = {
        'name': name, 'type': 'document', 'embedding_model_id': model,
        'chunking_config': {'chunk_size': 512, 'chunk_overlap': 64, 'separators': ['\n\n', '\n', '。', '；']},
        'indexing_strategy': {'vector_enabled': True, 'keyword_enabled': True},
        'question_generation_config': {'enabled': False},
    }
    return call('POST', '/knowledge-bases', settings, token=token)['data']['id']


def verify_retrieval(model, token):
    temporary = create_base('接入验证 ' + uuid4().hex[:8], model, token)
    fixture = 'DULIM3SHIP731。仓库期末盘点时，审计人员现场观察实物并核对记录。'
    try:
        item = call('POST', f'/knowledge-bases/{temporary}/knowledge/manual',
            {'title': '临时检索样本', 'content': fixture, 'status': 'publish',
             'process_config': {'summary_enabled': False}}, token=token)['data']['id']
        cutoff = time.monotonic() + 55
        while time.monotonic() < cutoff:
            state = call('GET', f'/knowledge/{item}', token=token)['data']['parse_status']
            if state == 'completed':
                break
            if state == 'failed':
                raise RuntimeError('WEKNORA_INDEX_FAILED')
            time.sleep(.7)
        else:
            raise RuntimeError('WEKNORA_INDEX_PENDING')

        def search(mode):
            started = time.monotonic()
            body = {
                'query': 'DULIM3SHIP731' if mode == 'keyword' else '怎样核查盘点现场的存货',
                'knowledge_base_ids': [temporary], 'match_count': 5, 'rerank': {'enabled': False},
                'disable_vector_match': mode == 'keyword', 'disable_keywords_match': mode == 'vector',
            }
            try:
                result = call('POST', '/knowledge-search', body, token=token)['data'] or []
                return {'matched': any(hit.get('knowledge_id') == item for hit in result),
                        'ms': round(1000 * (time.monotonic() - started))}
            except RequestError as err:
                return {'matched': False, 'error': str(err)}

        results = {name: search(name) for name in ('keyword', 'vector', 'hybrid')}
        if all(result['matched'] for result in results.values()):
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                concurrent_results = list(pool.map(search, ['hybrid'] * 4))
            results['parallelFour'] = concurrent_results
        return results
    finally:
        call('DELETE', f'/knowledge-bases/{temporary}', token=token)


def main():
    os.umask(0o077)
    session = login()
    token = session['token']
    model = ensure_model(token)
    print(json.dumps({'connected': True, 'dimension': 1024}, ensure_ascii=False), flush=True)
    verified = verify_retrieval(model, token)
    print(json.dumps(verified, ensure_ascii=False), flush=True)
    if not all(verified[mode]['matched'] for mode in ('keyword', 'vector', 'hybrid')):
        raise SystemExit('WEKNORA_RETRIEVAL_CHECK_FAILED')
    if not CATALOG.exists():
        key_info = {'id': 'cpa-platform', 'name': '平台公共知识库',
                    'upstreamId': create_base('独砺平台公共知识库', model, token)}
        tenant = session['active_tenant']['id']
        key = call('POST', f'/tenants/{tenant}/api-keys',
            {'name': 'duli-public-retrieval', 'knowledge_base_ids': [key_info['upstreamId']],
             'capabilities': ['retrieve']}, token=token)['data']
        Path('public-retrieve.key').write_text(key['api_key'], encoding='utf-8')
        CATALOG.write_text(json.dumps([key_info], ensure_ascii=False), encoding='utf-8')
    mcp_config = Path('public-mcp.json')
    if not mcp_config.exists():
        library = json.loads(CATALOG.read_text())[0]['upstreamId']
        endpoint = call('POST', '/mcp-endpoints',
            {'name': '独砺公共库检索', 'knowledge_base_ids': [library], 'tools': ['search_knowledge']},
            token=token)['data']
        mcp_config.write_text(json.dumps({'path': endpoint['path'], 'token': endpoint['token']}), encoding='utf-8')
    print('PUBLIC_LIBRARY_READY_EMPTY')


if __name__ == '__main__':
    main()
