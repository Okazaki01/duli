import { Search, X, ArrowUpRight, BookOpen, NotebookPen, PenLine, CalendarDays, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useWorkspace } from '../workspace';
import {toggleAssistant} from '../assistant/surface';
import { navigation, navigationTree, findNavigationTrail } from '../navigation';

type SearchItem = {
  id: string;
  title: string;
  detail: string;
  keywords?: string;
  kind: string;
  icon: LucideIcon;
  run: () => unknown;
};
const quickPages = new Set(['dashboard', 'study', 'practice', 'review', 'plan', 'library', 'mentor', 'models', 'harness', 'workflows']);

export default function GlobalSearch() {
  const w = useWorkspace();
  const [open, setOpen] = useState(false), [query, setQuery] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  function close() {
    setOpen(false);
    (returnFocus.current?.isConnected ? returnFocus.current : trigger.current)?.focus();
  }
  function show() {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
  }
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (!w.workspaceBusy) { if (open) close(); else show(); }
      }
      if (event.key === 'Escape' && open) close();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [w.workspaceBusy, open]);

  const candidates: SearchItem[] = [
    {id:'your-assistant',title:'你的助手',detail:'在当前页面打开产品管家',kind:'功能',keywords:'管家 助手 dot',icon:Search,run:()=>requestAnimationFrame(toggleAssistant)},
    ...navigation.map(item => ({ id: item.id, title: item.label,
      detail: (findNavigationTrail(navigationTree, item.id) ?? []).map(branch => branch.label).join(' → '),
      keywords: item.keywords, kind: '功能', icon: item.icon, run: () => w.go(item.id) })),
    ...(w.state.studyHub?.lessons ?? []).map(lesson => ({ id: lesson.id, title: lesson.title,
      detail: lesson.chapter, kind: '知识卡', icon: BookOpen, run: () => void w.openLesson(lesson.id) })),
    ...(w.state.learningCore?.questions ?? []).map(item => ({ id: item.id, title: item.title,
      detail: item.parts[0]?.prompt ?? item.sourceLabel, keywords: [item.material, ...item.parts.map(part => part.prompt)].join(' '),
      kind: '练习题', icon: PenLine, run: () => w.openCoreQuestion(item.id) })),
    ...w.state.notes.map(note => ({ id: note.id, title: note.title, detail: note.content, kind: '本机笔记',
      icon: NotebookPen, run: () => {
        if (!w.confirmNavigation()) return;
        const hasDraft = !!(w.noteDraft.title || w.noteDraft.content);
        const savedDraft = w.noteEdit && w.noteDraft.title === w.noteEdit.title &&
          w.noteDraft.content === w.noteEdit.content && w.noteDraft.subject === w.noteEdit.subject;
        if (hasDraft && !savedDraft && !window.confirm('打开这条笔记会替换正在编辑的草稿，继续吗？')) return;
        w.setNoteEdit(note);
        w.setNoteDraft({ title: note.title, content: note.content, subject: note.subject });
        w.setPage('library');
        w.setMobile(false);
        w.setSearch('');
      } })),
    ...w.state.tasks.map(task => ({ id: task.id, title: task.title, detail: task.dueDate,
      kind: '计划', icon: CalendarDays, run: () => w.go('plan') })),
  ];
  const q = query.trim().toLowerCase();
  const found = candidates.filter(item => {
    if (!q) return item.kind !== '功能' || quickPages.has(item.id);
    return [item.title, item.detail, item.keywords].join(' ').toLowerCase().includes(q);
  });
  function relevance(item: SearchItem) {
    const title = item.title.toLowerCase();
    if (title === q) return 0;
    if (title.includes(q)) return 1;
    return 2;
  }
  if (q) found.sort((left, right) => relevance(left) - relevance(right));
  const matches = found.slice(0, 20);
  return <>
    <button className="global-search-trigger" ref={trigger} disabled={w.workspaceBusy} onClick={show}
      aria-label="搜索功能、题目和笔记"><Search size={16} /><span>想做什么？搜索一下</span><kbd>Ctrl K</kbd></button>
    {open && createPortal(<div className="search-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
      <section className="search-dialog" role="dialog" aria-modal="true" aria-label="搜索功能与学习内容"
        onKeyDown={event => {
          if (event.key !== 'Tab') return;
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input,button:not(:disabled)'));
          const first = controls[0], last = controls.at(-1);
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }}>
        <div className="search-input-row"><Search size={21} />
          <input autoFocus aria-label="搜索关键词" placeholder="例如：聊天、模型设置、错题、笔记名称" value={query} onChange={event => setQuery(event.target.value)} />
          <button className="icon-button" onClick={close} aria-label="关闭搜索"><X size={18} /></button>
        </div>
        <div className="search-result-caption">{q ? '搜索结果' : '常用功能与学习内容'}<span>最多显示20项</span></div>
        <div className="search-results">{matches.map(item => <button key={item.kind + item.id} onClick={() => { item.run(); close(); }}>
          <item.icon size={18} /><span><strong>{item.title}</strong><small>{item.kind} · {item.detail.slice(0, 90)}</small></span><ArrowUpRight size={15} />
        </button>)}
          {!matches.length && <p className="search-empty">没有找到。试试“教材”“聊天”或笔记中的一句话。</p>}
        </div>
      </section>
    </div>, document.fullscreenElement ?? document.body)}
  </>;
}
