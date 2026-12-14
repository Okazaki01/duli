import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { readFile, writeFile, mkdir, lstat, readdir, rename } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = dirname(fileURLToPath(import.meta.url));
export const uuidPattern = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const shaPattern = /^[a-f0-9]{64}$/;
export const protocol = JSON.parse(await readFile(join(here, 'protocol.json'), 'utf8'));
export const vendor = JSON.parse(await readFile(join(here, 'restic.lock.json'), 'utf8'));
const dockerCandidates = [
  join(process.env.LOCALAPPDATA, 'Programs/DockerDesktop/resources/bin/docker.exe'),
  join(process.env.ProgramFiles ?? 'C:/Program Files', 'Docker/Docker/resources/bin/docker.exe'),
  join(process.env.ProgramFiles ?? 'C:/Program Files', 'DockerDesktop/resources/bin/docker.exe'),
];
export const docker = dockerCandidates.find(path => existsSync(path)) ?? 'docker.exe';

export function requireThat(condition, code) { if (!condition) throw Error(code); }
export function sha(data) { return createHash('sha256').update(data).digest('hex'); }
export async function fileSha(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}
export async function run(command, args, { input, env, cwd, timeout = 120000, maxBytes = 4 * 1024 * 1024, output, allowFailure = false, includeStderr = false } = {}) {
  return new Promise((accept, reject) => {
    const childEnv = { ...process.env, ...env };
    for (const key of Object.keys(childEnv)) if (key.toLowerCase() === 'psmodulepath') delete childEnv[key];
    const child = spawn(command, args, { windowsHide: true, cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [], errors = [];
    let size = 0, errorBytes = 0, failed;
    const timer = setTimeout(() => { failed = Error('PROCESS_TIMEOUT'); child.kill(); }, timeout);
    child.on('error', reject);
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (output) { if (!output.write(chunk)) child.stdout.pause(); }
      else if (size <= maxBytes) chunks.push(chunk);
      else { failed = Error('PROCESS_OUTPUT_TOO_LARGE'); child.kill(); }
    });
    child.stderr.on('data', chunk => { errorBytes += chunk.length; if (errorBytes <= 65536) errors.push(chunk); });
    if (output) {
      output.on('drain', () => child.stdout.resume());
      output.on('error', () => { failed = Error('OUTPUT_WRITE_FAILED'); child.kill(); });
    }
    child.stdin.on('error', () => {});
    child.on('close', code => {
      clearTimeout(timer);
      if (failed) reject(failed);
      else if (code !== 0 && !allowFailure) {
        const error = Error('COMMAND_FAILED_' + code);
        error.diagnostic = Buffer.concat(errors).toString('utf8');
        reject(error);
      }
      else accept(Buffer.concat(includeStderr ? [...chunks, ...errors] : chunks));
    });
    if (input && typeof input.pipe === 'function') { input.on('error', () => child.kill()); input.pipe(child.stdin); }
    else child.stdin.end(input);
  });
}
export async function powershell(script, input) {
  const prefix = '[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ';
  const encoded = Buffer.from(prefix + script, 'utf16le').toString('base64');
  return (await run(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { input })).toString('utf8').trim();
}
export async function protect(value) {
  return powershell("$ErrorActionPreference='Stop'; $v=[Console]::In.ReadToEnd(); ConvertTo-SecureString -String $v -AsPlainText -Force | ConvertFrom-SecureString", JSON.stringify(value));
}
export async function unprotect(value) {
  const raw = await powershell("$ErrorActionPreference='Stop'; $v=[Console]::In.ReadToEnd(); $s=ConvertTo-SecureString -String $v; [Console]::Out.Write(([System.Net.NetworkCredential]::new('', $s)).Password)", value);
  return JSON.parse(raw);
}
export async function privateDirectory(path) {
  await mkdir(path, { recursive: true });
  await safeAncestors(path);
  // Replace inherited access with explicit CurrentUser and SYSTEM entries.
  const result = await powershell(`$ErrorActionPreference='Stop'
$p=[Console]::In.ReadToEnd()
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=(Get-Item -LiteralPath $p).GetAccessControl('Access')
$acl.Access | ForEach-Object { [void]$acl.RemoveAccessRuleSpecific($_) }
$acl.SetAccessRuleProtection($true,$false)
foreach($s in @($sid,[System.Security.Principal.SecurityIdentifier]::new('S-1-5-18'))){
 $r=[System.Security.AccessControl.FileSystemAccessRule]::new($s,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
 $acl.AddAccessRule($r)
}
(Get-Item -LiteralPath $p).SetAccessControl($acl)
$actual=Get-Acl -LiteralPath $p
$rules=@($actual.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))
if(-not $actual.AreAccessRulesProtected -or $actual.Owner -eq '' -or $rules.Count -ne 2){throw 'ACL_INVALID'}
foreach($r in $rules){if($r.IdentityReference.Value -notin @($sid.Value,'S-1-5-18') -or $r.AccessControlType -ne 'Allow' -or $r.FileSystemRights -ne 'FullControl'){throw 'ACL_INVALID'}}
[Console]::Out.Write('ACL_VERIFIED')`, resolve(path));
  requireThat(result === 'ACL_VERIFIED', 'PRIVATE_DIRECTORY_ACL_INVALID');
}
export async function privateFile(path, { administratorsRead = false } = {}) {
  await regular(path);
  const result = await powershell(`$ErrorActionPreference='Stop'
$p=[Console]::In.ReadToEnd()
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
$item=Get-Item -LiteralPath $p
$acl=$item.GetAccessControl('Access')
$acl.Access | ForEach-Object { [void]$acl.RemoveAccessRuleSpecific($_) }
$acl.SetAccessRuleProtection($true,$false)
foreach($s in @($sid,[System.Security.Principal.SecurityIdentifier]::new('S-1-5-18'))){
 $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($s,'FullControl','Allow'))
}
$readRule=[System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'),'Read','Allow')
if (${administratorsRead ? '$true' : '$false'}) { $acl.AddAccessRule($readRule) }
$item.SetAccessControl($acl)
$actual=Get-Acl -LiteralPath $p
$rules=@($actual.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))
if(-not $actual.AreAccessRulesProtected -or $rules.Count -ne ${administratorsRead ? '3' : '2'}){throw 'ACL_INVALID'}
foreach($r in $rules){
 if($r.IdentityReference.Value -in @($sid.Value,'S-1-5-18')){if($r.FileSystemRights -ne 'FullControl' -or $r.AccessControlType -ne 'Allow'){throw 'ACL_INVALID'}}
 elseif(${administratorsRead ? '$true' : '$false'} -and $r.IdentityReference.Value -eq 'S-1-5-32-544'){if($r.FileSystemRights -ne $readRule.FileSystemRights -or $r.AccessControlType -ne 'Allow'){throw 'ACL_INVALID'}}
 else{throw 'ACL_INVALID'}
}
[Console]::Out.Write('ACL_VERIFIED')`, resolve(path));
  requireThat(result === 'ACL_VERIFIED', 'PRIVATE_FILE_ACL_INVALID');
}
export async function safeAncestors(path) {
  let current = resolve(path);
  while (true) {
    const entry = await lstat(current);
    requireThat(entry.isDirectory() && !entry.isSymbolicLink(), 'DIRECTORY_LINK_REJECTED');
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
export async function regular(path, maxBytes = Number.MAX_SAFE_INTEGER) {
  await safeAncestors(dirname(path));
  const entry = await lstat(path);
  requireThat(entry.isFile() && !entry.isSymbolicLink() && entry.nlink === 1 && entry.size <= maxBytes, 'FILE_UNSAFE');
  return entry;
}
export async function treeFiles(path, relative = '') {
  const result = [];
  for (const item of await readdir(join(path, relative), { withFileTypes: true })) {
    const name = relative ? relative + '/' + item.name : item.name;
    requireThat(!item.name.includes('\\') && !item.name.includes(':') && !item.isSymbolicLink(), 'REPOSITORY_PATH_UNSAFE');
    if (item.isDirectory()) result.push(...await treeFiles(path, name));
    else { await regular(join(path, name)); result.push(name); }
  }
  return result.sort();
}
export async function atomicJson(path, value) {
  const temporary = path + '.' + randomUUID() + '.pending';
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', flush: true });
  await rename(temporary, path);
}
export async function saveSealed(path, value) {
  const encrypted = await protect(value);
  requireThat(JSON.stringify(await unprotect(encrypted)) === JSON.stringify(value), 'DPAPI_ROUNDTRIP_FAILED');
  await atomicJson(path, { format: 'DPAPI-CurrentUser', payload: encrypted });
}
export async function loadSealed(path) {
  await regular(path, 2 * 1024 * 1024);
  const stored = JSON.parse(await readFile(path, 'utf8'));
  requireThat(stored.format === 'DPAPI-CurrentUser', 'RECOVERY_KEY_FORMAT_INVALID');
  return unprotect(stored.payload);
}
export async function resticBinary() {
  const path = join(here, 'restic.exe');
  await regular(path, vendor.platforms['windows-amd64'].bytes);
  requireThat(await fileSha(path) === vendor.platforms['windows-amd64'].sha256, 'RESTIC_BINARY_HASH_MISMATCH');
  return path;
}
export async function restic(repo, password, args, options = {}) {
  return run(await resticBinary(), ['--repo', repo, '--no-cache', ...args], {
    ...options, env: { RESTIC_PASSWORD: password }, timeout: options.timeout ?? 7200000,
  });
}
