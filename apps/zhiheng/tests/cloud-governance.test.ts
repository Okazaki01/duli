import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createStore } from '../server/storage';
import { knowledgeService } from '../server/modules/knowledge';
import { accountService } from '../server/modules/account';
import { cloudGovernance } from '../server/modules/account/cloud-governance';
import { auditQuerySchema } from '../../../packages/contracts/src/governance';

test('audit cursors reject malformed or oversized values without throwing outside validation',()=>{
  for(const before of ['invalid','','0','-1','1.5','9999999999999999999'])assert.equal(auditQuerySchema.safeParse({before}).success,false);
  assert.equal(auditQuerySchema.safeParse({before:'9223372036854775807'}).success,true);
});

async function fixture() {
  const store=createStore(':memory:'),user={id:randomUUID(),email:'synthetic@example.test',displayName:'合成身份'},generation=randomUUID();
  let token='c'.repeat(64),control=false,scope='account-security';
  const calls:Array<{path:string;token:string|null;body?:unknown}>=[];
  const json=(value:unknown,headers={})=>new Response(JSON.stringify(value),{status:200,headers});
  const account=accountService(store,knowledgeService(store.scope('knowledge.notes')),'https://security.example.test','desktop',{transport:async(input,init)=>{
    const path=new URL(String(input)).pathname.replace('/api/v1',''),body=init?.body?JSON.parse(String(init.body)):undefined,header=new Headers(init?.headers).get('x-duli-control-token');
    calls.push({path,token:header,body});
    if(path==='/health')return json({examSystem:'CN_CPA',phase:'P1',syncGeneration:generation,capabilities:['account-governance-v1']});
    if(path==='/auth/login')return json({user,csrfToken:'b'.repeat(64)},{'set-cookie':'cpa_session='+'a'.repeat(64)});
    if(path==='/auth/logout')return json({ok:true});
    if(path==='/governance/reauth'){control=true;scope=body.scope;return json({token,scope,expiresAt:new Date(Date.now()+600000).toISOString()});}
    if(path==='/governance/state')return json({accountId:user.id,credentialRevision:1,role:{name:'platform_admin',active:false,revision:0},initialized:false,controlSession:control&&header===token?{scope,expiresAt:new Date(Date.now()+600000).toISOString()}:null});
    if(path==='/governance/close'){control=false;return json({closed:true});}
    if(path==='/governance/password')return json({status:'APPLIED',operationId:body.operationId});
    if(path.startsWith('/governance/accounts/'))return json({id:path.split('/').at(-1)});
    throw Error('Unexpected synthetic endpoint');
  }});
  const service=cloudGovernance(account);
  const login=()=>account.login({email:user.email,password:'Synthetic-security-password'});
  await login();
  return{store,user,calls,account,service,login,token,close(){service.closeLocal();store.close();}};
}
test('native governance proxy holds raw authorization only in its own memory and binds it to the panel',async()=>{
  const f=await fixture();try{
    const first=randomUUID(),second=randomUUID();
    const result=await f.service.reauthenticate(first,{password:'Synthetic-security-password',scope:'account-security'},f.user.id);
    assert.equal('token'in result,false);assert.equal(JSON.stringify(result).includes(f.token),false);
    assert.ok((await f.service.state(first,f.user.id)).controlSession);
    assert.equal((await f.service.state(second,f.user.id)).controlSession,null);
    const reads=f.calls.filter(call=>call.path==='/governance/state');assert.equal(reads[0].token,f.token);assert.equal(reads[1].token,null);
  }finally{f.close();}
});
test('account switch, explicit close and local relogin discard the previous panel authorization',async()=>{
  const f=await fixture();try{
    const client=randomUUID();await f.service.reauthenticate(client,{password:'Synthetic-security-password',scope:'account-security'},f.user.id);
    await f.service.close(client,f.user.id);assert.equal((await f.service.state(client,f.user.id)).controlSession,null);
    await f.service.reauthenticate(client,{password:'Synthetic-security-password',scope:'account-security'},f.user.id);await f.login();
    assert.equal((await f.service.state(client,f.user.id)).controlSession,null);
    await assert.rejects(()=>f.service.state(client,randomUUID()),error=>(error as{code?:string}).code==='ACCOUNT_CHANGED');
  }finally{f.close();}
});
test('successful own password change clears only the original native login',async()=>{
  const f=await fixture();try{
    const client=randomUUID();await f.service.reauthenticate(client,{password:'Synthetic-security-password',scope:'account-security'},f.user.id);
    const result=await f.service.password(client,{newPassword:'Synthetic-new-password',operationId:randomUUID()},f.user.id);
    assert.equal(result.status,'APPLIED');assert.throws(()=>f.account.syncIdentity(f.user.id),error=>(error as{code?:string}).code==='ACCOUNT_LOGIN_REQUIRED');
    await f.login();assert.equal((await f.service.state(client,f.user.id)).controlSession,null);
  }finally{f.close();}
});
