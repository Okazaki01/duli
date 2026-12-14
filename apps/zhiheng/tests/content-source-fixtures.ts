import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { contentPackSchema, type ContentPack } from '../shared/p2-contracts';
import { contentCollectionSchema } from '../shared/content-collections';
import type { ContentSourceCard, SignedContentPacket, WithdrawalStatement } from '../shared/content-sources';
import { contentHash, contentSignatureDomain } from '../server/modules/p2/content-sources';
import { representativePack } from '../server/modules/p2/seed';

export function identity(packIds = ['s74-course'], name = '合成内容来源') {
  const pair = generateKeyPairSync('ed25519');
  const der = Buffer.from(pair.publicKey.export({ type: 'spki', format: 'der' }));
  const card: ContentSourceCard = { format: 'DULI_CONTENT_SOURCE', formatVersion: 1, name,
    publicKey: der.toString('base64url'), fingerprint: createHash('sha256').update(der).digest('hex'), packIds };
  function packet(statement: object): SignedContentPacket {
    const payload = Buffer.from(JSON.stringify(statement));
    return { sourceFingerprint: card.fingerprint, payloadBase64: payload.toString('base64url'),
      signatureBase64: sign(null, Buffer.concat([Buffer.from(contentSignatureDomain), payload]), pair.privateKey).toString('base64url') };
  }
  function collection(packs: ContentPack[]) {
    const contents = contentCollectionSchema.parse({ format: 'DULI_LEARNING_COLLECTION', formatVersion: 1,
      id: randomUUID(), title: '合成签名学习资料', preparedBy: name, createdAt: '2026-11-16T00:00:00.000Z',
      entries: packs.map(value => {
        const pack = contentPackSchema.parse(value);
        return { key: `${pack.id}@${pack.version}`, pack, sha256: contentHash(pack), bytes: Buffer.byteLength(JSON.stringify(pack)) };
      }) });
    return { format: 'DULI_SIGNED_COLLECTION' as const, formatVersion: 1 as const, collection: contents,
      statement: packet({ kind: 'collection', formatVersion: 1, sourceFingerprint: card.fingerprint,
        issuedAt: '2026-11-16T00:00:00.000Z', collectionHash: contentHash(contents),
        entries: contents.entries.map(entry => ({ packKey: entry.key, digest: entry.sha256 })) }) };
  }
  function withdrawal(sequence: number, entries: WithdrawalStatement['entries']) {
    return { format: 'DULI_CONTENT_WITHDRAWALS' as const, formatVersion: 1 as const,
      statement: packet({ kind: 'withdrawals', formatVersion: 1, sourceFingerprint: card.fingerprint,
        sequence, issuedAt: '2026-11-16T01:00:00.000Z', entries }) };
  }
  return { card, packet, collection, withdrawal };
}

export function course(version = 'v1', id = 's74-course') {
  return contentPackSchema.parse({ ...structuredClone(representativePack), id, version });
}
