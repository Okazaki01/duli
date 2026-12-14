import PptxGenJS from 'pptxgenjs';
import JSZip from 'jszip';
import {fingerprint} from '../harness/protocol';
import type {WorkshopDocument,WorkshopLayout,WorkshopPage,WorkshopSection,WorkshopView} from '../../../shared/content-workshop';
export const workshopLayoutVersion='duli-content-v1';
const kindNames={lecture:'学习讲义',questions:'题目与参考答案',course:'课程大纲',slides:'演示文稿',comparison:'资料对照'};
export function wrapText(value:string,units:number){
 const lines:string[]=[],widthOf=(s:string)=>Array.from(s).reduce((n,c)=>n+(/[\u0000-\u00ff]/.test(c)?.53:1),0),closing=/^[、。，；：！？）】》」』〕〉”’]/;
 for(const paragraph of value.replace(/\r\n?/g,'\n').split('\n')){let line='',width=0;const tokens=paragraph.match(/参考答案|[A-Za-z0-9][A-Za-z0-9_./:@%+-]*|\s+|./gu)??[];
  const append=(token:string)=>{const w=widthOf(token);if(width+w>units&&line&&!(closing.test(token)&&width+w<=units+1)){lines.push(line.trimEnd());line='';width=0;}if(!line&&/^\s+$/.test(token))return;line+=token;width+=w;};
  for(const token of tokens){if(widthOf(token)>units){for(const char of token)append(char);}else append(token);}lines.push(line.trimEnd());
 }return lines;
}
export function workshopLayout(doc:WorkshopDocument):WorkshopLayout{
 const pages:WorkshopPage[]=[],sourceLabel=(id:string)=>'S'+(doc.sources.findIndex(s=>s.id===id)+1);
 const titleLines=wrapText(doc.content.title,19);pages.push({kind:'cover',titleLines,bodyLines:[kindNames[doc.content.kind],doc.content.targetYear?`适用年度：${doc.content.targetYear}`:'适用年度：未指定'],bodyY:.85+titleLines.length*.67+.35,notes:doc.content.goal,sourceLabels:[],sectionId:null,footer:''});
 function add(title:string,body:string,notes:string,sectionId:string|null,labels:string[]=[],kind:WorkshopPage['kind']='content'){
  const titles=wrapText(title,27),bodyY=.65+titles.length*.48+.32,capacity=Math.floor((6.6-bodyY)/(32/72));if(capacity<2)throw Error('WORKSHOP_LAYOUT_TOO_DENSE');const lines=wrapText(body,37);
  for(let offset=0;offset<lines.length;offset+=capacity)pages.push({kind,titleLines:titles,bodyLines:lines.slice(offset,offset+capacity),bodyY,notes,sectionId,sourceLabels:labels,footer:''});
 }
 add('目标与适用范围',doc.content.goal+(doc.content.scopeNote?'\n\n'+doc.content.scopeNote:''),'所有内容均为本机候选，核对记录不等于专业认证。',null);
 for(const section of doc.content.sections){const labels=[...new Set(section.citations.map(c=>sourceLabel(c.sourceId)))];const notes=section.notes+'\n\n来源引文：\n'+section.citations.map(c=>{const s=doc.sources.find(s=>s.id===c.sourceId)!;return `[${sourceLabel(s.id)}] ${s.title}\n${s.locator}\n版本 ${s.version}\n引文：${c.quote}`;}).join('\n\n');
  add(section.title+(doc.content.kind==='questions'?' · 题干':''),section.body,notes,section.id,labels);
  if(doc.content.kind==='questions')add(section.title+' · 参考答案',(section.answer||'参考答案尚待补充。')+(section.explanation?'\n\n解析：\n'+section.explanation:''),notes,section.id,labels);
  else if(section.answer||section.explanation)add(section.title+' · 补充说明',(section.answer?'参考答案：\n'+section.answer:'')+(section.explanation?'\n\n解析：\n'+section.explanation:''),notes,section.id,labels);
  if(section.table){const titles=wrapText(section.title+' · 表格',27),bodyY=.65+titles.length*.48+.32,cols=section.table.headers.length,units=(11.9*72/cols-10)/18;
   const headers=section.table.headers.map(t=>wrapText(t,units).join('\n')),headerH=Math.max(...headers.map(h=>h.split('\n').length))*.34+.14;
   let batch:string[][]=[],heights:number[]=[headerH],used=headerH;
   const flush=()=>{if(!batch.length)return;pages.push({kind:'content',titleLines:titles,bodyLines:[],notes,sourceLabels:labels,sectionId:section.id,bodyY,footer:'',table:{headers,rows:batch},tableRowHeights:heights});batch=[];heights=[headerH];used=headerH;};
   for(const row of section.table.rows){const cells=row.map(t=>wrapText(t,units).join('\n')),height=Math.max(1,...cells.map(c=>c.split('\n').length))*.34+.14;if(headerH+height>6.6-bodyY)throw Error('WORKSHOP_TABLE_TOO_DENSE');if(batch.length>=6||used+height>6.6-bodyY)flush();batch.push(cells);heights.push(height);used+=height;}flush();
  }
 }
 for(const s of doc.sources){const label=sourceLabel(s.id),quotes=doc.content.sections.flatMap(section=>section.citations.filter(c=>c.sourceId===s.id).map(c=>c.quote)),body=`[${label}] ${s.title}\n${s.locator}\n版本：${s.version}\n${s.year?'资料年度：'+s.year+'\n':''}${s.pdfPage?'PDF物理页：'+s.pdfPage+'\n':''}选区：第${s.start+1}至${s.start+s.length}字符\n${s.notice}\n\n${quotes.length?'正文使用的原文引句：\n'+[...new Set(quotes)].join('\n\n'):'当前正文未直接引用此来源。'}`;add('来源记录 '+label,body,'选定的来源原文：\n'+s.text,null,[label],'sources');}
 if(pages.length>160)throw Error('WORKSHOP_LAYOUT_TOO_DENSE');for(let i=0;i<pages.length;i++)pages[i].footer=`独砺内容候选 · 第 ${doc.revision} 版${pages[i].sourceLabels.length?' · 来源 '+pages[i].sourceLabels.join('、'):''}   ${i+1} / ${pages.length}`;
 return {documentId:doc.id,revision:doc.revision,contentHash:doc.contentHash,sourcesDigest:doc.sourcesDigest,layoutVersion:workshopLayoutVersion,layoutHash:fingerprint({version:workshopLayoutVersion,pages}),pages};
}
export async function workshopPptx(doc:WorkshopDocument,layout=workshopLayout(doc)){
 const pptx=new PptxGenJS();pptx.layout='LAYOUT_WIDE';pptx.author='独砺';pptx.subject='本机内容候选；来源与人工核对记录不等于专业认证';pptx.title=doc.content.title;pptx.company='独砺 DULI';pptx.theme={headFontFace:'Microsoft YaHei',bodyFontFace:'Microsoft YaHei'};
 for(const p of layout.pages){const slide=pptx.addSlide();slide.background={color:'101B1F'};const cover=p.kind==='cover';p.titleLines.forEach((line,i)=>slide.addText(line,{x:.7,y:(cover?.85:.55)+i*(cover?.67:.48),w:11.9,h:cover?.68:.50,fontFace:'Microsoft YaHei',fontSize:cover?42:30,bold:true,color:'E8F1EE',margin:0,breakLine:false,valign:'top',fit:'none'}));p.bodyLines.forEach((line,i)=>{if(line)slide.addText(line,{x:.7,y:p.bodyY+i*(32/72),w:11.9,h:.45,fontFace:'Microsoft YaHei',fontSize:22,color:'DFE9E6',margin:0,breakLine:false,valign:'top',fit:'none'});});
  if(p.table){const rows=[p.table.headers.map(text=>({text,options:{bold:true,fill:{color:'294440'},color:'E8F1EE'}})),...p.table.rows.map(row=>row.map(text=>({text,options:{fill:{color:'15262A'},color:'DFE9E6'}})))];slide.addTable(rows,{x:.7,y:p.bodyY,w:11.9,h:p.tableRowHeights!.reduce((a,b)=>a+b,0),rowH:p.tableRowHeights,colW:Array(p.table.headers.length).fill(11.9/p.table.headers.length),fontFace:'Microsoft YaHei',fontSize:18,margin:4,border:{type:'solid',color:'47605E',pt:1},autoPage:false,verbose:false,valign:'top'});}
  slide.addText(p.footer,{x:.7,y:7,w:11.9,h:.24,fontFace:'Microsoft YaHei',fontSize:10.5,color:'9FBAB5',margin:0,fit:'none'});slide.addNotes(p.notes||'本页为可编辑的内容候选。');
 }
 const data=Buffer.from(await pptx.write({outputType:'nodebuffer',compression:true}) as Uint8Array);
 // PptxGenJS 4.0.1 declares one master per slide but writes only master1.
 // Remove only its dangling master content-type declarations, not slide content.
 const zip=await JSZip.loadAsync(data),part=zip.file('[Content_Types].xml');if(!part)throw Error('WORKSHOP_PPTX_INVALID');const contentTypes=await part.async('string');zip.file('[Content_Types].xml',contentTypes.replace(/<Override\b[^>]*PartName="(\/ppt\/slideMasters\/slideMaster\d+\.xml)"[^>]*\/>/g,(match,path:string)=>zip.file(path.slice(1))?match:''));return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'});
}
const escape=(s:string)=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
export function workshopMarkdown(doc:WorkshopDocument,view:Pick<WorkshopView,'reviews'|'allReviewed'>){let result=`# ${escape(doc.content.title)}\n\n独砺内容候选，第 ${doc.revision} 版。${view.allReviewed?'当前三项人工核对已记录，非专业认证。':'尚未完成当前版本三项人工核对。'}\n\n${escape(doc.content.goal)}\n\n${escape(doc.content.scopeNote)}\n`;
 for(const s of doc.content.sections){result+=`\n## ${escape(s.title)}\n\n${escape(s.body)}\n`;if(doc.content.kind==='questions'||s.answer)result+=`\n### 参考答案\n\n${escape(s.answer||'尚待补充')}\n`;if(s.explanation)result+=`\n### 解析\n\n${escape(s.explanation)}\n`;if(s.table)result+='\n'+[s.table.headers,...s.table.rows].map(row=>row.map(escape).join(' / ')).join('\n')+'\n';if(s.notes)result+=`\n### 讲解稿\n\n${escape(s.notes)}\n`;for(const c of s.citations){const source=doc.sources.find(x=>x.id===c.sourceId)!;result+=`\n来源：${escape(source.title)}，版本 ${escape(source.version)}\n> ${escape(c.quote).replace(/\n/g,'\n> ')}\n`;}}
 result+='\n## 来源快照\n';for(const s of doc.sources)result+=`\n### ${escape(s.title)}\n\n${escape(s.locator)}\n\n版本：${escape(s.version)}；内容摘要：${s.contentHash}；选区：${s.start+1}–${s.start+s.length}\n\n${escape(s.text)}\n`;
 return result;
}
