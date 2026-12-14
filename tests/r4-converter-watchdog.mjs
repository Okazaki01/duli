import assert from "node:assert/strict";
import {spawn,execFile} from "node:child_process";
import {once} from "node:events";
import {promisify} from "node:util";
import {createInterface} from "node:readline";
import {performance} from "node:perf_hooks";
const broker=spawn("dotnet",[process.argv[2],"--stall"],{windowsHide:true,stdio:["ignore","pipe","pipe"]});
const ended=once(broker,"exit");
const guard=setTimeout(()=>broker.kill(),18000);
const docker=promisify(execFile);
let id;
let observed=false;
try{
  for await(const line of createInterface({input:broker.stdout})){
    if(line.startsWith("CONTAINER "))id=line.slice(10);
    if(line!=="BROKER_STALLED")continue;
    assert.match(id,/^[a-f0-9]{64}$/);
    const started=performance.now();
    const args=["--host=npipe:////./pipe/dockerDesktopLinuxEngine","ps","--no-trunc","-q","--filter","id="+id];
    assert.equal((await docker("docker",args,{windowsHide:true})).stdout.trim(),id);
    while(performance.now()-started<=5000){
      await new Promise(resolve=>setTimeout(resolve,50));
      if(!(await docker("docker",args,{windowsHide:true})).stdout.trim())break;
    }
    const ms=Math.ceil(performance.now()-started);
    assert.ok(ms<=5000 && !(await docker("docker",args,{windowsHide:true})).stdout.trim());
    observed=true;
    console.log(JSON.stringify({at:new Date().toISOString(),brokerAlive:broker.exitCode===null,converterStoppedMs:ms}));
    break;
  }
  assert.ok(observed && id && broker.exitCode===null);
}finally{clearTimeout(guard);broker.kill();await ended;}
