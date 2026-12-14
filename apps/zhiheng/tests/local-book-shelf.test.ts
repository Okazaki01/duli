import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import {join,resolve,dirname} from 'node:path';
import {createApp} from '../server/app';
import {guideEditions} from '../shared/book-shelf';

test('books use allowlisted local original bytes, Range and the desktop session boundary',async()=>{
  const base=resolve(import.meta.dirname,'../../../work/tasks/duli-books-20261121/tmp/route-tests');
  await mkdir(base,{recursive:true});const dir=await mkdtemp(join(base,'shelf-')),pdfDir=join(dir,'pdf');
  await mkdir(pdfDir);const bytes=Buffer.from('%PDF-1.6\nlocal-test-original\n%%EOF');
  const file=join(pdfDir,guideEditions[0].filename);await writeFile(file,bytes);
  await writeFile(join(dir,'local-books.json'),JSON.stringify({version:1,sourceRoot:pdfDir,books:[{id:'dongao-upper',pages:1,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}]}));
  const app=await createApp({dataPath:join(dir,'profile','study.db'),vaultKey:randomBytes(32),port:4318,desktopToken:'synthetic-ui',personalKnowledgeDir:dir});
  const headers={host:'127.0.0.1:4318','x-desktop-session':'synthetic-ui'},url='/api/book-shelf/guides/dongao-upper/pdf';
  try{
    assert.equal((await app.inject({url,headers:{host:headers.host}})).statusCode,401);
    const list=await app.inject({url:'/api/book-shelf',headers});assert.equal(list.statusCode,200);
    const [official,guide]=list.json();assert.equal(official.books.length,6);assert.equal(guide.books[0].available,true);assert.equal(guide.books.length,1);
    for(const [range,expected] of [['bytes=0-4','%PDF-'],['bytes=-5','%%EOF'],['bytes=28-',bytes.subarray(28).toString()]]){
      const resp=await app.inject({url,headers:{...headers,range}});assert.equal(resp.statusCode,206);assert.equal(resp.body,expected);assert.equal(resp.headers['accept-ranges'],'bytes');
    }
    for(const range of ['bytes=99-100','bytes=5-1','bytes=0-3,9-12','bytes=-0']){
      const resp=await app.inject({url,headers:{...headers,range}});assert.equal(resp.statusCode,416);
    }
    assert.equal((await app.inject({url:'/api/book-shelf/guides/unknown/pdf',headers})).statusCode,404);
    await writeFile(file,Buffer.alloc(bytes.length,65));
    const changed=await app.inject({url,headers:{...headers,range:'bytes=0-4'}});assert.equal(changed.json().error,'SHELF_BOOK_CHANGED');
    const absent=await app.inject({url:'/api/book-shelf/guides/dongao-lower/pdf',headers});assert.equal(absent.statusCode,404);
  }finally{await app.close();if(dirname(resolve(dir))!==base)throw Error('unexpected test path');await rm(dir,{recursive:true,force:true});}
});

