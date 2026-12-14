import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import catalog from '../cpa-learning/textbook-catalog';
import { seal, unseal } from '../model-gateway/security';
import type { createStore } from '../../storage';
import type { LearningMemoryEvent, LearningMemoryEvidence, MemoryHit, MemoryRecord } from '../../../shared/neurons';
import { stableId } from './graph';
import { subjectOf } from './import';
import { neuronDirectory } from './store';

type Entry = { type:'turn'; event:LearningMemoryEvent } | { type:'mark'; event:LearningMemoryEvent; quote:string };
type Envelope = { version:1; sealed:string };
type Indexed = {event:LearningMemoryEvent; highlights:string[]};
type SearchOptions = {excludeOwner?:string;limit?:number;subject?:string;project?:string};

const subjectLabels:Record<string,string> = {
  accounting:'会计', audit:'审计', finance:'财务成本管理', strategy:'公司战略与风险管理', law:'经济法', tax:'税法'
};
const commonTerms = new Set(['会计','审计','财务成本管理','财管','税法','经济法','公司战略与风险管理','战略','总论','成本','风险','记录','目标','利润','结果','问题','分析','方法','原则','计划','总结','管理','收入','费用','环境','过程','判断','学习']);
const normalized = (s:string) => s.toLowerCase().replace(/\s+/g,'');
const chapters = catalog.books.flatMap(book=>book.chapters.map(chapter=>({
  subject:subjectLabels[book.subject], title:chapter.title,
  terms:[chapter.title,...chapter.keyTerms].map(normalized).filter(term=>term.length>=2&&!commonTerms.has(term))
})));
const termChapters = new Map<string,Set<number>>();
chapters.forEach((chapter,i)=>chapter.terms.forEach(term=>{
  if(!termChapters.has(term))termChapters.set(term,new Set());
  termChapters.get(term)!.add(i);
}));
// Very widely shared catalogue vocabulary does not make useful graph edges or search features.
const terms = [...termChapters].filter(([,owners])=>owners.size<=2).map(([term])=>term).sort((a,b)=>b.length-a.length);
const nodeId = (event:LearningMemoryEvent) => (event.kind==='harness'?'chat:':'classroom:')+event.ownerId;
const turnFile = (event:Pick<LearningMemoryEvent,'kind'|'ownerId'|'turnId'>) =>
  't-'+stableId(event.kind,event.ownerId,event.turnId)+'/turn.json';
const markFile = (event:LearningMemoryEvent,quote:string) =>
  dirname(turnFile(event)).replace(/\\/g,'/')+'/m-'+stableId(event.kind,event.ownerId,event.turnId,quote)+'.json';

function classify(event:LearningMemoryEvent) {
  const text=normalized([event.title,event.question??'',event.user].join(' '));
  const explicit=event.subject ? subjectOf(event.subject) : '';
  const mentioned=new Set(Object.values(subjectLabels).filter(name=>text.includes(normalized(name))));
  if(text.includes('财管'))mentioned.add('财务成本管理');
  if(text.includes('战略'))mentioned.add('公司战略与风险管理');
  const scores=new Map<number,number>();
  for(const term of terms)if(text.includes(term))for(const index of termChapters.get(term)!)
    scores.set(index,(scores.get(index)??0)+Math.min(term.length,8));
  const distinctiveSubjects=new Set<string>();
  for(const term of terms)if(text.includes(term)){
    const candidates=new Set([...termChapters.get(term)!].map(i=>chapters[i].subject));
    if(candidates.size===1)distinctiveSubjects.add([...candidates][0]);
  }
  // An explicit but unknown subject is deliberately not reclassified.
  const implied=new Set([...mentioned,...distinctiveSubjects]);
  const subject=event.subject ? explicit : implied.size===1?[...implied][0]:'';
  const ranked=[...scores].filter(([i])=>!subject||chapters[i].subject===subject).sort((a,b)=>b[1]-a[1]);
  const inferredChapter=(subject || implied.size<=1) && ranked.length && (!ranked[1]||ranked[0][1]>ranked[1][1]) ? chapters[ranked[0][0]].title : '';
  return {subject,chapter:event.chapter?.trim()||inferredChapter,
    keywords:terms.filter(term=>text.includes(term)).slice(0,16)};
}

function valid(event:LearningMemoryEvent) {
  if(!event || !['harness','classroom'].includes(event.kind) ||
    !event.ownerId || !event.turnId || typeof event.title!=='string' || typeof event.at!=='string' ||
    typeof event.user!=='string' || typeof event.assistant!=='string' ||
    (event.question!==undefined && typeof event.question!=='string')) throw Error('LEARNING_MEMORY_EVENT');
}

