#!/usr/bin/env python3
"""Publish a bounded health snapshot to the selected Prometheus receiver."""
import argparse
import datetime as dt
import hashlib
import ipaddress
import json
import math
import os
from pathlib import Path
import ssl
import stat
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, '/opt/duli-cert')
from certificate_manager import atomic_json, locked_file

SOURCE = Path('/var/lib/duli-maintenance/status.json')
SETTINGS = Path('/etc/duli-alert/receiver.json')
STATE = Path('/var/lib/duli-alert')
INSTANCE = 'DULI-SH-CORE-01'
SERVICES = ('api', 'database', 'edge')
MAX_AGE_SECONDS = 15 * 60


class ExportError(Exception):
    pass


def read_root_json(path, maximum=65536):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(descriptor)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
                or info.st_mode & 0o077 or not 0 < info.st_size <= maximum):
            raise ExportError('ALERT_FILE_UNSAFE')
        with os.fdopen(descriptor, 'rb', closefd=False) as stream:
            raw = stream.read(maximum + 1)
        if len(raw) > maximum:
            raise ExportError('ALERT_FILE_TOO_LARGE')
        return json.loads(raw)
    finally:
        os.close(descriptor)


def timestamp_seconds(value):
    if not isinstance(value, str) or not value.endswith('Z'):
        raise ValueError('UTC timestamp required')
    return dt.datetime.fromisoformat(value[:-1] + '+00:00').timestamp()


def project_health(document, now):
    valid = isinstance(document, dict)
    source = document if valid else {}
    try:
        checked = timestamp_seconds(source.get('atUtc'))
    except (ValueError, TypeError, OverflowError):
        checked = 0
        valid = False
    status = source.get('status')
    valid = valid and status in ('OK', 'WARNING', 'CRITICAL')
    services = source.get('services')
    if not isinstance(services, dict):
        services = {}
        valid = False
    stale = checked == 0 or now - checked > MAX_AGE_SECONDS or checked - now > 300
    service_faults = {service: int(services.get(service) != 'healthy') for service in SERVICES}
    certificate = source.get('certificate')
    tls = source.get('tlsAndApi')
    if not isinstance(certificate, dict):
        certificate = {}
    if not isinstance(tls, dict):
        tls = {}
    remaining = tls.get('daysRemaining')
    certificate_fault = int(certificate.get('status') != 'OK' or tls.get('verified') is not True
        or not isinstance(remaining, int) or isinstance(remaining, bool) or remaining <= 30)
    backup = source.get('backup')
    if not isinstance(backup, dict):
        backup = {}
    try:
        backup_age = now - timestamp_seconds(backup.get('verifiedAtUtc'))
    except (ValueError, TypeError, OverflowError):
        backup_age = float('inf')
    backup_fault = int(backup.get('state') != 'verified' or not -300 <= backup_age <= 48 * 3600
        or backup.get('lastBackupFailed') is True or backup.get('failureMetadataInvalid') is True
        or source.get('backupUnitResult') != 'success')
    severity = {'OK': 0, 'WARNING': 1, 'CRITICAL': 2}.get(status, 2)
    if stale or not valid or any(service_faults.values()):
        severity = 2
    elif certificate_fault or backup_fault:
        severity = max(severity, 1)
    metrics = [
        ('duli_control_heartbeat_timestamp_seconds', {}, now),
        ('duli_control_check_timestamp_seconds', {}, checked),
        ('duli_control_check_stale', {}, int(stale)),
        ('duli_control_source_valid', {}, int(valid)),
        ('duli_control_certificate_fault', {}, certificate_fault),
        ('duli_control_backup_fault', {}, backup_fault),
        ('duli_control_severity', {}, severity),
    ]
    metrics.extend(('duli_control_service_fault', {'service': service}, fault)
        for service, fault in service_faults.items())
    return metrics


def varint(number):
    if not isinstance(number, int) or not 0 <= number < 2 ** 63:
        raise ExportError('ALERT_INTEGER_INVALID')
    result = bytearray()
    while number >= 128:
        result.append((number & 127) | 128)
        number >>= 7
    result.append(number)
    return bytes(result)


def protobuf_bytes(field, content):
    return varint((field << 3) | 2) + varint(len(content)) + content


def encode_remote_write(metrics, milliseconds):
    request = bytearray()
    for name, dimensions, value in metrics:
        if not math.isfinite(value):
            raise ExportError('ALERT_METRIC_INVALID')
        labels = {'__name__': name, 'instance': INSTANCE, **dimensions}
        series = bytearray()
        for key, label_value in sorted(labels.items()):
            label = protobuf_bytes(1, key.encode('utf-8')) + protobuf_bytes(2, label_value.encode('utf-8'))
            series.extend(protobuf_bytes(1, label))
        sample = b'\x09' + struct.pack('<d', value) + b'\x10' + varint(milliseconds)
        series.extend(protobuf_bytes(2, sample))
        request.extend(protobuf_bytes(1, series))
    if not 0 < len(request) <= 16384:
        raise ExportError('ALERT_PAYLOAD_INVALID')
    # Snappy raw block using its standard literal element for this small packet.
    size = len(request) - 1
    if size < 60:
        literal_header = bytes([size << 2])
    else:
        width = (size.bit_length() + 7) // 8
        literal_header = bytes([(59 + width) << 2]) + size.to_bytes(width, 'little')
    return varint(len(request)) + literal_header + request


