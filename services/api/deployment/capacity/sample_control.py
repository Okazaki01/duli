#!/usr/bin/env python3
"""Bounded, metadata-only sampling for the existing control-plane services."""
import argparse
import datetime as dt
import json
from pathlib import Path
import shutil
import subprocess
import time
import uuid


def command(arguments, input_text=None):
    result = subprocess.run(arguments, input=input_text, capture_output=True, text=True, timeout=15)
    if result.returncode:
        raise RuntimeError('SAMPLE_COMMAND_FAILED')
    return result.stdout.strip()


def key_values(path):
    return {parts[0]: int(parts[1]) for line in path.read_text().splitlines()
            if len(parts := line.split()) == 2}


def sample_database():
    query = """SELECT json_build_object(
      'connections',(SELECT count(*) FROM pg_stat_activity),
      'activeConnections',(SELECT count(*) FROM pg_stat_activity WHERE state='active'),
      'databaseBytes',pg_database_size(current_database()),
      'walBytes',(SELECT coalesce(sum(size),0) FROM pg_ls_waldir()),
      'deadlocks',(SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()),
      'tempBytes',(SELECT temp_bytes FROM pg_stat_database WHERE datname=current_database()),
      'backends',(SELECT numbackends FROM pg_stat_database WHERE datname=current_database()));"""
    return json.loads(command(['docker', 'exec', '-i', 'duli-control-nonprod-database-1',
        'psql', '-U', 'postgres', '-d', 'cpa_platform', '-At', '-v', 'ON_ERROR_STOP=1'], query))


def check_sampler(directory, run_id):
    result = subprocess.run(['systemctl', 'is-active', '--quiet', 'duli-s85-sampler-' + str(run_id)],
        capture_output=True, timeout=10)
    if result.returncode or (directory / 'stop-request.json').exists():
        raise RuntimeError('SAMPLER_NOT_HEALTHY')
    sample = directory / 'samples.jsonl'
    age = time.time() - sample.stat().st_mtime
    if not sample.is_file() or not sample.stat().st_size or not -5 <= age <= 20:
        raise RuntimeError('SAMPLER_HEARTBEAT_STALE')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('run_id', type=uuid.UUID)
    parser.add_argument('--duration', type=int, default=1800)
    parser.add_argument('--pulse', action='store_true')
    args = parser.parse_args()
    if not 30 <= args.duration <= 3600:
        raise ValueError('SAMPLE_DURATION_INVALID')
    directory = Path('/srv/duli/control/nonprod/evidence/s85-20261115') / str(args.run_id)
    if args.pulse:
        check_sampler(directory, args.run_id)
        print('DULI_PULSE')
        return
    directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    groups = {}
    initial_events = {}
    for service in ['api', 'edge', 'database']:
        container = json.loads(command(['docker', 'inspect', 'duli-control-nonprod-' + service + '-1']))[0]
        group = next(line.split(':', 2)[2] for line in Path('/proc/' + str(container['State']['Pid']) + '/cgroup').read_text().splitlines() if line.startswith('0::'))
        groups[service] = Path('/sys/fs/cgroup') / group.lstrip('/')
        initial_events[service] = key_values(groups[service] / 'memory.events')
    deadline = time.monotonic() + args.duration
    started = time.monotonic()
    with (directory / 'samples.jsonl').open('x', buffering=1) as output:
        while time.monotonic() < deadline and not (directory / 'stop').exists():
            memory = {line.split(':')[0]: int(line.split()[1]) for line in Path('/proc/meminfo').read_text().splitlines()}
            disk = shutil.disk_usage('/')
            row = {'atUtc': dt.datetime.now(dt.timezone.utc).isoformat(),
                'elapsedSeconds': round(time.monotonic() - started, 3),
                'memoryAvailableBytes': memory['MemAvailable'] * 1024,
                'swapUsedBytes': (memory['SwapTotal'] - memory['SwapFree']) * 1024,
                'diskFreeBytes': disk.free, 'diskUsedBytes': disk.used,
                'cpuTicks': [int(value) for value in Path('/proc/stat').read_text().splitlines()[0].split()[1:]],
                'load': Path('/proc/loadavg').read_text().split()[:3],
                'vmstat': {k: v for k, v in key_values(Path('/proc/vmstat')).items() if k in ['pswpin', 'pswpout', 'oom_kill']},
                'containers': {}}
            for service, group in groups.items():
                row['containers'][service] = {'memoryBytes': int((group / 'memory.current').read_text()),
                    'memoryEvents': key_values(group / 'memory.events'), 'cpuStat': key_values(group / 'cpu.stat'),
                    'pids': int((group / 'pids.current').read_text()), 'io': (group / 'io.stat').read_text()}
            try:
                row['postgres'] = sample_database()
            except Exception:
                row['postgresError'] = 'SAMPLE_DATABASE_UNAVAILABLE'
            output.write(json.dumps(row) + '\n')
            danger = row['memoryAvailableBytes'] < 384 * 1024 * 1024 or disk.free < 10 * 1024 ** 3
            for service, current in row['containers'].items():
                danger = danger or current['memoryEvents'].get('oom_kill', 0) > initial_events[service].get('oom_kill', 0)
            if danger:
                (directory / 'stop-request.json').write_text(json.dumps({'reason': 'RESOURCE_GUARD', 'atUtc': row['atUtc']}))
                break
            time.sleep(5)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        import sys
        try:
            directory = Path('/srv/duli/control/nonprod/evidence/s85-20261115') / str(uuid.UUID(sys.argv[1]))
            (directory / 'stop-request.json').write_text(json.dumps({'reason': 'SAMPLER_UNAVAILABLE',
                'atUtc': dt.datetime.now(dt.timezone.utc).isoformat()}))
        except Exception:
            pass
        sys.exit(1)
