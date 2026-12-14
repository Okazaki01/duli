#!/usr/bin/env python3
"""Read-only identity, file-access, network and optional sshd evidence collector.

Run on the intended Linux guest as each service account. For sshd's effective
Match settings, run separately as root and provide the actual G client address.
The output is one JSON object; it contains no key material or config contents.
This collects evidence and does not assert deployment acceptance.
"""

import argparse
import errno
import grp
import ipaddress
import json
import os
import pwd
import re
import stat
import subprocess
import sys

ROLES = ("witness", "target", "anchor", "restore")
ROLE_USERS = {
    "witness": "irw-witness",
    "target": "irw-target",
    "anchor": "irw-anchor",
    "restore": "irw-restore",
}
CONFIG_ROOT = "/etc/duli-irw"
DATA_ROOT = "/var/lib/duli-irw"
CODE_PATHS = (
    "/opt/duli-irw",
    "/opt/duli-irw/services/recovery-witness/server.mjs",
    "/opt/duli-irw/services/recovery-witness/ledger.mjs",
    "/opt/duli-irw/services/recovery-witness/model.mjs",
    "/opt/duli-irw/services/recovery-witness/schema.sql",
    "/opt/duli-irw/services/recovery-witness/effect-target.mjs",
    "/opt/duli-irw/packages/recovery-witness/protocol.mjs",
    "/opt/duli-node",
    "/opt/duli-node/bin/node",
)
IP_BINARIES = ("/usr/sbin/ip", "/sbin/ip", "/usr/bin/ip", "/bin/ip")
SSHD_BINARIES = ("/usr/sbin/sshd", "/sbin/sshd", "/usr/bin/sshd")
SSHD_FIELDS = (
    "maxsessions", "permitopen", "allowtcpforwarding", "allowstreamlocalforwarding",
    "allowagentforwarding", "permittunnel", "gatewayports", "permitlisten", "disableforwarding",
)
USER_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,30}\$?$", re.IGNORECASE)
HOST_RE = re.compile(r"^[A-Za-z0-9.:-]{1,253}$")
EFFECTIVE_ACCESS_SUPPORTED = os.access in getattr(os, "supports_effective_ids", set())


def user_name(uid):
    try:
        return pwd.getpwuid(uid).pw_name
    except KeyError:
        return None


def group_name(gid):
    try:
        return grp.getgrgid(gid).gr_name
    except KeyError:
        return None


def access_bits(path):
    # sudo -u ordinarily sets real and effective IDs together; on platforms
    # that support it, request effective-ID checks explicitly.
    kwargs = {"effective_ids": True} if EFFECTIVE_ACCESS_SUPPORTED else {}
    return {
        "read": os.access(path, os.R_OK, **kwargs),
        "write": os.access(path, os.W_OK, **kwargs),
        "execute": os.access(path, os.X_OK, **kwargs),
    }


def metadata(path):
    value = {"path": path, "access": access_bits(path)}
    try:
        info = os.lstat(path)
    except OSError as exc:
        value.update({"present": False if exc.errno == errno.ENOENT else None, "error_errno": exc.errno})
        return value
    value.update({
        "present": True,
        "type": "symlink" if stat.S_ISLNK(info.st_mode) else
                "directory" if stat.S_ISDIR(info.st_mode) else
                "file" if stat.S_ISREG(info.st_mode) else "other",
        "uid": info.st_uid, "owner": user_name(info.st_uid),
        "gid": info.st_gid, "group": group_name(info.st_gid),
        "mode": format(stat.S_IMODE(info.st_mode), "04o"),
    })
    return value


def classify_name(name):
    lower = name.lower()
    if any(part in lower for part in ("key", "secret", "credential", "password", "passphrase")) or lower.endswith((".p12", ".pfx", ".pem")):
        return "key_or_certificate"
    if lower.endswith((".json", ".toml", ".yaml", ".yml", ".conf", ".env")):
        return "configuration"
    return "other"


def visible_config_entries(path):
    # List names and stat/access metadata only; do not open any entry or
    # resolve symlinks. Other roles commonly cannot enumerate this directory.
    try:
        with os.scandir(path) as iterator:
            names = sorted(entry.name for entry in iterator)
    except OSError as exc:
        return {"status": "inaccessible", "error_errno": exc.errno, "entries": []}
    entries = []
    for name in names[:256]:
        item = metadata(os.path.join(path, name))
        item.update({"name": name, "category": classify_name(name)})
        entries.append(item)
    return {"status": "ok", "truncated": len(names) > 256, "entries": entries}


