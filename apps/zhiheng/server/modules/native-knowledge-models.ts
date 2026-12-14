import { createServer } from 'node:http';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createBgeM3, profile, type BgeM3 } from '../../../../packages/knowledge-retrieval/bge-m3.mjs';
import { safePost, seal, unseal, validateBaseUrl } from './model-gateway/security';
import { harnessTransportBytes } from '../../shared/harness-transport';
import type {createStore} from '../storage';

type Settings={baseUrl:string;model:string;apiKey:string};
export type NativeModelBridge={baseUrl:string;apiKey:string;embeddingModel:string;chatModel?:string};
const input=z.strictObject({baseUrl:z.string().trim().min(1),model:z.string().trim().min(1).max(256),apiKey:z.string().min(1).max(8192)});

export function privateKnowledgeModels(store:ReturnType<typeof createStore>,key:Buffer,modelDir:string,runtimeDir?:string) {
  const records=store.scope<{sealed:string}>('knowledge.private.chat');
  const read=(scope:string):Settings|undefined=>{
    const saved=records.get(scope);
    return saved?JSON.parse(unseal(saved.sealed,key,'weknora-model/'+scope)):undefined;
  };
  return {
    register(app:FastifyInstance,owner:()=>Promise<string|undefined>,changed:()=>Promise<void>) {
      const path='/api/knowledge-system/native/model';
      app.get(path,async(_req,reply)=>{
        const scope=await owner(); if(!scope)return reply.code(401).send({error:'DULI_ACCOUNT_REQUIRED'});
        const saved=read(scope);
        return saved?{configured:true,baseUrl:saved.baseUrl,model:saved.model}:{configured:false};
      });
      app.put(path,async(req,reply)=>{
        const scope=await owner(); if(!scope)return reply.code(401).send({error:'DULI_ACCOUNT_REQUIRED'});
        const data=input.parse(req.body);
        try{validateBaseUrl(data.baseUrl,'openai-chat');}
        catch{return reply.code(400).send({error:'INVALID_MODEL_URL',message:'请填写供应商 HTTPS API 基地址，例如 https://example.com/v1。'});}
        records.put(scope,{sealed:seal(JSON.stringify(data),key,'weknora-model/'+scope)});
        await changed();
        return {configured:true,baseUrl:data.baseUrl,model:data.model};
      });
      app.delete(path,async(_req,reply)=>{
        const scope=await owner(); if(!scope)return reply.code(401).send({error:'DULI_ACCOUNT_REQUIRED'});
        records.remove(scope);await changed();return {configured:false};
      });
    },
    async start(scope:string, allowed:()=>boolean) {
      let embedding:Promise<BgeM3>|undefined;
      const chat=read(scope),secret=randomBytes(32).toString('hex');
      const lifetime=new AbortController();
      const server=createServer(async(req,res)=>{
        const error=(status:number,message:string)=>{
          if(res.headersSent){res.destroy();return;}
          res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message}}));
        };
        if(!allowed()||req.method!=='POST'||req.headers.origin||req.headers.authorization!=='Bearer '+secret)return error(403,'访问已结束');
        const cancel=new AbortController();
        res.once('close',()=>cancel.abort());
        const signal=AbortSignal.any([cancel.signal,lifetime.signal]);
        try{
          const chunks:Buffer[]=[];let bytes=0;
          for await(const chunk of req){
            bytes+=chunk.length;
            if(bytes>harnessTransportBytes)return error(413,'请求超过本机传输容量');
            chunks.push(Buffer.from(chunk));
          }
          const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if(req.url==='/v1/embeddings'&&body.model===profile.id) {
            const texts=z.array(z.string().min(1)).min(1).parse(typeof body.input==='string'?[body.input]:body.input);
            const ort=createRequire(resolve(runtimeDir??process.cwd(),'package.json'))('onnxruntime-node');
            embedding??=createBgeM3(modelDir,ort);
            const {vectors,tokens}=await (await embedding).embed(texts,signal);
            res.writeHead(200,{'Content-Type':'application/json'});
            res.end(JSON.stringify({object:'list',model:profile.id,data:vectors.map((v,index)=>({index,object:'embedding',embedding:Array.from(v)})),usage:{prompt_tokens:tokens,total_tokens:tokens}}));
          }else if(req.url==='/v1/chat/completions'&&body.model==='duli-private-chat'&&chat){
            const beforeDispatch=()=>{if(!allowed())throw Error('ACCOUNT_CHANGED');};
            const result=await safePost(chat.baseUrl,'openai-chat','/chat/completions',
              {Authorization:'Bearer '+chat.apiKey},{...body,model:chat.model},signal,{beforeDispatch,
                ...(body.stream===true?{onStreamChunk:(chunk:Buffer)=>{
                  if(!res.headersSent)res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});
                  res.write(chunk);
                }}:{})});
            if(body.stream)res.end();else{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(result));}
          }else error(404,'知识库模型未配置');
        }catch{if(!res.destroyed)error(502,'模型调用未完成，请核对模型连接。');}
      });
      await new Promise<void>((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',yes);});
      const config:NativeModelBridge={baseUrl:'http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1',
        apiKey:secret,embeddingModel:profile.id,...(chat?{chatModel:'duli-private-chat'}:{})};
      return {config,async close(){
        lifetime.abort();server.close();server.closeAllConnections();
        await (await embedding?.catch(()=>undefined))?.close();
      }};
    },
  };
}
