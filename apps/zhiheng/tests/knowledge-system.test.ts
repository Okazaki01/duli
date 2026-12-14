import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server/app';
import {platformKnowledge} from '../../../services/api/src/platform-knowledge';
import {publicKnowledgeCapability} from '../../../packages/contracts/src/platform-knowledge';
import {createControlScopeAdmission} from '../../../services/api/src/deployment/admission';

test('only explicit public queries reach the upstream search API; publication and return scope are enforced',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'duli-public-config-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const keyFile=join(dir,'reader.txt');writeFileSync(keyFile,'fixture-only-reader');
  const requests:{path?:string;body:any;method?:string}[]=[];
  const upstream=createServer(async(req,res)=>{
    let text='';for await(const part of req)text+=part;
    assert.equal(req.headers['x-api-key'],'fixture-only-reader');
    requests.push({path:req.url,method:req.method,body:JSON.parse(text)});
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({success:true,data:['published-id','unpublished-id',undefined].map((scope,i)=>({
      knowledge_base_id:scope,knowledge_id:'doc'+i,id:'chunk'+i,knowledge_title:'测试资料',content:'片段'+i,
    }))}));
  });
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');t.after(()=>new Promise<void>(ok=>upstream.close(()=>ok())));
  const address=upstream.address();assert.ok(address&&typeof address==='object');
  const service=platformKnowledge({DULI_PUBLIC_WEKNORA_ORIGIN:'http://127.0.0.1:'+address.port,DULI_PUBLIC_WEKNORA_KEY_FILE:keyFile,
    DULI_PUBLIC_WEKNORA_LIBRARIES:JSON.stringify([{id:'rules',name:'已发布资料',upstreamId:'published-id'}])});
  assert.deepEqual(service.catalog(),{libraries:[{id:'rules',name:'已发布资料'}]});
  await assert.rejects(service.search({libraryId:'other',query:'查询'}));
  await assert.rejects(service.search({libraryId:'rules',query:'查询',knowledge_ids:['extra-file']}));
  assert.equal(requests.length,0);
  const result=await service.search({libraryId:'rules',query:'受控测试'});
  assert.equal(result.hits.length,1);assert.equal(result.hits[0].documentId,'doc0');
  assert.deepEqual(requests,[{path:'/api/v1/knowledge-search',method:'POST',body:{
    query:'受控测试',knowledge_base_ids:['published-id'],match_count:8,rerank:{enabled:false},
  }}]);
  assert.equal(platformKnowledge({}).enabled,false);
});

test('retired shared uploads are unreachable and only explicit public search reaches the account transport',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'duli-kb-app-')),port=5432,host='127.0.0.1:'+port;
  const calls:string[]=[],who=randomUUID(),loginUser={id:who,displayName:'本机测试',email:'fixture@example.test'};
  let published=false;
  const app=await createApp({dataPath:join(dir,'study.db'),vaultKey:randomBytes(32),port,desktopToken:'test-desktop',
    accountTransport:async(url,init)=>{
      const path=new URL(String(url)).pathname;calls.push(path+' '+String(init?.body??''));
      if(path.endsWith('/health'))return Response.json({examSystem:'CN_CPA',phase:'P1',apiProtocol:'duli-account-v1',capabilities:published?[publicKnowledgeCapability]:[]});
      if(path.endsWith('/auth/login'))return Response.json({user:loginUser,csrfToken:'f'.repeat(32)},{headers:{'set-cookie':'cpa_session='+'1'.repeat(64)+'; HttpOnly'}});
      if(path.endsWith('/public-knowledge/catalog'))return Response.json({libraries:[{id:'rules',name:'公开资料'}]});
      if(path.endsWith('/public-knowledge/search'))return Response.json({hits:[{documentId:'doc',fragmentId:'c1',title:'来源',text:'公开内容'}]});
      throw Error('Unexpected remote path');
    }});
  t.after(async()=>{await app.close();rmSync(dir,{force:true,recursive:true});});
  const headers={host,origin:'http://'+host,'x-desktop-session':'test-desktop'};
  const base='/api/knowledge-system/private';
  assert.equal((await app.inject({method:'GET',url:base,headers:{host}})).statusCode,401);
  const catalog=await app.inject({method:'GET',url:base,headers});
  assert.equal(catalog.statusCode,404);
  const sentinel='private-'+randomUUID();
  const saved=await app.inject({method:'POST',url:base+'/libraries/old/documents?name=private.txt',headers:{...headers,'content-type':'application/octet-stream'},payload:Buffer.from(sentinel)});
  assert.notEqual(saved.statusCode,200);
  assert.equal((await app.inject({method:'POST',url:'/api/knowledge-system/native/open',headers,payload:{view:'personal'}})).statusCode,401);
  const pub='/api/account/public-knowledge';
  assert.equal((await app.inject({method:'GET',url:pub,headers})).json().status,'signed-out');
  assert.equal(calls.length,0);
  const login=await app.inject({method:'POST',url:'/api/account/login',headers,payload:{email:'reader@example.test',password:'fixture-pass'}});
  assert.equal(login.statusCode,200);const scoped={...headers,'x-account-id':who};
  assert.equal((await app.inject({method:'GET',url:pub,headers:scoped})).json().status,'closed');
  published=true;
  assert.equal((await app.inject({method:'GET',url:pub,headers:scoped})).json().status,'published');
  const res=await app.inject({method:'POST',url:pub+'/search',headers:scoped,payload:{libraryId:'rules',query:'公共查询'}});
  assert.equal(res.statusCode,200);assert.equal(res.json().hits[0].text,'公开内容');
  assert.ok(calls.every(c=>!c.includes(sentinel)&&!c.includes('private.txt')));
  assert.equal((await app.inject({method:'POST',url:pub+'/upload',headers:scoped,payload:{file:'x'}})).statusCode,404);
});

test('the account pilot opens only the two public read operations when explicitly configured',()=>{
  function allowed(scope:'account-learning'|'account-notes', enabled:boolean, method:string,path:string){
    let passed=false;
    const res={locals:{requestId:'check'},setHeader(){},status(){return this;},json(){return this;},end(){return this;}};
    createControlScopeAdmission(scope,enabled)({path,method,resume() {}} as any,res as any,()=>{passed=true;});
    return passed;
  }
  const root='/api/v1/public-knowledge';
  assert.equal(allowed('account-learning',false,'GET',root+'/catalog'),false);
  assert.equal(allowed('account-notes',true,'GET',root+'/catalog'),false);
  assert.equal(allowed('account-learning',true,'GET',root+'/catalog'),true);
  assert.equal(allowed('account-learning',true,'POST',root+'/search'),true);
  assert.equal(allowed('account-learning',true,'POST',root+'/upload'),false);
});
