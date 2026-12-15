import { startEventStream } from "../../../../../services/api/src/hub/event-stream";
import type { EventBus } from "../../../../../packages/scheduler/src/event-bus";
import type { FastifyInstance } from "fastify";
import { createHmac, randomBytes } from "node:crypto";
import {createHash} from 'node:crypto';
import type { ComposerPage } from '../../../shared/composer';
import { Readable } from "node:stream";
import { join, dirname } from "node:path";
import { LocalError } from "./local.js";
import { LocalCoordinator } from "./coordinator.js";
import { PART } from "../../../../../packages/hub-contracts/src/imports";
export function registerLocalHub(
  app: FastifyInstance,
  dataPath: string,
  master: Buffer,
  taskOptions: {desktop:boolean;runtime?:{workerPath:string;processScript:string}} = {desktop:false},
) {
  const coord = new LocalCoordinator(join(dirname(dataPath), "hub"), master, taskOptions.runtime),
    session = randomBytes(32).toString("hex");
  let configuring:Promise<unknown>|undefined;
  const runtimeTimer=taskOptions.desktop&&taskOptions.runtime?setInterval(()=>{
    if(!configuring)configuring=coord.call({trustedTaskConfig:true,method:"POST",url:"/internal-task-runtime",json:taskOptions.runtime}).catch(()=>{}).finally(()=>{configuring=undefined;});
  },1500):undefined;
  runtimeTimer?.unref();
  app.register(
    async (sub) => {
      sub.addContentTypeParser(
        "application/octet-stream",
        { parseAs: "buffer", bodyLimit: PART },
        (_r, b, cb) => cb(null, b),
      );
      sub.post("/session", async (req, reply) => {
        if (req.headers["x-duli-client"] !== "AssetCenter")
          return reply.code(403).send({ message: "请从独砺进入。" });
        const { generation } = (
          await coord.call({ method: "GET", url: "/handshake" })
        ).json as { generation: string };
        const tag = createHmac("sha256", master)
          .update(session + generation)
          .digest("hex");
        reply.header(
          "Set-Cookie",
          "duli_local=" +
            generation +
            "." +
            tag +
            "; HttpOnly; SameSite=Strict; Path=/api/v2/hub/local",
        );
        return { ok: true };
      });
      sub.route({
        method: ["GET", "PUT", "POST", "DELETE"],
        url: "/*",
        bodyLimit: PART,
        handler: async (req, reply) => {
          const proof =
            /(?:^|;\s*)duli_local=([a-f0-9-]{36})\.([a-f0-9]{64})(?:;|$)/.exec(
              req.headers.cookie ?? "",
            );
          const generation = proof?.[1];
          if (
            !generation ||
            proof?.[2] !==
              createHmac("sha256", master)
                .update(session + generation)
                .digest("hex")
          )
            return reply.code(401).send({ message: "请重新进入本机空间。" });
          const uri = (req.raw.url ?? "").slice("/api/v2/hub/local".length);
          if(!uri.startsWith("/")||uri.startsWith("//")||uri.includes("\\"))
            return reply.code(400).send({code:"BAD_PATH",message:"请求路径无效。"});
          if(!taskOptions.desktop && /^\/(tasks|task-artifacts|diagnostics)(?:\/|\?|$)/.test(uri))
            return reply.code(403).send({code:"DESKTOP_REQUIRED",message:"Web 伴侣使用账号空间任务。"});
          try {
            if (uri === "/notifications/enable" && req.method === "POST") {
              const info = (
                await coord.call({
                  trustedScheduler: true,
                  method: "GET",
                  url: "/internal-scheduler-identity",
                })
              ).json as { authority: string };
              return (
                await coord.call({
                  trustedScheduler: true,
                  generation,
                  method: "POST",
                  url: "/internal-scheduler",
                  json: { op: "events:ready", args: [info.authority] },
                })
              ).json;
            }
            if (
              uri.split("?")[0] === "/events/stream" &&
              req.method === "GET"
            ) {
              const cursor =
                String(
                  req.headers["last-event-id"] ??
                    new URL(uri, "http://local").searchParams.get("cursor") ??
                    "",
                ) || undefined;
              await coord.call({
                generation,
                method: "GET",
                url: "/notifications?limit=1",
              });
              reply.hijack();
              const response = reply.raw;
              startEventStream(
                req.raw,
                response,
                cursor,
                (position, sink) =>
                  coord.deliverEvents(generation, position, sink),
                async () =>
                  (
                    await coord.call({
                      generation,
                      method: "GET",
                      url: "/notifications?limit=1",
                    })
                  ).json as Awaited<ReturnType<EventBus["list"]>>,
                true,
              );
              return reply;
            }
            const m = /^\/versions\/([a-f\d-]{36})\/content(?:\?|$)/.exec(uri);
            if (uri.startsWith("/handshake")) return reply.code(404).send();
            if (req.method === "GET" && m) {
              const stem = "/versions/" + m[1] + "/read";
              const info = (
                await coord.call({ generation, method: "GET", url: stem })
              ).json as { size: number; mime: string; filename: string };
              let start = 0,
                end = info.size - 1;
              if (req.headers.range) {
                const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
                if (
                  !r ||
                  !Number.isSafeInteger(Number(r[1])) ||
                  Number(r[1]) >= info.size ||
                  (r[2] && Number(r[2]) < Number(r[1]))
                )
                  return reply.code(416).send();
                start = Number(r[1]);
                end = r[2] ? Math.min(end, Number(r[2])) : end;
                reply
                  .code(206)
                  .header(
                    "Content-Range",
                    `bytes ${start}-${end}/${info.size}`,
                  );
              }
              async function* stream() {
                for (
                  let i = Math.floor(start / PART);
                  i <= Math.floor(end / PART);
                  i++
                ) {
                  const v = await coord.call({
                    generation,
                    method: "GET",
                    url: stem + "?part=" + (i + 1),
                  });
                  yield v.bytes!.subarray(
                    Math.max(0, start - i * PART),
                    Math.min(PART, end - i * PART + 1),
                  );
                }
              }
              return reply
                .type(info.mime)
                .header(
                  "Content-Disposition",
                  "attachment; filename*=UTF-8''" +
                    encodeURIComponent(info.filename),
                )
                .header("Accept-Ranges", "bytes")
                .header("Content-Length", end - start + 1)
                .send(Readable.from(stream()));
            }
            const result = await coord.call({
              uiChannel:taskOptions.desktop?"desktop":"web",
              trustedDesktop:taskOptions.desktop?true:undefined,
              generation,
              method: req.method,
              url: uri,
              json: Buffer.isBuffer(req.body) ? undefined : req.body,
              bytes: Buffer.isBuffer(req.body) ? req.body : undefined,
            });
            return result.json;
          } catch (e) {
            return reply.code(e instanceof LocalError ? e.status : 503).send({
              code: e instanceof LocalError ? e.code : "LOCAL_UNAVAILABLE",
              message:
                e instanceof LocalError ? e.message : "本机资产服务未连接。",
            });
          }
        },
      });
    },
    { prefix: "/api/v2/hub/local" },
  );
  app.addHook("onClose", async () => {clearInterval(runtimeTimer);await configuring;await coord.close();});
  async function callLocal(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: { json?: unknown; bytes?: Buffer }) {
    const handshake = await coord.call({ method: 'GET', url: '/handshake' });
    return coord.call({ method, url, generation: (handshake.json as {generation:string}).generation, ...payload });
  }
  async function request(url: string) {
    return callLocal('GET', url);
  }
  type AssetDetail = {asset:{id:string;name:string;revision:number};versions:{id:string;seq:number;mime:string;size_bytes:number;sha256:string;state:string}[]};
  async function metadata(assetId:string,versionId?:string) {
    const detail=(await request('/assets/'+assetId)).json as AssetDetail;
    const version=detail.versions.find(version=>versionId?version.id===versionId:version.seq===detail.asset.revision);
    if(!version)throw Error('COMPOSER_RESOURCE_UNAVAILABLE');
    await request('/versions/'+version.id+'/availability');
    return {asset:detail.asset,version};
  }
  return {
    async listAssets(query:string,offset:number):Promise<ComposerPage>{
      const page=(await request('/assets?q='+encodeURIComponent(query)+'&offset='+offset)).json as {items:{id:string;name:string;version_id:string;revision:number}[];next:number|null};
      const items=await Promise.all(page.items.map(async asset=>{
        try{const version=(await request('/versions/'+asset.version_id+'/availability')).json as {versionId:string;mime:string};return {key:'asset:'+asset.id+':'+version.versionId,title:asset.name,
          description:'本机资产 · v'+asset.revision+' · '+version.mime,reference:{kind:'asset' as const,assetId:asset.id,versionId:version.versionId}};}
        catch{return {key:'asset:'+asset.id,title:asset.name,description:'本机资产',disabledReason:'当前版本不可引用，请到资产中心核对状态。'};}
      }));
      return {kind:'asset',items,next:page.next,notice:'引用本机资产的准确版本，发送前可查看实际文字内容。'};
    },
    async listAssetEntries(query:string,offset:number,limit:number){
      const page=(await request('/assets?q='+encodeURIComponent(query)+'&offset='+offset+'&limit='+limit)).json as {items:{id:string;name:string;version_id:string;revision:number;category?:string;subject?:string}[];next:number|null};
      const items=await Promise.all(page.items.slice(0,limit).map(async asset=>{
        try{
          const avail=(await request('/versions/'+asset.version_id+'/availability')).json as {versionId:string;mime:string};
          return {assetId:asset.id,versionId:avail.versionId,name:asset.name,revision:asset.revision,mime:avail.mime,category:asset.category,subject:asset.subject,available:true};
        }catch{
          return {assetId:asset.id,versionId:asset.version_id,name:asset.name,revision:asset.revision,mime:'unknown',category:asset.category,subject:asset.subject,available:false};
        }
      }));
      return {items,nextOffset:page.next};
    },
    async readAsset(assetId:string,versionId?:string){
      const selected=await metadata(assetId,versionId);
      const resolvedVersionId=selected.version.id;
      let content:string,excerpt=false;
      if(['text/plain','text/markdown','text/csv','application/json'].includes(selected.version.mime)&&selected.version.size_bytes<=524288){
        const bytes=(await request('/versions/'+resolvedVersionId+'/read?part=1')).bytes;
        if(!bytes||createHash('sha256').update(bytes).digest('hex')!==selected.version.sha256)throw Error('COMPOSER_RESOURCE_CHANGED');
        try{content=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw Error('COMPOSER_FILE_ENCODING');}
      }else{
        try{content=(await request('/versions/'+resolvedVersionId+'/preview')).json as string;excerpt=true;}
        catch{throw Error('COMPOSER_ASSET_TEXT_UNAVAILABLE');}
      }
      if(typeof content!=='string'||!content.trim()||content.includes('\0'))throw Error('COMPOSER_ASSET_TEXT_UNAVAILABLE');
      await metadata(assetId,resolvedVersionId);
      return {assetId:selected.asset.id,versionId:resolvedVersionId,revision:selected.version.seq,mime:selected.version.mime,title:selected.asset.name,version:'v'+selected.version.seq,content,sourceDigest:selected.version.sha256,excerpt};
    },
    async importTextAsset(input:{operationId:string;assetId?:string;expectedRevision?:number;name:string;filename:string;content:string;mime:string;category:string;subject?:string;year?:number;tags?:string[]}){
      const bytes=Buffer.from(input.content,'utf8');
      const sha256=createHash('sha256').update(bytes).digest('hex');
      const opened=(await callLocal('POST','/imports',{json:{
        operationId:input.operationId,
        ...(input.assetId?{assetId:input.assetId,expectedRevision:input.expectedRevision??0}:{expectedRevision:0}),
        filename:input.filename,
        size:bytes.length,
        sha256,
        mime:input.mime,
        name:input.name,
        category:input.category,
        space:'private',
        ...(input.subject?{subject:input.subject}:{}),
        ...(input.year?{year:input.year}:{}),
        tags:input.tags??[],
        stage:'professional',
      }})).json as {id:string;state:string;versionId?:string};
      if(opened.state==='UPLOAD_PENDING'){
        await callLocal('PUT','/imports/'+opened.id+'/parts/1',{bytes});
      }
      const finished=(await callLocal('POST','/imports/'+opened.id+'/finish')).json as {assetId?:string;asset?:{id:string;revision:number;name:string};versionId?:string;version?:{id:string;seq:number}};
      const resolvedAssetId=finished.assetId??finished.asset?.id??input.assetId??'';
      const resolvedVersionId=finished.versionId??finished.version?.id??opened.versionId??'';
      const resolvedRevision=finished.asset?.revision??finished.version?.seq??((input.expectedRevision??0)+1);
      return {assetId:resolvedAssetId,versionId:resolvedVersionId,revision:resolvedRevision,name:input.name,filename:input.filename,mime:input.mime,bytes:bytes.length,sha256};
    },
  };
}
