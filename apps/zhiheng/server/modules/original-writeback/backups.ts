import {constants,closeSync,fstatSync,fsyncSync,lstatSync,mkdirSync,openSync,readFileSync,writeFileSync} from 'node:fs';
import {join,parse,resolve} from 'node:path';
import {seal,unseal} from '../model-gateway/security';
import {byteHash} from './native';

const limit=256*1024;
type FileMark={dev:number;ino:number};
const same=(a:FileMark,b:FileMark)=>a.dev===b.dev&&a.ino===b.ino;

// Directory checks prevent accidental links and substitutions. They are not
// an operating-system isolation boundary against a hostile local process.
function directories(path:string):FileMark[] {
 const absolute=resolve(path),root=parse(absolute).root;
 const segments=absolute.slice(root.length).split(/[\\/]+/).filter(Boolean);
 let cursor=root;const marks:FileMark[]=[];
 for(const part of ['',...segments]) {
  if(part)cursor=join(cursor,part);
  const s=lstatSync(cursor);if(s.isSymbolicLink()||!s.isDirectory())throw Error();
  marks.push({dev:s.dev,ino:s.ino});
 }
 return marks;
}
function unchanged(path:string,marks:FileMark[]) {
 const now=directories(path);if(now.length!==marks.length||now.some((s,i)=>!same(s,marks[i])))throw Error();
}
function openChecked(path:string,flags:number):number {
 const fd=openSync(path,flags|(constants.O_NOFOLLOW||0),0o600);
 try {
  const actual=fstatSync(fd),named=lstatSync(path);
  if(!actual.isFile()||actual.nlink!==1||named.isSymbolicLink()||!named.isFile()||named.nlink!==1||!same(actual,named))throw Error();
  return fd;
 }catch(error){closeSync(fd);throw error;}
}
function aad(id:string){return 'p65b.private.backup:'+id;}
function filename(base:string,id:string){return join(resolve(base),id,'before.enc');}
function validId(id:string){if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))throw Error();}
function decode(value:string):Buffer {
 const bytes=Buffer.from(value,'base64');
 if(bytes.length>limit||bytes.toString('base64')!==value)throw Error();
 return bytes;
}

export function readBackup(base:string,id:string,key:Buffer,expectedHash:string,expectedSize:number):Buffer {
 try {
  validId(id);const folder=join(resolve(base),id),marks=directories(folder),file=filename(base,id);
  const fd=openChecked(file,constants.O_RDONLY);
  try {
   const encrypted=readFileSync(fd);if(encrypted.length>1024*1024)throw Error();
   const data=decode(unseal(encrypted.toString('utf8'),key,aad(id)));
   const actual=fstatSync(fd),named=lstatSync(file);
   if(!actual.isFile()||actual.nlink!==1||named.isSymbolicLink()||!named.isFile()||named.nlink!==1||!same(actual,named))throw Error();
   unchanged(folder,marks);
   if(data.length!==expectedSize||byteHash(data)!==expectedHash)throw Error();
   return data;
  }finally{closeSync(fd);}
 }catch{throw Error('WRITEBACK_BACKUP_UNAVAILABLE');}
}

export function createBackup(base:string,id:string,key:Buffer,bytes:Buffer):void {
 try {
  validId(id);if(bytes.length>limit)throw Error();
  const root=resolve(base),rootMarks=directories(root),folder=join(root,id);
  mkdirSync(folder,{mode:0o700});
  unchanged(root,rootMarks);
  const folderMarks=directories(folder),file=filename(root,id),encrypted=Buffer.from(seal(bytes.toString('base64'),key,aad(id)),'utf8');
  const fd=openChecked(file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL);
  try {
   writeFileSync(fd,encrypted);fsyncSync(fd);
   const actual=fstatSync(fd),named=lstatSync(file);
   if(!actual.isFile()||actual.nlink!==1||named.isSymbolicLink()||!named.isFile()||named.nlink!==1||!same(actual,named))throw Error();
   unchanged(folder,folderMarks);
  }finally{closeSync(fd);}
  const after=readBackup(root,id,key,byteHash(bytes),bytes.length);
  if(!after.equals(bytes))throw Error();
 }catch{throw Error('WRITEBACK_BACKUP_UNAVAILABLE');}
}
