import {createHash} from 'node:crypto';
import {open,readFile,stat,type FileHandle} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import type {FastifyReply} from 'fastify';
import {z} from 'zod';
import {guideEditions,type ShelfFolder} from '../../../shared/book-shelf';
import type {TextbookCatalog} from '../../../shared/learning-core';

const entry=z.strictObject({id:z.enum(['dongao-upper','dongao-middle','dongao-lower']),pages:z.number().int().positive(),bytes:z.number().int().positive(),sha256:z.string().regex(/^[0-9a-f]{64}$/)});
const manifest=z.strictObject({version:z.literal(1),sourceRoot:z.string().refine(isAbsolute),books:z.array(entry).max(3)})
  .refine(m=>new Set(m.books.map(b=>b.id)).size===m.books.length);
export function localBookShelf(knowledgeDir:string|undefined,textbookCatalog:()=>TextbookCatalog,textbookRoot:()=>string|undefined){
  const verified=new Map<string,{stamp:string;pending:Promise<void>}>();
  async function registry(){
    if(!knowledgeDir)return null;
    let raw:string;
    try{raw=await readFile(join(knowledgeDir,'local-books.json'),'utf8');}
    catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}
    let json;try{json=JSON.parse(raw);}catch{throw Error('BOOK_SHELF_INVALID');}
    const parsed=manifest.safeParse(json);
    if(!parsed.success)throw Error('BOOK_SHELF_INVALID');
    return parsed.data;
  }
  async function guide(id:string){
    const edition=guideEditions.find(b=>b.id===id);if(!edition)throw Error('SHELF_BOOK_NOT_FOUND');
    const m=await registry(),item=m?.books.find(b=>b.id===id);
    if(!m||!item)throw Error('SHELF_BOOK_NOT_FOUND');
    return {...item,sourceRoot:m.sourceRoot,path:join(m.sourceRoot,edition.filename)};
  }
  async function present(path:string,bytes?:number){
    try{const s=await stat(path);return s.isFile()&&(bytes===undefined||s.size===bytes);}catch{return false;}
  }
  async function verifiedFile(id:string):Promise<{file:FileHandle;size:number}>{
    const item=await guide(id);
    let file:FileHandle;
    try{file=await open(item.path,'r');}catch{throw Error('SHELF_BOOK_NOT_FOUND');}
    try{
      const before=await file.stat({bigint:true});
      if(!before.isFile()||before.size!==BigInt(item.bytes))throw Error('SHELF_BOOK_CHANGED');
      const stampOf=(s:typeof before)=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,item.sha256].join(':');
      const stamp=stampOf(before);
      let check=verified.get(item.path);
      if(check?.stamp!==stamp){
        const pending=(async()=>{
          const hash=createHash('sha256');
          const buffer=Buffer.allocUnsafe(1024*1024);let offset=0;
          while(offset<item.bytes){
            const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,item.bytes-offset),offset);
            if(!bytesRead)throw Error('SHELF_BOOK_CHANGED');
            hash.update(buffer.subarray(0,bytesRead));offset+=bytesRead;
          }
          if(hash.digest('hex')!==item.sha256)throw Error('SHELF_BOOK_CHANGED');
        })();
        check={stamp,pending};verified.set(item.path,check);
      }
      try{await check.pending;}catch(e){if(verified.get(item.path)===check)verified.delete(item.path);throw e;}
      if(stampOf(await file.stat({bigint:true}))!==stamp)throw Error('SHELF_BOOK_CHANGED');
      return {file,size:item.bytes};
    }catch(e){await file.close();throw e;}
  }
  return {
    guide,
    async folders():Promise<ShelfFolder[]>{
      const root=textbookRoot(),m=await registry();
      const official=await Promise.all(textbookCatalog().books.map(async b=>({id:b.id,title:b.title,pages:b.pages,
        available:!!root&&await present(join(root,b.filename)),pdfUrl:'/api/learning/core/textbooks/'+b.id+'/pdf'})));
      const guides=await Promise.all(guideEditions.filter(d=>m?.books.some(b=>b.id===d.id)).map(async d=>{
        const item=m!.books.find(b=>b.id===d.id)!;
        return {id:d.id,title:d.title,pages:item.pages,available:await present(join(m!.sourceRoot,d.filename),item.bytes),pdfUrl:'/api/book-shelf/guides/'+d.id+'/pdf'};
      }));
      return [{id:'official',name:'官方教材',books:official},{id:'dongao',name:'东奥会计',books:guides}];
    },
    async stream(id:string,range:string|undefined,reply:FastifyReply){
      const {file,size}=await verifiedFile(id);
      reply.header('Accept-Ranges','bytes').type('application/pdf').header('Content-Disposition','inline');
      let start=0,end=size-1;
      if(range){
        const parts=/^bytes=(\d*)-(\d*)$/.exec(range);
        if(parts&&(parts[1]||parts[2])){
          if(parts[1]){start=Number(parts[1]);if(parts[2])end=Math.min(end,Number(parts[2]));}
          else start=Math.max(0,size-Number(parts[2]));
        }else start=size;
        if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>=size||end<start){
          await file.close();return reply.code(416).header('Content-Range','bytes */'+size).send();
        }
        reply.code(206).header('Content-Range',`bytes ${start}-${end}/${size}`);
      }
      return reply.header('Content-Length',String(end-start+1)).send(file.createReadStream({start,end}));
    }
  };
}

