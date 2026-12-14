import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {LocalHub} from '../apps/zhiheng/server/modules/assets/local.ts';
const facts=[];
for(let round=0;round<3;round++){
  const root=resolve('work/tasks/duli-p1314/tmp/startup-close-'+randomUUID());await mkdir(root,{recursive:true});
  const hub=new LocalHub(root,randomBytes(32),{workerPath:resolve('packages/scheduler/worker.mjs'),processScript:resolve('packages/scheduler/windows-process.ps1')});
  const call=async(url,method='GET',json)=>(await hub.call({trustedDesktop:true,method,url,json})).json;
  try{
    await call('/tasks/enable','POST',{});
    const taskId=randomUUID();await call('/tasks','POST',{taskId,requestId:randomUUID(),capability:'summarize',input:'startup shutdown race'.repeat(1000)});
    const due=Date.now()+15000;
    while(!hub.taskHost.stoppers.size&&Date.now()<due)await new Promise(r=>setTimeout(r,1));
    assert.ok(hub.taskHost.stoppers.size,'actual child must be spawned before shutdown');
    await hub.close();
    await new Promise(r=>setImmediate(r));await new Promise(r=>setImmediate(r));
    const db=new DatabaseSync(join(root,'hub.db'),{readOnly:true});
    try{
      assert.equal(Number(db.prepare("SELECT count(*) n FROM sched_workers WHERE enabled=1").get().n),0);
      assert.equal(Number(db.prepare("SELECT count(*) n FROM sched_executions WHERE status='ACTIVE'").get().n),0);
      const state=db.prepare('SELECT status FROM sched_tasks WHERE id=?').get(taskId).status;
      assert.ok(['QUEUED','PAUSED','SUCCEEDED'].includes(state),state);
      facts.push({round,actualChildSpawned:true,shutdownCompleted:true,validWorkers:0,activeExecutions:0,state});
    }finally{db.close();}
  }finally{await hub.close().catch(()=>{});}
}
const check=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',`@(Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid}" | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'scheduler.*worker.mjs' }).Count`],{windowsHide:true,timeout:15000});
assert.equal(Number(check.stdout.trim()),0,'no test-owned worker process may remain');
console.log(JSON.stringify({facts,noRemainingWorkers:true}));
await writeFile('work/tasks/duli-p1314/evidence/startup-close.json',JSON.stringify({facts,noRemainingWorkers:true},null,2));
