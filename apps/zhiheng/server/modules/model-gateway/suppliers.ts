import {randomUUID,createHash} from 'node:crypto';
import {z} from 'zod';
import type {createStore,Repository} from '../../storage';
import type {Provider} from '../../../shared/contracts';
import {providerSchema} from '../../../shared/contracts';
import {supplierInputSchema,supplierModelSchema,supplierPresets,type SupplierInput,type ModelSupplier,type SupplierSnapshot,type DiscoveredModels} from '../../../shared/model-suppliers';
import {harnessEngines} from '../../../shared/harness';
import {seal,unseal,validateBaseUrl,safeGet} from './security';
import type {gatewayService,StoredProvider} from './index';

type SupplierRow=Omit<SupplierInput,'apiKey'>&{id:string;revision:number;createdAt:string;encryptedKey?:string};
type Store=ReturnType<typeof createStore>;
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const versionInput={revision:z.number().int().positive(),operationId:z.string().uuid()};
export const supplierMessages:Record<string,string>={
  SUPPLIER_NOT_FOUND:'供应商已移除，请刷新连接列表。',
  SUPPLIER_CHANGED:'供应商或模型已在其他位置更新，请刷新后核对。',
  SUPPLIER_IDENTIFIER_EXISTS:'这个供应商标识已使用，请换一个标识。',
  SUPPLIER_CONNECTION_MANAGED:'地址、密钥和网络设置由供应商统一管理，请在供应商设置中修改。',
  SUPPLIER_MODELS_INVALID:'服务返回的模型清单无法读取，可以手动填写模型 ID。',
  SUPPLIER_MODELS_PAGINATION:'模型清单分页未完成，请稍后重试或手动添加所需模型。',
  SUPPLIER_MODEL_EXISTS:'供应商中已有这个模型 ID，请编辑已有模型。',
  SUPPLIER_MODEL_NOT_FOUND:'模型已移除，请刷新供应商。',
  PROVIDER_HARNESS_UNAVAILABLE:'这个模型尚未向当前 Harness 开放，请在供应商设置中核对范围与接口类型。',
};

