// Run on Windows with the existing, verified local BGE model and ONNX runtime.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { LocalEmbedding, modelDimension, modelName, modelSha256, tokenizerSha256, maxTokens, windowOverlap, queryPrefix } from '../../../../apps/zhiheng/server/modules/retrieval/embedding';

const service = resolve(import.meta.dirname, '..'), workspace = resolve(service, '../../..');
await mkdir(join(service, 'data'), { recursive: true });
const source = await readFile(join(service, 'sources/duli-learning-guide-v1.md'));
const text = source.toString('utf8');
const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const sourceSha256 = sha256(source);
const headings = [...text.matchAll(/^## \[([a-z0-9-]+)\] (.+)$/gm)];
if (headings.length !== 8) throw Error('INTERNAL_SOURCE_INVALID');
const records = headings.map((heading, index) => {
  const start = heading.index! + heading[0].length + 1;
  const end = (headings[index + 1]?.index ?? text.length);
  const passage = text.slice(start, end).trim();
  if (!passage || text.slice(start, start + passage.length) !== passage) throw Error('INTERNAL_SOURCE_INVALID');
  return { id: sha256(`${sourceSha256}:${start}:${start + passage.length}`), title: heading[2], anchor: heading[1],
    text: passage, startOffset: start, endOffset: start + passage.length, sourceSha256,
    sourceId: 'duli-learning-guide-v1', sourceVersion: '1.0.0', sourceTitle: '独砺内部学习指南（试点版）',
    locator: `sources/duli-learning-guide-v1.md#${heading[1]}`, scope: 'duli-internal-guide-v1', subject: 'general',
    year: 2026, validFrom: '2026-01-01', validUntil: '2027-12-31', reviewStatus: 'internal-guide-not-professional-review' };
});
const model = await LocalEmbedding.create(join(workspace, 'assets/models/bge-small-zh-v1.5'), join(workspace, 'apps/zhiheng/.desktop/embedding-runtime'));
try {
  const windows: { recordIndex: number; tokenStart: number; tokenEnd: number }[] = [];
  const encoded: number[][] = [];
  for (const [recordIndex, record] of records.entries()) {
    const parts = model.tokenizer.windows(record.text);
    for (const part of parts.windows) { windows.push({ recordIndex, tokenStart: part.tokenStart, tokenEnd: part.tokenEnd }); encoded.push(part.ids); }
  }
  const vectors: Float32Array[] = [];
  for (let index = 0; index < encoded.length; index += 8) vectors.push(...await model.embedEncoded(encoded.slice(index, index + 8)));
  const bytes = Buffer.alloc(vectors.length * modelDimension * 4);
  vectors.forEach((vector, index) => vector.forEach((value, dimension) => bytes.writeFloatLE(value, (index * modelDimension + dimension) * 4)));
  const corpus = Buffer.from(JSON.stringify(records) + '\n', 'utf8');
  const manifest = { format: 'DULI_INTERNAL_RAG_V1', sourceSha256, corpusSha256: sha256(corpus), vectorSha256: sha256(bytes),
    model: modelName, modelSha256, tokenizerSha256, dimensions: modelDimension, maxTokens, windowOverlap, queryPrefix,
    sourceVersion: '1.0.0', scope: 'duli-internal-guide-v1', recordCount: records.length, windowCount: windows.length, windows };
  await writeFile(join(service, 'data/corpus.json'), corpus);
  await writeFile(join(service, 'data/vectors.f32'), bytes);
  await writeFile(join(service, 'data/manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  process.stdout.write(`Built ${records.length} internal records and ${windows.length} BGE windows.\n`);
} finally { await model.dispose(); }
