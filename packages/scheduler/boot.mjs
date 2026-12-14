import { hostname } from "node:os";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import {windowsSystemEnvironment} from './native-process.mjs';
import {join} from 'node:path';
const hash = (s) => createHash("sha256").update(s).digest("hex");
export async function bootIdentity() {
  let boot;
  if (process.platform === "win32") {
    const { stdout } = await promisify(execFile)(
      join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')",
      ],
      { windowsHide: true, timeout: 10000,env:windowsSystemEnvironment() },
    );
    boot = stdout.trim();
    if (!/^\d{4}-\d{2}-\d{2}T/.test(boot)) throw Error("BOOT_ID_UNAVAILABLE");
  } else {
    boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    if (!/^[0-9a-f-]{36}$/.test(boot)) throw Error("BOOT_ID_UNAVAILABLE");
  }
  return { hostId: hash(hostname()), bootId: hash(boot), bootTime: boot };
}
