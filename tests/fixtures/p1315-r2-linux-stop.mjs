import { readdirSync,readFileSync,existsSync } from 'node:fs';
import { join } from 'node:path';
if(process.platform!=='linux')throw Error('LINUX_LAB_ONLY');
const base='/home/duli/p1315-r2',stopped=[];
if(existsSync(base))for(const runId of readdirSync(base)){
  if(!/^[a-f0-9-]{36}$/.test(runId))continue;
  const root=join(base,runId),path=join(root,'pids.json');if(!existsSync(path))continue;
  const pids=JSON.parse(readFileSync(path,'utf8'));
  for(const name of ['target','witness','anchor']){
    const pid=pids[name];if(!Number.isInteger(pid)||pid<2||!existsSync('/proc/'+pid+'/cmdline'))continue;
    const args=readFileSync('/proc/'+pid+'/cmdline','utf8').split('\0');
    if(!args.includes(join(root,name+'-config.json')))throw Error('OWNED_PROCESS_IDENTITY_MISMATCH');
    process.kill(pid,'SIGTERM');stopped.push({runId,name,pid});
  }
}
await new Promise(r=>setTimeout(r,1000));
console.log(JSON.stringify({stopped,preservedAllDatabases:true}));
