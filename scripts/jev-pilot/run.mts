import {existsSync,mkdirSync,readFileSync,readdirSync,renameSync,writeFileSync,unlinkSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {version,model,inputUsdPerMillion,readPack,makeLock,buildRequest,parseResponse,
  checkedChoice,calibrate,evaluate,pilotDecision,quantile,fingerprint} from './method.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const data=join(root,'data/evals',version);
const task=join(root,'work/tasks/duli-jev-pilot-20261122');
const roadmap=join(root,'docs/product/Jev证据核验试点.md');
const official='https://api.typesafe.ai';
const tariff={usdPerMillionInput:inputUsdPerMillion,usdPerMillionOutput:0,asOf:'2026-11-22',source:'https://docs.typesafe.ai/models'};
const json=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
function write(path,value){
  mkdirSync(dirname(path),{recursive:true});const tmp=path+'.'+randomUUID()+'.tmp';
  try{writeFileSync(tmp,value,{flag:'wx',flush:true});renameSync(tmp,path);}finally{if(existsSync(tmp))unlinkSync(tmp);}
}
const emit=(path,obj)=>write(path,JSON.stringify(obj,null,2)+'\n');
function writeIfChanged(path,obj){
  const text=JSON.stringify(obj,null,2)+'\n';
  if(!existsSync(path)||readFileSync(path,'utf8')!==text)write(path,text);
}
const digestMap=map=>fingerprint([...map.entries()].sort(([a],[b])=>a.localeCompare(b)));

function attemptFiles(out,id){
  const dir=join(out,'attempts',id);
  return existsSync(dir)?readdirSync(dir).filter(n=>/^\d{4}\.start\.json$/.test(n)).sort():[];
}
function collect(out,pack){
  const scores=new Map(),pending=[],rejects=[];
  for(const c of pack.cases){
    const expected=fingerprint(buildRequest(c,pack.sources));
    for(const startFile of attemptFiles(out,c.id)){
      const stem=join(out,'attempts',c.id,startFile.slice(0,4)),start=json(stem+'.start.json');
      assert.equal(start.requestHash,expected,'RECEIPT_INPUT_MISMATCH');
      if(existsSync(stem+'.ok.json')){
        const r=json(stem+'.ok.json');
        assert.equal(r.requestHash,expected);assert.equal(r.id,c.id);assert.equal(r.model,model);
        parseResponse({model:r.model,answers:{relation:{type:'choice',...r}},usage:{input_tokens:r.inputTokens,output_tokens:r.outputTokens}});
        assert(Number.isFinite(r.latencyMs)&&r.latencyMs>=0);
        assert(!scores.has(c.id),'DUPLICATE_ACCEPTED_SAMPLE');scores.set(c.id,r);
      }else if(existsSync(stem+'.error.json')&&json(stem+'.error.json').state==='rejected'){
        rejects.push({id:c.id,attempt:start.attempt,code:json(stem+'.error.json').code});
      }else pending.push({id:c.id,attempt:start.attempt});
    }
  }
  return {scores,pending,rejects};
}
function comparison(pack,predictions,frozen){
  const baseline=evaluate(pack,'holdout').metrics,holdout=evaluate(pack,'holdout',predictions,frozen.threshold);
  return {calibration:frozen,holdout,decision:pilotDecision(baseline,holdout.metrics)};
}
const controls=[
  {id:'local-nli',name:'mDeBERTa',directory:'local-nli',revision:'8adb042d524ecd5c26d3e3ba0e3fbcf7e2d0864c',weights:'27c39e884c14b03cf46cfc5485971b6db70ff330220d93dfe729c63fde43af0e'},
  {id:'laya-local',name:'Laya 多语言版',directory:'laya-local',revision:'7888aeecb5e80bfde9952292c18de28e974eabc4',weights:'9d628fd971b700382ac6f65920a86f149777b2e748e0c955fb3b19695aa8f204',inputs:'808ebb48bd30bd5e39f20e0d1bea6cb07a44bd77671255929b0d9b9181032b92'},
];
function localControl(pack,out,spec){
  const path=join(task,spec.directory,'predictions.json');if(!existsSync(path))return null;
  const local=json(path);
  assert.equal(local.method,spec.id);assert.equal(local.revision,spec.revision,'LOCAL_REVISION_CHANGED');
  assert.equal(local.modelSha256,spec.weights,'LOCAL_WEIGHTS_CHANGED');assert(/^[a-f0-9]{64}$/.test(local.inputFingerprint));
  if(spec.inputs)assert.equal(local.inputFingerprint,spec.inputs,'LOCAL_PROMPT_CHANGED');
  assert.equal(local.caseFileSha256,pack.rawHash.cases,'LOCAL_INPUT_CHANGED');assert.equal(local.sourceFileSha256,pack.rawHash.sources,'LOCAL_SOURCE_CHANGED');
  assert.equal(local.items.length,pack.cases.length);const predictions=new Map();
  for(const item of local.items){
    assert(!predictions.has(item.id));assert(Number.isFinite(item.latencyMs)&&item.latencyMs>=0);
    predictions.set(item.id,checkedChoice(item.choice,item.probabilities));
  }
  const calibrationOnly=new Map(pack.cases.filter(c=>c.split==='calibration').map(c=>[c.id,predictions.get(c.id)]));
  const frozen={...calibrate(pack,calibrationOnly),inputDigest:digestMap(calibrationOnly),inputFingerprint:local.inputFingerprint};
  const thresholdFile=join(out,spec.id+'-threshold.json');
  if(existsSync(thresholdFile))assert.equal(fingerprint(json(thresholdFile)),fingerprint(frozen),'LOCAL_CALIBRATION_CHANGED');
  else emit(thresholdFile,frozen);
  const stats=comparison(pack,predictions,frozen);
  return {method:spec.id,model:local.model,revision:local.revision,modelSha256:local.modelSha256,...stats,
    p50Ms:quantile(local.items.map(i=>i.latencyMs),0.5),p95Ms:quantile(local.items.map(i=>i.latencyMs),0.95)};
}
function refresh(ctx,code=null){
  const {out,pack,lockId}=ctx, {scores,pending,rejects}=collect(out,pack);
  const completed=[...scores.values()],counts={};
  for(const split of ['calibration','holdout'])counts[split]=pack.cases.filter(c=>c.split===split&&scores.has(c.id)).length;
  const calibrationPath=join(out,'calibration.json');let frozen=null,officialResult=null;
  const inputTokens=completed.reduce((n,r)=>n+r.inputTokens,0),outputTokens=completed.reduce((n,r)=>n+r.outputTokens,0);
  if(counts.calibration===12){
    const calibrationOnly=new Map(pack.cases.filter(c=>c.split==='calibration').map(c=>[c.id,scores.get(c.id)]));
    frozen={...calibrate(pack,calibrationOnly),inputDigest:digestMap(calibrationOnly)};
    if(existsSync(calibrationPath))assert.equal(fingerprint(json(calibrationPath)),fingerprint(frozen),'CALIBRATION_LOCK_CHANGED');
    else emit(calibrationPath,frozen);
  }
  if(counts.holdout>0)assert(frozen,'HOLDOUT_BEFORE_CALIBRATION');
  if(counts.holdout===12)officialResult=comparison(pack,scores,frozen);
  const base={calibration:evaluate(pack,'calibration'),holdout:evaluate(pack,'holdout')};
  writeIfChanged(join(out,'baseline.json'),base);
  const local=controls.map(spec=>localControl(pack,out,spec));
  for(const control of local)if(control)writeIfChanged(join(out,control.method+'-report.json'),control);
  const outstanding=[...pending,...rejects].find(a=>!scores.has(a.id));
  const status=officialResult?'实测完成':code??(outstanding?'待核对请求 '+outstanding.id:!completed.length?'已暂停，未调用':'等待续跑');
  const summary={version,lockId,baseline:base.holdout.metrics,model,officialStatus:status,counts,
    officialResult,pending,rejects,knownUsage:completed.length?{inputTokens,outputTokens,estimatedUsd:inputTokens*inputUsdPerMillion/1e6}:null,
    tariff,p50Ms:quantile(completed.map(r=>r.latencyMs),0.5),p95Ms:quantile(completed.map(r=>r.latencyMs),0.95),
    localControls:local.filter(Boolean).map(c=>({method:c.method,model:c.model,threshold:c.calibration.threshold,...c.holdout.metrics,decision:c.decision}))};
  writeIfChanged(join(out,'summary.json'),summary);
  const relative='../../work/tasks/duli-jev-pilot-20261122/evidence/'+lockId+'/';
  const b=base.holdout.metrics,c=officialResult?.holdout.metrics;
  const fmt=(m)=>`错断言放行 ${m.falsePass}/${m.unsupported}，合格断言送核对 ${m.falseHold}/${m.publishable}`;
  const table=[
    '| 项目 | 状态 |','| --- | --- |',
    `| 公开题集 | 已冻结 24 题。两领域、两集合均衡分组。版本指纹 \`${lockId}\`。 |`,
    `| 原程序基线 | 已跑完 24 题。留出集${fmt(b)}。支持但引文不合格的对照在逐题结果单列。[基线结果](${relative}baseline.json) |`,
    ...controls.map((spec,i)=>{const control=local[i];return `| ${spec.name} · 本机 | ${control?`已跑完 24 题。阈值 ${control.calibration.threshold}，留出集${fmt(control.holdout.metrics)}，放行 ${control.holdout.metrics.pass}/12，P50 / P95 为 ${Math.round(control.p50Ms)} / ${Math.round(control.p95Ms)} ms。[独立结果](${relative}${spec.id}-report.json)`:'尚无匹配冻结模型与题集的本机预测。'} |`;}),
    `| 官方 Jev 1.14 | ${status}。校准集 ${counts.calibration}/12，留出集 ${counts.holdout}/12。${c?`阈值 ${frozen.threshold}，留出集${fmt(c)}。`:'中文 CPA 效果 NOT VERIFIED。'} |`,
    `| 官方耗时与费用 | ${completed.length?`已确认 ${completed.length} 题，P50 ${Math.round(summary.p50Ms)} ms，P95 ${Math.round(summary.p95Ms)} ms。输入 ${inputTokens} token，按公价估算 ${summary.knownUsage.estimatedUsd.toFixed(6)} 美元。`:'尚无官方成功回执，可计量的中文样本耗时与费用均为 NOT VERIFIED。'}${pending.length?`有 ${pending.length} 次请求结果或账单待核对。`:''} |`,
    `| 决定 | ${local[1]?'Laya：'+local[1].decision+'。':'Laya 等待本机留出集实测。'} 官方 Jev 保留为历史比较项。正式教学继续使用当前混合 RAG。[状态与计量](${relative}summary.json) |`,
  ].join('\n');
  const body=readFileSync(roadmap,'utf8'),markers=/<!-- jev-progress:start -->[\s\S]*?<!-- jev-progress:end -->/g;
  assert.equal([...body.matchAll(markers)].length,1,'ROADMAP_MARKERS');
  const updated=body.replace(markers,()=>'<!-- jev-progress:start -->\n'+table+'\n<!-- jev-progress:end -->');
  if(updated!==body)write(roadmap,updated);
  return summary;
}
async function officialRequest(path,key,request){
  const options={method:request?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(60000),
    headers:{Authorization:'Bearer '+key,...(request?{'Content-Type':'application/json'}:{})},...(request?{body:JSON.stringify(request)}:{})};
  const response=await fetch(official+path,options);
  if(!response.ok){await response.body?.cancel();throw Error('HTTP_'+response.status);}
  return response.json();
}
async function send(ctx,c,key,retryId){
  const {out,pack}=ctx,request=buildRequest(c,pack.sources),requestHash=fingerprint(request);
  const files=attemptFiles(out,c.id),attempt=files.length+1;
  if(files.length&&retryId!==c.id)throw Error('核对上次 '+c.id+' 的请求记录后再决定是否重发');
  const dir=join(out,'attempts',c.id);mkdirSync(dir,{recursive:true});
  const stem=join(dir,String(attempt).padStart(4,'0'));
  // Exclusive before network I/O, including concurrent runs and uncertain crashes.
  writeFileSync(stem+'.start.json',JSON.stringify({id:c.id,model,requestHash,attempt,at:new Date().toISOString()}),{flag:'wx',flush:true});
  const start=performance.now();
  try{
    const response=await officialRequest('/v1/systemone',key,request);
    const decision=parseResponse(response),latencyMs=Math.round(performance.now()-start);
    emit(stem+'.ok.json',{id:c.id,model,requestHash,attempt,...decision,latencyMs});
  }catch(e){
    const msg=String(e?.message??''),code=/^HTTP_\d{3}$/.test(msg)?msg:'UNCONFIRMED_RESULT';
    emit(stem+'.error.json',{id:c.id,code,state:['HTTP_400','HTTP_401','HTTP_403','HTTP_404','HTTP_422','HTTP_429'].includes(code)?'rejected':'unknown'});
    throw Error(c.id+' '+code);
  }
}
async function main(){
  const args=process.argv.slice(2),live=args.includes('--live'),retry=args.indexOf('--retry-case');
  const retryId=retry<0?null:args[retry+1];
  assert(args.every((v,i)=>v==='--live'||v==='--retry-case'||i===retry+1&&retry>=0&&/^c\d{2}$/.test(v))&&(!retryId||live),'Invalid arguments');
  if(retry>=0)assert(live&&/^c\d{2}$/.test(retryId),'Invalid retry case');
  const pack=readPack(data),lock=makeLock(pack);
  assert.equal(fingerprint(lock),fingerprint(json(join(data,'protocol-lock.json'))),'FROZEN_DATA_OR_METHOD_CHANGED');
  const lockId=fingerprint(lock).slice(0,16),ctx={pack,lockId,out:join(task,'evidence',lockId)};
  mkdirSync(ctx.out,{recursive:true});
  const mutex=new DatabaseSync(join(ctx.out,'writer.sqlite'));
  try{
    mutex.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
    const key=live?process.env.TYPESAFE_API_KEY?.trim():undefined;
    let state=refresh(ctx,live&&!key?'缺少 TypeSafe 授权':null);
    if(!live||state.officialResult){console.log('本地进度已更新。 '+roadmap);return;}
    if(!key)throw Error('缺少 TYPESAFE_API_KEY，请使用隐藏输入入口。');
    try{
    const list=await officialRequest('/v1/models',key);
    if(!list?.models?.some(m=>m.name===model))throw Error('当前账号未列出冻结模型 '+model);
    for(const split of ['calibration','holdout']){
      if(split==='holdout')assert(existsSync(join(ctx.out,'calibration.json')));
      for(const c of pack.cases.filter(c=>c.split===split)){
        if(collect(ctx.out,pack).scores.has(c.id))continue;
        await send(ctx,c,key,retryId);state=refresh(ctx);
      }
    }
    console.log('真实 Jev 对照完成。 '+state.officialResult.decision);
  }catch(e){
    const msg=String(e?.message??'');
    const safe=msg.match(/(?:c\d{2} )?(?:HTTP_\d{3}|UNCONFIRMED_RESULT)/)?.[0]??'请核对账号、网络或本地请求记录';
    refresh(ctx,'本次停止 · '+safe);throw Error(safe);
    }
  }finally{mutex.close();}
}
main().catch(e=>{console.error('Jev 试点：'+e.message);process.exitCode=1;});
