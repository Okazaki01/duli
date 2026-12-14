import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { z } from 'zod';
import { publicLibrarySchema, publicSearchSchema } from '../../../packages/contracts/src/platform-knowledge';
import { fail } from './identity';

const publishedLibraries = z.array(publicLibrarySchema.extend({ upstreamId: z.string().trim().min(1).max(160) })).min(1).max(100);
const resultSchema = z.object({ success: z.literal(true), data: z.array(z.object({
  knowledge_base_id:z.string().optional(), knowledge_id:z.string(), id:z.string(), content:z.string(),
  knowledge_title:z.string().nullish(), knowledge_filename:z.string().nullish(),
})).nullable() });

function serviceOrigin(raw: string) {
  const url = new URL(raw);
  const privateHttp = url.protocol === 'http:' && (
    url.hostname === '[::1]' || /^[a-z][a-z0-9-]*$/i.test(url.hostname) ||
    (isIP(url.hostname) === 4 && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(url.hostname)));
  if ((!privateHttp && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw Error('PUBLIC_KB_ORIGIN');
  return url.origin;
}
async function readResults(response: Response) {
  // Cap upstream data before decoding; users only receive short quotations from published libraries.
  const reader = response.body?.getReader();
  if (!reader) return fail(502,'PUBLIC_KB_RESPONSE','公共库没有返回检索结果。');
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read(); if (done) break;
      bytes += value.byteLength;
      if (bytes > 2 * 1024 * 1024) return fail(502,'PUBLIC_KB_RESPONSE','公共库的返回内容过大。');
      chunks.push(value);
    }
    return resultSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
}

/** Only the platform operator supplies the WeKnora service, published library IDs and retrieval credential. */
export function platformKnowledge(env: NodeJS.ProcessEnv, transport: typeof fetch = fetch) {
  const url = env.DULI_PUBLIC_WEKNORA_ORIGIN, list = env.DULI_PUBLIC_WEKNORA_LIBRARIES, keyFile = env.DULI_PUBLIC_WEKNORA_KEY_FILE;
  let origin = '', libraries: z.infer<typeof publishedLibraries> = [];
  if (url && list && keyFile) {
    try {
      origin = serviceOrigin(url); libraries = publishedLibraries.parse(JSON.parse(list));
      if (new Set(libraries.map(l=>l.id)).size !== libraries.length || new Set(libraries.map(l=>l.upstreamId)).size !== libraries.length) throw Error('duplicate');
    } catch { throw Error('PUBLIC_KB_CONFIG_INVALID'); }
  } else if (url || list || keyFile) throw Error('PUBLIC_KB_CONFIG_INCOMPLETE');
  const enabled = libraries.length > 0;
  const unavailable = () => fail(503,'PUBLIC_KB_CLOSED','平台公共库尚未开放。');
  let running = 0;
  return {
    enabled,
    catalog() {
      if (!enabled) return unavailable();
      return {libraries:libraries.map(({id,name})=>({id,name}))};
    },
    async search(input: unknown) {
      const {libraryId,query} = publicSearchSchema.parse(input);
      if (!enabled || !keyFile) return unavailable();
      const library = libraries.find(l=>l.id===libraryId);
      if (!library) return fail(404,'PUBLIC_KB_NOT_PUBLISHED','这个知识库尚未发布。');
      if (running >= 2) return fail(429,'PUBLIC_KB_BUSY','公共库正在查资料，请稍后再试。');
      running++;
      try {
        const key = readFileSync(keyFile,'utf8').trim();
        if (!key || key.length > 8192 || /\s/.test(key)) throw Error('PUBLIC_KB_KEY');
        const response = await transport(origin+'/api/v1/knowledge-search',{
          method:'POST',redirect:'error',credentials:'omit',signal:AbortSignal.timeout(12000),
          headers:{'X-API-Key':key,'Content-Type':'application/json',Accept:'application/json'},
          body:JSON.stringify({query,knowledge_base_ids:[library.upstreamId],match_count:8,rerank:{enabled:false}}),
        });
        if (!response.ok) { await response.body?.cancel(); throw Error('PUBLIC_KB_UPSTREAM'); }
        const result = await readResults(response);
        const hits = (result.data??[]).filter(h=>h.knowledge_base_id === library.upstreamId && h.knowledge_id.length>0 &&
          h.knowledge_id.length<=160 && h.id.length>0 && h.id.length<=160 && h.content.trim()).slice(0,8)
          .map(h=>({documentId:h.knowledge_id,fragmentId:h.id,title:(h.knowledge_title||h.knowledge_filename||'公共资料').slice(0,500),text:h.content.slice(0,1600)}));
        return {hits};
      } catch { return fail(503,'PUBLIC_KB_UNAVAILABLE','公共资料服务暂时无法查询，请稍后重试。'); }
      finally {running--;}
    },
  };
}