export function modelSupplierService(store:Store,providers:Repository<StoredProvider>,vaultKey:Buffer,
  gateway:ReturnType<typeof gatewayService>,options:{transport?:typeof safeGet}={}){
  const rows=store.scope<SupplierRow>('model_suppliers.private.connections');
  const operations=store.scope<{id:string;requestHash:string;supplierId:string}>('model_suppliers.operations');
  const transport=options.transport??safeGet;
  function row(id:string){const value=rows.get(id);if(!value)throw Error('SUPPLIER_NOT_FOUND');return value;}
  function check(current:SupplierRow,revision:number){if(current.revision!==revision)throw Error('SUPPLIER_CHANGED');}
  function secret(current:SupplierRow){return current.encryptedKey?unseal(current.encryptedKey,vaultKey,'supplier:'+current.id):undefined;}
  function models(id:string){return providers.all().filter(provider=>provider.supplierId===id);}
  function snapshot(current:SupplierRow):ModelSupplier{
    const {encryptedKey,...safe}=current;
    return {...safe,harnesses:current.harnesses.filter(engine=>engine==='dsh'),hasKey:!!encryptedKey,models:gateway.list().filter(provider=>provider.supplierId===current.id)};
  }
  function uniqueIdentifier(identifier:string,id?:string){
    if(rows.all().some(item=>item.id!==id&&item.identifier.toLowerCase()===identifier.toLowerCase()))throw Error('SUPPLIER_IDENTIFIER_EXISTS');
  }
  function link(providerId:string,current:SupplierRow){
    const provider=providers.get(providerId)!;
    providers.put(providerId,{...provider,supplierId:current.id,supplierName:current.name,supplierIdentifier:current.identifier,supplierEnabled:current.enabled,harnesses:[...current.harnesses]});
  }
  function once(operationId:string,request:unknown,supplierId:string,write:()=>void){
    return store.transaction(()=>{
      const requestHash=hash(request),previous=operations.get(operationId);
      if(previous){
        if(previous.requestHash!==requestHash||previous.supplierId!==supplierId)throw Error('IDEMPOTENCY_CONFLICT');
        return snapshot(row(supplierId));
      }
      write();operations.put(operationId,{id:operationId,requestHash,supplierId});
      return snapshot(row(supplierId));
    });
  }
  function normalize(input:SupplierInput,previous?:SupplierRow,id:string=randomUUID()):SupplierRow{
    const {apiKey,...config}=input,baseUrl=validateBaseUrl(config.baseUrl,config.type);
    uniqueIdentifier(config.identifier,previous?.id);
    const key=apiKey?.trim()?apiKey:undefined;
    if(previous&&new URL(baseUrl).origin!==new URL(previous.baseUrl).origin&&config.type!=='ollama'&&!key)throw Error('PROVIDER_KEY_SCOPE_CHANGE');
    const encryptedKey=key?seal(key,vaultKey,'supplier:'+id):previous?.encryptedKey;
    if(config.type!=='ollama'&&!encryptedKey)throw Error('API_KEY_REQUIRED');
    return {...config,baseUrl,id,revision:(previous?.revision??0)+1,createdAt:previous?.createdAt??new Date().toISOString(),encryptedKey};
  }
  function adopt(providerId:string){
    return store.transaction(()=>{
      const provider=providers.get(providerId);
      if(!provider)throw Error('SUPPLIER_MODEL_NOT_FOUND');
      if(provider.supplierId)return snapshot(row(provider.supplierId));
      let key:string|undefined;
      try{key=provider.encryptedKey?unseal(provider.encryptedKey,vaultKey,provider.id):undefined;}catch{/* Preserve a broken legacy model so the owner can replace its key. */}
      const host=new URL(provider.baseUrl).hostname;
      const preset=supplierPresets.find(item=>new URL(item.baseUrl).hostname===host);
      const current:SupplierRow={id:provider.id,name:provider.name,identifier:(preset?.identifier??'supplier')+'-'+provider.id,
        presetId:preset?.id,type:provider.type,baseUrl:provider.baseUrl,enabled:true,publicDns:!!provider.publicDns,
        harnesses:provider.harnesses?.filter(engine=>engine==='dsh')??[...harnessEngines],revision:1,createdAt:provider.createdAt,
        encryptedKey:key?seal(key,vaultKey,'supplier:'+provider.id):undefined};
      rows.put(current.id,current);link(provider.id,current);return snapshot(current);
    });
  }
  for(const provider of providers.all())if(!provider.supplierId)adopt(provider.id);

  return {
    adopt,
    updateLegacyModel(modelId:string,input:unknown){
      return store.transaction(()=>{
        const previous=providers.get(modelId);
        const updated=gateway.update(modelId,input);
        if(previous?.supplierId){const current=row(previous.supplierId);rows.put(current.id,{...current,revision:current.revision+1});}
        return updated;
      });
    },
    removeLegacyModel(modelId:string){
      return store.transaction(()=>{
        const previous=providers.get(modelId);gateway.remove(modelId);
        if(previous?.supplierId){const current=row(previous.supplierId);rows.put(current.id,{...current,revision:current.revision+1});}
      });
    },
    snapshot():SupplierSnapshot{
      return {suppliers:rows.all().map(snapshot),presets:supplierPresets,
        harnesses:harnessEngines.map(id=>({id,name:'DSH'}))};
    },
    create(raw:unknown){
      const request=supplierInputSchema.safeExtend({operationId:z.string().uuid()}).parse(raw);
      const previous=operations.get(request.operationId);
      const id=previous?.supplierId??randomUUID();
      return once(request.operationId,{action:'create',...request},id,()=>{
        const {operationId,...input}=request;rows.put(id,normalize(input,undefined,id));
      });
    },
    update(id:string,raw:unknown){
      const request=supplierInputSchema.safeExtend(versionInput).parse(raw);
      return once(request.operationId,{action:'update',id,...request},id,()=>{
        const previous=row(id);check(previous,request.revision);
        const {revision,operationId,...input}=request,next=normalize(input,previous,id),key=secret(next);
        for(const model of models(id)){
          const {id:_id,createdAt:_created,encryptedKey:_encrypted,...settings}=model;
          gateway.update(model.id,{...settings,type:next.type,baseUrl:next.baseUrl,publicDns:next.publicDns,apiKey:key},{fromSupplier:true});
          link(model.id,next);
        }
        rows.put(id,next);
      });
    },
    remove(id:string,raw:unknown){
      const request=z.strictObject({...versionInput,acknowledge:z.literal(true)}).parse(raw);
      return store.transaction(()=>{
        const requestHash=hash({action:'remove',id,...request}),previous=operations.get(request.operationId);
        if(previous){if(previous.requestHash!==requestHash)throw Error('IDEMPOTENCY_CONFLICT');return {ok:true};}
        const current=row(id);check(current,request.revision);
        for(const model of models(id))gateway.remove(model.id);
        rows.remove(id);operations.put(request.operationId,{id:request.operationId,requestHash,supplierId:id});return {ok:true};
      });
    },
    addModels(id:string,raw:unknown){
      const request=z.strictObject({...versionInput,models:z.array(providerSchema.shape.model).min(1)}).parse(raw);
      return once(request.operationId,{action:'add-models',id,...request},id,()=>{
        const current=row(id);check(current,request.revision);
        const key=secret(current),known=new Set(models(id).map(model=>model.model));
        for(const model of new Set(request.models)){
          if(known.has(model))continue;
          const created=gateway.save({name:model.slice(0,50),model,type:current.type,baseUrl:current.baseUrl,apiKey:key,
            enabled:true,publicDns:current.publicDns,thinking:'auto',maxOutputTokens:null});
          link(created.id,current);known.add(model);
        }
        rows.put(id,{...current,revision:current.revision+1});
      });
    },
    saveModel(id:string,modelId:string|null,raw:unknown){
      const request=z.strictObject({...versionInput,model:supplierModelSchema}).parse(raw);
      return once(request.operationId,{action:'save-model',id,modelId,...request},id,()=>{
        const current=row(id);check(current,request.revision);
        if(modelId&&!models(id).some(model=>model.id===modelId))throw Error('SUPPLIER_MODEL_NOT_FOUND');
        if(models(id).some(model=>model.id!==modelId&&model.model===request.model.model))throw Error('SUPPLIER_MODEL_EXISTS');
        const input={...request.model,type:current.type,baseUrl:current.baseUrl,publicDns:current.publicDns};
        const model=modelId?gateway.update(modelId,input,{fromSupplier:true}):gateway.save({...input,apiKey:secret(current)});
        link(model.id,current);rows.put(id,{...current,revision:current.revision+1});
      });
    },
    removeModel(id:string,modelId:string,raw:unknown){
      const request=z.strictObject({...versionInput,acknowledge:z.literal(true)}).parse(raw);
      return once(request.operationId,{action:'remove-model',id,modelId,...request},id,()=>{
        const current=row(id);check(current,request.revision);
        if(!models(id).some(model=>model.id===modelId))throw Error('SUPPLIER_MODEL_NOT_FOUND');
        gateway.remove(modelId);rows.put(id,{...current,revision:current.revision+1});
      });
    },
    async discover(id:string,raw:unknown,externalSignal?:AbortSignal):Promise<DiscoveredModels>{
      const request=z.strictObject({revision:z.number().int().positive()}).parse(raw),current=row(id);check(current,request.revision);
      const key=secret(current);
      if(current.type!=='ollama'&&!key)throw Error('API_KEY_REQUIRED');
      const secrets=key?[...new Set([key,key.trim()])].filter(Boolean):[];
      const headers:Record<string,string>=current.type==='anthropic'?{'x-api-key':key!,'anthropic-version':'2023-06-01'}:
        current.type==='ollama'?{}:{Authorization:'Bearer '+key};
      const signal=externalSignal?AbortSignal.any([externalSignal,AbortSignal.timeout(30000)]):AbortSignal.timeout(30000);
      const endpoint=current.type==='anthropic'?'/v1/models':current.type==='ollama'?'/tags':'/models';
      const found=new Set<string>(),cursors=new Set<string>();let cursor:string|undefined;
      for(let page=0;page<20;page++){
        const query=new URLSearchParams();
        if(current.type==='anthropic')query.set('limit','1000');
        if(cursor)query.set('after_id',cursor);
        const suffix=query.size?'?'+query.toString():'';
        const result=await transport(current.baseUrl,current.type,endpoint+suffix,headers,signal,{publicDns:current.publicDns,
          beforeDispatch:()=>store.transaction(()=>check(row(id),current.revision))});
        if(!result||typeof result!=='object')throw Error('SUPPLIER_MODELS_INVALID');
        const data=result as {data?:unknown;models?:unknown;has_more?:unknown;last_id?:unknown};
        const items=current.type==='ollama'?data.models:data.data;
        if(!Array.isArray(items))throw Error('SUPPLIER_MODELS_INVALID');
        for(const item of items){
          const candidate=item&&typeof item==='object'?(current.type==='ollama'?(item as any).name:(item as any).id):undefined;
          if(typeof candidate!=='string'||!candidate.trim()||candidate.length>120||/[\x00-\x1f]/.test(candidate)||
            secrets.some(value=>candidate.includes(value))||/sk-[A-Za-z0-9-]{12,}/.test(candidate))continue;
          found.add(candidate.trim());
        }
        if(data.has_more!==true)break;
        if(current.type!=='anthropic')throw Error('SUPPLIER_MODELS_PAGINATION');
        if(typeof data.last_id!=='string'||!found.has(data.last_id)||data.last_id.length>120||cursors.has(data.last_id)||page===19)throw Error('SUPPLIER_MODELS_PAGINATION');
        cursor=data.last_id;cursors.add(cursor);
      }
      store.transaction(()=>check(row(id),current.revision));
      return {supplierId:id,revision:current.revision,models:[...found],discoveredAt:new Date().toISOString(),notice:'清单由供应商接口返回。可选择所需模型，实际调用能力以服务商权限与接口支持为准。'};
    },
  };
}
