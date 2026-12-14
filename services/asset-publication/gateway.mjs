import { createHash, randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { assetInput, assetAccessContext, decisionFact, exactReference, gatewayIdentitySchema, MAX_RELEASE_BYTES, projectionBinding, referenceDigest } from '../../packages/recovery-witness/asset-publication.mjs';
import { verifyAssetRequestAcceptance } from '../../packages/recovery-witness/asset-acceptance.mjs';
import { verifyExactObject } from '../../packages/recovery-witness/exact-object.mjs';
import { digest, WitnessError } from '../../packages/recovery-witness/protocol.mjs';

const fail = code => { throw new WitnessError(code); };
const safeAssetError = error => error instanceof WitnessError && /^ASSET_[A-Z0-9_]{1,84}$/.test(error.code);

function untilAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const abort = () => { if (!settled) { settled = true; reject(new WitnessError('ASSET_GATEWAY_CLOSED')); } };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(value => {
      if (settled) return;
      settled = true; signal.removeEventListener('abort', abort); resolve(value);
    }, error => {
      if (settled) return;
      settled = true; signal.removeEventListener('abort', abort); reject(error);
    });
  });
}

// Every external wait is bounded, even if a supplied callback ignores shutdown.
const waitSignal = shutdown => AbortSignal.any([shutdown, AbortSignal.timeout(16000)]);
const fields = value => ({
  realm: value.realm, owner: value.owner, intentId: value.intentId,
  decisionId: value.decisionId, semanticSlot: value.semanticSlot,
  requestHash: value.requestHash, contentHash: value.contentHash, size: value.size,
  purpose: value.purpose, storage: { ...value.storage }, state: value.state, reference: exactReference(value.reference),
  prepareId: value.prepareId, projectionDigest: value.projectionDigest,
  ...(Object.hasOwn(value, 'publishNotAfterMs') ? { publishNotAfterMs: value.publishNotAfterMs } : {}),
  ...(value.authorization ? { authorization: { ...value.authorization }, lifecycle: { ...value.lifecycle } } : {}),
  ...(value.predecessor ? { predecessor: { ...value.predecessor } } : {}),
});

function committed(value, identity, intentId) {
  try {
    if (!value || value.state !== 'COMMITTED' || value.realm !== identity.realm ||
        value.owner !== identity.owner || value.intentId !== intentId) fail('ASSET_PROJECTION_MISMATCH');
    decisionFact({ realm: value.realm, owner: value.owner, decisionId: value.decisionId,
      semanticSlot: value.semanticSlot, requestHash: value.requestHash, contentHash: value.contentHash,
      size: value.size, purpose: value.purpose, storage: value.storage,
      ...(value.authorization ? { authorization: value.authorization } : {}),
      ...(value.predecessor ? { predecessor: value.predecessor } : {}),
      ...(Object.hasOwn(value, 'publishNotAfterMs') ? { publishNotAfterMs: value.publishNotAfterMs } : {}) });
    if (value.authorization && (!Number.isSafeInteger(value.lifecycle?.revision) || value.lifecycle.revision < 1 || value.lifecycle.deleted !== false))
      fail('ASSET_LIFECYCLE_FENCED');
    assetInput('asset.decide', { realm: value.realm, owner: value.owner, intentId: value.intentId,
      terminal: 'COMMITTED', prepareId: value.prepareId, projectionDigest: value.projectionDigest });
    const snapshot = fields(value);
    if (!snapshot.prepareId || !snapshot.projectionDigest || snapshot.contentHash !== snapshot.reference.sha256 ||
        snapshot.size !== snapshot.reference.size || snapshot.storage.bucket !== snapshot.reference.bucket ||
        snapshot.storage.region !== snapshot.reference.region || !snapshot.reference.key.startsWith(snapshot.storage.keyPrefix) ||
        digest(projectionBinding(snapshot)) !== snapshot.projectionDigest)
      fail('ASSET_PROJECTION_MISMATCH');
    return snapshot;
  } catch { fail('ASSET_PROJECTION_MISMATCH'); }
}

