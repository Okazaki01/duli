#!/usr/bin/env python3
"""Validate the operator's receiver credentials received through SSH stdin."""
import json
import os
from pathlib import Path
import sys
import time

from alert_exporter import (ExportError, SETTINGS, encode_remote_write, read_root_json,
    send_packet, snapshot, validate_settings)
from certificate_manager import atomic_json, check_directory, locked_file

PENDING = SETTINGS.parent / 'receiver.pending.json'


def receive(raw=None, retry=False):
    if os.geteuid() != 0 or (not retry and (not isinstance(raw, bytes) or len(raw) > 16384)):
        raise ExportError('ALERT_RECEIVER_INPUT_INVALID')
    check_directory(SETTINGS.parent)
    with locked_file(SETTINGS.parent / 'receiver.lock'):
        value = read_root_json(PENDING) if retry else json.loads(raw)
        value = validate_settings(value)
        if SETTINGS.exists() and read_root_json(SETTINGS) != value:
            raise ExportError('ALERT_RECEIVER_ALREADY_CONFIGURED')
        atomic_json(PENDING, value)
        now = time.time()
        packet = encode_remote_write(snapshot(now=now), int(now * 1000))
        accepted = send_packet(value, packet)
        os.replace(PENDING, SETTINGS)
        directory = os.open(SETTINGS.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        return {'status': 'READY', 'httpStatus': accepted, 'credentialContentPrinted': False}


if __name__ == '__main__':
    os.umask(0o077)
    try:
        if sys.argv[1:] == ['--retry']:
            result = receive(retry=True)
        elif not sys.argv[1:]:
            result = receive(sys.stdin.buffer.read(16385))
        else:
            raise ExportError('ALERT_RECEIVER_ARGUMENT_INVALID')
        print('DULI_RESULT=' + json.dumps(result), flush=True)
    except Exception as error:
        code = str(error) if isinstance(error, ExportError) else 'ALERT_RECEIVER_UNAVAILABLE'
        print('DULI_RESULT=' + json.dumps({'status': 'FAIL', 'code': code,
            'privatePendingRetained': PENDING.exists()}), flush=True)
        sys.exit(1)
