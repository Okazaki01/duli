import assert from 'node:assert/strict';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {chromium,_electron} from 'playwright';
import {createApp} from '../apps/zhiheng/server/app.ts';

const root=resolve('work/tasks/duli-p2-foundation-20261106'),evidence=join(root,'evidence');
const runRoot=join(root,'tmp','ui-'+randomUUID());
await mkdir(evidence,{recursive:true});
const facts=[],errors=[];
let app,browser,desktop;
const desktopPath=process.env.P2_DESKTOP_EXE;
async function state(page){return page.evaluate(()=>fetch('/api/state').then(r=>r.json()));}
async function annual(page){await page.getByRole('button',{name:'年度内容',exact:true}).click();await page.getByRole('heading',{name:'看清年份，再开始学习。'}).waitFor();}
async function openMaterial(page,unit){
 await page.getByLabel('内容年度',{exact:true}).selectOption('2026');
 await page.getByLabel('科目与试卷',{exact:true}).selectOption(unit);
 await page.getByRole('button',{name:/六科与综合双卷 · 原创思路演练/}).click();
 const acknowledgment=page.getByLabel('我了解此包并非目标年度或尚未完成大纲与内容审核，仍以演练模式阅读。',{exact:true});
 await acknowledgment.check();
 await page.locator('.p2-lesson-list button').first().click();
}
async function exercise(page,mode){
 page.on('pageerror',error=>errors.push(mode+':'+error.message));page.on('dialog',dialog=>dialog.accept());
 await page.getByRole('button',{name:'开始学习建档',exact:true}).waitFor();
 await annual(page);
 assert.match(await page.locator('.p2-status').innerText(),/目标年度暂无已核验内容包/);
 assert.match(await page.locator('.p2-pack-list').innerText(),/2027 年暂无/);
 await page.getByRole('button',{name:'调整学习档案',exact:true}).click();
 const dialog=page.getByRole('dialog',{name:'你的学习档案',exact:true});
 await dialog.getByLabel('称呼',{exact:true}).fill('独砺P2'+mode);
 await dialog.getByLabel('目标考试年度',{exact:true}).fill('2026');
 await dialog.getByLabel('工作日每天可用分钟',{exact:true}).fill('35');
 await dialog.getByLabel('周末每天可用分钟',{exact:true}).fill('80');
 await dialog.getByLabel('计划起始日',{exact:true}).fill('2026-11-06');
 await dialog.getByRole('button',{name:'预览学习计划',exact:true}).click();
 await dialog.getByRole('heading',{name:'确认你的学习计划',exact:true}).waitFor();
 assert.equal((await state(page)).tasks.length,0);
 await page.screenshot({path:join(evidence,mode+'-enrollment-preview.png')});
 await dialog.getByRole('button',{name:'确认并保存',exact:true}).click();
 await dialog.waitFor({state:'hidden'});
 let s=await state(page);assert.equal(s.p2.setup.completed,true);assert.equal(s.profile.displayName,'独砺P2'+mode);assert.ok(s.tasks.length>0);
 facts.push({case:mode+'-enrollment-preview-no-write-confirm-persist',status:'PASS',tasks:s.tasks.length});
 await openMaterial(page,'paper1');
 const draft=mode+'：差额10万元；资料不足，应核实在途凭据。';
 await page.getByLabel('我的草稿',{exact:true}).fill(draft);
 await page.getByRole('button',{name:'查看参考复盘',exact:true}).click();
 assert.match(await page.locator('.p2-reference').innerText(),/10万元/);
 await page.getByLabel('我已完成本材料的阅读与自评（不代表考试评分或掌握度）',{exact:true}).check();
 await page.getByRole('button',{name:'保存草稿与状态',exact:true}).click();
 await page.getByText('当前内容版本的草稿与学习状态已保存。',{exact:true}).waitFor();
 await openMaterial(page,'paper2');
 await page.getByLabel('我的草稿',{exact:true}).fill(mode+'：净现值为零，供应风险仍需评估。');
 await page.getByRole('button',{name:'保存草稿与状态',exact:true}).click();
 await page.waitForFunction(()=>!document.body.innerText.includes('有未保存的修改'));
 facts.push({case:mode+'-two-separate-comprehensive-materials-draft-and-reference',status:'PASS'});
 await page.screenshot({path:join(evidence,mode+'-paper2.png')});
 await page.reload();await annual(page);await openMaterial(page,'paper1');
 assert.equal(await page.getByLabel('我的草稿',{exact:true}).inputValue(),draft);
 assert.equal(await page.getByLabel('我已完成本材料的阅读与自评（不代表考试评分或掌握度）',{exact:true}).isChecked(),true);
 facts.push({case:mode+'-reload-draft-recovery',status:'PASS'});
 assert.ok((await state(page)).p2.packs.every(p=>p.pack.review.status==='unreviewed'));
 assert.equal(await page.evaluate(()=>typeof window.require),'undefined');
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 return draft;
}
try {
 app=await createApp({dataPath:join(runRoot,'web/study.db'),vaultKey:randomBytes(32),port:0,staticDir:resolve('apps/zhiheng/dist'),accountBaseUrl:'http://127.0.0.1:53071'});
 const origin=await app.listen({host:'127.0.0.1',port:0});
 browser=await chromium.launch({channel:'chrome',headless:true});
 const page=await browser.newPage({viewport:{width:1450,height:1000},acceptDownloads:true});
 await page.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
 await page.goto(origin);await exercise(page,'web');
 // Confirm a new local content version through the real file control.
 const installed=(await state(page)).p2.packs.find(p=>p.pack.id==='DULI-FOUNDATION-2026');
 const pack=structuredClone(installed.pack);pack.id='ui-original-'+randomUUID();pack.title='界面导入原创内容样本';
 await page.getByLabel('选择内容包 JSON',{exact:true}).setInputFiles({name:'original.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(pack))});
 const importDialog=page.getByRole('dialog',{name:'确认内容包信息',exact:true});await importDialog.waitFor();
 assert.equal((await state(page)).p2.packs.length,2);
 await importDialog.getByLabel('我已查看来源、权利、审核声明及覆盖缺口。',{exact:true}).check();await importDialog.getByRole('button',{name:'确认导入',exact:true}).click();await importDialog.waitFor({state:'hidden'});
 assert.equal((await state(page)).p2.packs.length,3);
 facts.push({case:'web-local-content-file-preview-then-import',status:'PASS'});
 // Export via the product button and restore a legacy v1 backup through UI.
 const download=page.waitForEvent('download');await page.getByRole('button',{name:'导出学习数据',exact:true}).click();const exported=await download;
 await exported.saveAs(join(evidence,'web-exported-learning.json'));const backup=JSON.parse(await readFile(join(evidence,'web-exported-learning.json'),'utf8'));assert.equal(backup.formatVersion,2);assert.equal(backup.p2Data.progress.length,2);
 const legacy={formatVersion:1,profile:{...backup.profile,displayName:'旧备份不覆盖本机建档'},attempts:[],tasks:[],notes:[{id:randomUUID(),title:'旧版学习笔记',content:'旧备份界面兼容验证',subject:'general',updatedAt:new Date().toISOString()}]};
 await page.getByLabel('选择学习备份 JSON',{exact:true}).setInputFiles({name:'legacy-backup.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(legacy))});
 const restore=page.getByRole('dialog',{name:'预览学习备份',exact:true});await restore.waitFor();assert.equal((await state(page)).notes.length,0);
 await restore.getByRole('button',{name:'确认恢复学习备份',exact:true}).click();await restore.waitFor({state:'hidden'});
 const restored=await state(page);assert.equal(restored.notes[0].content,legacy.notes[0].content);assert.equal(restored.profile.displayName,'独砺P2web');assert.equal(restored.p2.progress.length,2);
 facts.push({case:'web-backup-v2-download-v1-preview-restore-preserves-dossier',status:'PASS'});
 // Two real browser windows: conflict preserves draft and the suggested reload is usable.
 const stale=await browser.newPage({viewport:{width:1450,height:1000}});stale.on('dialog',d=>d.accept());await stale.goto(origin);await annual(stale);await openMaterial(stale,'paper1');
 await stale.getByLabel('我的草稿',{exact:true}).fill('旧窗口未提交的草稿保留');
 await openMaterial(page,'paper1');await page.getByLabel('我的草稿',{exact:true}).fill('另一个窗口的新草稿');await page.getByRole('button',{name:'保存草稿与状态',exact:true}).click();await page.waitForFunction(()=>!document.body.innerText.includes('有未保存的修改'));
 await stale.getByRole('button',{name:'保存草稿与状态',exact:true}).click();await stale.getByRole('alert').filter({hasText:'已在另一处更新'}).waitFor();assert.equal(await stale.getByLabel('我的草稿',{exact:true}).inputValue(),'旧窗口未提交的草稿保留');
 await stale.waitForFunction(()=>document.body.innerText.includes('已在另一处更新')&&!document.querySelector('.nav-item:disabled'));
 await stale.locator('.p2-lesson-list button').first().click();assert.equal(await stale.getByLabel('我的草稿',{exact:true}).inputValue(),'另一个窗口的新草稿');
 await stale.getByLabel('我的草稿',{exact:true}).fill('冲突恢复后的修改');await stale.getByRole('button',{name:'保存草稿与状态',exact:true}).click();await stale.waitForFunction(()=>!document.body.innerText.includes('有未保存的修改'));
 facts.push({case:'web-two-window-draft-conflict-preserves-and-recovers',status:'PASS'});
 await stale.getByRole('button',{name:'调整学习档案',exact:true}).click();
 await page.getByRole('button',{name:'调整学习档案',exact:true}).click();const currentProfile=page.getByRole('dialog',{name:'你的学习档案',exact:true});await currentProfile.getByRole('button',{name:'预览学习计划',exact:true}).click();await currentProfile.getByRole('button',{name:'确认并保存',exact:true}).click();await currentProfile.waitFor({state:'hidden'});
 const staleProfile=stale.getByRole('dialog',{name:'你的学习档案',exact:true});await staleProfile.getByRole('button',{name:'预览学习计划',exact:true}).click();await staleProfile.getByRole('alert').filter({hasText:'其他窗口改变'}).waitFor();await stale.waitForFunction(()=>!document.querySelector('.nav-item:disabled'));
 await staleProfile.getByRole('button',{name:'关闭学习档案',exact:true}).click();await stale.getByRole('button',{name:'调整学习档案',exact:true}).click();await staleProfile.getByRole('button',{name:'预览学习计划',exact:true}).click();await staleProfile.getByRole('heading',{name:'确认你的学习计划',exact:true}).waitFor();await stale.close();facts.push({case:'web-two-window-dossier-conflict-reopen-recovery',status:'PASS'});
 await page.getByRole('button',{name:'题库练习',exact:true}).click();await page.locator('.question-workspace, .practice-layout, .question-card').first().waitFor();
 facts.push({case:'web-original-practice-still-accessible-offline',status:'PASS'});
 if(desktopPath){
   const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
   desktop=await _electron.launch({executablePath:resolve(desktopPath),args:['--data-dir='+join(runRoot,'desktop')],env});
   const identity=await desktop.evaluate(({app})=>({version:app.getVersion(),packaged:app.isPackaged,name:app.getName()}));assert.deepEqual(identity,{version:'0.6.0',packaged:true,name:'独砺'});
   const win=await desktop.firstWindow();await win.waitForLoadState('domcontentloaded');await exercise(win,'windows');
   await desktop.close();desktop=null;
   desktop=await _electron.launch({executablePath:resolve(desktopPath),args:['--data-dir='+join(runRoot,'desktop')],env});
   const reopened=await desktop.firstWindow();await reopened.getByRole('button',{name:'年度内容',exact:true}).waitFor();await annual(reopened);await openMaterial(reopened,'paper1');assert.match(await reopened.getByLabel('我的草稿',{exact:true}).inputValue(),/windows：差额10万元/);assert.equal((await state(reopened)).p2.setup.completed,true);
   facts.push({case:'packaged-windows-close-reopen-persistence',status:'PASS',...identity});
 }
 assert.deepEqual(errors,[]);
 await writeFile(join(evidence,desktopPath?'ui-results.json':'web-ui-results.json'),JSON.stringify({facts,errors,runRoot,webAccountEndpoint:'unavailable loopback test endpoint',webExternalRequestsBlocked:true,desktopExecuted:!!desktopPath},null,2));
 console.log(JSON.stringify({facts,errors},null,2));
}catch(error){await writeFile(join(evidence,'ui-failure.json'),JSON.stringify({message:error.message,stack:error.stack,facts,errors},null,2));throw error;}
finally{await desktop?.close();await browser?.close();await app?.close();}
