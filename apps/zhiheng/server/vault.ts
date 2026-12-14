import { existsSync, readFileSync, writeFileSync, mkdirSync, linkSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
// Publish a complete candidate without replacing a concurrently created key.
function publish(path:string,bytes:Buffer|string){
 const temp=path+'.'+randomBytes(16).toString('hex')+'.pending';
 writeFileSync(temp,bytes,{flag:'wx',mode:0o600,flush:true});
 try{linkSync(temp,path);return true}catch(e){if((e as NodeJS.ErrnoException).code==='EEXIST')return false;throw e}finally{unlinkSync(temp)}
}
export function loadVaultKey(dir: string) {
  if (process.env.CPA_VAULT_KEY) {
    const key = Buffer.from(process.env.CPA_VAULT_KEY, "base64");
    if (key.length !== 32)
      throw new Error("CPA_VAULT_KEY must be 32 bytes in base64");
    return key;
  }
  mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    const path = join(dir, "vault.dpapi");
    const run = (code: string, input: string) => {
      const p = spawnSync(
        join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        ["-NoProfile", "-NonInteractive", "-Command", code],
        { input, encoding: "utf8", windowsHide: true },
      );
      if (p.status !== 0 || !p.stdout.trim())
        throw new Error(
          "Local Windows vault unavailable; configure CPA_VAULT_KEY",
        );
      return p.stdout.trim();
    };
    if (existsSync(path)) {
      const encrypted = readFileSync(path, "utf8");
      const plain = run(
        '[void][Reflection.Assembly]::LoadWithPartialName("System.Security"); $b = [Convert]::FromBase64String([Console]::In.ReadToEnd()); [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))',
        encrypted,
      );
      const key = Buffer.from(plain, "base64");
      if (key.length !== 32) throw new Error("Invalid vault key");
      return key;
    }
    const key = randomBytes(32);
    const encrypted = run(
      '[void][Reflection.Assembly]::LoadWithPartialName("System.Security"); $b = [Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))',
      key.toString("base64"),
    );
    if(!publish(path,encrypted))return loadVaultKey(dir);
    return key;
  }
  const path = join(dir, "vault.key");
  if (existsSync(path)) {
    const key = readFileSync(path);
    if (key.length !== 32) throw new Error("Invalid vault key");
    return key;
  }
  const key = randomBytes(32);
  if(!publish(path,key))return loadVaultKey(dir);
  return key;
}
