import assert from "node:assert/strict";
import {mkdir,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {randomUUID,randomBytes} from "node:crypto";
import {_electron} from "playwright";
const root=resolve("work/tasks/duli-p1312/tmp/packaged-"+randomUUID());
await mkdir(root,{recursive:true});
const executable=resolve("软件本体（成品）/独砺-0.5.2-任务中心/win-unpacked/独砺.exe");
const env={...process.env,CPA_VAULT_KEY:randomBytes(32).toString("base64")};
delete env.ELECTRON_RUN_AS_NODE;
const facts=[];
for(let run=1;run<=2;run++){
  const app=await _electron.launch({executablePath:executable,args:["--data-dir="+root],env});
  try{
    assert.deepEqual(await app.evaluate(({app})=>({packaged:app.isPackaged,version:app.getVersion()})),{packaged:true,version:"0.5.2"});
    const page=await app.firstWindow();
    await page.getByRole("button",{name:"任务中心",exact:true}).click();
    if(run===1){
      await page.getByRole("button",{name:"启用本机任务中心",exact:true}).click();
      await page.getByRole("button",{name:"创建任务",exact:true}).first().click();
      await page.getByLabel("待校验文本",{exact:false}).fill("已打包任务中心\n真实 EXE 执行与持久化");
      await page.getByRole("button",{name:"创建任务",exact:true}).last().click();
    }
    await page.getByRole("button",{name:/已打包任务中心/}).click();
    await page.locator(".tc-detail .tc-succeeded").waitFor({timeout:25000});
    if(run===2){
      await page.getByRole("button",{name:"任务交付记录",exact:true}).click();
      await page.getByRole("button",{name:/任务校验报告/}).click();
      await page.getByRole("button",{name:"确认并归档",exact:true}).click();
      await page.getByText(/已归档，收据/).waitFor({timeout:20000});
    }
    await page.evaluate(()=>window.scrollTo(0,0));
    await page.screenshot({path:"work/tasks/duli-p1312/evidence/packaged-run-"+run+".png"});
    facts.push({run,packaged:true,version:"0.5.2",realTaskSucceeded:true,priorTaskRestored:run===2,candidateArchived:run===2});
  }finally{await app.close();}
}
console.log(JSON.stringify(facts));
await writeFile("work/tasks/duli-p1312/evidence/packaged.json",JSON.stringify({executable,root,facts},null,2));
