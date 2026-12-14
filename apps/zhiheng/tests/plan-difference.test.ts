import test from 'node:test';
import assert from 'node:assert/strict';
import { planDifference, planSubjectLabel } from '../shared/plan-difference';
import type { PlanTask } from '../../../packages/contracts/src/learning-plan';

const task = (id: string, overrides: Partial<PlanTask> = {}): PlanTask => ({
  id, title: '会计练习', subject: 'accounting', minutes: 30, dueDate: '2027-01-01', done: false, ...overrides,
});

test('plan differences use task identity and show destructive completion changes', () => {
  const before = [task('one', { done: true }), task('two', { done: true }), task('three')];
  const after = [task('one'), task('three', { minutes: 45 }), task('four')];
  const diff = planDifference(before, after);
  assert.deepEqual(diff.added.map(item => item.id), ['four']);
  assert.deepEqual(diff.changed.map(item => item.after.id), ['one', 'three']);
  assert.deepEqual(diff.removed.map(item => item.id), ['two']);
  assert.deepEqual(diff.completedRemoved.map(item => item.id), ['two']);
  assert.deepEqual(diff.completionChanged.map(item => item.after.id), ['one']);
  assert.deepEqual(diff.completedReopened.map(item => item.after.id), ['one']);
});

test('reordered tasks and objects with the same visible fields do not count as changes', () => {
  const first = task('first'), second = task('second', { subject: 'paper1', done: true });
  assert.deepEqual(planDifference([first, second], [{ ...second }, { ...first }]), {
    added: [], changed: [], removed: [], completedRemoved: [], completionChanged: [], completedReopened: [],
  });
});

test('comprehensive and user-defined subject values remain visible', () => {
  assert.equal(planSubjectLabel('paper1'), '综合试卷一');
  assert.equal(planSubjectLabel('paper2'), '综合试卷二');
  assert.equal(planSubjectLabel('自定义科目'), '自定义科目');
  assert.equal(planSubjectLabel(''), '未填写');
});

test('completion changes include newly completed tasks without marking them reopened', () => {
  const before = [task('one')];
  const after = [task('one', { done: true })];
  const diff = planDifference(before, after);
  assert.equal(diff.completionChanged.length, 1);
  assert.equal(diff.completedReopened.length, 0);
  assert.equal(diff.changed[0].before.done, false);
  assert.equal(diff.changed[0].after.done, true);
});
