import { basename } from 'node:path';
import { z } from 'zod';
import { stableId } from './graph';
import type { MemoryRecord } from '../../../shared/neurons';

const keyList = z.array(z.string().trim().min(1).max(160)).max(128);
const jsonRecord = z.object({
  id: z.union([z.string().min(1), z.number()]).optional(),
  title: z.string().max(1000).optional(), body: z.string().optional(), content:z.string().optional(),
  text:z.string().optional(), memory:z.string().optional(), keywords:keyList.optional(), tags:keyList.optional(),
  project:z.string().max(500).optional(), library:z.string().min(1).max(500).optional(),
  subject:z.string().max(100).optional(), time:z.string().optional(), created_at:z.string().optional(),
  createdAt:z.string().optional()
});
const subjectNames = [['会计','accounting'],['审计','audit'],['财务成本管理','财管','finance'],
  ['税法','tax'],['经济法','law'],['公司战略与风险管理','战略','strategy']];
export function subjectOf(value: string, tags: string[] = []) {
  const matches = subjectNames.filter(group => group.includes(value) || tags.some(t => group.includes(t)));
  return matches.length === 1 ? matches[0][0] : '';
}
function heading(text: string) { return text.replace(/\s+/g,' ').slice(0,52); }

function parseMarkdown(text:string, file:string, key:string) {
  const lines = text.split(/\r?\n/);
  const records: MemoryRecord[] = [];
  let group = '', project = '', section = '', task = '', inKeywords = false;
  let taskInfo = new Map<string,{keywords:string[];times:Set<string>}>();
  const used = new Map<string,number>();
  for (let i=0; i<lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('# Task Group: ')) {
      group=line.slice(14).trim(); project=''; section=''; task=''; taskInfo=new Map(); continue;
    }
    if (!group) continue;
    const cwd = /^applies_to:.*?cwd=(.+?)(?:;|$)/.exec(line);
    if (cwd) {project=cwd[1].trim();continue;}
    if (line.startsWith('## ')) {
      section=line.slice(3).trim(); task=/^Task (\d+)\b/.exec(section)?.[1] ?? ''; inKeywords=false;
      if (task) taskInfo.set(task,{keywords:[],times:new Set()});
      continue;
    }
    if (line.startsWith('### ')) {inKeywords=line.trim()==='### keywords';continue;}
    if (task) {
      const info=taskInfo.get(task)!;
      if (inKeywords && line.startsWith('- ')) info.keywords.push(...line.slice(2).split(',').map(k=>k.trim()).filter(Boolean));
      const time = /updated_at=([^,)\s]+)/.exec(line)?.[1];
      if (time && Number.isFinite(Date.parse(time))) info.times.add(time);
      continue;
    }
    if (!line.startsWith('- ') || !['User preferences','Reusable knowledge','Failures and how to do differently','General Tips'].includes(section)) continue;
    const start=i;
    let body=line.slice(2);
    while (i+1<lines.length && /^\s+\S/.test(lines[i+1])) body+='\n'+lines[++i];
    const tasks = Array.from(body.matchAll(/\[Tasks?\s+([\d,\s]+)\]/gi))
      .flatMap(match=>match[1].match(/\d+/g) ?? []).map(id=>taskInfo.get(id)).filter(info=>!!info);
    const keywords = [...new Set(tasks.flatMap(t=>t.keywords))].filter(k=>body.toLowerCase().includes(k.toLowerCase()));
    const times = [...new Set(tasks.flatMap(t=>[...t.times]))];
    const base=stableId(key,group,section,body), n=used.get(base)??0;
    used.set(base,n+1);
    records.push({id:'m:'+base+':'+n,body,title:heading(body),library:basename(file),project,
      subject:subjectOf('',keywords),keywords,time:times.length===1?times[0]:'',
      source:file+' · L'+(start+1)+(i>start?'–'+(i+1):'')+' · '+group+' / '+section});
  }
  if(!records.length) throw Error('NEURON_FORMAT');
  return records;
}

export function parseMemoryExport(text:string,file:string,key:string):MemoryRecord[] {
  if (Buffer.byteLength(text)>12*1024*1024) throw Error('NEURON_SIZE');
  const clean=text.replace(/^\uFEFF/,'');
  if (/\.md$/i.test(file)) return parseMarkdown(clean,file,key);
  let json;
  try {json=JSON.parse(clean);} catch {throw Error('NEURON_FORMAT');}
  const rows=Array.isArray(json)?json:json?.memories;
  if(!Array.isArray(rows)||!rows.length||rows.length>10000)throw Error('NEURON_FORMAT');
  return rows.map((raw,i)=>{
    const parsed=jsonRecord.safeParse(raw);
    if(!parsed.success)throw Error('NEURON_FORMAT');
    const r=parsed.data, body=r.body??r.content??r.text??r.memory;
    if(!body?.trim())throw Error('NEURON_FORMAT');
    const keywords=[...new Set(r.keywords??r.tags??[])];
    const time=r.time??r.createdAt??r.created_at??'';
    if(time && !Number.isFinite(Date.parse(time)))throw Error('NEURON_FORMAT');
    const pointer=(Array.isArray(json)?'#/':'#/memories/')+i;
    return {id:'m:'+stableId(key,r.id===undefined?pointer:String(r.id)),body,title:r.title||heading(body),
      library:r.library??basename(file),project:r.project??'',subject:subjectOf(r.subject??'',keywords),
      keywords,time,source:file+' '+pointer+(r.id===undefined?'':' · ID '+r.id)};
  });
}
