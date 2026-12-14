import {spawn,spawnSync} from 'node:child_process';
import {createReadStream,constants} from 'node:fs';
import {copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {app,dialog,type BrowserWindow} from 'electron';
import type {ProgramUpdatePorts} from '../server/modules/program-update';
import type {ProgramTrust} from '../shared/program-update';

async function hashFile(path:string){const hash=createHash('sha256');for await(const bytes of createReadStream(path))hash.update(bytes);return hash.digest('hex');}

export function nativeProgramUpdates(options:{root:string;trust:ProgramTrust;helperPath:string;helperHash:string;
  window:()=>BrowserWindow|null;shutdown:()=>Promise<void>;testInstaller?:string;selfTest:boolean}):ProgramUpdatePorts {
  let pending=false;
  return {
    root:options.root,trust:options.trust,
    async pickInstaller(){
      if(options.selfTest&&options.testInstaller)return options.testInstaller;
      const window=options.window();if(!window)return null;
      const result=await dialog.showOpenDialog(window,{title:'选择与签名清单对应的独砺安装包',properties:['openFile'],filters:[{name:'独砺安装程序',extensions:['exe']}]});
      return result.canceled?null:result.filePaths[0]??null;
    },
    async prepareInstall(input,authorize){
      if(pending)throw Error('PROGRAM_UPDATE_BUSY');
      pending=true;
      try{
        const window=options.window();if(!window)throw Error('PROGRAM_HELPER_FAILED');
        if(!options.selfTest){
          const result=await dialog.showMessageBox(window,{type:'question',title:'安装独砺更新',message:'保存好正在编辑的内容后，独砺将退出并安装已核对的更新。',
            detail:'安装沿用当前 Windows 用户的安装位置。请在安装完成后重新打开独砺核对版本与学习记录。',buttons:['取消','退出并安装'],defaultId:0,cancelId:0});
          if(result.response!==1){pending=false;return null;}
        }
        authorize();
        if(await hashFile(options.helperPath)!==options.helperHash)throw Error('PROGRAM_HELPER_FAILED');
        const stagedHelper=join(input.stageDirectory,'Duli.ProgramUpdate.exe');
        try{await copyFile(options.helperPath,stagedHelper,constants.COPYFILE_EXCL);}
        catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
        if(await hashFile(stagedHelper)!==options.helperHash)throw Error('PROGRAM_HELPER_FAILED');
        const powershell=join(process.env.SystemRoot??'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
        const ticks=spawnSync(powershell,['-NoProfile','-NonInteractive','-Command',`[Diagnostics.Process]::GetProcessById(${process.pid}).StartTime.ToUniversalTime().Ticks`],{encoding:'utf8',windowsHide:true,timeout:5000});
        if(ticks.status!==0||!/^\d{1,19}$/.test(ticks.stdout.trim()))throw Error('PROGRAM_HELPER_FAILED');
        const child=spawn(stagedHelper,[],{windowsHide:true,detached:true,stdio:['pipe','pipe','ignore']});
        child.on('error',()=>{});
        child.stdin.on('error',()=>{});
        const lines=createInterface({input:child.stdout});
        try{
          await new Promise<void>((accept,reject)=>{
            const timer=setTimeout(()=>reject(Error('PROGRAM_HELPER_FAILED')),35000);
            const fail=()=>{clearTimeout(timer);reject(Error('PROGRAM_HELPER_FAILED'));};
            child.once('error',fail);child.once('exit',fail);
            lines.on('line',line=>{
              let reply:{state?:string;nonce?:string};try{reply=JSON.parse(line);}catch{fail();return;}
              if(reply.state==='READY'&&reply.nonce===input.nonce){clearTimeout(timer);child.removeListener('error',fail);child.removeListener('exit',fail);accept();}
              else fail();
            });
            child.stdin.write(JSON.stringify({...input,parentPid:process.pid,parentStartTicks:ticks.stdout.trim()})+'\n');
          });
          authorize();
        }catch(error){child.stdin.end('CANCEL\n');child.kill();lines.close();throw error;}
        let committed=false;
        return {
          cancel(){if(committed)return;child.stdin.end('CANCEL\n');child.kill();lines.close();pending=false;},
          commit(){
            if(committed)return;
            if(child.exitCode!==null||child.killed)throw Error('PROGRAM_HELPER_FAILED');
            committed=true;lines.close();
            setTimeout(()=>{
              void (async()=>{
                let timer:ReturnType<typeof setTimeout>|undefined;
                try{
                  await Promise.race([options.shutdown(),new Promise<never>((_accept,reject)=>{timer=setTimeout(()=>reject(Error('PROGRAM_SHUTDOWN_TIMEOUT')),8000);})]);
                  if(timer)clearTimeout(timer);
                  child.stdin.end('COMMIT\n');
                  child.unref();
                  app.exit(0);
                }catch{
                  if(timer)clearTimeout(timer);
                  child.stdin.end('CANCEL\n');child.kill();
                  if(!options.selfTest)dialog.showErrorBox('更新暂未执行','程序未能完成退出准备。请重新打开独砺，核对更新状态后再试。');
                  app.exit(1);
                }
              })();
            },400);
          },
        };
      }catch(error){pending=false;throw error;}
    },
  };
}
