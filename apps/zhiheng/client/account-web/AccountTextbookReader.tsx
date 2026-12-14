import { useState } from 'react';
import { api, useWorkspace } from '../workspace';

export default function AccountTextbookReader() {
  const w = useWorkspace(), core = w.state.learningCore!;
  const [bookId, setBookId] = useState(core.catalog.books.find(book => book.id === w.textbookReference?.bookId)?.id ?? core.catalog.books[0]?.id ?? '');
  const book = core.catalog.books.find(item => item.id === bookId);
  const [chapterId, setChapterId] = useState(w.textbookReference?.chapterId ?? book?.chapters[0]?.id ?? '');
  const chapter = book?.chapters.find(item => item.id === chapterId);
  const record = core.reading.find(item => item.bookId === bookId && item.chapterId === chapterId && item.sha256 === book?.sha256);
  const [allow, setAllow] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function save(completed: boolean) {
    if (!book || !chapter || busy || !w.beginMutation()) return;
    setBusy(true); setError('');
    try {
      await api('/learning/core/reading', 'PUT', { bookId, chapterId, completed, note: '', expectedRevision: record?.revision ?? 0, allowReferenceYear: allow });
      await w.refresh(); w.setToast('阅读进度已保存到账号。');
    } catch (problem) { setError((problem as Error).message); }
    finally { setBusy(false); w.endMutation(); }
  }
  if (!book) return <section className="panel lc-panel"><h2>教材目录暂不可用</h2></section>;
  return <div className="lc-reading"><section className="panel lc-source-banner"><div><h2>教材目录与阅读进度</h2><p>这里保存账号中的章节进度。教材原文件与章节笔记留在桌面，不从本机读取或上传。</p></div></section>
    {core.year !== w.state.profile.targetYear && <label className="lc-notice lc-check"><input type="checkbox" checked={allow} onChange={event => setAllow(event.target.checked)} />我了解目录为 {core.year} 年版本，仅作为目标年度的基础参考。</label>}
    {error && <p role="alert" className="lc-error">{error}</p>}
    <div className="lc-book-layout"><aside className="panel lc-chapters"><label>教材科目<select value={bookId} disabled={busy} onChange={event => { const next = core.catalog.books.find(item => item.id === event.target.value); if (next) { setBookId(next.id); setChapterId(next.chapters[0]?.id ?? ''); } }}>{core.catalog.books.map(item => <option value={item.id} key={item.id}>{item.title} · {item.chapters.length} 章</option>)}</select></label>
      <div className="lc-chapter-list">{book.chapters.map(item => <button key={item.id} disabled={busy} className={chapterId === item.id ? 'selected' : ''} onClick={() => setChapterId(item.id)}><span>第 {item.number} 章</span><strong>{item.title}</strong><small>{core.reading.some(reading => reading.bookId === book.id && reading.chapterId === item.id && reading.sha256 === book.sha256 && reading.completed) ? '已阅读' : '尚未标记完成'}</small></button>)}</div></aside>
      <section className="panel lc-book-content">{chapter && <><h2>{chapter.title}</h2><h3>本章目标</h3><ul>{chapter.goals.map(goal => <li key={goal}>{goal}</li>)}</ul><p>关键概念 {chapter.keyTerms.join(' · ')}</p><p>学习目标为独砺整理，完成记录不代表掌握度。</p>
        <button className="primary" disabled={busy || core.year !== w.state.profile.targetYear && !allow} onClick={() => void save(!record?.completed)}>{record?.completed ? '标记为尚未完成' : '标记本章已阅读'}</button></>}</section></div></div>;
}