const stopPhrases = /财务成本管理|公司战略与风险管理|经济法|税法|会计|审计|财管|战略|这道题目|这道题|这次|上一次|上次|之前|以前|如何|怎么|为什么|是什么|什么|请问|麻烦|老师|帮我|给我|记忆|问题|内容|知识|学习|课堂|课程|题目|相关|我的|我曾|我|的|吗|呢|一下|做过|做了|讲过|讲讲|处理|解决|解释|关于/gu;
function queryFeatures(query:string) {
  const text=normalized(query.slice(0,4000));
  const topics=terms.filter(term=>text.includes(term));
  const reduced=text.replace(stopPhrases,' ');
  const chunks=reduced.match(/[\p{Script=Han}]+|[a-z][a-z0-9_-]{1,}/gu)??[];
  const grams=new Set<string>();
  for(const chunk of chunks){
    if(/[a-z]/.test(chunk)){grams.add(chunk);continue;}
    const chars=Array.from(chunk.slice(0,100));
    for(let n=2;n<=4;n++)for(let i=0;i+n<=chars.length;i++)grams.add(chars.slice(i,i+n).join(''));
  }
  return {topics,grams:[...grams]};
}
function score(features:ReturnType<typeof queryFeatures>, raw:string) {
  const text=normalized(raw);
  const matchedTopics=features.topics.filter(term=>text.includes(term));
  const matched=features.grams.filter(term=>text.includes(term));
  const strong=matched.some(term=>term.length>=3);
  if(!matchedTopics.length&&!strong&&matched.length<2)return 0;
  return matchedTopics.reduce((sum,t)=>sum+8+Math.min(t.length,8),0)+
    matched.reduce((sum,t)=>sum+(t.length>=4?3:t.length===3?2:1),0);
}
function short(value:string,limit=300) {return value.length>limit?value.slice(0,limit)+'…':value;}
function detail(event:LearningMemoryEvent) {
  return [event.question?'课堂原题：'+event.question:'',event.user?'用户：'+event.user:'',event.assistant?'助手：'+event.assistant:''].filter(Boolean).join('\n');
}

