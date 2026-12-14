#!/usr/bin/env python3
"""Restricted MCP stdio-to-Unix-socket transport. No commands or arbitrary URLs."""
import argparse
import http.client
import json
import socket
import sys

MAX_INPUT = 65536
MAX_OUTPUT = 524288


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, socket_path):
        super().__init__('localhost', timeout=20)
        self.socket_path = socket_path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.socket_path)


def write(value):
    sys.stdout.buffer.write(json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n')
    sys.stdout.buffer.flush()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--socket', required=True)
    options = parser.parse_args()
    while True:
        line = sys.stdin.buffer.readline(MAX_INPUT + 2)
        if not line:
            break
        if len(line) > MAX_INPUT or not line.endswith(b'\n'):
            write({'jsonrpc': '2.0', 'id': None, 'error': {'code': -32600, 'message': 'Message too large'}})
            break
        request_id = None
        has_id = False
        try:
            message = json.loads(line)
            if isinstance(message, dict):
                has_id = 'id' in message
                request_id = message.get('id')
            connection = UnixConnection(options.socket)
            try:
                connection.request('POST', '/mcp', body=line, headers={'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream'})
                response = connection.getresponse()
                body = response.read(MAX_OUTPUT + 1)
                if len(body) > MAX_OUTPUT or response.status not in (200, 202):
                    raise OSError('MCP service unavailable')
                if response.status == 200:
                    payload = json.loads(body)
                    write(payload)
            finally:
                connection.close()
        except (ValueError, OSError, http.client.HTTPException):
            if has_id:
                write({'jsonrpc': '2.0', 'id': request_id, 'error': {'code': -32000, 'message': 'MCP service unavailable'}})


if __name__ == '__main__':
    main()
