import { useEffect, useState } from 'react';
import type { Provider } from '../../shared/contracts';
import { api, useWorkspace } from '../workspace';
import type { AiState, BudgetEntry } from './types';
import { usd } from './types';
import './ai.css';

function UsageCard({ entry, provider }: { entry: BudgetEntry; provider: Provider }) {
  return <article className="at-budget-card">
    <div className="at-title">
      <div><h3>{provider.name}</h3><span>{provider.model} · {entry.utcDay}</span></div>
      <span className="at-chip">{entry.unknownRequests ? `${entry.unknownRequests} 次结果待确认` : '记录已更新'}</span>
    </div>
    <p>请求 {entry.requests} 次 · 预计费用 {usd(entry.estimatedCostMicros)}</p>
    {entry.requests > 0 && entry.pricingComplete === false && <p className="at-note">部分请求的费用尚无法估算，请以服务商账单为准。</p>}
    <details className="at-advanced">
      <summary>查看用量和估算依据</summary>
      <p>{entry.inputTokens === null
        ? `已知输入 ${entry.knownInputTokens} token，另有 ${entry.unknownInputRequests} 次输入待确认`
        : `输入 ${entry.inputTokens} token`} · {entry.outputComplete
        ? `输出 ${entry.outputTokens} token`
        : `已知输出 ${entry.knownOutputTokens} token，另有 ${entry.unknownOutputRequests} 次输出待确认`}</p>
      <p>{entry.notice === '这里只记录实际用量与费用，不执行每日请求、token或费用预算拦截。未核对输出或费用保持未知，不按零处理；同一UNKNOWN请求不会自动重发。'
        ? '尚未确认的用量和费用会显示为待确认。结果未确认时系统不会自动重复发送。'
        : entry.notice}</p>
      {entry.pricing ? <p>登记价格为输入 ${entry.pricing.inputPerMillionUsd}／百万 token，输出 ${entry.pricing.outputPerMillionUsd}／百万 token。{entry.pricing.status === 'public-ceiling' ? '按公开价格上限计算' : '按用户填写的价格计算'}，来源 {entry.pricing.source}，核对时间 {new Date(entry.pricing.checkedAt).toLocaleString('zh-CN')}。请以服务商账单为准。</p>
        : <p>还没有登记单价，无法估算费用。</p>}
    </details>
  </article>;
}

export default function AiBudgetPanel() {
  const w = useWorkspace();
  const [data, setData] = useState<AiState | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  async function refresh() {
    setLoading(true);
    try { setData(await api<AiState>('/ai/state')); setError(''); }
    catch (problem) { setError((problem as Error).message); }
    finally { setLoading(false); }
  }
  useEffect(() => { void refresh(); }, [w.state.providers.map(p => `${p.id}:${p.enabled}:${p.pricing?.checkedAt ?? ''}`).join('|')]);
  return <section className="panel at-budget">
    <div className="at-title"><div><h2>模型用量与费用</h2></div><button className="secondary" disabled={loading} onClick={() => void refresh()}>刷新用量</button></div>
    <p>按世界标准时间分日统计。费用为估算值，请以服务商账单为准。</p>
    {error && <p role="alert" className="at-error">{error}</p>}
    {!data && !error && <p role="status">正在读取用量…</p>}
    {data && data.budgets.map(entry => {
      const provider = w.state.providers.find(value => value.id === entry.providerId);
      return provider && <UsageCard key={entry.providerId} entry={entry} provider={provider} />;
    })}
    {data && !data.budgets.length && <p>还没有可用模型。请到“AI 模型设置”添加并启用模型。</p>}
  </section>;
}
