import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { canonical, digest } from '../../../../packages/recovery-witness/protocol.mjs';
import type { StorageCredentials } from './storage-credentials';

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const maxFileBytes = 64 * 1024;
const nonempty = z.string().min(1).max(16384).refine(value => value.trim().length > 0);
const secretSchema = z.strictObject({ accessKeyId: nonempty, secretAccessKey: nonempty, sessionToken: nonempty,
  expirationMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
const metadataSchema = z.strictObject({ issueId: uuid, scopeHash: hash, policyHash: hash });
const envelopeSchema = metadataSchema.extend({ version: z.literal(1), iv: z.string(), tag: z.string(), ciphertext: z.string() });
type Metadata = z.infer<typeof metadataSchema>;
type Secret = z.infer<typeof secretSchema>;
export type CachedCredential = { issueId: string; scopeHash: string; policyHash: string; credentialHash: string; credentials: StorageCredentials };
export type CredentialVault = {
  put(input: Metadata & { credentials: StorageCredentials }): Promise<CachedCredential>;
  get(input: Metadata): Promise<CachedCredential | null>;
};

function fail(code: string): never { throw Error(code); }
function snapshot(value: StorageCredentials): Secret {
  try {
    const accessKeyId = value?.accessKeyId, secretAccessKey = value?.secretAccessKey,
      sessionToken = value?.sessionToken, expiration = value?.expiration;
    if (!(expiration instanceof Date)) throw Error();
    return secretSchema.parse({ accessKeyId, secretAccessKey, sessionToken, expirationMs: expiration.getTime() });
  } catch { return fail('CREDENTIAL_VAULT_IDENTITY_INVALID'); }
}
function decodedBase64(value: string): Buffer {
  const output = Buffer.from(value, 'base64');
  if (output.toString('base64') !== value) return fail('CREDENTIAL_VAULT_CORRUPT');
  return output;
}
function cached(metadata: Metadata, secret: Secret): CachedCredential {
  return { ...metadata, credentialHash: digest(secret), credentials: { accessKeyId: secret.accessKeyId,
    secretAccessKey: secret.secretAccessKey, sessionToken: secret.sessionToken, expiration: new Date(secret.expirationMs) } };
}
async function pathWithoutLinks(path: string, missingLeaf = false) {
  const absolute = resolve(path), root = parse(absolute).root;
  let current = root;
  for (const component of relative(root, absolute).split(sep).filter(Boolean)) {
    current = join(current, component);
    try { if ((await lstat(current)).isSymbolicLink()) fail('CREDENTIAL_VAULT_LINK_REJECTED'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && missingLeaf && current === absolute) return;
      if (error instanceof Error && error.message === 'CREDENTIAL_VAULT_LINK_REJECTED') throw error;
      return fail('CREDENTIAL_VAULT_UNAVAILABLE');
    }
  }
}
function privateMode(info: { mode: number; uid: number }, directory: boolean) {
  if (process.platform === 'win32') return;
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) fail('CREDENTIAL_VAULT_PERMISSIONS');
  const mode = info.mode & 0o777;
  if (mode !== (directory ? 0o700 : 0o400)) fail('CREDENTIAL_VAULT_PERMISSIONS');
}
async function syncDirectory(path: string) {
  if (process.platform === 'win32') return;
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
async function checkedFile(path: string, max: number): Promise<Buffer | null> {
  await pathWithoutLinks(path, true);
  let before;
  try { before = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; return fail('CREDENTIAL_VAULT_UNAVAILABLE'); }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > max) return fail('CREDENTIAL_VAULT_FILE_INVALID');
  privateMode(before, false);
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.dev !== before.dev || info.ino !== before.ino || info.size > max)
      return fail('CREDENTIAL_VAULT_FILE_INVALID');
    privateMode(info, false);
    const bytes = await handle.readFile();
    if (bytes.length !== info.size || bytes.length > max) return fail('CREDENTIAL_VAULT_FILE_INVALID');
    return bytes;
  } catch (error) {
    if (error instanceof Error && /^CREDENTIAL_VAULT_/.test(error.message)) throw error;
    return fail('CREDENTIAL_VAULT_UNAVAILABLE');
  } finally { await handle?.close(); }
}

