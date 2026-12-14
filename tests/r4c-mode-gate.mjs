import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {access,mkdir} from "node:fs/promises";
import {createServer} from "node:http";
import {resolve,join} from "node:path";
import {randomUUID} from "node:crypto";

const directory=resolve("work/tasks/duli-p1311-r4c/tmp/modes-"+randomUUID());
await mkdir(directory,{recursive:true});
let networkRequests=0;
const server=createServer((req,res)=>{networkRequests++;res.writeHead(503).end();});
await new Promise(done=>server.listen(0,"127.0.0.1",done));
try{
  for(const Mode of [undefined,"VIEW","preview","compute","docker","plugin"]){
    const profile=join(directory,randomUUID());
    const endpoint="http://127.0.0.1:"+server.address().port;
    const p=spawn("dotnet",[process.argv[2]],{windowsHide:true,stdio:["pipe","pipe","pipe"]});
    const ended=once(p,"exit");
    let stdout="",stderr="";
    p.stdout.on("data",b=>stdout+=b);p.stderr.on("data",b=>stderr+=b);
    const watchdog=setTimeout(()=>p.kill(),5000);
    try{
      p.stdin.end(Buffer.from(JSON.stringify({Mode,Test:true,Api:endpoint,Krs:endpoint,Profile:profile,Log:join(directory,"private.log"),TrustKey:"x".repeat(400)})).toString("base64")+"\n");
      const [code]=await ended;
      assert.notEqual(code,0);assert.match(stderr,/UNSUPPORTED_PROTECTED_OPERATION/);
      assert.doesNotMatch(stdout,/RUNTIME_READY|CHUNK_DECRYPTED|ASSET_VISIBLE/);
      await assert.rejects(()=>access(profile),e=>e.code==="ENOENT");
      assert.equal(networkRequests,0);
      console.log(JSON.stringify({mode:Mode??"missing",rejected:true,networkRequests}));
    }finally{clearTimeout(watchdog);}
  }
}finally{server.close();}