def validate_settings(value):
    if not isinstance(value, dict) or set(value) - {'endpoint', 'bearerToken', 'allowPrivateHttp'}:
        raise ExportError('ALERT_RECEIVER_INVALID')
    endpoint, token = value.get('endpoint'), value.get('bearerToken')
    if not isinstance(endpoint, str) or len(endpoint) > 2048:
        raise ExportError('ALERT_RECEIVER_INVALID')
    if not isinstance(token, str) or not 16 <= len(token) <= 8192 or any(c in token for c in '\r\n\0'):
        raise ExportError('ALERT_RECEIVER_INVALID')
    parsed = urllib.parse.urlsplit(endpoint)
    if (not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment
            or not parsed.path.startswith('/') or any(c.isspace() for c in endpoint)):
        raise ExportError('ALERT_RECEIVER_INVALID')
    if parsed.scheme != 'https':
        try:
            address = ipaddress.ip_address(parsed.hostname)
            private = any(address in ipaddress.ip_network(network)
                for network in ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'])
        except ValueError:
            private = False
        if parsed.scheme != 'http' or not private or value.get('allowPrivateHttp') is not True:
            raise ExportError('ALERT_TLS_OR_PRIVATE_NETWORK_REQUIRED')
    return value


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


def send_packet(settings, packet):
    request = urllib.request.Request(settings['endpoint'], data=packet, method='POST', headers={
        'Authorization': 'Bearer ' + settings['bearerToken'],
        'Content-Type': 'application/x-protobuf', 'Content-Encoding': 'snappy',
        'X-Prometheus-Remote-Write-Version': '0.1.0', 'User-Agent': 'DuliHealthSender/1.0',
    })
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect(),
        urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    try:
        with opener.open(request, timeout=15) as response:
            code = response.status
            if not 200 <= code < 300:
                raise ExportError('ALERT_HTTP_' + str(code))
            return code
    except urllib.error.HTTPError as error:
        # Receiver bodies can contain reflected credentials or private endpoint data.
        raise ExportError('ALERT_HTTP_' + str(error.code)) from None
    except (OSError, urllib.error.URLError, ValueError):
        raise ExportError('ALERT_NETWORK_UNAVAILABLE') from None


def snapshot(source=SOURCE, now=None):
    now = time.time() if now is None else now
    try:
        document = read_root_json(source)
    except (OSError, ValueError, ExportError):
        document = None
    return project_health(document, now)


def export_once(source=SOURCE, settings_path=SETTINGS, state_root=STATE, now=None,
                sender=send_packet, sleeper=time.sleep):
    now = time.time() if now is None else now
    milliseconds = int(now * 1000)
    with locked_file(state_root / 'send.lock', timeout=0):
        settings = validate_settings(read_root_json(settings_path, maximum=16384))
        previous_path = state_root / 'last-send.json'
        previous = read_root_json(previous_path) if previous_path.exists() else {}
        if milliseconds <= previous.get('milliseconds', 0):
            raise ExportError('ALERT_CLOCK_NOT_ADVANCING')
        metrics = snapshot(source, now)
        packet = encode_remote_write(metrics, milliseconds)
        result = {'status': 'SENDING', 'atUtc': dt.datetime.fromtimestamp(now, dt.timezone.utc).isoformat(),
            'milliseconds': milliseconds, 'metricCount': len(metrics),
            'payloadSha256': hashlib.sha256(packet).hexdigest(), 'attempts': 0}
        atomic_json(previous_path, result)
        for attempt in range(3):
            result['attempts'] = attempt + 1
            try:
                result['httpStatus'] = sender(settings, packet)
                result['status'] = 'ACCEPTED'
                result.pop('code', None)
                break
            except ExportError as error:
                code = str(error)
                result.update(status='FAILED', code=code)
                retry = code == 'ALERT_NETWORK_UNAVAILABLE' or code == 'ALERT_HTTP_429' or code.startswith('ALERT_HTTP_5')
                if not retry or attempt == 2:
                    break
                sleeper(2 ** attempt)
        result['finishedAtUtc'] = dt.datetime.now(dt.timezone.utc).isoformat()
        atomic_json(previous_path, result)
        return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['snapshot', 'send'])
    args = parser.parse_args()
    try:
        if os.geteuid() != 0:
            raise ExportError('ALERT_ROOT_REQUIRED')
        os.umask(0o077)
        if args.action == 'snapshot':
            result = {'status': 'READY', 'metrics': snapshot()}
        else:
            info = STATE.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077 or STATE.resolve() != STATE:
                raise ExportError('ALERT_STATE_DIRECTORY_UNSAFE')
            result = export_once()
        print(json.dumps(result, sort_keys=True))
        return 0 if result['status'] in {'READY', 'ACCEPTED'} else 1
    except Exception as error:
        code = str(error) if isinstance(error, ExportError) else 'ALERT_EXPORT_UNAVAILABLE'
        print(json.dumps({'status': 'FAILED', 'code': code}))
        return 1


if __name__ == '__main__':
    sys.exit(main())
