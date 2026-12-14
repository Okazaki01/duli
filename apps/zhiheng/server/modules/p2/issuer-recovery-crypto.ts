import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import {
  issuerRecoveryEnvelopeSchema, issuerRecoveryFileLimit, issuerRecoveryPasswordSchema, issuerRecoveryPlainLimit,
  type IssuerRecoveryEnvelope, type IssuerRecoveryHeader,
} from '../../../shared/issuer-recovery';

type RecoveryErrorCode = 'ISSUER_RECOVERY_SECRET_INVALID' | 'ISSUER_RECOVERY_TOO_LARGE' |
  'ISSUER_RECOVERY_FORMAT_INVALID' | 'ISSUER_RECOVERY_BUSY';

class RecoveryError extends Error {
  constructor(readonly code: RecoveryErrorCode) { super(code); }
}

const invalid = () => new RecoveryError('ISSUER_RECOVERY_FORMAT_INVALID');
const tooLarge = () => new RecoveryError('ISSUER_RECOVERY_TOO_LARGE');
const secretInvalid = () => new RecoveryError('ISSUER_RECOVERY_SECRET_INVALID');
const headerSchema = issuerRecoveryEnvelopeSchema.pick({
  bundleId: true, createdAt: true, mode: true, issuerFingerprint: true,
});
const maxCiphertextLength = Math.ceil(issuerRecoveryPlainLimit * 4 / 3);
let activeKdfs = 0;

// Use an explicit ordered array so no object key ordering or delimiter in a field
// can change which interpretation fields are authenticated.
function associatedData(envelope: IssuerRecoveryEnvelope): Buffer {
  return Buffer.from('DULI_ISSUER_RECOVERY_V1\0' + JSON.stringify([
    envelope.format, envelope.formatVersion, envelope.bundleId, envelope.createdAt,
    envelope.mode, envelope.issuerFingerprint, envelope.kdf.algorithm, envelope.kdf.N,
    envelope.kdf.r, envelope.kdf.p, envelope.kdf.salt, envelope.cipher.algorithm, envelope.cipher.iv,
  ]), 'utf8');
}

function requirePassword(password: string): void {
  if (!issuerRecoveryPasswordSchema.safeParse(password).success) throw secretInvalid();
}

function jsonString(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw invalid();
    return serialized;
  } catch {
    throw invalid();
  }
}

function canonicalBytes(value: string, length?: number): Buffer {
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value || (length !== undefined && bytes.length !== length)) throw invalid();
  return bytes;
}

function readEnvelope(raw: unknown): { envelope: IssuerRecoveryEnvelope; salt: Buffer; iv: Buffer; tag: Buffer; ciphertext: Buffer } {
  const serialized = jsonString(raw);
  if (Buffer.byteLength(serialized, 'utf8') > issuerRecoveryFileLimit) throw tooLarge();

  // Report an oversized encrypted payload as a size error even though the
  // shared schema also constrains ciphertext's encoded length.
  const cipher = raw && typeof raw === 'object' && 'cipher' in raw ? (raw as { cipher?: unknown }).cipher : undefined;
  if (cipher && typeof cipher === 'object' && 'ciphertext' in cipher &&
      typeof cipher.ciphertext === 'string' && cipher.ciphertext.length > maxCiphertextLength) throw tooLarge();

  const checked = issuerRecoveryEnvelopeSchema.safeParse(raw);
  if (!checked.success) throw invalid();
  const envelope = checked.data;
  const salt = canonicalBytes(envelope.kdf.salt, 16);
  const iv = canonicalBytes(envelope.cipher.iv, 12);
  const tag = canonicalBytes(envelope.cipher.tag, 16);
  const ciphertext = canonicalBytes(envelope.cipher.ciphertext);
  if (ciphertext.length > issuerRecoveryPlainLimit) throw tooLarge();
  return { envelope, salt, iv, tag, ciphertext };
}

async function derive(password: string, salt: Buffer): Promise<Buffer> {
  if (activeKdfs >= 2) throw new RecoveryError('ISSUER_RECOVERY_BUSY');
  activeKdfs++;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => {
        if (error) reject(secretInvalid());
        else resolve(key);
      });
    });
  } finally {
    activeKdfs--;
  }
}

function safeError(error: unknown): Error {
  return Error(error instanceof RecoveryError ? error.code : 'ISSUER_RECOVERY_FORMAT_INVALID');
}

export async function encryptIssuerRecovery(payload: unknown, password: string, header: IssuerRecoveryHeader): Promise<IssuerRecoveryEnvelope> {
  let plaintext: Buffer | undefined;
  let key: Buffer | undefined;
  try {
    requirePassword(password);
    const checkedHeader = headerSchema.safeParse(header);
    if (!checkedHeader.success) throw invalid();
    const serialized = jsonString(payload);
    if (Buffer.byteLength(serialized, 'utf8') > issuerRecoveryPlainLimit) throw tooLarge();
    plaintext = Buffer.from(serialized, 'utf8');
    const salt = randomBytes(16), iv = randomBytes(12);
    const envelope: IssuerRecoveryEnvelope = {
      format: 'DULI_ISSUER_RECOVERY', formatVersion: 1, ...checkedHeader.data,
      kdf: { algorithm: 'scrypt', N: 32768, r: 8, p: 1, salt: salt.toString('base64url') },
      cipher: { algorithm: 'aes-256-gcm', iv: iv.toString('base64url'), tag: '', ciphertext: '' },
    };
    key = await derive(password, salt);
    try {
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(associatedData(envelope));
      envelope.cipher.ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]).toString('base64url');
      envelope.cipher.tag = cipher.getAuthTag().toString('base64url');
    } catch {
      throw secretInvalid();
    }
    if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > issuerRecoveryFileLimit) throw tooLarge();
    return envelope;
  } catch (error) {
    throw safeError(error);
  } finally {
    key?.fill(0);
    plaintext?.fill(0);
  }
}

export async function decryptIssuerRecovery(raw: unknown, password: string): Promise<unknown> {
  let key: Buffer | undefined;
  const plaintextBuffers: Buffer[] = [];
  try {
    requirePassword(password);
    const { envelope, salt, iv, tag, ciphertext } = readEnvelope(raw);
    key = await derive(password, salt);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(associatedData(envelope));
      decipher.setAuthTag(tag);
      plaintextBuffers.push(decipher.update(ciphertext));
      plaintextBuffers.push(decipher.final());
    } catch {
      throw secretInvalid();
    }
    const plaintext = Buffer.concat(plaintextBuffers);
    plaintextBuffers.push(plaintext);
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plaintext)) as unknown;
    } catch {
      throw invalid();
    }
  } catch (error) {
    throw safeError(error);
  } finally {
    key?.fill(0);
    for (const bytes of plaintextBuffers) bytes.fill(0);
  }
}
