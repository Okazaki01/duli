import test from 'node:test';
import assert from 'node:assert/strict';
import { friendlyError } from '../client/friendly-errors';
import { navigation, navigationTree, findNavigationTrail, visibleNavigation } from '../client/navigation';

test('validation errors identify the field without exposing rejected input', () => {
  const message = JSON.stringify([{ code: 'too_small', path: ['password'], input: 'private-value' }]);
  assert.equal(friendlyError(message), '请检查密码，按输入框提示填写后再试。');
  assert.equal(friendlyError(message).includes('private-value'), false);
});

test('account and administrator errors explain the next action', () => {
  assert.match(friendlyError('internal', 'ADMIN_CODE_INVALID'), /管理员登录/);
  assert.match(friendlyError('internal', 'ACCOUNT_CONNECTION_RESTART_REQUIRED'), /重新打开独砺/);
  assert.match(friendlyError('internal', 'ACCOUNT_TLS_INVALID'), /安全证书/);
  assert.equal(friendlyError('服务暂时繁忙，请稍后重试。'), '服务暂时繁忙，请稍后重试。');
});

test('all original pages remain reachable through the hierarchical menu', () => {
  const topLevelLeaves = new Set(['neurons', 'friends']);
  const groupedPages=navigation.filter(item=>!topLevelLeaves.has(item.id));
  assert.equal(groupedPages.length,31);
  assert.equal(new Set(navigation.map(item => item.id)).size, 33);
  for (const item of groupedPages) assert.ok(findNavigationTrail(navigationTree, item.id)?.length);
  assert.deepEqual(findNavigationTrail(navigationTree,'neurons'),[]);
  assert.deepEqual(findNavigationTrail(navigationTree,'friends'),[]);
  assert.deepEqual(findNavigationTrail(navigationTree,'release')?.map(item=>item.id),['development-space']);
  assert.deepEqual(findNavigationTrail(navigationTree,'mentor')?.map(item=>item.id),['mentor-space']);
  assert.deepEqual(findNavigationTrail(navigationTree,'case-sim')?.map(item=>item.id),['mentor-space']);
  assert.deepEqual(findNavigationTrail(navigationTree,'teacher-config')?.map(item=>item.id),['mentor-space']);
  assert.equal(navigation.find(item=>item.id==='harness')?.label,'Agent Harness');
});

test('asset and extension centers have explicit names under the primary resource menu', () => {
  assert.equal(navigation.find(item => item.id === 'assets')?.label, '资产中心');
  assert.deepEqual(findNavigationTrail(navigationTree, 'assets')?.map(item => item.id), ['asset-space']);
  assert.deepEqual(findNavigationTrail(navigationTree, 'extensions')?.map(item => item.id), ['asset-space']);
  assert.match(navigation.find(item => item.id === 'assets')!.keywords, /我的资料/);
});

test('function search includes common words and technical names', () => {
  assert.match(navigation.find(item => item.id === 'harness')!.keywords, /聊天/);
  assert.match(navigation.find(item => item.id === 'models')!.keywords, /密钥/);
  assert.match(navigation.find(item => item.id === 'workflows')!.keywords, /画布/);
});

test('account web keeps only the functions it supports', () => {
  const ids: string[] = [];
  function walk(nodes: ReturnType<typeof visibleNavigation>) {
    for (const node of nodes) {
      if ('children' in node) walk([...node.children]);
      else ids.push(node.id);
    }
  }
  walk(visibleNavigation(navigationTree, true));
  assert.deepEqual(ids.sort(), ['dashboard', 'study', 'practice', 'review', 'analytics', 'plan', 'library', 'account'].sort());
});
