import {spawn} from 'node:child_process';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import assert from 'node:assert/strict';
const evidence=resolve('work/tasks/zhiheng-merge/evidence'),data=resolve('work/tasks/zhiheng-merge/tmp/portable-'+Date.now());
await mkdir(evidence,{recursive:true});await mkdir(data,{recursive:true});
const exe=resolve('软件本体（成品）/知衡CPA-0.3.0/Zhiheng-CPA-0.3.0-Portable.exe');
const reports=[];
for(let i=1;i<=2;i++){
 const report=join(evidence,`portable-run-${i}.json`),screenshot=join(evidence,`portable-run-${i}.png`);
 await new Promise((yes,no)=>{
  const child=spawn(exe,['--self-test','--data-dir='+data,'--report='+report,'--screenshot='+screenshot],{windowsHide:true,stdio:'ignore'});
  const timer=setTimeout(()=>{no(new Error('Packaged test exceeded 45 seconds; inspect owned process before stopping'));},45000);
  child.once('error',e=>{clearTimeout(timer);no(e);});child.once('exit',code=>{clearTimeout(timer);code===0?yes():no(new Error('Packaged executable failed: '+code));});
 });
 const result=JSON.parse(await readFile(report,'utf8'));assert.equal(result.ok,true);assert.equal(result.packaged,true);assert.equal(result.version,'0.3.0');assert.equal(result.restoredPreviousRun,i===2);reports.push(result);console.log('PASS final portable EXE run '+i+'; persistence='+result.restoredPreviousRun);
}
await writeFile(join(evidence,'portable-summary.json'),JSON.stringify({executable:exe,runs:reports.map(r=>({ok:r.ok,packaged:r.packaged,version:r.version,restoredPreviousRun:r.restoredPreviousRun,unauthorizedApiStatus:r.unauthorizedApiStatus})),userDataUsed:false},null,2));
