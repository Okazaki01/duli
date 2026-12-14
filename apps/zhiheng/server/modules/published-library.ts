import type { FastifyInstance } from 'fastify';
import { AccountError, type accountService } from './account';
import { publicKnowledgeCapability, publicCatalogSchema, publicSearchSchema, publicResultsSchema } from '../../../../packages/contracts/src/platform-knowledge';

export async function searchPublishedLibrary(account: ReturnType<typeof accountService>, input: {libraryId: string; query: string}, expected?: string) {
  const { libraryId, query } = input;
  try {
    return await account.serviceAccess(publicKnowledgeCapability,expected,async ({request})=>
      publicResultsSchema.parse((await request('/public-knowledge/search','POST',{libraryId,query})).data));
  }catch(e){
    if(e instanceof AccountError&&e.code==='NOTE_EXCHANGE_UNAVAILABLE')throw new AccountError(503,'PUBLIC_KB_CLOSED','平台公共库尚未开放。');
    throw e;
  }
}

export function registerPublishedLibrary(app: FastifyInstance, account: ReturnType<typeof accountService>) {
  const route = '/api/account/public-knowledge';
  app.get(route,async req=>{
    const session = account.nativeSession();
    if (!session) return {status:'signed-out',libraries:[]};
    const expected = typeof req.headers['x-account-id'] === 'string' ? req.headers['x-account-id'] : session.userId;
    try {
      const catalog = await account.serviceAccess(publicKnowledgeCapability,expected,async ({request}) =>
        publicCatalogSchema.parse((await request('/public-knowledge/catalog')).data));
      return {status:'published',viewerId:expected,...catalog};
    } catch (e) {
      if(e instanceof AccountError && ['NOTE_EXCHANGE_UNAVAILABLE','PUBLIC_KB_CLOSED'].includes(e.code))return {status:'closed',libraries:[]};
      throw e;
    }
  });
  app.post(route+'/search',async req=>{
    const input=publicSearchSchema.parse(req.body);
    const expected=typeof req.headers['x-account-id']==='string'?req.headers['x-account-id']:undefined;
    return searchPublishedLibrary(account,input,expected);
  });
}
