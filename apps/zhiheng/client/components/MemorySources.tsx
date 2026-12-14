import {ArrowUpRight, BrainCircuit} from 'lucide-react';
import type {MemoryHit} from '../../shared/neurons';
import {useWorkspace} from '../workspace';
import './memory-sources.css';

/** The displayed references are the specific memories used by this turn. */
export default function MemorySources({items,disabled=false}:{items:MemoryHit[];disabled?:boolean}) {
  const w=useWorkspace();
  if(!items.length)return null;
  function open(item:MemoryHit) {
    if(item.kind==='harness'&&item.ownerId)
      w.openHarnessEntry({conversationId:item.ownerId,executionId:item.turnId});
    else if(item.kind==='classroom'&&item.ownerId) {
      if(w.go('mentor'))w.setClassroomReturn({id:item.ownerId,prompt:'',turnId:item.turnId});
    } else if(item.kind==='import') {
      if(w.go('neurons'))w.setNeuronFocus(item.id);
    }
  }
  return <details className="memory-sources">
    <summary><BrainCircuit size={14}/> 本轮相关记忆 · {items.length} 条</summary>
    <div className="memory-sources-list">{items.map((item,index)=>{
      const available=item.kind==='import'||!!item.ownerId;
      return <div className="memory-sources-item" key={`${item.kind}:${item.id}:${item.turnId??''}:${index}`}>
        <div><strong>{item.title}</strong><small>{item.kind==='harness'?'独砺会话':item.kind==='classroom'?'导师课堂':'导入记忆'}{item.chapter?' · '+item.chapter:''}</small>
          {item.excerpt&&<p>{item.excerpt}</p>}</div>
        <button type="button" className="memory-source-open" disabled={disabled||!available} onClick={()=>open(item)} aria-label={'打开来源：'+item.title}>查看来源 <ArrowUpRight size={12}/></button>
      </div>;
    })}</div>
  </details>;
}
