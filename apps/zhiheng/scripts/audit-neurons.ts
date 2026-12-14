import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseMemoryExport } from '../server/modules/neurons/import';
import { buildNeuronGraph } from '../server/modules/neurons/graph';

const file=resolve(process.argv[2]);
const records=parseMemoryExport(readFileSync(file,'utf8'),file,file);
const graph=buildNeuronGraph(records);
const byId=new Map(graph.nodes.map(node=>[node.id,node]));
const groups=new Map<string,typeof records>();
for(const record of records) {
  const key=JSON.stringify([record.library,record.project]);
  if(!groups.has(key))groups.set(key,[]);
  if(record.time)groups.get(key)!.push(record);
}
for(const members of groups.values())members.sort((a,b)=>Date.parse(a.time)-Date.parse(b.time)||a.id.localeCompare(b.id));
const counts:Record<string,number>={}, connected=new Set<string>();
for(const edge of graph.edges){
  const a=byId.get(edge.source)!, b=byId.get(edge.target)!;
  assert(a && b && a.id!==b.id && edge.why);
  if(edge.kind==='reference')assert(b.keywords.some(k=>a.body.toLowerCase().includes(k.toLowerCase())&&edge.why.includes(k)));
  if(edge.kind==='shared') {
    const overlap=[...new Set(a.keywords.map(k=>k.toLowerCase()))].filter(k=>b.keywords.some(t=>t.toLowerCase()===k));
    assert(overlap.length>=2 && overlap.every(k=>edge.why.toLowerCase().includes(k)));
  }
  if(edge.kind==='project')assert(a.kind==='project' && b.kind==='memory' && a.project===b.project && a.library===b.library);
  if(edge.kind==='adjacent'){
    const ordered=groups.get(JSON.stringify([a.library,a.project]))!;
    assert.equal(ordered[ordered.findIndex(n=>n.id===a.id)+1]?.id,b.id);
  }
  counts[edge.kind]=(counts[edge.kind]??0)+1;
  connected.add(a.id);connected.add(b.id);
}
assert.equal(graph.stats.memories,records.length);
assert.equal(records.filter(r=>!connected.has(r.id)).length,graph.stats.isolated);
console.log(JSON.stringify({...graph.stats,edges:graph.edges.length,byRule:counts},null,2));
if(graph.stats.isolatedRatio>0.1)process.exitCode=2;