def role_paths():
    result = {}
    for role in ROLES:
        config_dir = os.path.join(CONFIG_ROOT, role)
        # A /etc/duli-irw/restore directory is probed as a possible location,
        # not asserted to exist; deployment may grant restore access to witness.
        result[role] = {
            "config_and_key_directory": metadata(config_dir),
            "visible_config_and_key_entries": visible_config_entries(config_dir),
            "data_directory": metadata(os.path.join(DATA_ROOT, role)),
        }
    return result


def fixed_binary(candidates):
    for path in candidates:
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


def command(argv):
    # Only caller-constructed argv using a fixed absolute binary; never a shell.
    # Do not propagate credential-bearing environment variables to child tools.
    try:
        result = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace", timeout=10,
            check=False, shell=False, env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"})
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"status": "error", "error_type": type(exc).__name__}
    if result.returncode:
        # stderr is deliberately not echoed: sshd may mention configuration.
        return {"status": "error", "exit_code": result.returncode, "stderr_present": bool(result.stderr)}
    return {"status": "ok", "stdout": result.stdout}


def ip_json(binary, args):
    result = command([binary] + args)
    if result["status"] != "ok":
        return result
    try:
        value = json.loads(result["stdout"])
    except (ValueError, TypeError):
        return {"status": "invalid_json"}
    if not isinstance(value, list):
        return {"status": "invalid_json_shape"}
    return {"status": "ok", "data": value}


def contains_gateway(value):
    if isinstance(value, dict):
        return any((key in ("gateway", "via") and child not in (None, "", {})) or contains_gateway(child)
                   for key, child in value.items())
    if isinstance(value, list):
        return any(contains_gateway(item) for item in value)
    return False


def network_info():
    forwarding = {}
    for label, path in (
        ("ipv4_forwarding", "/proc/sys/net/ipv4/ip_forward"),
        ("ipv6_all_forwarding", "/proc/sys/net/ipv6/conf/all/forwarding"),
        ("ipv6_default_forwarding", "/proc/sys/net/ipv6/conf/default/forwarding"),
    ):
        try:
            with open(path, "r", encoding="ascii") as handle:
                value = handle.read(32).strip()
            forwarding[label] = {"path": path, "status": "ok", "value": value}
        except (OSError, UnicodeError) as exc:
            forwarding[label] = {"path": path, "status": "error", "error_type": type(exc).__name__}
    binary = fixed_binary(IP_BINARIES)
    if not binary:
        return {"forwarding": forwarding, "ip_binary": None, "ip_status": "unavailable",
                "addresses": None, "routes_ipv4": None, "routes_ipv6": None,
                "gateway_present": None, "default_route_present": None}
    addresses = ip_json(binary, ["-j", "addr", "show"])
    ipv4 = ip_json(binary, ["-j", "-4", "route", "show", "table", "all"])
    ipv6 = ip_json(binary, ["-j", "-6", "route", "show", "table", "all"])
    routes = [result.get("data") for result in (ipv4, ipv6)]
    routes_ok = all(result["status"] == "ok" for result in (ipv4, ipv6))
    gateway = any(contains_gateway(route) for rows in routes if rows is not None for route in rows) if routes_ok else None
    default = any(route.get("dst") in ("default", "0.0.0.0/0", "::/0")
                  for rows in routes if rows is not None for route in rows if isinstance(route, dict)) if routes_ok else None
    return {"forwarding": forwarding, "ip_binary": binary, "ip_status": "ok" if
            all(result["status"] == "ok" for result in (addresses, ipv4, ipv6)) else "error",
            "addresses": addresses, "routes_ipv4": ipv4, "routes_ipv6": ipv6,
            "gateway_present": gateway, "default_route_present": default}


def optional_check(fields, name, expected):
    value = fields.get(name)
    return None if value is None else value.lower() in expected


