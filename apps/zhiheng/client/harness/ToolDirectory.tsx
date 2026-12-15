import { useEffect, useState } from 'react';
import { Boxes, RotateCw, Search, Wrench } from 'lucide-react';
import type { HarnessEngine, HarnessInput } from '../../shared/harness';
import type { HarnessToolCatalog, ToolCatalogEntry } from '../../shared/harness-tools';
import { api } from '../workspace';
import './tool-directory.css';

type Props = {
  engine: HarnessEngine;
  mode: HarnessInput['mode'];
  candidateExtension: boolean;
  duliTools: boolean;
  conversationId?: string;
  sessionId?: string;
  selectionPending: boolean; presetId?:string;
};

const groups: { id: ToolCatalogEntry['category']; label: string }[] = [
  {id: 'workflow', label: '工作流'},
  {id: 'asset', label: '资产与笔记'},
  {id: 'study', label: '学习'},
  {id: 'document', label: '文稿'},
  {id: 'session', label: '会话'},
];

export default function ToolDirectory({engine, mode, candidateExtension, duliTools, conversationId, sessionId, selectionPending,presetId}: Props) {
  const [catalog, setCatalog] = useState<HarnessToolCatalog | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (selectionPending || engine !== 'dsh') return;
    const parameters = new URLSearchParams({engine, mode, candidate: candidateExtension ? '1' : '0', native: duliTools ? '1' : '0'});
    if(presetId)parameters.set('presetId',presetId);
    if (conversationId) parameters.set('conversationId', conversationId);
    if (sessionId) parameters.set('sessionId', sessionId);
    let active = true;
    let pending = false;
    let controller: AbortController | undefined;
    let timer: number | undefined;

    async function load() {
      if (!active || document.hidden || pending) return;
      pending = true;
      controller = new AbortController();
      const request = controller;
      const timeout = window.setTimeout(() => request.abort(), 10000);
      try {
        const value = await api<HarnessToolCatalog>('/harness/tools?' + parameters.toString(), 'GET', undefined, request.signal);
        if (!active || request.signal.aborted) return;
        if (value.engine !== engine || value.mode !== mode || (sessionId && value.sessionId !== sessionId)) {
          throw Error('返回的工具目录与当前对话不一致，请重试。');
        }
        setCatalog(value);
        setError('');
      } catch (reason) {
        if (!active || document.hidden) return;
        setCatalog(null);
        setError(request.signal.aborted ? '读取超时，请重试。' : (reason as Error).message);
      } finally {
        window.clearTimeout(timeout);
        pending = false;
        if (active && !document.hidden) {
          setLoading(false);
          timer = window.setTimeout(() => void load(), 2000);
        }
      }
    }
    function onVisibilityChange() {
      if (document.hidden) {
        window.clearTimeout(timer);
        controller?.abort();
      } else {
        void load();
      }
    }
    setLoading(true);
    setError('');
    void load();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller?.abort();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [engine, mode, candidateExtension, duliTools, conversationId, sessionId, selectionPending, presetId, refreshVersion]);

  const filter = query.trim().toLowerCase();
  const tools = catalog?.tools.filter(tool => [tool.label, tool.name, tool.description].some(value => value.toLowerCase().includes(filter))) ?? [];
  const source = catalog?.source === 'runtime' && catalog.loaded ? '本轮已加载'
    : catalog?.source === 'history' ? '历史运行快照' : '本轮配置 · 待运行加载';
  if (!selectionPending && engine !== 'dsh') return <section className="hc-tools" aria-label="工具目录"><h2>工具目录</h2><p>此历史对话的执行器已移除，没有可用工具。</p></section>;
  return <div className="hc-tool-directory">
    <div className="hc-tool-directory-inner">
      <header className="hc-tool-directory-head">
        <div className="hc-tool-directory-title"><span className="hc-tool-directory-symbol"><Wrench size={17}/></span><div>
          <h2>工具目录</h2><p>{selectionPending ? '正在读取对话' : engine === 'dsh' ? 'DSH' : 'OpenHands'}{catalog && <> · {catalog.tools.length} 项</>}</p>
        </div></div>
        <div className="hc-tool-directory-actions">
          {catalog && <span className={'hc-tool-directory-status ' + (catalog.source === 'runtime' && catalog.loaded ? 'is-loaded' : '')}><i/>{source}</span>}
          <button type="button" aria-label="刷新工具目录" title="刷新工具目录" onClick={() => setRefreshVersion(value => value + 1)}><RotateCw size={14}/></button>
        </div>
      </header>
      <label className="hc-tool-search"><Search size={15}/><span className="sr-only">查找工具</span><input value={query} onChange={event => setQuery(event.target.value)} placeholder="查找工具名称或用途"/></label>
      {selectionPending ? <p className="hc-tool-message" role="status">正在读取当前对话…</p>
        : loading && !catalog && !error ? <p className="hc-tool-message" role="status">正在读取工具目录…</p>
        : error ? <div className="hc-tool-message hc-tool-error" role="alert">{error}<button type="button" onClick={() => setRefreshVersion(value => value + 1)}>重试</button></div>
        : catalog && !tools.length ? <div className="hc-tool-empty"><Boxes size={20}/><span>{filter ? '没有找到匹配的工具' : '当前没有可用工具'}</span></div>
        : groups.map(group => {
          const entries = tools.filter(tool => tool.category === group.id);
          if (!entries.length) return null;
          return <section className="hc-tool-group" key={group.id} aria-label={group.label}>
            <div className="hc-tool-group-heading"><h3>{group.label}</h3><span>{entries.length}</span></div>
            <div className="hc-tool-list">{entries.map(tool => <details className="hc-tool-card" key={tool.name}>
              <summary><div className="hc-tool-card-name"><strong>{tool.label}</strong><code title={tool.name}>{tool.name}</code></div>
                <div className="hc-tool-card-tags"><span className={tool.origin === 'native' ? 'is-native' : ''}>{tool.origin === 'native' ? '原生' : tool.origin === 'mcp' ? 'MCP' : '桥接'}</span><span>{tool.effect === 'create' ? '新建' : '读取'}</span></div>
              </summary>
              <div className="hc-tool-card-detail"><p>{tool.description}</p><h4>参数</h4><pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre></div>
            </details>)}</div>
          </section>;
        })}
    </div>
  </div>;
}
