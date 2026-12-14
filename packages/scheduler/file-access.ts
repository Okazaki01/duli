import { z } from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { resolve, relative, sep, parse } from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { safeRelativePath } from "./src/security";
function nativeScriptPath() {
  const resources = Reflect.get(process, "resourcesPath");
  if (process.versions.electron && typeof resources === "string") {
    const p = resolve(resources, "scheduler-security", "windows-file-gate.ps1");
    if (existsSync(p)) return p;
  }
  const roots = [process.cwd(), resolve(process.cwd(), "../..")];
  for (const root of roots) {
    const p = resolve(root, "packages/scheduler/windows-file-gate.ps1");
    if (existsSync(p)) return p;
  }
  throw Error("FILE_ADAPTER_UNAVAILABLE");
}
async function native(request: Record<string, string>, maxOutputBytes=1024*1024): Promise<unknown> {
  if (process.platform !== "win32") throw Error("FILE_ADAPTER_UNAVAILABLE");
  try {
    const { stdout } = await promisify(execFile)(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        nativeScriptPath(),
        "-RequestBase64",
        Buffer.from(JSON.stringify(request)).toString("base64"),
      ],
      { windowsHide: true, timeout: maxOutputBytes>1024*1024?120000:12000, maxBuffer: maxOutputBytes },
    );
    return JSON.parse(stdout.trim());
  } catch {
    throw Error("FILE_ACCESS_REJECTED");
  }
}
async function noLinks(path: string) {
  let current = parse(path).root;
  for (const part of path.slice(current.length).split(sep).filter(Boolean)) {
    current = resolve(current, part);
    if ((await lstat(current)).isSymbolicLink())
      throw Error("REPARSE_POINT_REJECTED");
  }
}
// The caller binds this exact user-selected root to a personal workspace.
// Scheduler task roots retain their separate denied-root policy below.
export async function registerSelectedFileRoot(path: string) {
  if (typeof path !== 'string' || !/^[A-Za-z]:\\/.test(path)) throw Error('ROOT_PATH_REJECTED');
  const p = resolve(path);
  await noLinks(p);
  if ((await realpath(p)).toLowerCase() !== p.toLowerCase()) throw Error('REPARSE_POINT_REJECTED');
  const result = z.object({ path: z.string(), identity: z.string() }).strict().parse(await native({ action: 'register', root: p }));
  if (result.path.toLowerCase().replace(/[\\/]$/, '') !== p.toLowerCase().replace(/[\\/]$/, '')) throw Error('ROOT_IDENTITY_CHANGED');
  return { path: p, identity: result.identity };
}
export async function registerFileRoot(path: string, denied: string[] = []) {
  if (typeof path !== "string" || !/^\w:\\/.test(path))
    throw Error("ROOT_PATH_REJECTED");
  const p = resolve(path);
  const deniedRoots = [
    resolve(".local"),
    resolve(".codex"),
    resolve(".git"),
    resolve("文件备份区"),
    ...(process.env.APPDATA
      ? [resolve(process.env.APPDATA, "ZhihengCPA")]
      : []),
    ...(process.env.USERPROFILE
      ? [
          resolve(process.env.USERPROFILE, ".ssh"),
          resolve(process.env.USERPROFILE, ".codex"),
        ]
      : []),
    ...denied.map((p) => resolve(p)),
  ];
  const within = (a: string, b: string) => {
    const r = relative(a.toLowerCase(), b.toLowerCase());
    return r === "" || (!r.startsWith("..") && !r.includes(":"));
  };
  if (deniedRoots.some((d) => within(d, p) || within(p, d)))
    throw Error("SENSITIVE_ROOT_REJECTED");
  await noLinks(p);
  if ((await realpath(p)).toLowerCase() !== p.toLowerCase())
    throw Error("REPARSE_POINT_REJECTED");
  const result = z
    .object({ path: z.string(), identity: z.string() })
    .strict()
    .parse(await native({ action: "register", root: p }));
  if (
    result.path.toLowerCase() !== p.toLowerCase() ||
    deniedRoots.some((d) => within(d, result.path) || within(result.path, d))
  )
    throw Error("SENSITIVE_ROOT_REJECTED");
  return result;
}
export async function readGrantedFile(
  root: { path: string; identity: string },
  relativePath: string,
  options?:{maxBytes:number},
) {
  const maxBytes=options?.maxBytes??524288;
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>64*1024*1024)throw Error('TOOL_OUTPUT_LIMIT');
  const relative = safeRelativePath(relativePath);
  await noLinks(resolve(root.path, relative));
  const v = z
    .object({ content: z.string(), identity: z.string() })
    .strict()
    .parse(
      await native({
        action: "read",
        root: root.path,
        identity: root.identity,
        relative,
        maxBytes:String(maxBytes),
      }, Math.max(1024*1024,Math.ceil(maxBytes*4/3)+65536)),
    );
  return {
    bytes: Buffer.from(v.content, "base64"),
    mediaType: "application/octet-stream",
  };
}
