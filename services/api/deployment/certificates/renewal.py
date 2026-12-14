#!/usr/bin/env python3
"""Bounded renewal controller for the fixed DULI API certificate."""
import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import ssl
import stat
import subprocess
import sys
import uuid

from certificate_manager import (ACME_ROOT, DOMAIN, STATE_ROOT, TLS_ROOT, CertificateError,
                                 CertificatePublisher, atomic_json, locked_file, ordinary_file, utc_now)

CREDENTIAL = Path('/etc/duli-cert/dnspod.json')
WORK = Path('/srv/duli/control/nonprod/acme/work')
LOGS = Path('/srv/duli/control/nonprod/acme/logs')
PENDING_DNS = {'CREATED', 'ACTIVE', 'CREATE_DISPATCHED', 'CREATE_UNKNOWN', 'PROPAGATION_FAILED',
               'CLEANUP_DISPATCHED', 'CLEANUP_UNKNOWN', 'CONFLICT'}


def certificate_public(path):
    import subprocess
    metadata = subprocess.run(['openssl', 'x509', '-in', str(path), '-noout', '-enddate'], capture_output=True, text=True, timeout=10)
    if metadata.returncode:
        raise CertificateError('CERTIFICATE_PUBLIC_METADATA_UNAVAILABLE')
    expiry = metadata.stdout.strip().split('=', 1)[1]
    expires = dt.datetime.fromtimestamp(ssl.cert_time_to_seconds(expiry), dt.timezone.utc)
    binary = subprocess.run(['openssl', 'x509', '-in', str(path), '-outform', 'DER'], capture_output=True, timeout=10, check=True).stdout
    return {'expiresAtUtc': expires.isoformat().replace('+00:00', 'Z'),
            'daysRemaining': int((expires - dt.datetime.now(dt.timezone.utc)).total_seconds() // 86400),
            'sha256': hashlib.sha256(binary).hexdigest()}


def safe_json(path, maximum=262144):
    ordinary_file(path, maximum)
    return json.loads(path.read_text(encoding='utf-8'))


def pending_dns(state_root=STATE_ROOT):
    result = []
    directory = Path(state_root) / 'dns'
    if not directory.exists():
        return result
    for path in sorted(directory.glob('operation-*.json')):
        value = safe_json(path)
        if value.get('status') in PENDING_DNS:
            result.append({'operationId': value.get('operationId'), 'status': value.get('status')})
    return result


def status():
    value = {'domain': DOMAIN, 'checkedAtUtc': utc_now(), 'status': 'UNKNOWN', 'issues': []}
    current = TLS_ROOT / 'current' / 'fullchain.pem'
    if not current.exists():
        current = TLS_ROOT / 'fullchain.pem'
    try:
        value.update(certificate_public(current))
        value['status'] = 'OK'
        if value['daysRemaining'] <= 7:
            value['status'] = 'CRITICAL'
            value['issues'].append('CERTIFICATE_EXPIRING_CRITICAL')
        elif value['daysRemaining'] <= 30:
            value['status'] = 'WARNING'
            value['issues'].append('CERTIFICATE_EXPIRING')
    except Exception:
        value.update(status='CRITICAL', issues=['CERTIFICATE_METADATA_UNAVAILABLE'])
    try:
        info = CREDENTIAL.lstat()
        configured = stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1 and not info.st_mode & 0o077
    except OSError:
        configured = False
    value['dnsCredentialConfigured'] = configured
    if not configured:
        value['issues'].append('DNS_CREDENTIAL_SETUP_REQUIRED')
        if value['status'] == 'OK':
            value['status'] = 'WARNING'
    for name in ['renewal.json', 'publication.json', 'credential-status.json', 'last-renewed.json']:
        path = STATE_ROOT / name
        if path.exists():
            value[name.split('.')[0]] = safe_json(path)
    attempt = value.get('renewal', {})
    try:
        lineage = certificate_public(ACME_ROOT / 'live' / DOMAIN / 'fullchain.pem')
        value['deploymentAligned'] = value.get('sha256') == lineage['sha256']
        if not value['deploymentAligned'] and attempt.get('state') not in {'CHECKING', 'ISSUING'}:
            value['issues'].append('CERTIFICATE_DEPLOYMENT_OUT_OF_SYNC')
            value['status'] = 'WARNING' if value['status'] == 'OK' else value['status']
    except Exception:
        value['deploymentAligned'] = False
    if attempt.get('state') in {'CHECKING', 'ISSUING'}:
        try:
            updated = dt.datetime.fromisoformat(attempt['updatedAtUtc'].replace('Z', '+00:00'))
            if (dt.datetime.now(dt.timezone.utc) - updated).total_seconds() > 1200:
                value['issues'].append('CERTIFICATE_RENEWAL_INTERRUPTED')
                value['status'] = 'WARNING' if value['status'] == 'OK' else value['status']
        except (ValueError, KeyError, TypeError):
            value['issues'].append('CERTIFICATE_RENEWAL_TIME_UNKNOWN')
    if attempt.get('state') in {'FAILED', 'PARTIAL', 'RECOVERY_REQUIRED'}:
        value['issues'].append('CERTIFICATE_RENEWAL_FAILED')
        if value['status'] == 'OK':
            value['status'] = 'WARNING'
    try:
        value['pendingDns'] = pending_dns()
        if value['pendingDns'] and attempt.get('state') not in {'CHECKING', 'ISSUING'}:
            value['issues'].append('DNS_CLEANUP_ATTENTION_REQUIRED')
            if value['status'] == 'OK':
                value['status'] = 'WARNING'
    except Exception:
        value['issues'].append('DNS_OPERATION_STATE_UNAVAILABLE')
        value['status'] = 'WARNING' if value['status'] == 'OK' else value['status']
    timer = subprocess.run(['systemctl', 'is-active', 'duli-cert-renew.timer'], capture_output=True, text=True, timeout=8)
    value['timerActive'] = timer.returncode == 0
    if value.get('publication', {}).get('state') == 'RECOVERY_REQUIRED':
        value['issues'].append('CERTIFICATE_PUBLICATION_RECOVERY_REQUIRED')
        value['status'] = 'CRITICAL'
    if not value['timerActive']:
        value['issues'].append('CERTIFICATE_RENEWAL_TIMER_INACTIVE')
        value['status'] = 'WARNING' if value['status'] == 'OK' else value['status']
    return value


def record_attempt(record):
    record['updatedAtUtc'] = utc_now()
    atomic_json(STATE_ROOT / 'renewal.json', record)
    history = STATE_ROOT / 'renewals'
    history.mkdir(mode=0o700, exist_ok=True)
    atomic_json(history / (record['operationId'] + '.json'), record)
    if record.get('state') == 'VERIFIED' and record.get('mode') != 'dry-run' and record.get('result') == 'PASS':
        atomic_json(STATE_ROOT / 'last-renewed.json', record)


def align_lineage(publisher, lineage, expected):
    """A valid issued certificate must reach the service before NOT_DUE is safe."""
    with publisher.locks():
        publisher.reconcile()
        version = publisher.current()
        active = publisher.metadata(version) if version else None
    repaired = not active or active['sha256'] != expected['sha256']
    if repaired:
        publisher.publish((lineage / 'fullchain.pem').resolve(), (lineage / 'privkey.pem').resolve())
    try:
        served = publisher.probe(expected['sha256'])
    except CertificateError:
        with publisher.locks():
            publisher.reload()
        served = publisher.probe(expected['sha256'])
        repaired = True
    return served, repaired


def renew(mode):
    STATE_ROOT.mkdir(mode=0o700, exist_ok=True)
    with locked_file(STATE_ROOT / 'renew.lock', timeout=2):
        publisher = CertificatePublisher()
        with publisher.locks():
            publisher.reconcile()
        report = {'operationId': str(uuid.uuid4()), 'mode': mode, 'startedAtUtc': utc_now(), 'state': 'CHECKING'}
        record_attempt(report)
        lineage = ACME_ROOT / 'live' / DOMAIN
        try:
            current = certificate_public(lineage / 'fullchain.pem')
            report['before'] = current
            if mode == 'normal' and current['daysRemaining'] > 30:
                served, repaired = align_lineage(publisher, lineage, current)
                report.update(state='CURRENT', result='NOT_DUE', served=served, deploymentRepaired=repaired)
                record_attempt(report)
                return report
            if not CREDENTIAL.exists():
                raise CertificateError('DNS_CREDENTIAL_SETUP_REQUIRED')
            unresolved = pending_dns()
            if unresolved:
                raise CertificateError('DNS_PRIOR_OPERATION_REQUIRES_REVIEW')
            arguments = ['certbot', 'renew', '--cert-name', DOMAIN, '--config-dir', str(ACME_ROOT),
                         '--work-dir', str(WORK), '--logs-dir', str(LOGS), '--non-interactive',
                         '--no-random-sleep-on-renew', '--no-directory-hooks',
                         '--manual-auth-hook', '/opt/duli-cert/dns-auth',
                         '--manual-cleanup-hook', '/opt/duli-cert/dns-cleanup',
                         '--deploy-hook', '/opt/duli-cert/deploy']
            if mode == 'dry-run':
                arguments += ['--dry-run', '--agree-tos', '--register-unsafely-without-email']
            elif mode == 'force':
                arguments += ['--force-renewal']
            report['state'] = 'ISSUING'
            record_attempt(report)
            outcome = subprocess.run(arguments, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=900)
            report['certbotExitCode'] = outcome.returncode
            report['pendingDnsCount'] = len(pending_dns())
            if mode == 'dry-run':
                if outcome.returncode != 0 or report['pendingDnsCount']:
                    raise CertificateError('CERTIFICATE_DRY_RUN_FAILED')
                after = certificate_public(lineage / 'fullchain.pem')
                if after['sha256'] != current['sha256']:
                    raise CertificateError('CERTIFICATE_DRY_RUN_CHANGED_LINEAGE')
                report.update(state='VERIFIED', result='DNS_STAGING_DRY_RUN_PASS', after=after)
            else:
                after = certificate_public(lineage / 'fullchain.pem')
                if outcome.returncode != 0 and after['sha256'] == current['sha256']:
                    raise CertificateError('CERTBOT_RENEWAL_FAILED')
                with publisher.locks():
                    publisher.reconcile()
                    version = publisher.current()
                    active = publisher.metadata(version) if version else None
                if not active or active['sha256'] != after['sha256']:
                    publisher.publish((lineage / 'fullchain.pem').resolve(), (lineage / 'privkey.pem').resolve())
                served = publisher.probe(after['sha256'])
                complete = outcome.returncode == 0 and not report['pendingDnsCount']
                report.update(state='VERIFIED' if complete else 'PARTIAL', result='PASS' if complete else 'CERTIFICATE_PUBLISHED_REVIEW_REQUIRED', after=after, served=served)
            record_attempt(report)
            return report
        except Exception as error:
            report.update(state='FAILED', result=str(error) if isinstance(error, CertificateError) else 'CERTIFICATE_RENEWAL_UNAVAILABLE')
            record_attempt(report)
            return report
        finally:
            atomic_json(STATE_ROOT / 'status.json', status())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['status', 'normal', 'dry-run', 'force'])
    args = parser.parse_args()
    try:
        if os.geteuid() != 0:
            raise CertificateError('CERTIFICATE_ROOT_REQUIRED')
        os.umask(0o077)
        if args.action == 'status':
            value = status()
            atomic_json(STATE_ROOT / 'status.json', value)
        else:
            value = renew(args.action)
        print(json.dumps(value, sort_keys=True))
        return 1 if value.get('state') in {'FAILED', 'PARTIAL', 'RECOVERY_REQUIRED'} else 0
    except Exception as error:
        print(json.dumps({'status': 'FAIL', 'code': str(error) if isinstance(error, CertificateError) else 'CERTIFICATE_MAINTENANCE_UNAVAILABLE'}))
        return 1


if __name__ == '__main__':
    sys.exit(main())
