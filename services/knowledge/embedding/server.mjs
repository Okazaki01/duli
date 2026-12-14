import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import * as ort from 'onnxruntime-node';
import { createBgeM3, profile } from '../../../packages/knowledge-retrieval/bge-m3.mjs';

const engine = await createBgeM3(process.env.BGE_MODEL_DIR, ort, 4);
let inFlight = 0;
function send(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    send(response, 200, { status: 'ready', model: profile.id, dimensions: profile.dimensions });
    return;
  }
  if (request.method !== 'POST' || request.url !== '/v1/embeddings') {
    send(response, 404, { error: 'NOT_FOUND' });
    return;
  }
  if (inFlight >= 8) {
    send(response, 429, { error: 'EMBEDDING_BUSY' });
    request.resume();
    return;
  }
  inFlight++;
  const cancel = new AbortController();
  response.once('close', () => cancel.abort());
  try {
    const payload = await json(request);
    const texts = typeof payload?.input === 'string' ? [payload.input] : payload?.input;
    if (payload?.model !== profile.id || !Array.isArray(texts) ||
        !texts.length || texts.length > 64 || texts.some(text => typeof text !== 'string' || !text.trim())) {
      send(response, 400, { error: 'EMBEDDING_INPUT' });
      return;
    }
    const { vectors, tokens } = await engine.embed(texts, cancel.signal);
    send(response, 200, {
      object: 'list', model: profile.id,
      data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding: Array.from(embedding) })),
      usage: { prompt_tokens: tokens, total_tokens: tokens },
    });
  } catch (error) {
    if (!response.destroyed) {
      if (error.message === 'BGE_INPUT_TOO_LONG' || error instanceof SyntaxError) {
        send(response, 400, { error: 'EMBEDDING_INPUT' });
      } else send(response, 503, { error: 'EMBEDDING_UNAVAILABLE' });
    }
  } finally {
    inFlight--;
  }
});
server.listen(8087, '0.0.0.0', () => console.log('DULI embedding ready'));
