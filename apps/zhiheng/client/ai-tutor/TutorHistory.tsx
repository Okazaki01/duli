import {useEffect,useState} from 'react';
import type {AiTutorResult} from '../../shared/ai-contracts';
import {api} from '../workspace';
import type {AiState} from './types';
import AiResult from './AiResult';
import './ai.css';

export default function TutorHistory(){
  const [state,setState]=useState<AiState|null>(null),[result,setResult]=useState<AiTutorResult|null>(null),[error,setError]=useState('');
  useEffect(()=>{api<AiState>('/ai/state').then(setState).catch(e=>setError(e.message));},[]);
  return <section className="at-workspace"><h1>旧导师历史记录</h1><p>这里保留过去的讲解和所选依据。</p>{error&&<p role="alert">{error}</p>}
    {result&&<AiResult key={result.id} result={result}/>}
    <div className="panel at-history"><h2>导师记录</h2>{!state?<p>正在读取…</p>:!state.results.length?<p>暂无导师记录。</p>:<div className="at-history-list">{[...state.results].sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).map(r=><button key={r.id} onClick={()=>void api<AiTutorResult>(`/ai/results/${r.id}`).then(setResult).catch(e=>setError(e.message))}><strong>{({succeeded:'已完成',blocked:'回答未通过检查',cancelled:'已停止',unknown:'结果待确认',failed:'未完成',offline:'本机建议'} as Record<string,string>)[r.status]??'查看记录'}</strong><span>{new Date(r.createdAt).toLocaleString('zh-CN')}</span></button>)}</div>}</div>
  </section>;
}
