// Run from the installed development workspace. Only metadata is copied to the local profile.
import { createReadStream } from 'node:fs';
import { readFile,writeFile,rename,mkdir,rm,stat,realpath } from 'node:fs/promises';
import { createHash,randomUUID } from 'node:crypto';
import {dirname,join,resolve} from 'node:path';
import {homedir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {guideEditions} from '../shared/book-shelf.ts';

const arg=process.argv[2];
if(!arg)throw Error('请指定保存三册 PDF 的目录。');
const sourceRoot=await realpath(resolve(arg));
const books=[];
for(const edition of guideEditions){
  const path=join(sourceRoot,edition.filename),info=await stat(path);
  const text=execFileSync('pdfinfo',[path],{encoding:'utf8',windowsHide:true});
  const pages=Number(/^Pages:\s*(\d+)\s*$/m.exec(text)?.[1]);
  if(!Number.isInteger(pages)||pages<1)throw Error('PDF 页数无效：'+edition.filename);
  const hash=createHash('sha256');for await(const chunk of createReadStream(path))hash.update(chunk);
  const end=await stat(path);if(end.size!==info.size||end.mtimeMs!==info.mtimeMs)throw Error('登记期间原文件发生变化：'+edition.filename);
  books.push({id:edition.id,pages,bytes:info.size,sha256:hash.digest('hex')});
}
const dest=join(homedir(),'.duli','knowledge','local-books.json'),config=JSON.stringify({version:1,sourceRoot,books},null,2);
await mkdir(dirname(dest),{recursive:true});
let old;try{old=await readFile(dest,'utf8');}catch(e){if(e.code!=='ENOENT')throw e;}
if(old!==config){
 const tmp=dest+'.'+randomUUID()+'.tmp';try{await writeFile(tmp,config,{flag:'wx',mode:0o600,flush:true});await rename(tmp,dest);}finally{await rm(tmp,{force:true});}
}
console.log(JSON.stringify({dest,books:books.map(({id,pages,bytes})=>({id,pages,bytes}))}));

