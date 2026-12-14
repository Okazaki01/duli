import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import Fastify from 'fastify';
import type { accountService } from '../server/modules/account';
import { registerNativeKnowledge } from '../server/modules/native-knowledge';

test('native workbench requires DULI, refreshes upstream once before forwarding a write, and changes space on account switch',async t=>{
  const trusted='https://api.duli-ai.cn', app=Fastify();
  let id='',owner=false,session=0, n=0,refresh=0,clear=()=>{};
  const folders:string[]=[],roles:string[]=[];
  const account={
    observeSessionClear(fn:()=>void){clear=fn;return ()=>{};},
    nativeSession:()=>id?{userId:id}:null,connection:()=>({activeOrigin:trusted}),
    syncIdentity:()=>({session:String(session),userId:id}),
    serviceAccess:(_cap:string,_user:string,fn:Function)=>fn({request:async(path:string)=>({data:path==='/auth/me'
      ?{user:{id,displayName:'测试'}}:{accountId:id,role:{active:owner}}})}),
  } as unknown as ReturnType<typeof accountService>;
  const jwt=(exp:number)=>'header.'+Buffer.from(JSON.stringify({exp})).toString('base64url')+'.signature';
  const fresh=jwt(Math.floor(Date.now()/1000)+3600);
  const backend=createServer((req,res)=>{
    assert.equal(req.headers.authorization,'Bearer '+fresh);n++;
    req.resume();req.on('end',()=>res.writeHead(200).end('ok'));
  });
  await new Promise<void>(ok=>backend.listen(0,'127.0.0.1',ok));
  t.after(async()=>{await app.close();backend.closeAllConnections();backend.close();});
  registerNativeKnowledge(app,account,'private',async options=>{
    roles.push(options.role);folders.push(options.directory);
    let token=jwt(1);
    return {origin:'http://127.0.0.1:'+(backend.address() as AddressInfo).port,get accessToken(){return token;},
      refreshAccessToken:async()=>{refresh++;return token=fresh;},close(){}};
  });
  const open=()=>app.inject({method:'POST',url:'/api/knowledge-system/native/open',payload:{view:'personal'}});
  assert.equal((await open()).statusCode,401);
  id='account-one';session++;
  const launch=(await open()).json().url;
  const origin=new URL(launch).origin;
  const started=await fetch(launch);
  const cookie=started.headers.get('set-cookie')!.split(';')[0];
  assert.match(await started.text(),/weknora_token/);
  assert.equal((await fetch(launch)).status,401);
  const headers={origin,cookie,authorization:'Bearer renderer-placeholder'};
  assert.equal((await fetch(origin+'/api/v1/auth/register',{method:'POST',headers})).status,403);
  assert.equal((await fetch(origin+'/api/v1/knowledge-bases',{method:'POST',headers,body:'{}'})).status,200);
  assert.equal(n,1);assert.equal(refresh,1);
  owner=true;
  assert.equal((await fetch(origin+'/api/v1/knowledge-bases',{headers})).status,401);
  clear();session++;id='account-two';
  assert.equal((await open()).statusCode,200);
  assert.notEqual(folders[0],folders[1]);
  assert.deepEqual(roles,['contributor','owner']);
});
