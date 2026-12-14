#!/usr/bin/env python3
"""Loopback-only synthetic upstream for P1.3.15 fault experiments.

The ledger deliberately applies every successful request, even for a repeated
key. It is a test double, not a production provider or independent witness.

Create a new ledger directory on first start. Reuse requires --resume and the
matching marker/database; neither mode clears existing data. The admin token
is read from a separate, owner-only file, never from a command-line argument.
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import math
import os
from pathlib import Path
import re
import secrets
import socket
import sqlite3
import stat
import sys
import time
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


MAX_BODY = 128 * 1024
MAX_ADMIN_KEYS = 1000
MARKER_NAME = ".p1315-upstream-marker.json"
DATABASE_NAME = "ledger.sqlite3"
MARKER_KIND = "duli-p1315-synthetic-upstream-v1"
KEY_RE = re.compile(r"[0-9a-fA-F]{64}\Z")
TOKEN_RE = re.compile(rb"[A-Za-z0-9_+/=\-]{32,512}\Z")
EFFECT_ROUTE_RE = re.compile(r"/effects/([0-9a-fA-F]{64})\Z")


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def read_admin_token(path_text: str) -> str:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = None
    try:
        fd = os.open(path_text, flags)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_size > 514:
            raise ValueError("INVALID_ADMIN_TOKEN_FILE")
        with os.fdopen(fd, "rb") as stream:
            fd = None
            value = stream.read(515).rstrip(b"\r\n")
        if not TOKEN_RE.fullmatch(value):
            raise ValueError("INVALID_ADMIN_TOKEN_FILE")
        return value.decode("ascii")
    except (OSError, ValueError, UnicodeError):
        raise ValueError("INVALID_ADMIN_TOKEN_FILE") from None
    finally:
        if fd is not None:
            os.close(fd)


def resolve_directory(path_text: str) -> Path:
    raw = Path(os.path.abspath(os.path.expanduser(path_text)))
    if not raw.name:
        raise ValueError("INVALID_LEDGER_DIRECTORY")
    parent = raw.parent.resolve(strict=True)
    if parent != raw.parent or not parent.is_dir():
        raise ValueError("LEDGER_PARENT_MUST_BE_A_REAL_DIRECTORY")
    return parent / raw.name


def write_marker(directory: Path, run_id: str, created_at: str) -> None:
    marker = {"kind": MARKER_KIND, "runId": run_id, "createdAt": created_at}
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(directory / MARKER_NAME), flags, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
        json.dump(marker, stream, sort_keys=True, separators=(",", ":"))
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())


def read_marker(directory: Path) -> dict:
    marker_path = directory / MARKER_NAME
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(marker_path), flags)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > 4096:
            raise ValueError("INVALID_LEDGER_MARKER")
        marker = json.loads(stream.read(4097).decode("utf-8"))
    if not isinstance(marker, dict) or set(marker) != {"kind", "runId", "createdAt"}:
        raise ValueError("INVALID_LEDGER_MARKER")
    if marker["kind"] != MARKER_KIND or not isinstance(marker["createdAt"], str):
        raise ValueError("INVALID_LEDGER_MARKER")
    run_id = marker["runId"]
    if not isinstance(run_id, str):
        raise ValueError("INVALID_LEDGER_MARKER")
    parsed = uuid.UUID(run_id)
    if parsed.version != 4 or str(parsed) != run_id:
        raise ValueError("INVALID_LEDGER_MARKER")
    return marker


def regular_file_without_symlink(path: Path) -> bool:
    try:
        return stat.S_ISREG(path.lstat().st_mode)
    except FileNotFoundError:
        return False


class Ledger:
    def __init__(self, directory: Path, resume: bool):
        self.directory = directory
        self.database = directory / DATABASE_NAME
        if resume:
            info = directory.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o077:
                raise ValueError("RESUME_DIRECTORY_MUST_BE_PRIVATE")
            marker = read_marker(directory)
            if not regular_file_without_symlink(self.database):
                raise ValueError("RESUME_DATABASE_REQUIRED")
            self.run_id = marker["runId"]
            self.created_at = marker["createdAt"]
            self._verify_existing()
        else:
            directory.mkdir(mode=0o700)
            self.run_id = str(uuid.uuid4())
            self.created_at = utc_now()
            write_marker(directory, self.run_id, self.created_at)
            self._initialize()

    def _connect(self, create: bool = False) -> sqlite3.Connection:
        mode = "rwc" if create else "rw"
        connection = sqlite3.connect(
            self.database.as_uri() + "?mode=" + mode,
            uri=True,
            timeout=15,
            isolation_level=None,
        )
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout=15000")
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("PRAGMA synchronous=FULL")
        return connection

    def _initialize(self) -> None:
        connection = self._connect(create=True)
        try:
            mode = connection.execute("PRAGMA journal_mode=WAL").fetchone()[0]
            if str(mode).lower() != "wal":
                raise RuntimeError("WAL_UNAVAILABLE")
            connection.executescript(
                """
                BEGIN IMMEDIATE;
                CREATE TABLE metadata (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    marker_kind TEXT NOT NULL,
                    run_id TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE settings (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    reply_mode TEXT NOT NULL CHECK (reply_mode IN ('ack', 'drop', 'late')),
                    lookup_enabled INTEGER NOT NULL CHECK (lookup_enabled IN (0, 1)),
                    confirmed_failure INTEGER NOT NULL CHECK (confirmed_failure IN (0, 1)),
                    late_seconds REAL NOT NULL CHECK (late_seconds > 0 AND late_seconds <= 20),
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE effects (
                    effect_key TEXT PRIMARY KEY,
                    receipt TEXT NOT NULL UNIQUE,
                    state TEXT NOT NULL CHECK (state IN ('CONFIRMED_SUCCESS', 'CONFIRMED_FAILURE')),
                    request_count INTEGER NOT NULL CHECK (request_count >= 0),
                    effect_count INTEGER NOT NULL CHECK (effect_count >= 0),
                    failure_count INTEGER NOT NULL CHECK (failure_count >= 0),
                    first_at TEXT NOT NULL,
                    last_at TEXT NOT NULL
                );
                CREATE TABLE requests (
                    id INTEGER PRIMARY KEY,
                    effect_key TEXT NOT NULL REFERENCES effects(effect_key),
                    input_sha256 TEXT NOT NULL CHECK (length(input_sha256) = 64),
                    state TEXT NOT NULL CHECK (state IN ('CONFIRMED_SUCCESS', 'CONFIRMED_FAILURE')),
                    effect_applied INTEGER NOT NULL CHECK (effect_applied IN (0, 1)),
                    recorded_at TEXT NOT NULL
                );
                """
            )
            connection.execute(
                "INSERT INTO metadata VALUES (1, ?, ?, ?)",
                (MARKER_KIND, self.run_id, self.created_at),
            )
            connection.execute(
                "INSERT INTO settings VALUES (1, 'ack', 1, 0, 6.0, ?)",
                (self.created_at,),
            )
            connection.commit()
        finally:
            if connection.in_transaction:
                connection.rollback()
            connection.close()

    def _verify_existing(self) -> None:
        connection = self._connect()
        try:
            mode = connection.execute("PRAGMA journal_mode").fetchone()[0]
            row = connection.execute("SELECT marker_kind, run_id, created_at FROM metadata WHERE id=1").fetchone()
            if str(mode).lower() != "wal" or row is None:
                raise ValueError("INVALID_LEDGER_DATABASE")
            if tuple(row) != (MARKER_KIND, self.run_id, self.created_at):
                raise ValueError("LEDGER_MARKER_DATABASE_MISMATCH")
            if connection.execute("SELECT id FROM settings WHERE id=1").fetchone() is None:
                raise ValueError("INVALID_LEDGER_DATABASE")
        finally:
            connection.close()

    @staticmethod
    def _settings(row: sqlite3.Row) -> dict:
        return {
            "replyMode": row["reply_mode"],
            "lookupEnabled": bool(row["lookup_enabled"]),
            "confirmedFailure": bool(row["confirmed_failure"]),
            "lateSeconds": row["late_seconds"],
            "updatedAt": row["updated_at"],
        }

    def configure(self, changes: dict) -> dict:
        allowed = {"replyMode", "lookupEnabled", "confirmedFailure", "lateSeconds"}
        if not isinstance(changes, dict) or not changes or set(changes) - allowed:
            raise ValueError("INVALID_CONFIGURATION")
        if "replyMode" in changes and changes["replyMode"] not in ("ack", "drop", "late"):
            raise ValueError("INVALID_CONFIGURATION")
        for field in ("lookupEnabled", "confirmedFailure"):
            if field in changes and type(changes[field]) is not bool:
                raise ValueError("INVALID_CONFIGURATION")
        if "lateSeconds" in changes:
            delay = changes["lateSeconds"]
            if type(delay) not in (int, float) or not math.isfinite(delay) or not 0 < delay <= 20:
                raise ValueError("INVALID_CONFIGURATION")

        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT * FROM settings WHERE id=1").fetchone()
            current = self._settings(row)
            current.update(changes)
            current["updatedAt"] = utc_now()
            connection.execute(
                """UPDATE settings SET reply_mode=?, lookup_enabled=?,
                   confirmed_failure=?, late_seconds=?, updated_at=? WHERE id=1""",
                (
                    current["replyMode"],
                    int(current["lookupEnabled"]),
                    int(current["confirmedFailure"]),
                    current["lateSeconds"],
                    current["updatedAt"],
                ),
            )
            connection.commit()
            return current
        finally:
            if connection.in_transaction:
                connection.rollback()
            connection.close()

    def record(self, key: str, input_digest: str) -> tuple:
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            settings = self._settings(connection.execute("SELECT * FROM settings WHERE id=1").fetchone())
            existing = connection.execute(
                "SELECT receipt FROM effects WHERE effect_key=?", (key,)
            ).fetchone()
            state = "CONFIRMED_FAILURE" if settings["confirmedFailure"] else "CONFIRMED_SUCCESS"
            applied = 0 if settings["confirmedFailure"] else 1
            recorded_at = utc_now()
            if existing is None:
                receipt = "p1315-" + secrets.token_hex(16)
                connection.execute(
                    "INSERT INTO effects VALUES (?, ?, ?, 0, 0, 0, ?, ?)",
                    (key, receipt, state, recorded_at, recorded_at),
                )
            else:
                receipt = existing["receipt"]
            connection.execute(
                """INSERT INTO requests(effect_key, input_sha256, state, effect_applied, recorded_at)
                   VALUES (?, ?, ?, ?, ?)""",
                (key, input_digest, state, applied, recorded_at),
            )
            connection.execute(
                """UPDATE effects SET state=?, request_count=request_count+1,
                   effect_count=effect_count+?, failure_count=failure_count+?,
                   last_at=? WHERE effect_key=?""",
                (state, applied, 1 - applied, recorded_at, key),
            )
            count = connection.execute(
                "SELECT request_count FROM effects WHERE effect_key=?", (key,)
            ).fetchone()["request_count"]
            connection.commit()
            return {"key": key, "state": state, "receipt": receipt}, settings, count
        finally:
            if connection.in_transaction:
                connection.rollback()
            connection.close()

    def lookup(self, key: str) -> tuple:
        connection = self._connect()
        try:
            connection.execute("BEGIN")
            enabled = connection.execute("SELECT lookup_enabled FROM settings WHERE id=1").fetchone()[0]
            row = connection.execute(
                "SELECT state, receipt FROM effects WHERE effect_key=?", (key,)
            ).fetchone()
            connection.commit()
            if not enabled:
                return 503, {"error": "LOOKUP_DISABLED"}
            if row is None:
                return 404, {"error": "NOT_FOUND"}
            return 200, {"key": key, "state": row["state"], "receipt": row["receipt"]}
        finally:
            if connection.in_transaction:
                connection.rollback()
            connection.close()

    def state(self) -> dict:
        connection = self._connect()
        try:
            connection.execute("BEGIN")
            settings = self._settings(connection.execute("SELECT * FROM settings WHERE id=1").fetchone())
            totals = connection.execute(
                """SELECT COUNT(*) AS keys, COALESCE(SUM(request_count), 0) AS requests,
                   COALESCE(SUM(effect_count), 0) AS effects,
                   COALESCE(SUM(failure_count), 0) AS failures FROM effects"""
            ).fetchone()
            rows = connection.execute(
                """SELECT effect_key, request_count, effect_count, failure_count, first_at, last_at
                   FROM effects ORDER BY effect_key LIMIT ?""",
                (MAX_ADMIN_KEYS,),
            ).fetchall()
            connection.commit()
            return {
                "kind": MARKER_KIND,
                "createdAt": self.created_at,
                "config": settings,
                "totals": {
                    "keys": totals["keys"],
                    "requests": totals["requests"],
                    "effects": totals["effects"],
                    "confirmedFailures": totals["failures"],
                },
                "keysTruncated": totals["keys"] > len(rows),
                "keys": [
                    {
                        "keySha256": hashlib.sha256(row["effect_key"].encode("ascii")).hexdigest(),
                        "requestCount": row["request_count"],
                        "effectCount": row["effect_count"],
                        "failureCount": row["failure_count"],
                        "firstAt": row["first_at"],
                        "lastAt": row["last_at"],
                    }
                    for row in rows
                ],
            }
        finally:
            if connection.in_transaction:
                connection.rollback()
            connection.close()


def unique_pairs(pairs: list) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("DUPLICATE_JSON_KEY")
        result[key] = value
    return result


class UpstreamServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port: int, ledger: Ledger, admin_token: str):
        self.ledger = ledger
        self.admin_token = admin_token
        super().__init__(("127.0.0.1", port), UpstreamHandler)

    def handle_error(self, request, client_address) -> None:
        # Do not print request bodies, headers, paths, token values or tracebacks.
        print("OTHER 500 0", flush=True)


class UpstreamHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    sys_version = ""

    def setup(self) -> None:
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, format, *args) -> None:
        return

    def _log(self, status, count: int = 0) -> None:
        method = self.command if self.command in ("GET", "POST") else "OTHER"
        print("{} {} {}".format(method, status, count), flush=True)

    def _json(self, status: int, value: dict, count: int = 0) -> None:
        body = json.dumps(value, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
        self.close_connection = True
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            self._log("DISCONNECTED", count)
            return
        self._log(status, count)

    def _authorized(self) -> bool:
        values = self.headers.get_all("Authorization") or []
        if len(values) != 1:
            return False
        try:
            values[0].encode("ascii")
        except UnicodeEncodeError:
            return False
        return hmac.compare_digest(values[0], "Bearer " + self.server.admin_token)

    def _body(self):
        lengths = self.headers.get_all("Content-Length") or []
        if self.headers.get("Transfer-Encoding") or len(lengths) != 1 or not re.fullmatch(r"[0-9]+", lengths[0]):
            self._json(400, {"error": "INVALID_BODY_LENGTH"})
            return None
        digits = lengths[0].lstrip("0") or "0"
        if len(digits) > 6:
            self._json(413, {"error": "BODY_TOO_LARGE"})
            return None
        length = int(digits)
        if length > MAX_BODY:
            self._json(413, {"error": "BODY_TOO_LARGE"})
            return None
        try:
            data = self.rfile.read(length)
            if len(data) != length:
                raise ValueError("INCOMPLETE_BODY")
            body = json.loads(data.decode("utf-8"), object_pairs_hook=unique_pairs)
            if body is None:
                raise ValueError("INVALID_JSON")
            return body
        except (ValueError, UnicodeError, OSError):
            self._json(400, {"error": "INVALID_JSON"})
            return None

    def do_GET(self) -> None:
        try:
            if self.path == "/health":
                self._json(200, {"status": "ok"})
                return
            if self.path == "/admin/state":
                if not self._authorized():
                    self._json(401, {"error": "UNAUTHORIZED"})
                    return
                state = self.server.ledger.state()
                self._json(200, state, state["totals"]["requests"])
                return
            match = EFFECT_ROUTE_RE.fullmatch(self.path)
            if match:
                status, value = self.server.ledger.lookup(match.group(1))
                self._json(status, value)
                return
            self._json(404, {"error": "NOT_FOUND"})
        except Exception:
            self._json(500, {"error": "INTERNAL_ERROR"})

    def do_POST(self) -> None:
        try:
            if self.path == "/admin/config":
                if not self._authorized():
                    self._json(401, {"error": "UNAUTHORIZED"})
                    return
                body = self._body()
                if body is None:
                    return
                try:
                    config = self.server.ledger.configure(body)
                except (TypeError, ValueError):
                    self._json(400, {"error": "INVALID_CONFIGURATION"})
                    return
                self._json(200, config)
                return
            if self.path != "/effects":
                self._json(404, {"error": "NOT_FOUND"})
                return
            body = self._body()
            if body is None:
                return
            if not isinstance(body, dict) or set(body) != {"key", "input"}:
                self._json(400, {"error": "INVALID_REQUEST"})
                return
            key, payload = body["key"], body["input"]
            if not isinstance(key, str) or not KEY_RE.fullmatch(key) or not isinstance(payload, str):
                self._json(400, {"error": "INVALID_REQUEST"})
                return
            try:
                digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
            except UnicodeError:
                self._json(400, {"error": "INVALID_REQUEST"})
                return
            reply, settings, count = self.server.ledger.record(key, digest)
            if settings["replyMode"] == "drop":
                self.close_connection = True
                try:
                    self.connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                self.connection.close()
                self._log("DROP", count)
                return
            if settings["replyMode"] == "late":
                time.sleep(settings["lateSeconds"])
            self._json(200, reply, count)
        except Exception:
            self._json(500, {"error": "INTERNAL_ERROR"})


def port_number(text: str) -> int:
    if not text.isdigit() or not 1 <= int(text) <= 65535:
        raise argparse.ArgumentTypeError("port must be an explicit integer between 1 and 65535")
    return int(text)


def main() -> int:
    parser = argparse.ArgumentParser(description="P1315 synthetic loopback upstream")
    parser.add_argument("--directory", required=True, help="new private ledger directory")
    parser.add_argument("--port", required=True, type=port_number, help="explicit loopback port")
    parser.add_argument("--admin-token-file", required=True, help="owner-only random token file")
    parser.add_argument("--resume", action="store_true", help="reuse an existing marked ledger")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        token = read_admin_token(args.admin_token_file)
        directory = resolve_directory(args.directory)
        ledger = Ledger(directory, args.resume)
        server = UpstreamServer(args.port, ledger, token)
    except (OSError, ValueError, RuntimeError, sqlite3.Error):
        print("OTHER 500 0", file=sys.stderr, flush=True)
        return 1
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
