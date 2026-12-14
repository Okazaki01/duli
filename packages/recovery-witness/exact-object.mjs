import { createHash } from 'node:crypto';
import { exactReference } from './asset-publication.mjs';
import { WitnessError } from './protocol.mjs';

const fail = code => { throw new WitnessError(code); };
const destroy = body => { try { body?.destroy?.(); } catch { /* best-effort stream teardown */ } };

// A store may ignore its AbortSignal. Stop waiting anyway and tear down a GET
// body that arrives after cancellation; never expose an underlying exception.
function untilAbort(promise, signal, lateValue) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const abort = () => { if (!settled) { settled = true; reject(new WitnessError('ASSET_OBJECT_ABORTED')); } };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(value => {
      if (settled) { lateValue?.(value); return; }
      settled = true; signal.removeEventListener('abort', abort); resolve(value);
    }, error => {
      if (settled) return;
      settled = true; signal.removeEventListener('abort', abort); reject(error);
    });
  });
}

function sameMetadata(value, reference) {
  return value && value.versionId === reference.versionId &&
    value.contentLength === reference.size && value.sha256 === reference.sha256 &&
    value.encryption === reference.encryption &&
    (value.kmsKeyId ?? null) === reference.keyId;
}

/** onChunk is an isolated, trusted staging writer, not authorization to release bytes. */
export async function verifyExactObject(store, reference, options) {
  let ref;
  try { ref = exactReference(reference); } catch { fail('ASSET_REFERENCE_INVALID'); }
  try {
    if (!options || typeof options.region !== 'string' ||
        (options.onChunk !== undefined && typeof options.onChunk !== 'function') ||
        (options.signal !== undefined && !(options.signal instanceof AbortSignal)) ||
        !store || typeof store.head !== 'function' || typeof store.get !== 'function') fail('ASSET_OBJECT_INPUT_INVALID');
    if (store.bucket !== ref.bucket || options.region !== ref.region) fail('ASSET_OBJECT_SCOPE');
  } catch (error) {
    if (error instanceof WitnessError && ['ASSET_OBJECT_INPUT_INVALID', 'ASSET_OBJECT_SCOPE'].includes(error.code)) throw error;
    fail('ASSET_OBJECT_INPUT_INVALID');
  }

  const timeout = AbortSignal.timeout(16000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  let body;
  const abortBody = () => destroy(body);
  signal.addEventListener('abort', abortBody, { once: true });
  try {
    if (signal.aborted) fail('ASSET_OBJECT_ABORTED');
    let head;
    try { head = await untilAbort(Promise.resolve().then(() => {
      if (signal.aborted) fail('ASSET_OBJECT_ABORTED');
      return store.head({ key: ref.key, versionId: ref.versionId, signal });
    }), signal); }
    catch { fail(signal.aborted ? 'ASSET_OBJECT_ABORTED' : 'ASSET_OBJECT_UNAVAILABLE'); }
    if (!sameMetadata(head, ref)) fail('ASSET_OBJECT_MISMATCH');

    let object;
    try {
      object = await untilAbort(Promise.resolve().then(() => {
        if (signal.aborted) fail('ASSET_OBJECT_ABORTED');
        return store.get({ key: ref.key, versionId: ref.versionId, signal });
      }), signal,
        value => destroy(value?.body));
    } catch { fail(signal.aborted ? 'ASSET_OBJECT_ABORTED' : 'ASSET_OBJECT_UNAVAILABLE'); }
    body = object?.body;
    if (!sameMetadata(object, ref) || !body || typeof body.destroy !== 'function' ||
        typeof body[Symbol.asyncIterator] !== 'function') fail('ASSET_OBJECT_MISMATCH');

    const hash = createHash('sha256');
    let size = 0;
    const iterator = body[Symbol.asyncIterator]();
    for (;;) {
      let item;
      try { item = await untilAbort(Promise.resolve().then(() => iterator.next()), signal); }
      catch { fail(signal.aborted ? 'ASSET_OBJECT_ABORTED' : 'ASSET_OBJECT_UNAVAILABLE'); }
      if (item.done) break;
      if (!(item.value instanceof Uint8Array)) fail('ASSET_OBJECT_MISMATCH');
      const chunk = Buffer.from(item.value.buffer, item.value.byteOffset, item.value.byteLength);
      size += chunk.length;
      if (size > ref.size) fail('ASSET_OBJECT_MISMATCH');
      hash.update(chunk);
      if (options.onChunk) {
        try { await untilAbort(Promise.resolve().then(() => {
          if (signal.aborted) fail('ASSET_OBJECT_ABORTED');
          return options.onChunk(chunk);
        }), signal); }
        catch { fail(signal.aborted ? 'ASSET_OBJECT_ABORTED' : 'ASSET_OBJECT_STAGING_FAILED'); }
      }
    }
    if (signal.aborted) fail('ASSET_OBJECT_ABORTED');
    if (size !== ref.size || hash.digest('hex') !== ref.sha256) fail('ASSET_OBJECT_MISMATCH');
    return { reference: ref, size };
  } catch (error) {
    destroy(body);
    if (error instanceof WitnessError && /^ASSET_[A-Z0-9_]+$/.test(error.code)) throw error;
    fail('ASSET_OBJECT_UNAVAILABLE');
  } finally {
    signal.removeEventListener('abort', abortBody);
  }
}
