#!/usr/bin/env python3
"""Provision the explicitly selected initial administrator on the deployment host."""
import argparse
import hashlib
import json
import re
import secrets
import subprocess
import sys
import uuid


def literal(value):
    return "'" + value.replace("'", "''") + "'"


def run(args):
    name = args.login_name.strip().lower()
    if not re.fullmatch(r'[a-z][a-z0-9_-]{2,39}', name):
        raise ValueError('LOGIN_NAME_INVALID')
    operation = str(uuid.UUID(args.operation_id))
    state = subprocess.run(['docker', 'inspect', '--format', '{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}', args.database_container], capture_output=True, text=True, timeout=20)
    if state.returncode or state.stdout.strip() != f'{args.compose_project}|database':
        raise ValueError('DATABASE_DEPLOYMENT_NOT_IDENTIFIED')

    def query(statement):
        result = subprocess.run(['docker', 'exec', '-i', args.database_container, 'psql', '-U', 'postgres', '-d', 'cpa_platform', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1'], input=statement, capture_output=True, text=True, timeout=60)
        if result.returncode:
            raise ValueError('ADMIN_PROVISION_DATABASE_REJECTED')
        return json.loads(result.stdout.strip())

    existing = query("SELECT coalesce((SELECT json_build_object('accountId',n.owner_id,'active',r.active,'operationId',a.operation_id) FROM identity.login_names n JOIN governance.role_grants r ON r.owner_id=n.owner_id LEFT JOIN governance.audit a ON a.subject_id=n.owner_id AND a.actor_id IS NULL AND a.action='BOOTSTRAP_ADMIN' WHERE n.login_name=" + literal(name) + "),'null'::json);")
    if existing:
        if existing['operationId'] != operation or not existing['active']:
            raise ValueError('ADMIN_PROVISION_CONFLICT')
        return {'status': 'APPLIED', 'accountId': existing['accountId'], 'operationId': operation, 'reused': True}
    password = sys.stdin.readline().rstrip('\r\n')
    # Operator-selected initial credentials may predate the current registration policy.
    if not 8 <= len(password.encode('utf-16-le')) // 2 <= 128:
        raise ValueError('INITIAL_PASSWORD_LENGTH_INVALID')
    salt = secrets.token_hex(16)
    encoded = salt + ':' + hashlib.scrypt(password.encode('utf-8'), salt=salt.encode('ascii'), n=16384, r=8, p=1, dklen=64, maxmem=64*1024*1024).hex()
    password = None
    owner = str(uuid.uuid4())
    statement = "BEGIN;SELECT 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;"
    statement += 'INSERT INTO identity.users(id,email,display_name,password_hash) VALUES(' + ','.join(literal(v) for v in [owner, name + '@admin.duli.invalid', '独砺管理员', encoded]) + ');'
    statement += 'INSERT INTO identity.login_names(login_name,owner_id) VALUES(' + literal(name) + ',' + literal(owner) + ');'
    statement += 'SELECT governance.operator_command(' + ','.join([literal(owner), "'bootstrap-admin'", 'NULL', "'USER_APPROVED_INITIAL_ADMIN'", literal(operation)]) + ');'
    statement += 'COMMIT;'
    # A preliminary lock SELECT also returns a row. Remove its output with psql \gset.
    statement = statement.replace('SELECT 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;', 'SELECT 1 AS locked FROM hub.sched_head WHERE singleton=1 FOR UPDATE\\gset\n')
    result = query(statement)
    return {'status': result['status'], 'accountId': owner, 'operationId': operation, 'reused': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--login-name', required=True)
    parser.add_argument('--operation-id', required=True)
    parser.add_argument('--database-container', default='duli-control-nonprod-database-1')
    parser.add_argument('--compose-project', choices=('duli-control-nonprod', 'duli-hk-account'), default='duli-control-nonprod')
    try:
        print(json.dumps(run(parser.parse_args())), flush=True)
    except (ValueError, UnicodeError, KeyError, subprocess.SubprocessError):
        print(json.dumps({'status': 'REJECTED', 'code': 'ADMIN_PROVISION_REJECTED'}), flush=True)
        sys.exit(1)


if __name__ == '__main__':
    main()
