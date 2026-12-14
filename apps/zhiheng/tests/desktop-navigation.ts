import type { BrowserWindow } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// Invoked only by the isolated desktop self-test entry point.
export async function verifyDesktopNavigation(window: BrowserWindow, screenshot?: string) {
  const steps: { label: string; page: string; directory: string | null; sidebar: string | null }[] = [];
  const evaluate = (script: string) => window.webContents.executeJavaScript(script);
  const clickSelector = (selector: string) => `(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button) throw Error('NAVIGATION_TEST_BUTTON_MISSING');
    button.click();
  })()`;
  const sidebar = (name: string) => clickSelector(`.sidebar button[aria-label="${name}"]`);
  const breadcrumb = (name: string) => `(() => {
    const button = [...document.querySelectorAll('.topbar .breadcrumb button')].find(item => item.textContent === ${JSON.stringify(name)});
    if (!button) throw Error('NAVIGATION_TEST_BREADCRUMB_MISSING');
    button.click();
  })()`;
  async function step(label: string, script: string, page: string, branch: string, directory?: string) {
    await evaluate(script);
    for (let attempt = 0; attempt < 50; attempt++) {
      const value = await evaluate(`({
        page: document.querySelector('.app-shell')?.dataset.page,
        directory: document.querySelector('.navigation-directory h1')?.textContent ?? null,
        sidebar: document.querySelector('.nav-level-heading strong')?.textContent ?? null,
        teacherEditor: !!document.querySelector('.teacher-page'),
        harnessMode: !!document.querySelector('.harness-mode')
      })`);
      if (value.page === page && value.sidebar === branch && value.directory === (directory ?? null) &&
          (page !== 'navigation' || (!value.teacherEditor && !value.harnessMode))) {
        steps.push({label, page: value.page, directory: value.directory, sidebar: value.sidebar});
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error('NAVIGATION_TEST_FAILED: ' + label);
  }
  const root = () => step('return to all functions', breadcrumb('独砺'), 'navigation', '你想做什么？', '全部功能');
  await step('open tutor branch', sidebar('AI 导师'), 'navigation', 'AI 导师', 'AI 导师');
  await step('open teacher editor', sidebar('智能体配置'), 'teacher-config', 'AI 导师');
  await evaluate(`new Promise((resolve, reject) => {
    let attempts = 0;
    const timer = setInterval(() => {
      const input = document.querySelector('input[aria-label="教师名称"]');
      if (input && !input.disabled) { clearInterval(timer); resolve(true); }
      else if (++attempts === 50) { clearInterval(timer); reject(Error('TEACHER_EDITOR_NOT_READY')); }
    }, 100);
  })`);
  await evaluate(`(() => {
    globalThis.__duliNavigationTest = { originalConfirm: window.confirm, calls: 0, allow: false };
    window.confirm = () => { globalThis.__duliNavigationTest.calls++; return globalThis.__duliNavigationTest.allow; };
    const input = document.querySelector('input[aria-label="教师名称"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '未保存的合成教师名称');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  let confirmationCalls = 0;
  try {
    await step('cancel unsaved navigation', breadcrumb('AI 导师'), 'teacher-config', 'AI 导师');
    confirmationCalls = await evaluate('globalThis.__duliNavigationTest.calls');
    if (confirmationCalls !== 1) throw Error('UNSAVED_GUARD_NOT_INVOKED');
    await evaluate('globalThis.__duliNavigationTest.allow = true');
    await step('confirm tutor parent navigation', breadcrumb('AI 导师'), 'navigation', 'AI 导师', 'AI 导师');
  } finally {
    await evaluate('window.confirm = globalThis.__duliNavigationTest.originalConfirm; delete globalThis.__duliNavigationTest');
  }
  if (screenshot) {
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await new Promise(resolve => setTimeout(resolve, 150));
    mkdirSync(dirname(screenshot), {recursive: true});
    writeFileSync(screenshot, (await window.webContents.capturePage()).toPNG());
  }
  await step('reopen prior leaf from directory', clickSelector('.navigation-directory-items > button:last-child'), 'teacher-config', 'AI 导师');
  await root();
  await step('open learning branch', sidebar('学习'), 'navigation', '学习', '学习');
  await step('open knowledge branch', sidebar('教材与知识'), 'navigation', '教材与知识', '教材与知识');
  await step('open knowledge leaf', sidebar('知识地图'), 'learn', '教材与知识');
  await step('skip directly to learning ancestor', breadcrumb('学习'), 'navigation', '学习', '学习');
  await step('reopen knowledge directory', sidebar('教材与知识'), 'navigation', '教材与知识', '教材与知识');
  await step('sidebar back synchronizes content', sidebar('返回上一级菜单'), 'navigation', '学习', '学习');
  await root();
  await step('open agent branch', sidebar('AI 工作台'), 'navigation', 'AI 工作台', 'AI 工作台');
  await step('open harness', sidebar('Agent Harness'), 'harness', 'AI 工作台');
  await evaluate(clickSelector('.harness-nav-edge'));
  await step('harness breadcrumb returns to normal layout', clickSelector('.sidebar .breadcrumb button:last-of-type'), 'navigation', 'AI 工作台', 'AI 工作台');
  await root();
  return {status: 'PASS', steps, unsavedCancellationConfirmed: confirmationCalls === 1};
}
