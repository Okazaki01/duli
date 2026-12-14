import type {BrowserWindow} from 'electron';
import {mkdirSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';

export async function verifyDesktopToolDirectory(window: BrowserWindow, screenshot?: string) {
  const evaluate = (source: string) => window.webContents.executeJavaScript(source);
  const click = (selector: string) => evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw Error('TOOL_UI_ELEMENT_MISSING');
    element.click();
  })()`);
  const selectConversation = (title: string) => evaluate(`(() => {
    const element = [...document.querySelectorAll('.hc-chat-link')].find(button => button.textContent.includes(${JSON.stringify(title)}));
    if (!element) throw Error('TOOL_UI_CONVERSATION_MISSING');
    element.click();
  })()`);
  async function waitFor(source: string, label: string) {
    for (let count = 0; count < 100; count++) {
      if (await evaluate(source)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('TOOL_UI_FAILED: ' + label);
  }
  const countIs = (count: number) => `document.querySelectorAll('.hc-tool-card').length === ${count}`;
  await click('.sidebar button[aria-label="AI 工作台"]');
  await waitFor(`document.querySelector('.app-shell')?.dataset.page === 'navigation'`, 'agent directory');
  await click('.sidebar button[aria-label="Agent Harness"]');
  await waitFor(`!!document.getElementById('hc-tab-tools') && document.querySelectorAll('.hc-chat-link').length >= 1`, 'harness loaded');
  await selectConversation('目录验收 DSH');
  await click('#hc-tab-tools');
  await waitFor(countIs(7), 'DSH native catalogue');
  const dshNames = await evaluate(`[...document.querySelectorAll('.hc-tool-card-name code')].map(item => item.textContent)`);
  await click('.hc-tool-card summary');
  await waitFor(`document.querySelector('.hc-tool-card[open] pre')?.textContent.includes('properties')`, 'expand tool schema');
  await evaluate(`(() => {
    const input = document.querySelector('.hc-tool-search input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'duli_lesson_list');
    input.dispatchEvent(new Event('input', {bubbles: true}));
  })()`);
  await waitFor(countIs(1), 'search tools');
  await evaluate(`(() => {
    const input = document.querySelector('.hc-tool-search input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '');
    input.dispatchEvent(new Event('input', {bubbles: true}));
  })()`);
  await waitFor(countIs(7), 'clear search');
  await evaluate(`(() => {
    globalThis.__duliToolTest = {fetch: window.fetch, requests: 0};
    window.fetch = async (...args) => {
      const response = await globalThis.__duliToolTest.fetch.apply(window, args);
      if (String(args[0]).includes('/harness/tools?') && String(args[0]).includes('engine=dsh')) {
        globalThis.__duliToolTest.requests++;
        await new Promise(resolve => setTimeout(resolve, 600));
      }
      return response;
    };
  })()`);
  try {
    await click('button[aria-label="刷新工具目录"]');
    await waitFor('globalThis.__duliToolTest.requests > 0', 'delayed DSH response');
    await click('#hc-tab-conversation');
    await click('#hc-tab-tools');
    await waitFor(countIs(7), 'reopen catalogue during pending query');
    await new Promise(resolve => setTimeout(resolve, 750));
    if (!(await evaluate(countIs(7)))) throw Error('STALE_TOOL_DIRECTORY_RESPONSE');
  } finally {
    await evaluate('window.fetch = globalThis.__duliToolTest.fetch; delete globalThis.__duliToolTest');
  }
  await selectConversation('目录验收 DSH');
  await waitFor(countIs(7), 'final DSH catalogue');
  await evaluate(`document.getElementById('hc-tab-tools').dispatchEvent(new KeyboardEvent('keydown', {key: 'Home', bubbles: true}))`);
  await waitFor(`document.getElementById('hc-tab-conversation')?.getAttribute('aria-selected') === 'true'`, 'keyboard Home');
  await evaluate(`document.getElementById('hc-tab-conversation').dispatchEvent(new KeyboardEvent('keydown', {key: 'End', bubbles: true}))`);
  await waitFor(`document.getElementById('hc-tab-logs')?.getAttribute('aria-selected') === 'true'`, 'keyboard End');
  await click('#hc-tab-tools');
  await waitFor(countIs(7), 'reopen DSH tools');
  if (screenshot) {
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await new Promise(resolve => setTimeout(resolve, 150));
    mkdirSync(dirname(screenshot), {recursive: true});
    writeFileSync(screenshot, (await window.webContents.capturePage()).toPNG());
  }
  const compact = await evaluate(`({width: innerWidth, documentWidth: document.documentElement.scrollWidth,
    refreshHeight: document.querySelector('button[aria-label="刷新工具目录"]')?.getBoundingClientRect().height,
    tabHeight: document.getElementById('hc-tab-tools')?.getBoundingClientRect().height})`);
  if (compact.documentWidth > compact.width) throw Error('TOOL_DIRECTORY_HORIZONTAL_OVERFLOW');
  await click('.harness-nav-edge');
  await click('.sidebar .breadcrumb button[aria-label="返回全部功能"]');
  await waitFor(`document.querySelector('.app-shell')?.dataset.page === 'navigation'`, 'return to app');
  return {status: 'PASS', dshNames, search: true, schemaExpansion: true,
    staleResponseIsolation: true, keyboardTabs: true, compact, syntheticOnly: true};
}
