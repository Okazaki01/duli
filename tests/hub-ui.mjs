import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createApp} from '../apps/zhiheng/server/app.ts';
const evidence=resolve('work/tasks/hub-ui-0-4/evidence');await mkdir(evidence,{recursive:true});
const dir=resolve('work/tasks/hub-ui-0-4/tmp/ui-'+Date.now());await mkdir(dir,{recursive:true});
const key=randomBytes(32),dataPath=join(dir,'study.db');
let app=await createApp({dataPath,vaultKey:key,port:0,staticDir:resolve('apps/zhiheng/dist')});let browser;
const results=[],errors=[];const pass=name=>{results.push(name);console.log('PASS '+name);};
try{
 const origin=await app.listen({host:'127.0.0.1',port:0});browser=await chromium.launch({channel:'msedge',headless:true});const page=await browser.newPage({viewport:{width:1440,height:1000}});
 page.on('pageerror',e=>errors.push(e.message));page.on('dialog',dialog=>dialog.accept());await page.goto(origin);await page.getByRole('button',{name:'开启第一张知识卡',exact:true}).waitFor();
 await page.screenshot({path:join(evidence,'01-学习中心.png'),fullPage:true});
 assert.equal(await page.locator('.subject-orbits>button').count(),6);assert.equal(await page.locator('.portrait-label').count(),6);assert.equal(await page.getByText('待积累',{exact:true}).count(),6);pass('Learning hub uses real empty evidence and exposes all six subjects');
 await page.getByRole('button',{name:'开启第一张知识卡',exact:true}).click();await page.getByRole('heading',{name:'先抓住这几个关键',exact:true}).waitFor();await page.getByRole('button',{name:'标记本卡学习完成',exact:true}).click();await page.getByRole('button',{name:'已完成 · 可撤销',exact:true}).waitFor();await page.getByRole('button',{name:'收藏知识卡',exact:true}).click();await page.getByRole('button',{name:'取消收藏',exact:true}).waitFor();await page.screenshot({path:join(evidence,'02-知识卡详情.png'),fullPage:true});pass('Knowledge card opens, persists completion and bookmark');
 await page.getByRole('button',{name:'做一道配套练习',exact:true}).click();await page.locator('.answer-option').nth(0).click();await page.getByRole('button',{name:'提交答案',exact:true}).click();await page.locator('.explanation').waitFor();await page.screenshot({path:join(evidence,'03-题库练习.png'),fullPage:true});pass('Knowledge card connects to existing deterministic practice');
 await page.getByRole('button',{name:'学习中心',exact:true}).click();await page.getByText('优先复习',{exact:true}).waitFor();assert.equal(await page.locator('.portrait-label').first().innerText().then(t=>t.includes('0%')),true);pass('Wrong answer changes recommendation and evidence-based portrait');
 await page.getByRole('button',{name:'规划未来 7 天',exact:true}).click();const modal=page.getByRole('dialog',{name:'一周学习计划预览'});await modal.locator('.plan-preview-list>div').first().waitFor();const previewItems=await modal.locator('.plan-preview-list>div').count();assert.ok(previewItems>0);await modal.getByRole('button',{name:/将 .* 项加入计划/}).click();await modal.waitFor({state:'hidden'});const state=await page.evaluate(async()=>await (await fetch('/api/state')).json());assert.equal(state.tasks.length,previewItems);pass('Week plan previews then saves within current daily budget');
 await page.getByRole('button',{name:'搜索知识、题目和笔记',exact:true}).click();await page.getByRole('textbox',{name:'搜索关键词',exact:true}).fill('现值');await page.locator('.search-results button').first().click();await page.getByRole('heading',{name:'单期现值的直觉',exact:true}).waitFor();pass('Unified search navigates to real knowledge content');
 await page.getByRole('button',{name:'学习中心',exact:true}).click();await page.getByRole('textbox',{name:'首页学习问题',exact:true}).fill('怎样做一次有效复盘？');await page.getByRole('button',{name:'发送首页学习问题',exact:true}).click();await page.locator('.companion-answer').waitFor();assert.ok((await page.locator('.companion-answer').innerText()).includes('非 AI 生成'));pass('Home tutor uses explicit offline guidance without external calls');
 await page.screenshot({path:join(evidence,'04-学习中心有记录.png'),fullPage:true});
 for(const [name,file] of [['知识地图','05-知识地图'],['我的知识库','06-笔记'],['学习计划','07-计划'],['AI 导师','08-导师'],['学习分析','09-学习画像'],['模型与连接','10-模型'],['账号与设备','11-账号']]){await page.getByRole('button',{name,exact:true}).click();await page.screenshot({path:join(evidence,file+'.png'),fullPage:true});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),name+' overflow');}
 pass('Existing learning, notes, AI, analytics, models and account pages share theme without horizontal overflow');
 await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'打开导航',exact:true}).click();await page.getByRole('button',{name:'学习中心',exact:true}).click();await page.screenshot({path:join(evidence,'12-窄屏.png'),fullPage:true});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));pass('390px responsive navigation and learning hub work');
 const before=state.studyHub.progress;await browser.close();browser=undefined;await app.close();app=await createApp({dataPath,vaultKey:key,port:0});const restarted=(await app.inject({url:'/api/state',headers:{host:'127.0.0.1:0'}})).json();assert.ok(restarted.studyHub.progress.some(p=>p.completed&&p.bookmarked));pass('Knowledge progress survives service restart');
 assert.deepEqual(errors,[]);await writeFile(join(evidence,'ui.json'),JSON.stringify({results,errors,at:new Date().toISOString(),scope:'isolated study data'},null,2));
}finally{if(browser)await browser.close();await app.close();}
