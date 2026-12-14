import { access,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PrivateRuntime } from './native-knowledge';

/** New accounts can import and search immediately, before selecting a chat provider. */
export async function preparePrivateLibrary(runtime:PrivateRuntime,directory:string){
  const marker=join(directory,'duli-library-initialized');
  try{await access(marker);return;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const headers={authorization:'Bearer '+runtime.accessToken,'content-type':'application/json'};
  const url=runtime.origin+'/api/v1/knowledge-bases';
  const list=await fetch(url,{headers});
  if(!list.ok)throw Error('PRIVATE_LIBRARY_LIST_FAILED');
  const {data}=await list.json();
  if(data!=null&&!Array.isArray(data))throw Error('PRIVATE_LIBRARY_LIST_INVALID');
  if(!data?.length){
    const created=await fetch(url,{method:'POST',headers,body:JSON.stringify({
      name:'我的资料',type:'document',embedding_model_id:'d0110001-0000-4000-8000-000000000001',
      indexing_strategy:{vector_enabled:true,keyword_enabled:true},
      chunking_config:{chunk_size:512,chunk_overlap:64,separators:['\n\n','\n','。','；']},
      question_generation_config:{enabled:false},
    })});
    if(!created.ok)throw Error('PRIVATE_LIBRARY_CREATE_FAILED');
  }
  await writeFile(marker,'1\n');
}