/** The caller must admit identity() through a separate asset-decision principal. */
export function createPublicationGateway(config) {
  if (!config || typeof config !== 'object') fail('ASSET_GATEWAY_INPUT_INVALID');
  let realm, owner, principalId, witness, store, region, spoolDirectory, publication, rootTrust;
  try { ({ realm, owner, principalId, witness, store, region, spoolDirectory, publication, rootTrust } = config); }
  catch { fail('ASSET_GATEWAY_INPUT_INVALID'); }
  const incarnation = randomUUID();
  let normalized;
  try { normalized = gatewayIdentitySchema.parse({ realm, owner, gatewayId: principalId, incarnation }); }
  catch { fail('ASSET_GATEWAY_INPUT_INVALID'); }
  const identity = { realm: normalized.realm, owner: normalized.owner, gatewayId: normalized.gatewayId, incarnation };
  const access = config.access === undefined ? undefined : Object.freeze(assetAccessContext(config.access));
  if (!witness || typeof witness.call !== 'function' || !store || typeof region !== 'string' ||
      typeof spoolDirectory !== 'string' || !spoolDirectory || typeof publication !== 'function' ||
      !rootTrust || typeof rootTrust.rootId !== 'string' || typeof rootTrust.publicKey !== 'string') fail('ASSET_GATEWAY_INPUT_INVALID');
  const trustedRoot = { rootId: rootTrust.rootId, publicKey: rootTrust.publicKey };
  const shutdown = new AbortController();
  let epoch = null;
  let leaseNotAfterMs = null;
  let active = null;
  let opening = null;

  async function call(action, body, signal = shutdown.signal) {
    const bounded = waitSignal(signal);
    try { return await untilAbort(Promise.resolve().then(() => {
      if (bounded.aborted) fail('ASSET_GATEWAY_CLOSED');
      return witness.call(action, body, randomUUID());
    }), bounded); }
    catch (error) {
      if (signal.aborted) fail('ASSET_GATEWAY_CLOSED');
      if (safeAssetError(error) && error.code !== 'ASSET_GATEWAY_CLOSED') throw new WitnessError(error.code);
      fail('ASSET_WITNESS_UNAVAILABLE');
    }
  }
  async function lookup(intentId, projection, serviceEpoch) {
    const current = await call('asset.lookup', { realm: identity.realm, owner: identity.owner, intentId, ...(access ? { access } : {}) });
    const actual = committed(current, identity, intentId);
    if (current.serviceEpoch !== serviceEpoch || digest(actual) !== digest(projection)) fail('ASSET_PROJECTION_MISMATCH');
    return actual;
  }
  async function run(intentId, sink, serviceEpoch) {
    let file, path, readScope, primaryError, result, cleanupFailed = false;
    try {
      const input = assetInput('asset.lookup', { realm: identity.realm, owner: identity.owner, intentId });
      intentId = input.intentId;
      let visible;
      const boundedPublication = waitSignal(shutdown.signal);
      try { visible = await untilAbort(Promise.resolve().then(() => {
        if (boundedPublication.aborted) fail('ASSET_GATEWAY_CLOSED');
        return publication(intentId);
      }), boundedPublication); }
      catch { fail(shutdown.signal.aborted ? 'ASSET_GATEWAY_CLOSED' : 'ASSET_PUBLICATION_UNAVAILABLE'); }
      const projection = committed(visible, identity, intentId);
      if (Boolean(projection.authorization) !== Boolean(access)) fail('ASSET_AUTHORIZATION_REQUIRED');
      await lookup(intentId, projection, serviceEpoch);
      if (shutdown.signal.aborted) fail('ASSET_GATEWAY_CLOSED');

      path = join(spoolDirectory, `asset-${randomUUID()}.tmp`);
      try { file = await open(path, 'wx+', 0o600); }
      catch { path = undefined; fail('ASSET_STAGING_FAILED'); }
      let position = 0;
      const blocks = [];
      const stagedHash = createHash('sha256');
      let blockHash = createHash('sha256'), blockLength = 0;
      await verifyExactObject(store, projection.reference, { region, signal: shutdown.signal, onChunk: async chunk => {
        // Bind each in-memory block digest to the same verified object even
        // when the source stream splits chunks at arbitrary byte boundaries.
        stagedHash.update(chunk);
        for (let at = 0; at < chunk.length;) {
          const length = Math.min(MAX_RELEASE_BYTES - blockLength, chunk.length - at);
          blockHash.update(chunk.subarray(at, at + length));
          blockLength += length; at += length;
          if (blockLength === MAX_RELEASE_BYTES) {
            blocks.push(blockHash.digest('hex'));
            blockHash = createHash('sha256'); blockLength = 0;
          }
        }
        let written = 0;
        while (written < chunk.length) {
          const write = await file.write(chunk, written, chunk.length - written, position);
          if (!write.bytesWritten) fail('ASSET_STAGING_FAILED');
          written += write.bytesWritten; position += write.bytesWritten;
        }
      } });
      if (blockLength) blocks.push(blockHash.digest('hex'));
      if (position !== projection.size || stagedHash.digest('hex') !== projection.reference.sha256 ||
          blocks.length !== Math.ceil(projection.size / MAX_RELEASE_BYTES)) fail('ASSET_STAGING_MISMATCH');
      if (shutdown.signal.aborted) fail('ASSET_GATEWAY_CLOSED');
      await lookup(intentId, projection, serviceEpoch);

      const readId = randomUUID();
      const base = { realm: identity.realm, owner: identity.owner, intentId, readId, incarnation, serviceEpoch,
        ...(projection.authorization ? { access, lifecycleRevision: projection.lifecycle.revision } : {}) };
      const refDigest = referenceDigest(projection.reference);
      readScope = base;
      const opened = await call('asset.read.open', { ...base, referenceDigest: refDigest });
      if (opened?.readId !== readId || opened.state !== 'OPEN' || opened.nextSequence !== 0 ||
          opened.nextOffset !== 0 || opened.release !== false) fail('ASSET_READ_OPEN_UNKNOWN');

      for (let offset = 0, sequence = 0; offset < projection.size; sequence++) {
        if (shutdown.signal.aborted) fail('ASSET_GATEWAY_CLOSED');
        if (Date.now() >= leaseNotAfterMs) fail('ASSET_GATEWAY_LEASE_EXPIRED');
        const length = Math.min(MAX_RELEASE_BYTES, projection.size - offset);
        const bytes = Buffer.allocUnsafe(length);
        let loaded = 0;
        while (loaded < length) {
          let part;
          try { part = await file.read(bytes, loaded, length - loaded, offset + loaded); }
          catch { fail('ASSET_STAGING_FAILED'); }
          if (!part.bytesRead) fail('ASSET_STAGING_FAILED');
          loaded += part.bytesRead;
        }
        // The approved bytes are this independent buffer, never a later file
        // reread. Detect staging changes before consuming release authority.
        if (createHash('sha256').update(bytes).digest('hex') !== blocks[sequence]) fail('ASSET_STAGING_MISMATCH');
        if (shutdown.signal.aborted) fail('ASSET_GATEWAY_CLOSED');
        const body = { ...base, referenceDigest: refDigest, sequence, offset, length };
        const commandId = randomUUID();
        let response;
        const bounded = waitSignal(shutdown.signal);
        try {
          response = await untilAbort(Promise.resolve().then(() => {
            if (bounded.aborted) fail('ASSET_GATEWAY_CLOSED');
            return witness.call('asset.read.consume', body, commandId);
          }), bounded);
        } catch (error) {
          // Explicit authenticated ASSET denials are definitive. All lost or
          // invalid replies are unknown; never retry the consume or the block.
          if (!shutdown.signal.aborted && safeAssetError(error) && error.code !== 'ASSET_GATEWAY_CLOSED') throw new WitnessError(error.code);
          fail('ASSET_RELEASE_UNKNOWN');
        }
        if (shutdown.signal.aborted || response?.release !== true || response.readId !== readId ||
            response.sequence !== sequence || response.offset !== offset || response.length !== length)
          fail('ASSET_RELEASE_UNKNOWN');
        verifyAssetRequestAcceptance(response.acceptance, { realm: identity.realm,
          commandKey: digest([identity.realm, identity.gatewayId, 'asset.read.consume', commandId]),
          requestHash: digest({ action: 'asset.read.consume', body }), notAfterMs: leaseNotAfterMs }, trustedRoot);
        try {
          await untilAbort(Promise.resolve().then(() => {
            if (shutdown.signal.aborted) fail('ASSET_GATEWAY_CLOSED');
            return sink.write({ readId, sequence, offset, bytes });
          }), waitSignal(shutdown.signal));
        } catch { fail('ASSET_DELIVERY_UNKNOWN'); }
        offset += length;
      }
      result = { readId, size: projection.size };
    } catch (error) {
      primaryError = safeAssetError(error) ? new WitnessError(error.code) : new WitnessError('ASSET_GATEWAY_FAILED');
    } finally {
      if (readScope) {
        try {
          // Cleanup is still attempted after shutdown, with an independent bound.
          const closeSignal = AbortSignal.timeout(5000);
          const closed = await untilAbort(Promise.resolve().then(() => witness.call('asset.read.close', readScope, randomUUID())), closeSignal);
          if (closed?.readId !== readScope.readId || closed.state !== 'CLOSED' || closed.release !== false)
            fail('ASSET_READ_CLOSE_UNKNOWN');
        } catch { primaryError ??= new WitnessError('ASSET_READ_CLOSE_UNKNOWN'); }
      }
      if (file) { try { await file.close(); } catch { cleanupFailed = true; } }
      if (path) { try { await unlink(path); } catch { cleanupFailed = true; } }
    }
    if (cleanupFailed) fail('ASSET_STAGING_CLEANUP_FAILED');
    if (primaryError) throw primaryError;
    return result;
  }

  return {
    identity: () => ({ ...identity }),
    async open() {
      if (shutdown.signal.aborted) fail('ASSET_GATEWAY_CLOSED');
      if (active || opening) fail('ASSET_GATEWAY_BUSY');
      epoch = null;
      const task = (async () => {
        const response = await call('asset.gateway.open', { realm: identity.realm, owner: identity.owner, incarnation, ...(access ? { access } : {}) });
        if (shutdown.signal.aborted) fail('ASSET_GATEWAY_CLOSED');
        if (response?.incarnation !== incarnation || response.release !== false ||
            !Number.isSafeInteger(response.serviceEpoch) || response.serviceEpoch < 1 ||
            !Number.isSafeInteger(response.gatewayNotAfterMs)) fail('ASSET_GATEWAY_OPEN_INVALID');
        if (Date.now() >= response.gatewayNotAfterMs) fail('ASSET_GATEWAY_LEASE_EXPIRED');
        epoch = response.serviceEpoch;
        leaseNotAfterMs = response.gatewayNotAfterMs;
        return epoch;
      })();
      opening = task;
      try { return await task; } finally { if (opening === task) opening = null; }
    },
    async release(intentId, sink) {
      if (shutdown.signal.aborted) fail('ASSET_GATEWAY_CLOSED');
      if (!epoch) fail('ASSET_GATEWAY_NOT_OPEN');
      if (active || opening) fail('ASSET_GATEWAY_BUSY');
      if (!sink || typeof sink.write !== 'function') fail('ASSET_GATEWAY_INPUT_INVALID');
      const task = run(intentId, sink, epoch);
      active = task;
      try { return await task; } finally { if (active === task) active = null; }
    },
    async close() {
      shutdown.abort();
      await Promise.allSettled([active, opening].filter(Boolean));
    },
  };
}
