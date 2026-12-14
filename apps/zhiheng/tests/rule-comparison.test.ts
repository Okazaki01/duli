import test from 'node:test';
import assert from 'node:assert/strict';
import {comparisonSchema,parseComparedAnswer,requestsComparison,resolveRulePair} from '../shared/rule-comparison';

test('old and new tax treatments are selected by the actual date, including the switch date',()=>{
  const both=resolveRulePair({topic:'vat-goods',originalDate:'2019-03-31',revisedDate:'2019-04-01'});
  assert.match(both.original.source!.excerpt,/16%/);assert.match(both.revised.source!.excerpt,/13%/);
  assert.notEqual(both.original.source!.title,both.revised.source!.title);
  assert.equal(requestsComparison('2019年注会真题请讲解'),true);
  assert.equal(requestsComparison('该厂2019年购买机器'),false);
  assert.equal(comparisonSchema.safeParse({topic:'vat-goods',originalDate:'2019-02-30',revisedDate:'2026-01-01'}).success,false);
  assert.equal(comparisonSchema.safeParse({topic:'vat-goods',originalDate:'2026-01-01',revisedDate:'2019-01-01'}).success,false);
});
test('a missing version stays unavailable; an answer must quote the corresponding side',()=>{
  const input={topic:'vat-goods' as const,originalDate:'2018-04-30',revisedDate:'2026-09-01'};
  const pair=resolveRulePair(input);
  assert.equal(pair.original.source,null);assert.match(pair.revised.source!.title,/增值税法/);
  const revised={answer:'按指定条件适用13%。',quote:'税率为百分之十三'};
  const answer=parseComparedAnswer(JSON.stringify({original:null,revised}),pair);
  assert.equal(answer.original,null);assert.equal(answer.revised,revised.answer);
  assert.throws(()=>parseComparedAnswer(JSON.stringify({original:revised,revised}),pair),/CITATION_REJECTED/);
  assert.equal(resolveRulePair({...input,revisedDate:'2027-01-01'}).revised.source,null);
  const two=resolveRulePair({...input,originalDate:'2018-12-01'});
  assert.throws(()=>parseComparedAnswer(JSON.stringify({original:revised,revised}),two),/CITATION_REJECTED/);
});
test('each independently supplied excerpt is limited to its declared period and retains its provenance',()=>{
  const source={title:'训练题给出的旧规',locator:'案例一第2段',excerpt:'案例指定使用历史计量法。',from:'2010-01-01',through:'2010-12-31'};
  const p=resolveRulePair(comparisonSchema.parse({topic:'manual',originalDate:'2010-08-01',revisedDate:'2026-11-21',originalSource:source,revisedSource:source}));
  assert.equal(p.original.source?.origin,'user');assert.equal(p.revised.source,null);
});

