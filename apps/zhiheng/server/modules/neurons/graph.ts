import { createHash } from 'node:crypto';
import type { MemoryRecord, NeuronNode, NeuronEdge, NeuronGraph } from '../../../shared/neurons';

export function stableId(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function buildNeuronGraph(records: readonly MemoryRecord[]): NeuronGraph {
  const nodes: NeuronNode[] = records.map(record => ({ ...record, kind: 'memory' }));
  const edges: NeuronEdge[] = [];
  const connected = new Set<string>();
  const groups = new Map<string, MemoryRecord[]>();
  const owners = new Map<string, number[]>();
  const terms = new Map<string, string>();
  if (new Set(records.map(r => r.id)).size !== records.length) throw Error('NEURON_DUPLICATE');
  function link(source: string, target: string, kind: NeuronEdge['kind'], weight: number, why: string) {
    if (edges.length >= 180000) throw Error('NEURON_DENSE');
    edges.push({ source, target, kind, weight, why });
    connected.add(source);
    connected.add(target);
  }
  records.forEach((r, i) => {
    if (r.project) {
      const key = 'p:' + stableId(r.library, r.project);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(r);
    }
    for (const term of new Set(r.keywords.map(k => k.trim().toLowerCase()).filter(Boolean))) {
      if (!owners.has(term)) owners.set(term, []);
      owners.get(term)!.push(i);
      terms.set(term, r.keywords.find(k => k.trim().toLowerCase() === term)!);
    }
  });
  for (const [id, members] of groups) {
    const first = members[0];
    nodes.push({ id, kind: 'project', library: first.library, project: first.project,
      title: first.project, subject: members.every(r => r.subject === first.subject) ? first.subject : '',
      body: '', time: '', keywords: [], source: first.source });
    for (const r of members) link(id, r.id, 'project', 1, '这条记忆的项目字段为「' + r.project + '」，来源库为「' + r.library + '」。');
    const dated = members.filter(r => Number.isFinite(Date.parse(r.time))).sort((a,b) =>
      Date.parse(a.time) - Date.parse(b.time) || a.id.localeCompare(b.id));
    for (let i = 1; i < dated.length; i++) {
      const a = dated[i-1], b = dated[i];
      link(a.id, b.id, 'adjacent', 2, '同项目「' + a.project + '」的有日期记录按来源时间排序后相邻：' + a.time + ' → ' + b.time + '（同刻按记录 ID 排序）。');
    }
  }
  // Match literal keywords against original body text. Do not search generated titles or file metadata.
  type Trie = { next: Map<string, Trie>; term?: string };
  const root: Trie = { next: new Map() };
  for (const term of owners.keys()) {
    let cursor = root;
    for (const char of term) {
      if (!cursor.next.has(char)) cursor.next.set(char, { next: new Map() });
      cursor = cursor.next.get(char)!;
    }
    cursor.term = term;
  }
  for (const [i,r] of records.entries()) {
    const chars = Array.from(r.body.toLowerCase());
    const matched = new Set<string>();
    for (let start = 0; start < chars.length; start++) {
      let step: Trie | undefined = root;
      for (let j = start; j < chars.length && step; j++) {
        step = step.next.get(chars[j]);
        if (step?.term) matched.add(step.term);
      }
    }
    const references = new Map<number,string[]>();
    const shared = new Map<number,string[]>();
    function collect(map: Map<number,string[]>, index: number, term: string) {
      if (!map.has(index)) map.set(index, []);
      map.get(index)!.push(terms.get(term)!);
    }
    for (const term of matched) for (const j of owners.get(term)!) if (j !== i) collect(references,j,term);
    for (const term of new Set(r.keywords.map(k => k.trim().toLowerCase()))) {
      for (const j of owners.get(term) ?? []) if (j > i) collect(shared,j,term);
    }
    for (const [j,keys] of references) link(r.id, records[j].id, 'reference', 4,
      '起点正文中出现了终点的关键词：' + keys.join('、') + '。');
    for (const [j,keys] of shared) if (keys.length >= 2) link(r.id, records[j].id, 'shared', 3,
      '两条记忆都标有：' + keys.join('、') + '。');
  }
  const isolated = records.filter(r => !connected.has(r.id)).length;
  return {version:1,nodes,edges,stats:{memories:records.length,projects:groups.size,isolated,isolatedRatio:records.length ? isolated / records.length : 0}};
}
