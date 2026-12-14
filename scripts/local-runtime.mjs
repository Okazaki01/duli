import {startDatabase} from './database-runtime.mjs';
import {fork} from 'node:child_process';
import {resolve} from 'node:path';
import {createServer} from 'node:net';
// Refuse collisions before opening the database; do not terminate an existing process.
const check=createServer();await new Promise((yes,no)=>check.once('error',()=>no(new Error('Port 4317 is occupied; use the existing service or close it yourself'))).listen(4317,'127.0.0.1',yes));await new Promise(r=>check.close(r));
const runtime=await startDatabase();
const child=fork(resolve('work/tasks/p1-implementation/cache/server/services/api/src/main.js'),[],{env:{...process.env,...runtime.env,PORT:'4317',PUBLIC_ORIGIN:'http://127.0.0.1:4317',NODE_ENV:'development',WEB_DIRECTORY:resolve('apps/zhiheng/account-service-info')},stdio:['ignore','inherit','inherit','ipc'],windowsHide:true});
let closing=false;
async function close(){if(closing)return;closing=true;if(child.connected)child.send('shutdown');else await runtime.stop();}
process.on('SIGINT',close);process.on('SIGTERM',close);
child.once('exit',async code=>{await runtime.stop();process.exitCode=code??0;});
child.once('error',async()=>{await runtime.stop();process.exitCode=1;});
