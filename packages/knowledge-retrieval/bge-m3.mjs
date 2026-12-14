import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Tokenizer } from '@huggingface/tokenizers';
import profile from './bge-m3-profile.json' with { type: 'json' };

export { profile };
export const embeddingRevision = Object.values(profile.files).join(':');
const batchSize = 8;

export async function createBgeM3(directory, ort, threads = 2) {
  const modelName = 'onnx/model_int8.onnx';
  const modelPath = join(directory, modelName);
  const tokenizerFiles = ['tokenizer.json', 'tokenizer_config.json'];
  const tokenizerData = await Promise.all(tokenizerFiles.map(async name => {
    const data = await readFile(join(directory, name));
    if (createHash('sha256').update(data).digest('hex') !== profile.files[name]) {
      throw new Error('BGE_TOKENIZER_CHECKSUM');
    }
    return JSON.parse(data);
  }));
  const modelHash = createHash('sha256');
  for await (const chunk of createReadStream(modelPath)) modelHash.update(chunk);
  if (modelHash.digest('hex') !== profile.files[modelName]) throw new Error('BGE_MODEL_CHECKSUM');
  const tokenizer = new Tokenizer(...tokenizerData);
  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'], intraOpNumThreads: threads, interOpNumThreads: 1,
    graphOptimizationLevel: 'all',
  });
  let tail = Promise.resolve();

  async function run(encoded) {
    const length = Math.max(...encoded.map(ids => ids.length));
    const dimensions = [encoded.length, length];
    const ids = new BigInt64Array(encoded.length * length).fill(1n);
    const mask = new BigInt64Array(ids.length);
    encoded.forEach((sequence, row) => sequence.forEach((value, column) => {
      ids[row * length + column] = BigInt(value);
      mask[row * length + column] = 1n;
    }));
    const inputs = {
      input_ids: new ort.Tensor('int64', ids, dimensions),
      attention_mask: new ort.Tensor('int64', mask, dimensions),
    };
    if (session.inputNames.includes('token_type_ids')) {
      inputs.token_type_ids = new ort.Tensor('int64', new BigInt64Array(ids.length), dimensions);
    }
    const { last_hidden_state: hidden } = await session.run(inputs);
    return encoded.map((_, row) => {
      const offset = row * length * profile.dimensions;
      const vector = Float32Array.from(hidden.data.subarray(offset, offset + profile.dimensions));
      const norm = Math.hypot(...vector);
      if (!Number.isFinite(norm) || !norm) throw new Error('BGE_VECTOR_INVALID');
      return vector.map(component => component / norm);
    });
  }

  return {
    embed(texts, signal) {
      const result = tail.then(async () => {
        const vectors = [];
        let tokens = 0;
        for (let position = 0; position < texts.length; position += batchSize) {
          signal?.throwIfAborted();
          const batch = texts.slice(position, position + batchSize).map(text => tokenizer.encode(text).ids);
          if (batch.some(ids => ids.length > profile.maxTokens)) throw new Error('BGE_INPUT_TOO_LONG');
          tokens += batch.reduce((count, ids) => count + ids.length, 0);
          vectors.push(...await run(batch));
        }
        return { vectors, tokens };
      });
      tail = result.catch(() => {});
      return result;
    },
    async close() {
      await tail;
      await session.release();
    },
  };
}
