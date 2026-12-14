import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronLeft, FileText, Folder, GitBranch, Layers, Search, Sparkles } from 'lucide-react';
import type { ComposerPage, ComposerReference, ComposerResource } from '../../shared/composer';
import type { SkillOption } from '../../shared/extensions';
import type { HarnessEngine } from '../../shared/harness';
import { api } from '../workspace';
import './composer.css';

export type ComposerMarker = {
  start: number;
  end: number;
  text: string;
} & ({ kind: 'skill'; skillId: string } | { kind: 'resource'; reference: ComposerReference });

type Trigger = { kind: 'resource' | 'skill'; start: number; end: number; query: string };
type ResourceKind = ComposerPage['kind'];
type Item = { key: string; title: string; description: string; disabledReason?: string;
  select: () => void; icon: 'folder' | 'file' | 'workflow' | 'asset' | 'skill' };

type Props = {
  value: string;
  markers: ComposerMarker[];
  skillIds: string[];
  references: ComposerReference[];
  engine: HarnessEngine;
  projectId: string | null;
  disabled: boolean;
  placeholder: string;
  onChange: (value: string, markers: ComposerMarker[]) => void;
  onSubmit: () => void;
  onOpenExtensions: () => void;
};

// A partially edited label becomes ordinary text and loses its stored identity.
export function adjustMarkers(previous: string, next: string, markers: ComposerMarker[]): ComposerMarker[] {
  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
  let suffix = 0;
  while (suffix < previous.length - start && suffix < next.length - start &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
  const oldEnd = previous.length - suffix, shift = next.length - previous.length;
  return markers.flatMap(marker => {
    if (marker.end <= start) return [marker];
    if (marker.start >= oldEnd) return [{ ...marker, start: marker.start + shift, end: marker.end + shift }];
    return [];
  }).filter(marker => next.slice(marker.start, marker.end) === marker.text);
}

function triggerAt(value: string, caret: number): Trigger | null {
  const match = /([@/])([^\s@/]*)$/u.exec(value.slice(0, caret));
  if (!match) return null;
  const start = caret - match[2].length - 1;
  if (match[1] === '/' && start > 0 && /[a-zA-Z0-9:/.\\_-]/.test(value[start - 1])) return null;
  return { kind: match[1] === '@' ? 'resource' : 'skill', start,
    end: caret, query: match[2] };
}

function tokenName(value: string) {
  return value.trim().replace(/^[@/]+/u, '').replace(/[\s@/]+/gu, '-').slice(0, 100) || '资源';
}

const categories: { value: ResourceKind; label: string }[] = [
  { value: 'workflow', label: '工作流' },
  { value: 'asset', label: '资产中心' },
  { value: 'file', label: '工作区文件' },
];
const engines: { value: HarnessEngine; label: string }[] = [
  { value: 'dsh', label: 'DSH' },
];

export default function ComposerInput({ value, markers, skillIds, references, engine, projectId,
  disabled, placeholder, onChange, onSubmit, onOpenExtensions }: Props) {
  const input = useRef<HTMLTextAreaElement>(null), mirror = useRef<HTMLDivElement>(null), root = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [category, setCategory] = useState<ResourceKind>('workflow');
  const [directory, setDirectory] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<ComposerPage | null>(null);
  const [groups, setGroups] = useState<Partial<Record<HarnessEngine, SkillOption[]>>>({});
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [localNotice, setLocalNotice] = useState('');
  const query = trigger?.query ?? '';

  useEffect(() => {
    if (!trigger) return;
    const outside = (event: MouseEvent) => { if (root.current && !root.current.contains(event.target as Node)) setTrigger(null); };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [trigger]);

  useEffect(() => {
    if (trigger?.kind !== 'resource') return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true); setError('');
      const params = new URLSearchParams({ kind: category, query, offset: String(offset) });
      if (projectId) params.set('projectId', projectId);
      if (category === 'file' && directory) params.set('directory', directory);
      void api<ComposerPage>('/harness/resources?' + params.toString(), 'GET', undefined, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        setPage(previous => offset > 0 && previous?.kind === result.kind
          ? { ...result, items: [...previous.items, ...result.items] } : result);
      }).catch(e => { if (!controller.signal.aborted) { setError((e as Error).message); if (!offset) setPage(null); } })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 100);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [trigger?.kind, category, query, directory, offset, projectId]);

  useEffect(() => {
    if (trigger?.kind !== 'skill') return;
    const controller = new AbortController();
    setGroups({}); setLoading(true); setError('');
    void Promise.all(engines.map(async item => ({ engine: item.value,
      result: await api<{ skills: SkillOption[] }>('/extensions/skills?engine=' + item.value, 'GET', undefined, controller.signal) })))
      .then(results => { if (!controller.signal.aborted) setGroups(Object.fromEntries(results.map(item => [item.engine, item.result.skills]))); })
      .catch(e => { if (!controller.signal.aborted) { setError((e as Error).message); setGroups({}); } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [trigger?.kind, engine, projectId]);

  useEffect(() => { setOffset(0); setPage(null); setActiveIndex(0); }, [trigger?.kind, category, query, directory, projectId]);
  useEffect(() => { setTrigger(null); setDirectory(''); setPage(null); }, [projectId, engine]);
  useEffect(() => { if (disabled) setTrigger(null); }, [disabled]);

  function updateTrigger(next: string, caret: number) {
    const found = triggerAt(next, caret);
    if (trigger?.kind !== found?.kind || trigger?.start !== found?.start) {
      setCategory('workflow'); setDirectory(''); setOffset(0); setPage(null); setLocalNotice('');
    } else if (trigger?.query !== found?.query) {
      setOffset(0); setPage(null); setActiveIndex(0);
    }
    setTrigger(found);
  }
  function focusAt(caret: number) {
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(caret, caret); });
  }
  function insert(text: string, marker: { kind: 'skill'; skillId: string } | { kind: 'resource'; reference: ComposerReference }) {
    if (!trigger) return;
    const token = (marker.kind === 'skill' ? '/' : '@') + tokenName(text);
    const next = value.slice(0, trigger.start) + token + ' ' + value.slice(trigger.end);
    const shifted = adjustMarkers(value, next, markers);
    const added = { ...marker, start: trigger.start, end: trigger.start + token.length, text: token } as ComposerMarker;
    onChange(next, [...shifted, added].sort((a, b) => a.start - b.start));
    setTrigger(null); setLocalNotice(''); focusAt(added.end + 1);
  }
  function selectSkill(skill: SkillOption, skillEngine: HarnessEngine) {
    if (skillEngine !== engine) return;
    if (!skillIds.includes(skill.id) && skillIds.length >= 3) { setLocalNotice('每轮最多选择 3 项技能。'); return; }
    insert(skill.name, { kind: 'skill', skillId: skill.id });
  }
  function changeDirectory(nextDirectory: string) {
    setDirectory(nextDirectory); setOffset(0); setActiveIndex(0); setPage(null);
    if (trigger && trigger.query) {
      const next = value.slice(0, trigger.start) + '@' + value.slice(trigger.end), caret = trigger.start + 1;
      onChange(next, adjustMarkers(value, next, markers));
      setTrigger({ ...trigger, end: caret, query: '' }); focusAt(caret);
    } else focusAt(input.current?.selectionStart ?? value.length);
  }
  function selectResource(item: ComposerResource) {
    if (item.directory !== undefined) {
      changeDirectory(item.directory);
      return;
    }
    if (!item.reference || item.disabledReason) return;
    const exists = references.some(reference => JSON.stringify(reference) === JSON.stringify(item.reference));
    if (!exists && references.length >= 8) { setLocalNotice('每轮最多选择 8 项资源。'); return; }
    insert(item.title, { kind: 'resource', reference: item.reference });
  }

  const skillGroups = useMemo(() => engines.map(item => ({ ...item, skills: (groups[item.value] ?? [])
    .filter(skill => [skill.name, tokenName(skill.name), skill.description].join(' ').toLowerCase().includes(query.toLowerCase())) })), [groups, query]);
  const items: Item[] = trigger?.kind === 'resource' ? (page?.items ?? []).map(item => ({
    key: item.key, title: item.title, description: item.description, disabledReason: item.disabledReason,
    icon: item.directory !== undefined ? 'folder' : category === 'file' ? 'file' : category,
    select: () => selectResource(item),
  })) : skillGroups.flatMap(group => group.skills.map(skill => ({ key: group.value + ':' + skill.id,
    title: '/' + tokenName(skill.name), description: skill.description, icon: 'skill' as const,
    disabledReason: group.value === engine ? undefined : '当前对话使用 ' + (engine === 'dsh' ? 'DSH' : 'OpenHands'),
    select: () => selectSkill(skill, group.value),
  })));
  const available = items.filter(item => !item.disabledReason);
  const focused = available[Math.min(activeIndex, Math.max(0, available.length - 1))];
  useEffect(() => {
    if (trigger && focused) root.current?.querySelector<HTMLElement>('.hc-mention-item.is-active')?.scrollIntoView({ block: 'nearest' });
  }, [trigger?.kind, focused?.key]);

  function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (trigger && event.key === 'Escape') { event.preventDefault(); setTrigger(null); return; }
    if (trigger && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      if (available.length) setActiveIndex(index => (index + (event.key === 'ArrowDown' ? 1 : -1) + available.length) % available.length);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (trigger) focused?.select(); else onSubmit();
    }
  }

  const segments: { text: string; kind?: ComposerMarker['kind']; key: string }[] = [];
  let position = 0;
  for (const marker of [...markers].sort((a, b) => a.start - b.start)) {
    if (marker.start < position || value.slice(marker.start, marker.end) !== marker.text) continue;
    if (marker.start > position) segments.push({ text: value.slice(position, marker.start), key: 'text:' + position });
    segments.push({ text: marker.text, kind: marker.kind, key: marker.kind + ':' + marker.start });
    position = marker.end;
  }
  if (position < value.length) segments.push({ text: value.slice(position), key: 'text:' + position });

  const icon = (type: Item['icon']) => type === 'folder' ? <Folder size={15}/> : type === 'file' ? <FileText size={15}/>
    : type === 'workflow' ? <GitBranch size={15}/> : type === 'asset' ? <Layers size={15}/> : <Sparkles size={15}/>;
  function renderItem(item: Item) {
    const selected = focused?.key === item.key;
    return <button type="button" role="option" aria-selected={selected} key={item.key}
      className={'hc-mention-item ' + (selected ? 'is-active' : '')} disabled={!!item.disabledReason}
      title={item.disabledReason} onMouseDown={event => event.preventDefault()} onMouseEnter={() => {
        const index = available.findIndex(candidate => candidate.key === item.key); if (index >= 0) setActiveIndex(index);
      }} onClick={() => item.select()}>{icon(item.icon)}<span><strong>{item.title}</strong><small>{item.disabledReason || item.description}</small></span></button>;
  }

  return <div className="hc-composer-input" ref={root}>
    {trigger && <div className="hc-mention-panel" aria-label={trigger.kind === 'resource' ? '选择资源' : '选择技能'}>
      <div className="hc-mention-heading"><div><strong>{trigger.kind === 'resource' ? '添加资源' : '调用技能'}</strong><small>{trigger.kind === 'resource' ? '选择要带入本轮的内容' : '输入名称筛选技能'}</small></div><span><Search size={13}/>{query || (trigger.kind === 'resource' ? '@ 资源' : '/ 技能')}</span></div>
      {trigger.kind === 'resource' && <div className="hc-mention-tabs" role="tablist" aria-label="资源分类">{categories.map(item => <button type="button" role="tab" aria-selected={category === item.value} key={item.value} onMouseDown={event => event.preventDefault()} onClick={() => { setCategory(item.value); setDirectory(''); setOffset(0); setPage(null); setActiveIndex(0); }}>{item.label}</button>)}</div>}
      {trigger.kind === 'resource' && category === 'file' && <div className="hc-mention-path">{directory && <button type="button" onMouseDown={event => event.preventDefault()} onClick={() => changeDirectory(page?.parent ?? '')}><ChevronLeft size={13}/>上一级</button>}<span title={page?.rootPath}>{page?.rootPath ?? '工作区'}{directory ? ' / ' + directory : ''}</span></div>}
      <div className="hc-mention-results" role="listbox" aria-label={trigger.kind === 'resource' ? '可选资源' : '可选技能'}>
        {trigger.kind === 'resource' ? items.map(renderItem) : skillGroups.map(group => <div role="group" aria-label={group.label} key={group.value}><div className="hc-mention-group">{group.label}{group.value === engine && <small>当前对话</small>}</div>{items.filter(item => item.key.startsWith(group.value + ':')).map(renderItem)}{!loading && !group.skills.length && <p className="hc-mention-empty">没有匹配的技能</p>}</div>)}
        {loading && <p className="hc-mention-empty" role="status">正在读取…</p>}
        {error && <p className="hc-mention-error" role="alert">读取失败：{error}</p>}
        {!loading && !error && trigger.kind === 'resource' && !items.length && <p className="hc-mention-empty">没有匹配的资源</p>}
        {trigger.kind === 'resource' && page?.next !== null && page?.next !== undefined && <button type="button" className="hc-mention-more" disabled={loading} onMouseDown={event => event.preventDefault()} onClick={() => setOffset(page.next!)}>加载更多</button>}
      </div>
      {(localNotice || page?.notice && trigger.kind === 'resource') && <div className="hc-mention-notice" role="status">{localNotice || page?.notice}</div>}
      <div className="hc-mention-foot"><span>↑ ↓ 选择 · Enter 确认 · Esc 关闭</span>{trigger.kind === 'skill' && <button type="button" onMouseDown={event => event.preventDefault()} onClick={onOpenExtensions}>管理技能</button>}</div>
    </div>}
    <div className="hc-input-mirror" ref={mirror} aria-hidden="true">{segments.map(segment => <span key={segment.key} className={segment.kind ? 'hc-mention-token hc-mention-' + segment.kind : undefined}>{segment.text}</span>)}{'\u200b'}</div>
    <textarea ref={input} aria-label="输入消息" placeholder={placeholder} value={value} disabled={disabled}
      aria-expanded={!!trigger} aria-autocomplete="list" onChange={event => {
        const next = event.currentTarget.value, caret = event.currentTarget.selectionStart;
        onChange(next, adjustMarkers(value, next, markers));
        if (!composing.current) updateTrigger(next, caret);
      }} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={event => { composing.current = false; updateTrigger(event.currentTarget.value, event.currentTarget.selectionStart); }}
      onClick={event => updateTrigger(event.currentTarget.value, event.currentTarget.selectionStart)}
      onKeyUp={event => { if (!event.nativeEvent.isComposing && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) updateTrigger(event.currentTarget.value, event.currentTarget.selectionStart); }}
      onKeyDown={handleKey} onScroll={event => { if (mirror.current) { mirror.current.scrollTop = event.currentTarget.scrollTop; mirror.current.scrollLeft = event.currentTarget.scrollLeft; } }} />
  </div>;
}