/** Explicitly initialized private local cache. Root remains the identity authority. */
export async function createCredentialVault(options: { directory: string; keyFile: string; initialize?: boolean }): Promise<CredentialVault> {
  if (!options || typeof options.directory !== 'string' || !isAbsolute(options.directory) ||
      typeof options.keyFile !== 'string' || !isAbsolute(options.keyFile) ||
      (options.initialize !== undefined && typeof options.initialize !== 'boolean')) fail('CREDENTIAL_VAULT_CONFIG_INVALID');
  const directory = resolve(options.directory), keyFile = resolve(options.keyFile);
  if (directory === keyFile || (dirname(keyFile) === directory && /^[a-f0-9-]{36}\.enc$/i.test(basename(keyFile))))
    fail('CREDENTIAL_VAULT_CONFIG_INVALID');
  await pathWithoutLinks(dirname(directory));
  await pathWithoutLinks(directory, true);
  if (options.initialize) {
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return fail('CREDENTIAL_VAULT_UNAVAILABLE'); }
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) fail('CREDENTIAL_VAULT_LINK_REJECTED');
    privateMode(info, true);
    if ((await readdir(directory)).length !== 0) fail('CREDENTIAL_VAULT_ALREADY_INITIALIZED');
    await pathWithoutLinks(dirname(keyFile));
    await pathWithoutLinks(keyFile, true);
    const key = randomBytes(32);
    let handle;
    try {
      handle = await open(keyFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o400);
      await handle.writeFile(key); await handle.sync();
      if (process.platform !== 'win32') { await handle.chmod(0o400); await handle.sync(); }
      await handle.close(); handle = undefined;
      await syncDirectory(dirname(keyFile));
    } catch { return fail('CREDENTIAL_VAULT_INITIALIZATION_FAILED'); }
    finally { key.fill(0); await handle?.close(); }
  }
  await pathWithoutLinks(directory);
  await pathWithoutLinks(dirname(keyFile));
  const directoryInfo = await lstat(directory).catch(() => fail('CREDENTIAL_VAULT_UNAVAILABLE'));
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) fail('CREDENTIAL_VAULT_LINK_REJECTED');
  privateMode(directoryInfo, true);
  const key = await checkedFile(keyFile, 32);
  if (!key || key.length !== 32) return fail('CREDENTIAL_VAULT_KEY_INVALID');

  const get = async (input: Metadata): Promise<CachedCredential | null> => {
    const metadata = metadataSchema.parse(input);
    const bytes = await checkedFile(join(directory, metadata.issueId + '.enc'), maxFileBytes);
    if (!bytes) return null;
    try {
      const envelope = envelopeSchema.parse(JSON.parse(bytes.toString('utf8')));
      if (envelope.issueId !== metadata.issueId || envelope.scopeHash !== metadata.scopeHash || envelope.policyHash !== metadata.policyHash) throw Error();
      const iv = decodedBase64(envelope.iv), tag = decodedBase64(envelope.tag), ciphertext = decodedBase64(envelope.ciphertext);
      if (iv.length !== 12 || tag.length !== 16 || !ciphertext.length) throw Error();
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(Buffer.from(canonical({ version: 1, ...metadata }))); decipher.setAuthTag(tag);
      const clear = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      try { return cached(metadata, secretSchema.parse(JSON.parse(clear.toString('utf8')))); }
      finally { clear.fill(0); }
    } catch { return fail('CREDENTIAL_VAULT_CORRUPT'); }
  };
  return {
    get,
    async put(input) {
      const metadata = metadataSchema.parse({ issueId: input.issueId, scopeHash: input.scopeHash, policyHash: input.policyHash });
      const secret = snapshot(input.credentials), identity = cached(metadata, secret);
      const previous = await get(metadata);
      if (previous) {
        if (previous.credentialHash !== identity.credentialHash) fail('CREDENTIAL_VAULT_CONFLICT');
        return previous;
      }
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(canonical({ version: 1, ...metadata })));
      const clear = Buffer.from(canonical(secret));
      let ciphertext: Buffer;
      try { ciphertext = Buffer.concat([cipher.update(clear), cipher.final()]); }
      finally { clear.fill(0); }
      const envelope = { version: 1, ...metadata, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
      const encoded = Buffer.from(JSON.stringify(envelope));
      if (encoded.length > maxFileBytes) fail('CREDENTIAL_VAULT_IDENTITY_INVALID');
      const temporary = join(directory, `.credential-${randomUUID()}.tmp`), target = join(directory, metadata.issueId + '.enc');
      let handle;
      try {
        await pathWithoutLinks(directory); privateMode(await lstat(directory), true);
        handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
        await handle.writeFile(encoded); await handle.sync();
        if (process.platform !== 'win32') { await handle.chmod(0o400); await handle.sync(); }
        await handle.close(); handle = undefined;
        try { await link(temporary, target); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const existing = await get(metadata);
          if (!existing || existing.credentialHash !== identity.credentialHash) fail('CREDENTIAL_VAULT_CONFLICT');
        }
        await unlink(temporary); await syncDirectory(directory);
        return identity;
      } catch (error) {
        if (error instanceof Error && /^CREDENTIAL_VAULT_/.test(error.message)) throw error;
        return fail('CREDENTIAL_VAULT_WRITE_UNKNOWN');
      } finally {
        await handle?.close();
        await unlink(temporary).catch(() => {});
      }
    },
  };
}
