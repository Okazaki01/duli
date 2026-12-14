import { createHash, randomBytes } from 'node:crypto';
import { createServer, request as upstreamRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { accountService } from './account';
import type { privateKnowledgeModels, NativeModelBridge } from './native-knowledge-models';
import {nativeWebAdjustment} from './native-knowledge-web';

type Account = ReturnType<typeof accountService>;
type View = 'personal' | 'agent';
export type PrivateRuntime = {origin:string;accessToken:string;refreshAccessToken():Promise<string>;close():void|Promise<void>};
export type LaunchPrivateRuntime = (options:{
  directory:string;role:'contributor'|'owner';userId:string;displayName:string;modelBridge?:NativeModelBridge;
})=>Promise<PrivateRuntime>;
type Identity = {userId:string; session:string; role:'owner'|'contributor'; displayName:string};
const registeredOrigin = 'https://api.duli-ai.cn';
const blockedAuth = /^\/(?:login|register|join|onboarding\/workspace)(?:\/|$)/i;
const assets = /^\/(?:assets\/|locales\/|fonts\/|images\/|tdesign-icons\/|pdfjs\/|favicon\.|config\.js$|logo[^/]*\.(?:svg|png)$)/i;

function page(res:ServerResponse, status:number, html:string, parent:string, nonce?:string) {
  res.writeHead(status,{
    'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer',
    'Content-Security-Policy':"default-src 'none'; frame-ancestors "+parent+"; script-src "+(nonce?"'nonce-"+nonce+"'":"'none'"),
  });
  res.end(html);
}

function loginPage(res:ServerResponse, parent:string) {
  const nonce=randomBytes(16).toString('hex');
  page(res,401,'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>独砺账号</title>'+
    '<p>请返回独砺登录。还没有账号？请在独砺「账号与设备」中注册。</p><script nonce="'+nonce+
    '">parent.postMessage({type:"duli-knowledge-login"},'+JSON.stringify(parent)+');</script></html>',parent,nonce);
}

/** Keep the native SPA on a separate loopback origin. Only this process holds the upstream credential. */
async function serve(runtime:PrivateRuntime, parent:string, valid:()=>boolean, authorized:()=>Promise<boolean>) {
  const upstream=new URL(runtime.origin);
  if (upstream.protocol!=='http:' || upstream.hostname!=='127.0.0.1' || upstream.pathname!=='/' ||
      upstream.username || upstream.password || upstream.search || upstream.hash) throw Error('PRIVATE_RUNTIME_ORIGIN');
  const sockets=new Set<Socket>();
  const tickets=new Map<string,{view:View; expires:number}>();
  const secret=randomBytes(32).toString('hex'), cookieName='duli_kb_'+randomBytes(8).toString('hex');
  let origin='', closed=false;
  function reject(res:ServerResponse, status:number) {
    res.writeHead(status,{ 'Content-Type':'application/json','Cache-Control':'no-store' });
    res.end(JSON.stringify({success:false,message:status===401?'请返回独砺登录。':'当前账号无权执行此操作。'}));
  }
  async function handle(req:IncomingMessage,res:ServerResponse) {
    if (closed||!valid()||req.headers.host!==new URL(origin).host) return reject(res,401);
    const target=new URL(req.url??'/',origin);
    if(target.origin!==origin)return reject(res,403);
    if (target.pathname==='/__duli/start'&&req.method==='GET') {
      const key=target.searchParams.get('ticket')??'';
      const ticket=tickets.get(key);
      tickets.delete(key);
      if(!ticket||ticket.expires<=Date.now()||!await authorized()||!valid())return loginPage(res,parent);
      res.setHeader('Set-Cookie',cookieName+'='+secret+'; HttpOnly; SameSite=Strict; Path=/');
      const destination=ticket.view==='agent'?'/platform/creatChat':'/platform/knowledge-bases';
      const nonce=randomBytes(16).toString('hex');
      // A loopback port can be reused on a later launch. Never reuse another launch's browser caches.
      page(res,200,'<!doctype html><meta charset="utf-8"><script nonce="'+nonce+'">'+
        'if(sessionStorage.getItem("duli_native_session")!=='+JSON.stringify(cookieName)+
        '){localStorage.clear();sessionStorage.clear();sessionStorage.setItem("duli_native_session",'+JSON.stringify(cookieName)+');}'+
        'localStorage.setItem("weknora_token","duli-local-session");'+
        (ticket.view==='agent'?'const s=JSON.parse(localStorage.getItem("WeKnora_settings")||"{}");s.selectedAgentId="builtin-smart-reasoning";s.isAgentEnabled=true;localStorage.setItem("WeKnora_settings",JSON.stringify(s));':'')+
        'location.replace('+JSON.stringify(destination)+');</script>',parent,nonce);
      return;
    }
    if(blockedAuth.test(target.pathname))return loginPage(res,parent);
    if(!req.headers.cookie?.split(/;\s*/).includes(cookieName+'='+secret))return reject(res,401);
    // The pinned Vue application can navigate to this view without fetching /login.
    if(target.pathname==='/assets/Login-a5Q2IWIm.js'){
      res.writeHead(200,{'Content-Type':'application/javascript','Cache-Control':'no-store'});
      res.end('export default {created(){location.replace("/login")},render(){return null}}');
      return;
    }
    const adjust=req.method==='GET'?nativeWebAdjustment(target.pathname):undefined;
    if(adjust){
      const asset=await fetch(new URL(target.pathname,upstream));
      if(!asset.ok)throw Error('WEKNORA_WEB_ASSET_MISSING');
      const script=adjust(await asset.text());
      res.writeHead(200,{'Content-Type':'application/javascript','Cache-Control':'no-store'});
      res.end(script);return;
    }
    const isRead=req.method==='GET'||req.method==='HEAD';
    if(!isRead&&req.headers.origin!==origin)return reject(res,403);
    if(!assets.test(target.pathname)&&(!await authorized()||!valid()))return reject(res,401);
    if(!isRead&&(/^\/api\/v1\/tenants\/[^/]+\/members(?:\/|$)/.test(target.pathname)||
      (req.method==='DELETE'&&/^\/api\/v1\/tenants\/[^/]+\/?$/.test(target.pathname))))return reject(res,403);
    if (/(?:^|\/)(?:invite-links|invite-code|invitations|join-by-link|api-keys)(?:\/|$)/i.test(target.pathname))return reject(res,403);
    if (target.pathname.startsWith('/api/v1/auth/') &&
        !['/api/v1/auth/me','/api/v1/auth/validate','/api/v1/auth/config'].includes(target.pathname) &&
        target.pathname!=='/api/v1/auth/me/preferences') {
      if(target.pathname==='/api/v1/auth/logout'){
        res.writeHead(200,{'Content-Type':'application/json','Set-Cookie':cookieName+'=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'});
        res.end('{"success":true}');
        return;
      }
      return reject(res,403);
    }
    const headers:Record<string,string>={};
    for(const name of ['accept','content-type','content-length','range','if-none-match','last-event-id','accept-language']) {
      const value=req.headers[name];
      if(typeof value==='string')headers[name]=value;
    }
    if(target.pathname.startsWith('/api/')||target.pathname.startsWith('/files/')||target.pathname.startsWith('/r/')){
      let token=runtime.accessToken;
      const claims=JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
      // Refresh before forwarding the body. An upload or a chat submission must never be replayed.
      if(typeof claims.exp!=='number'||claims.exp*1000<=Date.now()+60_000)token=await runtime.refreshAccessToken();
      if(!valid())return reject(res,401);
      headers.authorization='Bearer '+token;
    }
    const upstreamUrl=new URL(upstream);
    upstreamUrl.pathname=target.pathname;
    upstreamUrl.search=target.search;
    const proxy=upstreamRequest(upstreamUrl,{method:req.method,headers},incoming=>{
      if(closed||!valid()){incoming.destroy();reject(res,401);return;}
      const result:Record<string,string>={'Referrer-Policy':'no-referrer','Cache-Control':'no-store',
        'Content-Security-Policy':"frame-ancestors "+parent+"; object-src 'none'; base-uri 'self'"};
      for(const name of ['content-type','content-length','content-disposition','content-range','accept-ranges','etag','location']){
        const value=incoming.headers[name];
        if(typeof value==='string'){
          if(name==='location'){
            const next=new URL(value,upstream);
            if(next.origin!==upstream.origin){incoming.destroy();reject(res,403);return;}
            result[name]=next.pathname+next.search+next.hash;
          }else result[name]=value;
        }
      }
      res.writeHead(incoming.statusCode??502,result);
      incoming.on('error',()=>res.destroy());
      res.on('close',()=>incoming.destroy());
      incoming.pipe(res);
    });
    proxy.on('error',()=>{if(!res.headersSent)reject(res,502);else res.destroy();});
    // Local logout closes the frame immediately. Recheck the server while an upload or answer is still running.
    const monitor=headers.authorization?setInterval(()=>{
      void authorized().then(ok=>{if(!ok||!valid())res.destroy();},()=>res.destroy());
    },15_000):undefined;
    monitor?.unref();
    res.on('close',()=>{clearInterval(monitor);proxy.destroy();});
    req.pipe(proxy);
  }
  const server=createServer((req,res)=>{void handle(req,res).catch(()=>{if(!res.headersSent)reject(res,503);else res.destroy();});});
  server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
  await new Promise<void>((ok,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',ok);});
  origin='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  return {
    open(view:View){
      const now=Date.now(),ticket=randomBytes(32).toString('hex');
      for(const [key,item] of tickets)if(item.expires<=now)tickets.delete(key);
      tickets.set(ticket,{view,expires:now+30000});
      return origin+'/__duli/start?ticket='+ticket;
    },
    async close(){
      closed=true;tickets.clear();server.close();for(const socket of sockets)socket.destroy();await runtime.close();
    },
  };
}

export function registerNativeKnowledge(app:FastifyInstance,account:Account,directory:string,launch:LaunchPrivateRuntime,
  models?:ReturnType<typeof privateKnowledgeModels>,trustedOrigin=registeredOrigin) {
  let active:{identity:Identity;frame:Awaited<ReturnType<typeof serve>>}|undefined;
  let pending:Promise<NonNullable<typeof active>>|undefined;
  let stopping:Promise<void>=Promise.resolve();
  let epoch=0;
  async function close() {
    epoch++;
    const old=active;
    active=undefined;
    if(old)stopping=old.frame.close();
    await stopping;
  }
  const unsubscribe=account.observeSessionClear(()=>{void close().catch(()=>{});});
  app.addHook('onClose',async()=>{unsubscribe();await close();await pending?.catch(()=>{});});
  const valid=(who:Identity)=>{
    try{return account.syncIdentity(who.userId).session===who.session;}
    catch{return false;}
  };
  async function identify():Promise<Identity|undefined> {
    const login=account.nativeSession();
    if(!login || account.connection().activeOrigin!==trustedOrigin)return;
    const who=account.syncIdentity(login.userId);
    return account.serviceAccess('account-governance-v1',login.userId,async access=>{
      const {data}=await access.request('/governance/state');
      const me=(await access.request('/auth/me')).data?.user;
      if(data?.accountId!==who.userId||me?.id!==who.userId)return;
      return {userId:who.userId,session:who.session,role:data.role?.active===true?'owner' as const:'contributor' as const,displayName:String(me.displayName)};
    });
  }
  const scopeFor=(who:Identity)=>createHash('sha256').update(trustedOrigin+'|'+who.userId).digest('hex');
  models?.register(app,async()=>{const who=await identify();return who?scopeFor(who):undefined;},close);
  app.post('/api/knowledge-system/native/open',async(req,reply)=>{
    const {view}=z.strictObject({view:z.enum(['personal','agent'])}).parse(req.body);
    reply.header('Cache-Control','no-store');
    const who=await identify();
    if(!who)return reply.code(401).send({error:'DULI_ACCOUNT_REQUIRED',message:'请先登录独砺账号，没有账号请回到软件注册。'});
    const parent='http://'+req.headers.host;
    const match=(other:Identity)=>other.session===who.session&&other.userId===who.userId&&other.role===who.role;
    if(active&&!match(active.identity))await close();
    await stopping;
    if(!valid(who))return reply.code(409).send({error:'DULI_ACCOUNT_CHANGED',message:'账号已变化，请重新打开知识库。'});
    if(!active&&!pending){
      const current=epoch;
      pending=(async()=>{
        const accountFolder=scopeFor(who), alive=()=>current===epoch&&valid(who);
        const bridge=await models?.start(accountFolder,alive);
        let child:PrivateRuntime;
        try{child=await launch({directory:join(directory,accountFolder),role:who.role,userId:who.userId,
          displayName:who.displayName,modelBridge:bridge?.config});}
        catch(error){await bridge?.close();throw error;}
        let finished=false;
        const runtime:PrivateRuntime={origin:child.origin,get accessToken(){return child.accessToken;},
          refreshAccessToken:()=>child.refreshAccessToken(),async close(){
          if(finished)return;finished=true;
          try{await child.close();}finally{await bridge?.close();}
        }};
        let checking:Promise<boolean>|undefined;
        const authorized=()=>checking??=(async()=>{
          const currentIdentity=await identify();
          return !!currentIdentity&&match(currentIdentity);
        })().finally(()=>{checking=undefined;});
        try {
          if (current!==epoch||!valid(who))throw Error('DULI_ACCOUNT_CHANGED');
          const frame=await serve(runtime,parent,()=>current===epoch&&valid(who),authorized);
          if(current!==epoch||!valid(who)){await frame.close();throw Error('DULI_ACCOUNT_CHANGED');}
          return active={identity:who,frame};
        } catch(error){await runtime.close();throw error;}
      })().finally(()=>{pending=undefined;});
    }
    try{
      const instance=active??await pending!;
      if(!valid(who)||!match(instance.identity))return reply.code(409).send({error:'DULI_ACCOUNT_CHANGED',message:'账号已变化，请重新打开知识库。'});
      return {url:instance.frame.open(view)};
    }catch{return reply.code(503).send({error:'PRIVATE_RUNTIME_UNAVAILABLE',message:'本机 WeKnora 未能启动，请检查本机知识库组件后重试。'});}
  });
}
