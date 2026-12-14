import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';

export class WitnessError extends Error {
  constructor(code) { super(code); this.name = 'WitnessError'; this.code = code; }
}
export function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  throw new WitnessError('INVALID_CANONICAL_VALUE');
}
export const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
export function signed(value, key) { return { value, signature: sign(null, Buffer.from(canonical(value)), key).toString('base64') }; }
export function checked(envelope, key) {
  if (!envelope || typeof envelope.signature !== 'string' || envelope.signature.length > 256 ||
      !verify(null, Buffer.from(canonical(envelope.value)), key, Buffer.from(envelope.signature, 'base64')))
    throw new WitnessError('INVALID_SIGNATURE');
  return envelope.value;
}
export function privateKey(path) { return createPrivateKey(readFileSync(path)); }
export function publicKey(value) { return createPublicKey(value); }
export function safeCode(error) {
  return /^[A-Z][A-Z0-9_]{0,90}$/.test(error?.code ?? error?.message ?? '')
    ? (error.code ?? error.message) : 'WITNESS_INTERNAL_ERROR';
}
export class WitnessClient {
  constructor(config) {
    this.config = config;
    this.url = new URL(config.endpoint);
    if (this.url.protocol !== 'https:' || this.url.username || this.url.password || this.url.search || this.url.hash)
      throw new WitnessError('WITNESS_HTTPS_REQUIRED');
    this.key = privateKey(config.privateKeyPath);
    this.peer = publicKey(config.serverPublicKey);
    this.ca = readFileSync(config.caPath);
  }
  async call(action, body = {}, commandId = randomUUID()) {
    const req = { v: 1, audience: this.config.audience, principal: this.config.principal,
      nonce: randomUUID(), issuedMs: Date.now(), commandId, action, body };
    const data = Buffer.from(canonical(signed(req, this.key)));
    if (data.length > 2 * 1024 * 1024) throw new WitnessError('WITNESS_REQUEST_TOO_LARGE');
    const envelope = await new Promise((resolve, reject) => {
      const r = request(this.url, { method: 'POST', agent:false, ca: this.ca, rejectUnauthorized: true,
        minVersion: 'TLSv1.3', maxEarlyData: 0, timeout: this.config.timeoutMs ?? 5000,
        headers: { 'content-type': 'application/json', 'content-length': data.length } }, res => {
        const chunks = []; let count = 0;
        res.on('data', b => { count += b.length; if (count > 4 * 1024 * 1024) res.destroy(new WitnessError('WITNESS_RESPONSE_TOO_LARGE')); else chunks.push(b); });
        res.once('error', reject);
        res.once('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new WitnessError('WITNESS_RESPONSE_INVALID')); } });
      });
      r.once('timeout', () => r.destroy(new WitnessError('WITNESS_UNAVAILABLE')));
      r.once('error', e => reject(e instanceof WitnessError ? e : new WitnessError('WITNESS_UNAVAILABLE')));
      r.end(data);
    });
    const result = checked(envelope, this.peer);
    if (result.v !== 1 || result.audience !== req.principal || result.requestNonce !== req.nonce ||
        result.commandId !== commandId || result.requestDigest !== digest(req)) throw new WitnessError('WITNESS_RESPONSE_BINDING');
    if (!result.ok) throw new WitnessError(result.code);
    return result.body;
  }
}