/** Independent encrypted turn files make each successful write durable without rewriting the graph. */
export function learningMemory(dataPath:string, store:ReturnType<typeof createStore>, key:Buffer) {
  const dir=neuronDirectory(dataPath);
  const folder=dir?join(dir,'learning'):null;
  const ephemeral=store.scope<Envelope>('neurons.learning.ephemeral');
  const cache=new Map<string,Entry>();
  const cachedByTurn=new Map<string,Set<string>>();
  function cacheSet(name:string,entry:Entry) {
    cache.set(name,entry);
    const prefix=name.slice(0,name.indexOf('/')+1);
    if(!cachedByTurn.has(prefix))cachedByTurn.set(prefix,new Set());
    cachedByTurn.get(prefix)!.add(name);
  }
  function cacheDelete(name:string) {
    cache.delete(name);
    const prefix=name.slice(0,name.indexOf('/')+1),group=cachedByTurn.get(prefix);
    group?.delete(name);if(group?.size===0)cachedByTurn.delete(prefix);
  }
  function decode(name:string, envelope:Envelope):Entry {
    if(envelope.version!==1 || typeof envelope.sealed!=='string')throw Error('LEARNING_MEMORY_STORAGE');
    const value=JSON.parse(unseal(envelope.sealed,key,'neurons-learning-v1:'+name)) as Entry;
    if(value.type!=='turn'&&value.type!=='mark')throw Error('LEARNING_MEMORY_STORAGE');
    valid(value.event);
    if((value.type==='turn'?turnFile(value.event):markFile(value.event,value.quote))!==name ||
      (value.type==='mark' && (!value.quote?.trim() || !value.event.user.includes(value.quote))))
      throw Error('LEARNING_MEMORY_STORAGE');
    return value;
  }
  function refresh() {
    const entries=folder ? (existsSync(folder)?readdirSync(folder,{withFileTypes:true})
      .filter(entry=>entry.isDirectory()&&/^t-[a-f0-9]{64}$/.test(entry.name))
      .flatMap(entry=>readdirSync(join(folder,entry.name)).filter(name=>name==='turn.json'||/^m-[a-f0-9]{64}\.json$/.test(name))
        .map(name=>entry.name+'/'+name)):[]) :
      store.entries<Envelope>('neurons.learning.ephemeral').map(row=>row.id);
    const present=new Set(entries);
    for(const name of cache.keys())if(!present.has(name))cacheDelete(name);
    for(const name of entries)if(!cache.has(name)){
      const envelope=folder?JSON.parse(readFileSync(join(folder,name),'utf8')) as Envelope:ephemeral.get(name)!;
      cacheSet(name,decode(name,envelope));
    }
  }
  function refreshTurn(event:Pick<LearningMemoryEvent,'kind'|'ownerId'|'turnId'>) {
    const prefix=turnFile(event).slice(0,-'turn.json'.length);
    const directory=folder?join(folder,prefix):null;
    const names=directory ? (existsSync(directory)?readdirSync(directory)
      .filter(name=>name==='turn.json'||/^m-[a-f0-9]{64}\.json$/.test(name)).map(name=>prefix+name):[]) :
      store.entries<Envelope>('neurons.learning.ephemeral').map(row=>row.id).filter(name=>name.startsWith(prefix));
    const present=new Set(names);
    for(const name of cachedByTurn.get(prefix)??[])if(!present.has(name))cacheDelete(name);
    for(const name of names)if(!cache.has(name)){
      const envelope=folder?JSON.parse(readFileSync(join(folder,name),'utf8')) as Envelope:ephemeral.get(name)!;
      cacheSet(name,decode(name,envelope));
    }
    return names.map(name=>cache.get(name)!);
  }
  function publish(name:string, entry:Entry) {
    const envelope:Envelope={version:1,sealed:seal(JSON.stringify(entry),key,'neurons-learning-v1:'+name)};
    if(!folder){ephemeral.put(name,envelope);cacheSet(name,decode(name,envelope));return;}
    const target=join(folder,name),directory=dirname(target);
    mkdirSync(directory,{recursive:true});
    const temporary=join(directory,'.'+randomUUID()+'.tmp');
    try{
      writeFileSync(temporary,JSON.stringify(envelope),{flag:'wx',mode:0o600,flush:true});
      try{linkSync(temporary,target);}
      catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
      cacheSet(name,decode(name,JSON.parse(readFileSync(target,'utf8')) as Envelope));
    }finally{rmSync(temporary,{force:true});}
  }
  function all():Indexed[] {
    refresh();
    const turns=new Map<string,Indexed>();
    for(const entry of cache.values())if(entry.type==='turn')turns.set(turnFile(entry.event),{event:entry.event,highlights:[]});
    for(const entry of cache.values())if(entry.type==='mark'){
      const id=turnFile(entry.event),current=turns.get(id);
      if(current){
        if(current.event.user!==entry.event.user || !current.event.user.includes(entry.quote))throw Error('LEARNING_MEMORY_CONFLICT');
        if(!current.highlights.includes(entry.quote))current.highlights.push(entry.quote);
      }else turns.set(id,{event:entry.event,highlights:[entry.quote]});
    }
    return [...turns.values()].sort((a,b)=>a.event.at.localeCompare(b.event.at)||a.event.turnId.localeCompare(b.event.turnId));
  }
  function imported():MemoryRecord[] {
    const snapshot=folder && dir && existsSync(join(dir,'memory.json')) ? JSON.parse(readFileSync(join(dir,'memory.json'),'utf8')) :
      !folder ? store.scope<{nodes:MemoryRecord[]}>('neurons.import.cache').get('snapshot') : undefined;
    if(!snapshot)return [];
    if(!Array.isArray(snapshot.nodes))throw Error('NEURON_STORAGE');
    return snapshot.nodes.filter((node:MemoryRecord & {kind?:string})=>node.kind==='memory');
  }
  function hit(row:Indexed,full=false):MemoryHit {
    const {event,highlights}=row,{subject,chapter}=classify(event);
    return {id:nodeId(event),title:event.title,excerpt:full?detail(event):[event.question?'原题：'+short(event.question,95):'',event.user?'学习者：'+short(event.user,135):'',event.assistant?'当时反馈：'+short(event.assistant,170):'',highlights.length?'标记：'+short(highlights[0],80):''].filter(Boolean).join('\n'),
      subject,source:event.kind==='harness'?'独砺会话':'导师课堂',kind:event.kind,ownerId:event.ownerId,
      turnId:event.turnId,...(chapter?{chapter}:{}),...(event.at?{time:event.at}:{}),
      ...(full?{user:event.user,assistant:event.assistant,...(event.question?{question:event.question}:{}),
        ...(event.activity?{activity:event.activity}:{}),...(highlights.length?{highlights}:{} )}:{})};
  }
  return {
    record(event:LearningMemoryEvent):void {
      valid(event);
      store.transaction(()=>{
        const entries=refreshTurn(event);
        const name=turnFile(event),old=cache.get(name);
        if(old){if(old.event.user!==event.user)throw Error('LEARNING_MEMORY_CONFLICT');return;}
        for(const entry of entries)if(entry.type==='mark'&&
          (entry.event.user!==event.user||!event.user.includes(entry.quote)))throw Error('LEARNING_MEMORY_CONFLICT');
        publish(name,{type:'turn',event});
      });
    },
    has(kind:LearningMemoryEvent['kind'],ownerId:string,turnId:string):boolean {
      const event={kind,ownerId,turnId};refreshTurn(event);return cache.has(turnFile(event));
    },
    remember(event:LearningMemoryEvent,quote:string):MemoryHit {
      valid(event);
      if(typeof quote!=='string'||!quote.trim()||!event.user.includes(quote))throw Error('LEARNING_MEMORY_QUOTE');
      return store.transaction(()=>{
        const entries=refreshTurn(event);
        const old=cache.get(turnFile(event));
        if(old && (old.event.user!==event.user||!old.event.user.includes(quote)))throw Error('LEARNING_MEMORY_CONFLICT');
        for(const entry of entries)if(entry.type==='mark'&&entry.event.user!==event.user)
          throw Error('LEARNING_MEMORY_CONFLICT');
        const name=markFile(event,quote);
        if(!cache.has(name))publish(name,{type:'mark',event,quote});
        const highlights=[...new Set([...entries.filter((entry):entry is Extract<Entry,{type:'mark'}>=>entry.type==='mark').map(entry=>entry.quote),quote])];
        return hit({event:old?.event??event,highlights},true);
      });
    },
    search(query:string,opts:SearchOptions={}):MemoryHit[] {
      const features=queryFeatures(query);
      if(!features.topics.length&&!features.grams.length)return [];
      const requestedSubject=opts.subject?subjectOf(opts.subject):'';
      if(opts.subject&&!requestedSubject)return [];
      const project=opts.project??'';
      const scored:{score:number;hit:MemoryHit}[]=[];
      for(const row of all()){
        const event=row.event;
        if(event.ownerId===opts.excludeOwner || ((event.project??'')!==project && !(event.kind==='classroom'&&!event.project)))continue;
        const {subject,chapter}=classify(event);
        if(requestedSubject && subject!==requestedSubject)continue;
        const relevance=score(features,[event.title,event.question??'',event.user,event.assistant,chapter].join(' '));
        if(relevance)scored.push({score:relevance,hit:hit(row)});
      }
      for(const record of imported()){
        if(record.project!==project || (requestedSubject && record.subject!==requestedSubject))continue;
        const relevance=score(features,[record.title,record.body,...record.keywords].join(' '));
        if(relevance)scored.push({score:relevance,hit:{id:record.id,title:record.title,excerpt:short(record.body),subject:record.subject,
          source:record.source,kind:'import',...(record.time?{time:record.time}:{})}});
      }
      return scored.sort((a,b)=>b.score-a.score||(b.hit.time??'').localeCompare(a.hit.time??'')||a.hit.id.localeCompare(b.hit.id))
        .slice(0,Math.max(0,Math.min(20,Math.trunc(opts.limit??5)))).map(row=>row.hit);
    },
    read(id:string,turnId?:string):MemoryHit|undefined {
      const rows=all().filter(row=>nodeId(row.event)===id && (!turnId||row.event.turnId===turnId));
      if(rows.length)return hit(rows[rows.length-1],true);
      if(turnId)return undefined;
      const record=imported().find(row=>row.id===id);
      return record?{id:record.id,title:record.title,excerpt:record.body,subject:record.subject,source:record.source,
        kind:'import',...(record.time?{time:record.time}:{})}:undefined;
    },
    records():MemoryRecord[] {
      const groups=new Map<string,Indexed[]>();
      for(const row of all()){
        const id=nodeId(row.event);if(!groups.has(id))groups.set(id,[]);groups.get(id)!.push(row);
      }
      return [...groups].map(([id,rows])=>{
        const first=rows[0].event,last=rows[rows.length-1].event;
        const classifications=rows.map(row=>classify(row.event));
        const subjects=new Set(classifications.map(row=>row.subject).filter(Boolean));
        const projects=new Set(rows.map(row=>row.event.project??''));
        const evidence:LearningMemoryEvidence[]=rows.map(({event,highlights},i)=>({turnId:event.turnId,at:event.at,user:event.user,assistant:event.assistant,
          ...(event.question?{question:event.question}:{}),...(event.activity?{activity:event.activity}:{}),
          ...(classifications[i].subject?{subject:classifications[i].subject}:{}),...(classifications[i].chapter?{chapter:classifications[i].chapter}:{}),
          ...(highlights.length?{highlights}:{})}));
        return {id,title:last.title,body:short(rows.map(({event})=>[event.question,event.user].filter(Boolean).join('\n')).join('\n\n'),12000),
          library:first.kind==='harness'?'独砺会话':'导师课堂',project:projects.size===1?[...projects][0]:'',
          subject:subjects.size===1?[...subjects][0]:'',keywords:[...new Set(classifications.flatMap(row=>row.keywords))].slice(0,16),
          time:first.at,source:first.kind==='harness'?'本机加密记忆 · 独砺会话':'本机加密记忆 · 导师课堂',
          ...(first.kind==='harness'?{conversationId:first.ownerId}:{classroomId:first.ownerId}),evidence};
      });
    }
  };
}
