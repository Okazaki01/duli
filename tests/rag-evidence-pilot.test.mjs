import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {baseline,buildRequest,calibrate,evaluate,labels,makeLock,model,parseResponse,pilotDecision,readPack} from '../scripts/jev-pilot/method.mjs';

const folder=fileURLToPath(new URL('../data/evals/jev-cpa-v1/',import.meta.url)),pack=readPack(folder);

test('frozen public payload omits labels and separates an inaccurate quote from a supported claim',()=>{
  assert.deepEqual(makeLock(pack),JSON.parse(readFileSync(new URL('../data/evals/jev-cpa-v1/protocol-lock.json',import.meta.url),'utf8')));
  for(const c of pack.cases){
    const body=buildRequest(c,pack.sources);
    assert.deepEqual(Object.keys(body.state).sort(),['asOf','claim','materials','question']);
    assert.deepEqual(Object.keys(body.state.materials[0]).sort(),['effectiveDate','locator','text','title']);
  }
  const c=pack.cases.find(c=>c.id==='c02');
  assert.equal(pack.gold.get(c.id).label,'supported');assert.equal(baseline(c,pack.sources),false);
});
test('only calibration labels select thresholds; reviewing every item fails the pilot decision',()=>{
  const all=new Map(pack.cases.map(c=>[c.id,{choice:'supported',probabilities:{supported:0.65,contradicted:0.2,not_stated:0.15}}]));
  const fixed=calibrate(pack,all);
  const changed={...pack,gold:new Map(pack.gold)};
  for(const c of pack.cases.filter(c=>c.split==='holdout'))changed.gold.set(c.id,{id:c.id,label:'supported',reason:'test'});
  assert.deepEqual(calibrate(changed,all),fixed);
  const base=evaluate(pack,'holdout').metrics,closed=evaluate(pack,'holdout',all,0.95).metrics;
  assert.equal(closed.pass,0);assert.equal(closed.falseHold,base.publishable);
  assert.equal(pilotDecision(base,closed),'本组尚未显示符合条件的净收益');
});
test('a Jev receipt must match the pinned model, all three labels and actual usage',()=>{
  const probs=Object.fromEntries(labels.map((k,i)=>[k,[0.72,0.21,0.07][i]]));
  const sample={model,answers:{relation:{type:'choice',choice:'supported',probabilities:probs,confidence:0.7}},usage:{input_tokens:200,output_tokens:48}};
  assert.equal(parseResponse(sample).inputTokens,200);
  assert.throws(()=>parseResponse({...sample,model:'different-model'}));
  assert.throws(()=>parseResponse({...sample,usage:{}}));
  assert.throws(()=>parseResponse({...sample,answers:{relation:{...sample.answers.relation,probabilities:{...probs,supported:1.02}}}}));
});
