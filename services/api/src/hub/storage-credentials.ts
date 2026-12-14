import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

export type StorageCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
};

export type StorageCredentialProvider = () => Promise<StorageCredentials>;

const MAX_CREDENTIAL_FILE_BYTES = 64 * 1024;

function invalid(): never {
  throw new Error("STORAGE_CREDENTIALS_INVALID");
}

function nonempty(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return invalid();
  return value;
}

function expiration(value: unknown): Date {
  let milliseconds: number;
  if (typeof value === "number" && Number.isFinite(value)) {
    milliseconds = value * 1000;
  } else if (typeof value === "string" && /^\d+$/.test(value)) {
    milliseconds = Number(value) * 1000;
  } else if (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
  ) {
    milliseconds = Date.parse(value);
  } else {
    return invalid();
  }
  if (!Number.isFinite(milliseconds)) return invalid();
  const result = new Date(milliseconds);
  if (!Number.isFinite(result.getTime())) return invalid();
  if (result.getTime() <= Date.now())
    throw new Error("STORAGE_CREDENTIALS_EXPIRED");
  return result;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function responseExpiration(seconds: unknown, iso: unknown): Date {
  const result = expiration(seconds ?? iso);
  if (seconds !== undefined && iso !== undefined &&
      Math.floor(expiration(iso).valueOf() / 1000) !== Math.floor(result.valueOf() / 1000))
    throw new Error("STORAGE_CREDENTIALS_EXPIRATION_MISMATCH");
  return result;
}

function fileCredentials(value: unknown): StorageCredentials {
  const root = object(value);
  if (root.Response !== undefined) {
    const response = object(root.Response);
    const credentials = object(response.Credentials);
    return {
      accessKeyId: nonempty(credentials.TmpSecretId),
      secretAccessKey: nonempty(credentials.TmpSecretKey),
      sessionToken: nonempty(credentials.Token),
      expiration: responseExpiration(response.ExpiredTime, response.Expiration),
    };
  }
  if (root.credentials !== undefined) {
    const credentials = object(root.credentials);
    return {
      accessKeyId: nonempty(credentials.tmpSecretId),
      secretAccessKey: nonempty(credentials.tmpSecretKey),
      sessionToken: nonempty(credentials.sessionToken),
      expiration: expiration(root.expiredTime),
    };
  }
  return {
    accessKeyId: nonempty(root.accessKeyId),
    secretAccessKey: nonempty(root.secretAccessKey),
    sessionToken: nonempty(root.sessionToken),
    expiration: expiration(root.expiration),
  };
}

async function readCredentialFile(path: string): Promise<StorageCredentials> {
  let contents: string;
  try {
    if (!(await lstat(path)).isFile()) return invalid();
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_CREDENTIAL_FILE_BYTES) return invalid();
      const buffer = Buffer.alloc(MAX_CREDENTIAL_FILE_BYTES + 1);
      let size = 0;
      while (size < buffer.length) {
        const read = await handle.read(buffer, size, buffer.length - size, null);
        if (read.bytesRead === 0) break;
        size += read.bytesRead;
      }
      if (size > MAX_CREDENTIAL_FILE_BYTES) return invalid();
      contents = buffer.toString("utf8", 0, size);
    } finally {
      await handle.close();
    }
  } catch {
    throw new Error("STORAGE_CREDENTIALS_UNAVAILABLE");
  }
  let data: unknown;
  try {
    data = JSON.parse(contents);
  } catch {
    return invalid();
  }
  return fileCredentials(data);
}

/** Resolve static credentials or a provider which rereads a replaced STS file. */
export function storageCredentialsFromEnv(
  env: NodeJS.ProcessEnv,
): StorageCredentials | StorageCredentialProvider | undefined {
  const file = env.DULI_S3_STS_FILE?.trim();
  const accessKeyId = env.DULI_S3_ACCESS_KEY_ID;
  const secretAccessKey = env.DULI_S3_SECRET_ACCESS_KEY;
  const sessionToken = env.DULI_S3_SESSION_TOKEN;
  const expires = env.DULI_S3_CREDENTIAL_EXPIRATION;

  if (file) {
    if (accessKeyId || secretAccessKey || sessionToken || expires) return invalid();
    return () => readCredentialFile(file);
  }
  if (!accessKeyId && !secretAccessKey && !sessionToken && !expires) return undefined;
  const credentials: StorageCredentials = {
    accessKeyId: nonempty(accessKeyId),
    secretAccessKey: nonempty(secretAccessKey),
  };
  if (sessionToken !== undefined) credentials.sessionToken = nonempty(sessionToken);
  if (expires === undefined) {
    if (sessionToken !== undefined) return invalid();
    return credentials;
  }

  // The provider is rechecked by the SDK when the expiring identity is refreshed.
  credentials.expiration = expiration(expires);
  return async () => ({ ...credentials, expiration: expiration(expires) });
}
