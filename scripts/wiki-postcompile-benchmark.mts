import assert from 'node:assert/strict';
import {mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {compileWiki,checkCompiledWikis} from '../apps/zhiheng/server/modules/wiki/compiler.ts';
import {wikiLayaPaths,runWikiLaya} from '../apps/zhiheng/server/modules/wiki/laya.ts';
import {layaLabels,layaModel,layaRevision,layaWeights,wikiThreshold} from '../apps/zhiheng/shared/wiki.ts';

const root=fileURLToPath(new URL('../',import.meta.url));
const fixture=join(root,'data/evals/wiki-laya-v1'),out=join(root,'work/tasks/duli-wiki-laya-20261123/evidence');
const load=(p:string)=>JSON.parse(readFileSync(p,'utf8'));
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const fileHash=(p:string)=>hash(readFileSync(p,'utf8').replaceAll('\r\n','\n'));
const snapshot=join(out,'wiki-predictions.json'),lock=load(join(fixture,'protocol.json'));
assert.equal(lock.revision,layaRevision);assert.equal(lock.supportThreshold,wikiThreshold);assert.equal(lock.weightsSha256,layaWeights);
assert.equal(fileHash(join(fixture,'pages.json')),lock.pagesSha256Lf);
const input=load(join(fixture,'pages.json'));
const pages=input.pages.map((p:any)=>({id:p.id,compiled:compileWiki(p,p.claims)}));
assert.equal(pages.length,8);assert.equal(pages.reduce((n:number,p:any)=>n+p.compiled.claims.length,0),48);
const ids=pages.flatMap((p:any)=>p.compiled.claims.map((c:any)=>c.id));
assert.equal(new Set(ids).size,48);
const paths=wikiLayaPaths(resolve(root,'apps/zhiheng/desktop/wiki-laya.py'));
const metadata={version:lock.version,model:layaModel,revision:layaRevision,modelSha256:layaWeights,threshold:wikiThreshold,
  pagesSha256:lock.pagesSha256Lf,compiledPages:pages.map((p:any)=>({id:p.id,digest:p.compiled.digest})),
  implementation:[paths.script,join(root,'apps/zhiheng/server/modules/wiki/compiler.ts')].map(fileHash)};
mkdirSync(out,{recursive:true});

const counts=(items:any[],keep:(r:any)=>boolean)=>items.filter(keep).length;
function stats(items:any[]){
  const n=items.length,nClassified=counts(items,r=>r.choice!==null),correct=counts(items,r=>r.choice===r.expected);
  const matrix=Object.fromEntries(layaLabels.map(g=>[g,Object.fromEntries([...layaLabels,'not_checked'].map(label=>[label,counts(items,r=>r.expected===g&&(r.choice??'not_checked')===label)]))]));
  const classes=Object.fromEntries(layaLabels.map(label=>{const tp=counts(items,r=>r.expected===label&&r.choice===label),allGold=counts(items,r=>r.expected===label),allPred=counts(items,r=>r.choice===label);return [label,{gold:allGold,predicted:allPred,correct:tp,recall:allGold?tp/allGold:null,precision:allPred?tp/allPred:null,f1:allPred+allGold?2*tp/(allPred+allGold):0}];}));
  function routing(normal:(r:any)=>boolean){
    const eligible=counts(items,r=>r.publishable),unsafe=n-eligible;
    const falseRoutine=counts(items,r=>!r.publishable&&normal(r)),falseFlag=counts(items,r=>r.publishable&&!normal(r));
    return {eligible,unsafe,falseRoutine,falseFlag,correctRouting:n-falseRoutine-falseFlag,routingAccuracy:(n-falseRoutine-falseFlag)/n,flagged:counts(items,r=>!normal(r))};
  }
  return {total:n,classified:nClassified,correct,accuracy:correct/n,classifiedAccuracy:nClassified?correct/nClassified:null,matrix,classes,
    macroF1:layaLabels.reduce((sum,s)=>sum+classes[s].f1,0)/3,
    quoteChecksCorrect:counts(items,r=>r.quoteOk===r.quoteExpected),baseline:routing(r=>r.quoteOk),withLaya:routing(r=>r.priority==='routine')};
}

const command=process.argv[2];
if(command==='predict'){
  if(existsSync(snapshot))throw Error('原始预测已存在；使用 score 复算或为新一轮创建新版本。');
  // The scoring branch below is the only place that opens the gold file.
  const started=performance.now();
  const checked=await checkCompiledWikis(pages,(rows,signal)=>runWikiLaya(paths,rows,signal));
  const items=pages.flatMap((p:any)=>p.compiled.claims.map((c:any)=>({page:p.id,id:c.id,...checked.get(p.id)![c.id]})));
  const result={...metadata,elapsedMs:Math.round(performance.now()-started),items};
  writeFileSync(snapshot,JSON.stringify(result,null,2)+'\n',{flag:'wx',flush:true});
  console.log('已保存 8 页、48 条断言的盲测结果。');
}else if(command==='score'){
  const predicted=load(snapshot);
  for(const [key,value] of Object.entries(metadata))if(key!=='implementation')assert.deepEqual(predicted[key],value,'预测与当前输入或实现不一致：'+key);
  assert.equal(predicted.implementation[0],metadata.implementation[0],'本机推理程序与预测时不同');
  // Replay the saved inference through the shipping compiler. Every evidence/prompt hash,
  // probability and route must match the original blind prediction before opening labels.
  const judged=predicted.items.filter((r:any)=>r.inputTokens!==undefined);
  const replay=await checkCompiledWikis(pages,async rows=>{
    assert.equal(rows.length,judged.length);
    return rows.map((row,i)=>({id:row.id,choice:judged[i].choice,probabilities:judged[i].probabilities,
      truncated:judged[i].choice===null,inputTokens:judged[i].inputTokens,latencyMs:judged[i].latencyMs}));
  });
  for(const {page,id,...before} of predicted.items)
    assert.deepEqual(JSON.parse(JSON.stringify(replay.get(page)![id])),before,'复核输入或分流已改变：'+id);
  assert.equal(fileHash(join(fixture,'gold.json')),lock.goldSha256Lf);
  const gold=load(join(fixture,'gold.json')).labels,byId=new Map<string,any>(gold.map((g:any)=>[g.id,g]));
  assert.deepEqual(new Set(predicted.items.map((r:any)=>r.id)),new Set(ids));
  assert.deepEqual(new Set(byId.keys()),new Set(ids));assert.equal(predicted.items.length,48);assert.equal(gold.length,48);
  const details=predicted.items.map((r:any)=>{
    const g=byId.get(r.id);assert(layaLabels.includes(g.label));
    const publishable=g.label==='supported'&&g.quoteExpected!==false;
    return {...r,expected:g.label,quoteExpected:g.quoteExpected!==false,publishable,why:g.reason};
  });
  const summary={...metadata,originalImplementation:predicted.implementation,blindReplayMatched:true,elapsedMs:predicted.elapsedMs,metrics:stats(details),perSubject:Object.fromEntries(['会计','税法'].map(subject=>[subject,stats(details.filter((r:any)=>input.pages.find((p:any)=>p.id===r.page)?.subject===subject))])),details};
  writeFileSync(join(out,'wiki-accuracy.json'),JSON.stringify(summary,null,2)+'\n');
  console.log(JSON.stringify(summary.metrics));
 }else if(command==='organic'){
  const path=join(out,'ui-organic-input.json'),drafts=load(path).pages,reference=load(join(out,'ui-organic-gold.json'));
  assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'),reference.inputSha256);
  const keys=drafts.flatMap((p:any)=>p.claims.map((c:any)=>p.id+'/'+c.id)),gold=new Map<string,any>(reference.labels.map((r:any)=>[r.pageId+'/'+r.claimId,r]));
  const predicted=load(join(out,'ui-organic-predictions.json')).pages.flatMap((p:any)=>p.checks.map((r:any)=>({...r,page:p.id})));
  assert.equal(new Set(keys).size,keys.length);assert.deepEqual(new Set(gold.keys()),new Set(keys));
  assert.equal(predicted.length,keys.length);assert.deepEqual(new Set(predicted.map((r:any)=>r.page+'/'+r.id)),new Set(keys));
  const details=predicted.map((r:any)=>{const g=gold.get(r.page+'/'+r.id);assert(layaLabels.includes(g.label));
    return {...r,expected:g.label,quoteExpected:g.quoteExpected,publishable:g.label==='supported'&&g.quoteExpected,why:g.reason};
  });
  const summary={source:'Windows 成品真实编译输出，独立工程标注；与挑战集分开报告。',inputSha256:reference.inputSha256,
    predictionSha256:fileHash(join(out,'ui-organic-predictions.json')),model:layaModel,revision:layaRevision,threshold:wikiThreshold,metrics:stats(details),details};
  writeFileSync(join(out,'ui-organic-accuracy.json'),JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify(summary.metrics));
}else{throw Error('predict 执行盲测，score 计分冻结草稿，organic 计分实际编译页。');}
