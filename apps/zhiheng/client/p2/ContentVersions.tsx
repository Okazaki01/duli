import { useEffect, useRef, useState } from 'react';
import type { ContentComparison, ContentDifference, ContentSelection, LessonDifference } from '../../shared/content-versions';
import { unitNames, type ContentPack, type InstalledPack } from '../../shared/p2-contracts';
import { api } from '../workspace';

type Props = {
  selected: InstalledPack;
  versions: InstalledPack[];
  preferred?: ContentSelection;
  busy: boolean;
  preferredDisabled?: boolean;
  onSelectVersion: (pack: InstalledPack) => void;
  onSetPreferred: () => void;
};

const statusNames: Record<LessonDifference['status'], string> = {
  added: '新增', removed: '移除', changed: '有修改', unchanged: '无变化',
};

function versionLabel(pack: InstalledPack) {
  return `${pack.pack.year} 年 · ${pack.pack.version}`;
}

function DifferenceValues({ change }: { change: ContentDifference }) {
  return <div className="p2-difference">
    <strong>{change.label}</strong>
    <div className="p2-difference-columns">
      <div><span>对照版本</span><p className="p2-prewrap">{change.before || '未填写'}</p></div>
      <div><span>当前版本</span><p className="p2-prewrap">{change.after || '未填写'}</p></div>
    </div>
  </div>;
}

function LessonContent({ lesson }: { lesson?: ContentPack['lessons'][number] }) {
  if (!lesson) return <p>这个版本没有此材料。</p>;
  return <div className="p2-version-lesson">
    <p><strong>{lesson.title}</strong> · {unitNames[lesson.unit]} · {lesson.minutes} 分钟</p>
    <p>章节：{lesson.chapter}<br/>知识点：{lesson.knowledgePoint}</p>
    {lesson.relatedIds.length > 0 && <p>关联材料：{lesson.relatedIds.join('、')}</p>}
    <h5>正文</h5><p className="p2-prewrap">{lesson.body}</p>
    <h5>材料与练习</h5><p className="p2-prewrap">{lesson.example}</p>
    <h5>参考复盘</h5><p className="p2-prewrap">{lesson.referenceAnswer}</p>
  </div>;
}

function ComparisonResult({ result, from, to }: { result: ContentComparison; from: InstalledPack; to: InstalledPack }) {
  const changed = result.lessons.filter(lesson => lesson.status !== 'unchanged');
  const unchanged = result.lessons.filter(lesson => lesson.status === 'unchanged');
  return <div className="p2-comparison-result" aria-live="polite">
    <p>对照版本 {versionLabel(from)} → 当前版本 {versionLabel(to)}</p>
    <div className="p2-comparison-counts" aria-label="版本变化数量">
      <span>新增 {result.counts.added}</span><span>移除 {result.counts.removed}</span>
      <span>修改 {result.counts.changed}</span><span>无变化 {result.counts.unchanged}</span>
    </div>
    {result.lessonOrderChanged && <p className="p2-note">材料顺序有变化。</p>}
    {result.metadata.length > 0 && <details className="p2-version-details" open>
      <summary>资料信息变化（{result.metadata.length}）</summary>
      {result.metadata.map(change => <DifferenceValues key={change.field} change={change}/>)}
    </details>}
    {changed.length > 0 ? <div className="p2-version-changes">
      <h4>材料变化</h4>
      {changed.map(lesson => <details className="p2-version-details" key={lesson.id}>
        <summary><span className="p2-change-status">{statusNames[lesson.status]}</span> {unitNames[lesson.unit]} · {lesson.title}</summary>
        {lesson.fields.length > 0 && <p className="p2-note">变化项目：{lesson.fields.map(field => field.label).join('、')}</p>}
        <div className="p2-difference-columns">
          <div><span>对照版本 · {versionLabel(from)}</span><LessonContent lesson={lesson.before}/></div>
          <div><span>当前版本 · {versionLabel(to)}</span><LessonContent lesson={lesson.after}/></div>
        </div>
      </details>)}
    </div> : <p>材料内容没有变化。</p>}
    {unchanged.length > 0 && <details className="p2-version-details">
      <summary>查看无变化材料（{unchanged.length}）</summary>
      <ul>{unchanged.map(lesson => <li key={lesson.id}>{unitNames[lesson.unit]} · {lesson.title}</li>)}</ul>
    </details>}
    {result.metadata.length === 0 && changed.length === 0 && !result.lessonOrderChanged && <p>这两个版本的资料内容一致。</p>}
  </div>;
}