def sshd_effective(args):
    if os.geteuid() != 0:
        return {"status": "requires_root"}
    binary = fixed_binary(SSHD_BINARIES)
    if not binary:
        return {"status": "unavailable", "binary": None}
    context = {"user": args.forward_user, "host": args.forward_host or args.forward_addr, "addr": args.forward_addr}
    if args.forward_laddr is not None:
        context["laddr"] = args.forward_laddr
    if args.forward_lport is not None:
        context["lport"] = str(args.forward_lport)
    condition = ",".join("{}={}".format(key, value) for key, value in context.items())
    response = command([binary, "-T", "-C", condition])
    if response["status"] != "ok":
        return {"status": response["status"], "binary": binary, "context": context,
                "error_type": response.get("error_type"), "exit_code": response.get("exit_code")}
    fields = {}
    for line in response["stdout"].splitlines():
        key, separator, value = line.partition(" ")
        if separator and key.lower() in SSHD_FIELDS:
            fields[key.lower()] = value.strip()
    disabled = optional_check(fields, "disableforwarding", {"yes"})
    permit_open = fields.get("permitopen")
    checks = {
        "max_sessions_zero": optional_check(fields, "maxsessions", {"0"}),
        "permit_open_restricted": None if permit_open is None else bool(permit_open) and permit_open.lower() != "any",
        "streamlocal_disabled": True if disabled else optional_check(fields, "allowstreamlocalforwarding", {"no"}),
        "agent_forwarding_disabled": True if disabled else optional_check(fields, "allowagentforwarding", {"no"}),
        "tunnel_disabled": optional_check(fields, "permittunnel", {"no"}),
        "remote_tcp_forwarding_disabled": True if disabled else optional_check(fields, "allowtcpforwarding", {"no", "local"}),
    }
    return {"status": "ok", "binary": binary, "context": context, "fields": fields, "checks": checks,
            "context_is_live_connection_proof": False}


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--role", required=True, choices=ROLES)
    parser.add_argument("--sshd-effective", action="store_true", help="root only: collect filtered sshd -T -C settings")
    parser.add_argument("--forward-user", help="G forwarding login name")
    parser.add_argument("--forward-addr", help="actual G source IPv4 or IPv6 address")
    parser.add_argument("--forward-host", help="actual G source hostname; defaults to --forward-addr")
    parser.add_argument("--forward-laddr", help="optional local server address for sshd Match")
    parser.add_argument("--forward-lport", type=int, help="optional local server port for sshd Match")
    args = parser.parse_args()
    optional = (args.forward_user, args.forward_addr, args.forward_host, args.forward_laddr, args.forward_lport)
    if args.sshd_effective:
        if not args.forward_user or not USER_RE.fullmatch(args.forward_user):
            parser.error("--sshd-effective requires a valid --forward-user")
        if not args.forward_addr:
            parser.error("--sshd-effective requires the actual G --forward-addr")
        for address in (args.forward_addr, args.forward_laddr):
            if address is not None:
                try:
                    ipaddress.ip_address(address)
                except ValueError:
                    parser.error("forward addresses must be IPv4 or IPv6 literals")
        if args.forward_host and not HOST_RE.fullmatch(args.forward_host):
            parser.error("--forward-host must be a hostname or IP literal")
        if args.forward_lport is not None and not 1 <= args.forward_lport <= 65535:
            parser.error("--forward-lport must be between 1 and 65535")
    elif any(value is not None for value in optional):
        parser.error("--forward-* options require --sshd-effective")
    return args


def main():
    args = arguments()
    uid, euid, gid, egid = os.getuid(), os.geteuid(), os.getgid(), os.getegid()
    groups = sorted(set(os.getgroups()))
    network = network_info()
    sshd = sshd_effective(args) if args.sshd_effective else {"status": "not_requested"}
    identity = {"uid": uid, "user": user_name(uid), "euid": euid, "effective_user": user_name(euid),
                "gid": gid, "group": group_name(gid), "egid": egid, "effective_group": group_name(egid),
                "supplementary_groups": [{"gid": item, "group": group_name(item)} for item in groups],
                "expected_role_user": ROLE_USERS[args.role], "effective_user_matches_role": user_name(euid) == ROLE_USERS[args.role],
                "access_uses_effective_ids": EFFECTIVE_ACCESS_SUPPORTED}
    output = {"probe": "p1315-r2-role-probe", "version": 1, "requested_role": args.role,
              "identity": identity, "roles": role_paths(), "code": [metadata(path) for path in CODE_PATHS],
              "network": network, "sshd_effective": sshd, "acceptance_asserted": False}
    print(json.dumps(output, ensure_ascii=False, indent=2, sort_keys=True))
    missing_sysctls = any(item["status"] != "ok" for item in network["forwarding"].values())
    if network["ip_status"] != "ok" or missing_sysctls or (args.sshd_effective and sshd["status"] != "ok"):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
