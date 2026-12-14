import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {randomUUID} from "node:crypto";
const data=resolve("work/tasks/duli-p1312/tmp/portable-"+randomUUID());
await mkdir(data,{recursive:true});
const executable=resolve("软件本体（成品）/独砺-0.5.2-任务中心/Duli-0.5.2-Portable.exe");
const facts=[];
for(let run=1;run<=2;run++){
  const report=resolve("work/tasks/duli-p1312/evidence/portable-run-"+run+".json");
  await new Promise((done,no)=>{
    const child=spawn(executable,["--self-test","--data-dir="+data,"--report="+report],{windowsHide:true,stdio:"ignore"});
    const timer=setTimeout(()=>no(Error("PORTABLE_START_TIMEOUT")),60000);
    child.once("error",e=>{clearTimeout(timer);no(e);});
    child.once("exit",code=>{clearTimeout(timer);code===0?done():no(Error("PORTABLE_EXIT_"+code));});
  });
  const result=JSON.parse(await readFile(report,"utf8"));
  assert.equal(result.ok,true);assert.equal(result.packaged,true);assert.equal(result.version,"0.5.2");
  assert.equal(result.restoredPreviousRun,run===2);assert.equal(result.unauthorizedApiStatus,401);
  facts.push({run,version:result.version,packaged:true,restoredPreviousRun:result.restoredPreviousRun});
}
console.log(JSON.stringify(facts));
await writeFile("work/tasks/duli-p1312/evidence/portable.json",JSON.stringify({executable,data,facts},null,2));