export default function ContentVersions({ selected, versions, preferred, busy, preferredDisabled, onSelectVersion, onSetPreferred }: Props) {
  const readingVersions = versions.filter(version => version.pack.year === selected.pack.year);
  const alternatives = versions.filter(version => version.key !== selected.key);
  const [compareKey, setCompareKey] = useState(() => alternatives[0]?.key ?? '');
  const [result, setResult] = useState<ContentComparison | null>(null);
  const [compareBusy, setCompareBusy] = useState(false);
  const [error, setError] = useState('');
  const requestId = useRef(0);
  const from = alternatives.find(version => version.key === compareKey);

  useEffect(() => () => { requestId.current++; }, []);
  useEffect(() => {
    if (!alternatives.some(version => version.key === compareKey)) {
      requestId.current++;
      setCompareKey(alternatives[0]?.key ?? '');
      setResult(null);
      setError('');
      setCompareBusy(false);
    }
  }, [alternatives.map(version => version.key).join('|'), compareKey]);

  async function compare() {
    if (!from || compareBusy || busy) return;
    const request = ++requestId.current;
    setCompareBusy(true);
    setResult(null);
    setError('');
    try {
      const next = await api<ContentComparison>('/learning/content/compare', 'POST', { fromKey: from.key, toKey: selected.key });
      if (request === requestId.current) setResult(next);
    } catch (failure) {
      if (request === requestId.current) setError(failure instanceof Error ? failure.message : '暂时无法比较，请重试。');
    } finally {
      if (request === requestId.current) setCompareBusy(false);
    }
  }

  return <section className="p2-versions" aria-label="资料版本">
    <div className="p2-versions-header"><h3>资料版本</h3>
      <span>{preferred ? `常用版本 ${preferred.packKey.split('@').at(-1)}` : '尚未设置常用版本'}</span>
    </div>
    <div className="p2-version-controls">
      <label>正在查看<select aria-label="正在查看的资料版本" value={selected.key} disabled={busy}
        onChange={event => { const next = readingVersions.find(version => version.key === event.target.value); if (next) onSelectVersion(next); }}>
        {readingVersions.map(version => <option key={version.key} value={version.key}>{versionLabel(version)}</option>)}
      </select></label>
      <button type="button" className="secondary" disabled={busy || preferredDisabled || preferred?.packKey === selected.key} onClick={onSetPreferred}>
        {preferred?.packKey === selected.key ? '当前为常用版本' : '设为常用版本'}
      </button>
    </div>
    {preferred && preferred.packKey !== selected.key && <p className="p2-note">正在查看其他版本。各版本的草稿和自评分别保存。</p>}
    {alternatives.length === 0 ? <p className="p2-note">目前只有一个版本。导入同一资料的其他版本后可以对照。</p> :
      <details className="p2-version-compare">
        <summary>对照其他版本</summary>
        <div className="p2-version-controls">
          <label>选择对照版本<select aria-label="选择对照版本" value={compareKey} disabled={compareBusy || busy}
            onChange={event => { requestId.current++; setCompareKey(event.target.value); setResult(null); setError(''); }}>
            {alternatives.map(version => <option key={version.key} value={version.key}>{versionLabel(version)}</option>)}
          </select></label>
          <button type="button" className="secondary" disabled={!from || compareBusy || busy} onClick={() => void compare()}>{compareBusy ? '正在对照…' : '查看版本差异'}</button>
        </div>
        {error && <p className="p2-error" role="alert">{error}</p>}
        {result && from && <ComparisonResult result={result} from={from} to={selected}/>}
      </details>}
  </section>;
}
