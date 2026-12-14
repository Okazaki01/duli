'use strict';
const http = require('node:http');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const {Pool} = require('pg');
const mode = process.argv[2];
if (!['submit','reader'].includes(mode)) throw Error('invalid service mode');
const db = new Pool({host:'database',database:'cpa_platform',user:'duli_site_'+mode,
  password:fs.readFileSync('/run/secrets/db.pass','utf8').trim(),max:4,connectionTimeoutMillis:4000,statement_timeout:5000});
db.on('error',()=>console.error('database connection closed'));
const attempts=new Map();
setInterval(()=>{for(const [ip,v] of attempts) if(v.until<=Date.now()) attempts.delete(ip);},60000).unref();
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function send(res,status,value){
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(value));
}
const server=http.createServer(async(req,res)=>{
  try {
    if(mode==='submit'){
      if(req.url!=='/api/website-feedback'||req.method!=='POST')return send(res,404,{error:'NOT_FOUND'});
      if(req.headers.origin!=='https://duli-ai.cn')return send(res,403,{error:'ORIGIN'});
      if(req.headers['content-type']?.split(';')[0]!=='application/json')return send(res,415,{error:'CONTENT_TYPE'});
      const ip=req.headers['x-real-ip']||'local';
      let v=attempts.get(ip);
      if(!v||v.until<=Date.now()){v={n:0,until:Date.now()+60000};attempts.set(ip,v);}
      if(++v.n>15)return send(res,429,{error:'TRY_LATER'});
      let n=0;const parts=[];
      for await(const chunk of req){n+=chunk.length;if(n>32768)return send(res,413,{error:'TOO_LARGE'});parts.push(chunk);}
      let body;try{body=JSON.parse(Buffer.concat(parts).toString('utf8'));}catch{return send(res,400,{error:'JSON'});}
      if(!body||!['usage','idea','subject'].includes(body.category)||typeof body.content!=='string'||
         (body.contact!==undefined&&typeof body.contact!=='string'))return send(res,400,{error:'INPUT'});
      const content=body.content.trim(),contact=(body.contact||'').trim(),id=req.headers['idempotency-key']??randomUUID();
      if(!uuid.test(id)||!content||[...content].length>4000||[...contact].length>200||/[\u0000\uD800-\uDFFF]/u.test(content+contact))return send(res,400,{error:'INPUT'});
      const {rows}=await db.query('SELECT website_feedback.submit($1,$2,$3,$4) AS status',[id,body.category,content,contact]);
      return send(res,rows[0].status,rows[0].status===409?{error:'KEY_REUSED'}:{id});
    }
    const url=new URL(req.url,'http://localhost'),source=url.searchParams.get('source')||'all',rawOffset=url.searchParams.get('offset')||'0';
    if(req.method!=='GET'||url.pathname!=='/inbox')return send(res,404,{error:'NOT_FOUND'});
    if(!['all','website','software'].includes(source)||!/^\d{1,8}$/.test(rawOffset))return send(res,400,{error:'INPUT'});
    const offset=Number(rawOffset);
    const {rows}=await db.query("SELECT * FROM website_feedback.inbox WHERE ($1='all' OR origin=$1) ORDER BY created_at DESC,origin,id LIMIT 16 OFFSET $2",[source,offset]);
    return send(res,200,{items:rows.slice(0,15),nextOffset:rows.length>15?offset+15:null});
  } catch { return send(res,503,{error:'TEMPORARILY_UNAVAILABLE'}); }
});
server.requestTimeout=15000;
if(mode==='reader'){
  const socket='/ipc/inbox.sock';
  fs.rmSync(socket,{force:true});
  process.umask(0o007);
  server.listen(socket,()=>fs.chmodSync(socket,0o660));
}else server.listen(8080,'0.0.0.0');
