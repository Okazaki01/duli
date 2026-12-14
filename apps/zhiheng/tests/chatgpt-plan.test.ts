import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {createPlanSession, type PlanPorts} from '../server/modules/chatgpt-plan/session';
import {createStore} from '../server/storage';
import {gatewayService, type StoredProvider} from '../server/modules/model-gateway';
import {ResponsesStreamCollector} from '../server/modules/model-gateway/responses-stream';

const issuer='https://auth.openai.com', scope='openid resource.invoke chatgpt.tokens.use.direct offline_access';
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const enc=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
function fixture(inference?: (init:RequestInit) => Response) {
  let file:string|null=null,login:URL,refreshes=0,revocations=0;
  const input={scopes:scope,nonce:undefined as string|undefined,client:'oaiapp_test1',sub:'fixture-subject',ttl:3600};
  const ports:PlanPorts={load:()=>file,save:v=>{file=v;},openBrowser:async v=>{login=new URL(v);},
    fetch:async (url,init)=>{
      const u=new URL(String(url)), body=init?.body as URLSearchParams;
      if (u.href==='https://api.openai.com/v1/responses' && inference) return inference(init!);
      if (u.pathname.endsWith('/jwks.json')) return Response.json({keys:[{...publicKey.export({format:'jwk'}),kid:'fixture',alg:'RS256'}]});
      if (u.pathname.endsWith('/oauth/revoke')) {revocations++;assert.equal(body.get('token_type_hint'),'refresh_token'); return new Response(null,{status:200});}
      if (u.pathname.endsWith('/oauth/token')) {
        assert.equal(body.get('client_id'),input.client);
        if (body.get('grant_type')==='refresh_token') {
          refreshes++;await new Promise(r=>setImmediate(r));
          return Response.json({token_type:'Bearer',access_token:'rotated-access',refresh_token:'rotated-refresh',expires_in:3600});
        }
        assert.equal(body.get('redirect_uri'),login.searchParams.get('redirect_uri'));
        assert.equal(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'),login.searchParams.get('code_challenge'));
        const now=Math.floor(Date.now()/1000);
        const data=enc({alg:'RS256',kid:'fixture'})+'.'+enc({iss:issuer,sub:input.sub,aud:input.client,nonce:input.nonce??login.searchParams.get('nonce'),
          iat:now,exp:now+900,email:'person@example.test'});
        const jwt=data+'.'+sign('RSA-SHA256',Buffer.from(data),privateKey).toString('base64url');
        return Response.json({scope:input.scopes,token_type:'Bearer',access_token:'initial-access',refresh_token:'initial-refresh',id_token:jwt,expires_in:input.ttl});
      }
      assert.equal(u.href,'https://api.openai.com/v1/models');
      return Response.json({models:[{visibility:'list',slug:'test-model',display_name:'Test Model'},{visibility:'hidden',slug:'hidden'}]});
    }};
  let plan=createPlanSession(ports);
  async function callback(state?:string) {
    const u=new URL(login.searchParams.get('redirect_uri')!);
    u.search=new URLSearchParams({state:state??login.searchParams.get('state')!,code:'fixture-code',client_id:input.client}).toString();
    return fetch(u,{redirect:'error'});
  }
  return {get plan(){return plan;},get login(){return login;},get refreshes(){return refreshes;},get revocations(){return revocations;},
    input,callback,expire(){plan.close();const parsed=JSON.parse(file!);parsed.accounts[0].grant.until=0;file=JSON.stringify(parsed);plan=createPlanSession(ports);}};
}
test('desktop OAuth binds the local callback, per-host registration, identity and independently granted plan scope',async t=>{
  const f=fixture();t.after(()=>f.plan.close());await f.plan.start();
  const host=f.login.searchParams.get('ext_agent_host_id');
  assert.match(host!,/^urn:uuid:/);assert.equal(f.login.searchParams.get('client_id'),'dynamic_agent_client');
  assert.equal((await f.callback('different-attempt')).status,400);assert.equal(f.plan.state().pending,true);
  f.input.nonce='unrelated';assert.equal((await f.callback()).status,400);assert.equal(f.plan.state().issue,'PLAN_IDENTITY');
  assert.equal(f.plan.providers().length,0);f.input.nonce=undefined;f.input.scopes='openid profile';
  await f.plan.start();assert.equal((await f.callback()).status,200);
  const id=f.plan.state().active!, state=f.plan.state();
  assert.equal(state.accounts[0].connected,true);assert.equal(state.accounts[0].canUsePlan,false);assert.deepEqual(state.models,[]);
  assert.doesNotMatch(JSON.stringify(state),/initial-access|initial-refresh|id_token/);
  f.input.scopes=scope;await f.plan.start(id);
  assert.equal(f.login.searchParams.get('client_id'),f.input.client);assert.equal(f.login.searchParams.get('ext_agent_host_id'),host);
  assert.equal(f.login.searchParams.has('agent_name_hint'),false);assert.equal((await f.callback()).status,200);
  const [m]=f.plan.providers();assert.equal(m.model,'test-model');assert.equal(f.plan.providers().length,1);
  f.expire();await Promise.all([f.plan.bearer(m.id),f.plan.bearer(m.id)]);assert.equal(f.refreshes,1);
  await f.plan.disconnect(id);assert.equal(f.revocations,1);assert.equal(f.plan.providers().length,0);
  await assert.rejects(f.plan.bearer(m.id));
});
test('private model follows the normal gateway, uses subscription transport and reports a completed response',async t=>{
  const wire:unknown[]=[];
  const f=fixture(init=>{
      const headers=new Headers(init.headers);
      assert.equal(headers.get('Authorization'),'Bearer initial-access');assert.equal(headers.get('Accept'),'text/event-stream');
      wire.push(JSON.parse(String(init.body)));
      const response={id:'resp_fixture',model:'test-model',status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'完成'}]}],
        usage:{input_tokens:8,output_tokens:2,total_tokens:10}};
      const events=[{type:'response.output_text.delta',delta:'完成'},{type:'response.completed',response}];
      return new Response(events.map(ev=>'data: '+JSON.stringify(ev)+'\n\n').join(''),{headers:{'Content-Type':wire.length===1?'text/event-stream':'application/octet-stream'}});
  });
  t.after(()=>f.plan.close());await f.plan.start();await f.callback();
  const [m]=f.plan.providers(),db=createStore(':memory:');t.after(()=>db.close());
  const gw=gatewayService(db.scope<StoredProvider>('fixture.providers'),db.scope('runs'),randomBytes(32),db,{plan:f.plan});
  assert.equal(gw.list()[0].authMode,'chatgpt-plan');
  const p=gw.previewRequest(m.id,'问题','说明',128);
  const result=await gw.generate(m.id,'问题',undefined,{instruction:'说明',maxOutputTokens:128,expectedRequestHash:p.requestHash});
  assert.deepEqual(wire[0],JSON.parse(p.bodyJson));assert.equal(result.text,'完成');assert.equal(result.usage?.totalTokens,10);
  const chat={messages:[{role:'system' as const,content:'说明'},{role:'user' as const,content:'问题'}],tools:[{type:'function' as const,
    function:{name:'duli_read',description:'read',parameters:{type:'object',properties:{},additionalProperties:false}}}]};
  const b=JSON.parse(gw.previewChatRequest(m.id,chat,128,{harnessEngine:'dsh'}).bodyJson);
  assert.equal(b.input[0].role,'developer');assert.equal(b.tools[0].type,'namespace');assert.equal(b.stream,true);assert.equal(b.store,false);
  assert.ok(!('max_output_tokens' in b));assert.equal(b.tools[0].tools[0].name,'duli_read');
  await gw.generate(m.id,'',undefined,{harnessChat:chat,harnessEngine:'dsh',maxOutputTokens:128});
  assert.deepEqual(wire[1],b);gw.close();
});
test('a plain JSON response on the plan route cannot be mistaken for a completed event',async t=>{
  const f=fixture(()=>Response.json({object:'response',status:'completed'}));
  t.after(()=>f.plan.close());await f.plan.start();await f.callback();
  const [m]=f.plan.providers(),db=createStore(':memory:');t.after(()=>db.close());
  const gateway=gatewayService(db.scope<StoredProvider>('fixture.providers'),db.scope('runs'),randomBytes(32),db,{plan:f.plan});
  await assert.rejects(gateway.generate(m.id,'测试'),/PLAN_NO_STREAM/);gateway.close();
});
test('a plan limit or interrupted response is never shown as completed inference',()=>{
  const c=new ResponsesStreamCollector(undefined,undefined,undefined,true);
  assert.throws(()=>c.push(Buffer.from('data: '+JSON.stringify({type:'response.failed',response:{error:{code:'subscription_sharing_usage_limit_exceeded'}}})+'\n\n')),/PLAN_LIMIT/);
  const incomplete=new ResponsesStreamCollector(undefined,undefined,undefined,true);
  assert.throws(()=>incomplete.push(Buffer.from('data: {"type":"response.incomplete","response":{"status":"incomplete"}}\n\n')),/PLAN_PROTOCOL/);
  assert.throws(()=>new ResponsesStreamCollector(undefined,undefined,undefined,true).finish(),/PROVIDER_STREAM_INCOMPLETE/);
});
