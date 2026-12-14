#!/usr/bin/env python3
"""Explicit, host-only identity operations for the internal control-plane deployment."""
import argparse
import getpass
import hashlib
import json
import re
import secrets
import subprocess
import sys
import uuid

def sql_literal(value):
    return 'NULL' if value is None else "'" + value.replace("'", "''") + "'"

def password_hash(value):
    if not 12 <= len(value.encode('utf-16-le')) // 2 <= 128:
        raise ValueError('PASSWORD_LENGTH_INVALID')
    salt = secrets.token_hex(16)
    encoded = hashlib.scrypt(value.encode('utf-8'), salt=salt.encode('ascii'), n=16384, r=8, p=1, dklen=64, maxmem=64*1024*1024)
    return salt + ':' + encoded.hex()

def run(args):
    state = subprocess.run(['docker', 'inspect', '--format', '{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}', args.database_container], capture_output=True, text=True, timeout=20)
    if state.returncode or state.stdout.strip() != 'duli-control-nonprod|database':
        raise ValueError('DATABASE_DEPLOYMENT_NOT_IDENTIFIED')
    def query(statement):
        result = subprocess.run(['docker', 'exec', '-i', args.database_container, 'psql', '-U', 'postgres', '-d', 'cpa_platform', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1'], input=statement, capture_output=True, text=True, timeout=90)
        if result.returncode:
            # SQL text can contain a salted password hash. Return only a fixed error code.
            raise ValueError('OPERATOR_DATABASE_COMMAND_FAILED')
        return json.loads(result.stdout.strip())
    target = str(uuid.UUID(args.account))
    info = query("SELECT json_build_object('id',u.id,'email',u.email,'displayName',u.display_name,'platformAdmin',coalesce(r.active,false),'roleRevision',coalesce(r.revision,0)) FROM identity.users u LEFT JOIN governance.role_grants r ON r.owner_id=u.id WHERE u.id=" + sql_literal(target) + '::uuid;')
    if not info:
        raise ValueError('OPERATOR_TARGET_NOT_FOUND')
    if args.command == 'inspect':
        return {'status':'READ_ONLY','account':info}
    if args.confirm_account != target or not args.reason or not 1 <= len(args.reason) <= 200 or '\x00' in args.reason:
        raise ValueError('EXPLICIT_ACCOUNT_AND_REASON_REQUIRED')
    operation = str(uuid.UUID(args.operation_id)) if args.operation_id else str(uuid.uuid4())
    print(json.dumps({'status':'PREPARED','operationId':operation,'account':info,'command':args.command}), flush=True)
    # Recover a lost response using public metadata before asking for any replacement password.
    previous = query("SELECT coalesce((SELECT json_build_object('target',subject_id,'action',action,'reason',reason) FROM governance.audit WHERE actor_id IS NULL AND operation_id=" + sql_literal(operation) + "::uuid),'null'::json);")
    if previous:
        if previous['target'] != target or previous['action'] != args.command.replace('-','_').upper() or previous['reason'] != args.reason:
            raise ValueError('OPERATOR_OPERATION_CONFLICT')
        return {'status':'APPLIED','operationId':operation,'targetId':target,'command':args.command,'reused':True}
    encoded = None
    if args.command == 'reset-password':
        if args.password_stdin:
            value = sys.stdin.readline().rstrip('\r\n')
        else:
            value = getpass.getpass('New password (hidden): ')
            if value != getpass.getpass('Confirm new password (hidden): '):
                raise ValueError('PASSWORD_CONFIRMATION_MISMATCH')
        encoded = password_hash(value)
        value = None
    statement = 'SELECT governance.operator_command(' + ','.join(sql_literal(value) for value in [target,args.command,encoded,args.reason,operation]) + ');'
    if args.dry_run:
        outcome=query('BEGIN;'+statement+'ROLLBACK;')
        return {'status':'PREVIEW_ROLLED_BACK','operationId':operation,'targetId':target,'command':args.command,'proposedOutcome':outcome}
    return query(statement)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command',choices=['inspect','bootstrap-admin','recover-admin','reset-password'])
    parser.add_argument('--account',required=True,help='Existing account UUID')
    parser.add_argument('--confirm-account',help='Repeat the exact UUID to authorize a change')
    parser.add_argument('--reason')
    parser.add_argument('--operation-id',help='Reuse the previous non-secret operation ID to inspect its result')
    parser.add_argument('--password-stdin',action='store_true',help='Read a replacement password from stdin, never a command argument')
    parser.add_argument('--dry-run',action='store_true',help='Run validation in a rolled-back transaction and keep the current account state')
    parser.add_argument('--database-container',default='duli-control-nonprod-database-1')
    try:
        print(json.dumps(run(parser.parse_args())),flush=True)
    except (ValueError,UnicodeError,subprocess.SubprocessError,json.JSONDecodeError):
        print(json.dumps({'status':'REJECTED','code':'GOVERNANCE_OPERATOR_REJECTED'}),file=sys.stderr)
        sys.exit(1)

if __name__ == '__main__':
    main()
