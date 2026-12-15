import {useEffect,useState} from 'react';
import {Check,Copy,Folder,SlidersHorizontal} from 'lucide-react';
import {api,useWorkspace} from '../workspace';
import {builtInPresets,presetTools,type PresetLibrary,type PresetSnapshot} from '../../shared/agent-presets';
import {allNativeTools} from '../../shared/harness-tools';
import './agent-presets.css';

const toolLabels:Record<string,string>={session_info:'会话信息',draft_create:'生成候选文稿',...Object.fromEntries(allNativeTools.map(t=>[t.name,t.label]))};
const toolGroups: {id: string; label: string; names: string[]}[] = [
  {id: 'workflow', label: '工作流原生工具', names: allNativeTools.filter(t => t.category === 'workflow').map(t => t.name)},
  {id: 'asset', label: '资产与笔记处理', names: allNativeTools.filter(t => t.category === 'asset').map(t => t.name)},
  {id: 'study', label: '学习、教材与记忆', names: allNativeTools.filter(t => t.category === 'study').map(t => t.name)},
  {id: 'other', label: '会话与候选文稿', names: ['session_info', 'draft_create'].filter(n => presetTools.includes(n))},
];

export default function AgentPresets(){
  const w=useWorkspace();
  const [library,setLibrary]=useState<PresetLibrary>(),[selected,setSelected]=useState(''),[draft,setDraft]=useState<PresetSnapshot>(),[copy,setCopy]=useState(false);
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  async function load(id?:string){
    const data=await api<PresetLibrary>('/harness/presets');
    const item=data.presets.find(p=>p.id===(id||data.defaultId))??data.presets[0];
    setLibrary(data);setSelected(item?.id??'');setDraft(item);setCopy(false);
  }
  useEffect(()=>{void load().catch(e=>setError(e.message));},[]);
  const builtIn=builtInPresets.some(p=>p.id===selected),editable=copy||!builtIn;
  async function act(action:'save'|'default'){
    if(!draft||busy)return;setBusy(true);setError('');
    try{
      if(action==='default'){await api('/harness/presets/default','PUT',{id:selected});await load(selected);}
      else{const {name,description,instructions,tools}=draft;
        const saved=await api<PresetSnapshot>(copy?'/harness/presets':'/harness/presets/'+selected,copy?'POST':'PUT',{name,description,instructions,tools,...(!copy?{expectedDigest:draft.digest}:{})});
        await load(saved.id);w.setToast('预设已保存。');
      }
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  return <section className="ap-page"><header><SlidersHorizontal size={18}/><h2>Agent 预设</h2><button onClick={()=>void load(selected).catch(e=>setError(e.message))} disabled={busy}>从磁盘刷新</button></header>
    {error&&<p role="alert">{error}</p>}{!!library?.invalidFiles.length&&<p role="alert">请检查预设目录中的文件：{library.invalidFiles.join('、')}</p>}
    <div className="ap-layout"><nav aria-label="预设列表">{library?.presets.map(p=><button key={p.id} aria-pressed={selected===p.id} disabled={busy} onClick={()=>{setSelected(p.id);setDraft(p);setCopy(false);setError('');}}>
      <strong>{p.name}</strong>{p.id===library.defaultId&&<span>默认</span>}<small>{p.description}</small></button>)}</nav>
    {draft&&<section className="ap-editor"><div className="ap-caption"><span>{copy?'新副本':builtIn?'内置预设':'自定义预设'}</span><span>修订 {draft.revision} · 已启用 {draft.tools.length} 项工具</span></div>
      <fieldset disabled={busy||!editable}><label>名称<input value={draft.name} maxLength={60} onChange={e=>setDraft({...draft,name:e.target.value})}/></label>
      <label>用途<input value={draft.description} maxLength={220} onChange={e=>setDraft({...draft,description:e.target.value})}/></label>
      <label>工作方式<textarea rows={4} value={draft.instructions} maxLength={8000} onChange={e=>setDraft({...draft,instructions:e.target.value})}/></label>
      <div className="ap-tools-grouped" aria-label="启用的工具">
        {toolGroups.map(group => (
          <div className="ap-tool-group" key={group.id}>
            <h4>{group.label}</h4>
            <div className="ap-tools">
              {group.names.map(name=><label key={name}><input type="checkbox" disabled={name==='session_info'} checked={draft.tools.includes(name)} onChange={e=>setDraft({...draft,tools:e.target.checked?[...draft.tools,name]:draft.tools.filter(t=>t!==name)})}/>{toolLabels[name]}</label>)}
            </div>
          </div>
        ))}
      </div></fieldset>
      <div className="ap-actions">{editable&&<button disabled={busy||!draft.name.trim()||!draft.instructions.trim()} onClick={()=>void act('save')}><Check size={14}/>保存{copy?'副本':''}</button>}
      {!copy&&<><button disabled={busy} onClick={()=>{setCopy(true);setDraft({...draft,name:(draft.name+' 副本').slice(0,60)});}}><Copy size={13}/>复制预设</button>
      <button disabled={busy||library?.defaultId===selected} onClick={()=>void act('default')}>设为新会话默认</button>
      <button disabled={busy} onClick={()=>w.openHarnessEntry({presetId:selected,prompt:''})}>用它新建会话</button></>}</div></section>}</div>
    {library?.directory&&<footer><Folder size={14}/><span>预设目录</span><code>{library.directory}</code></footer>}</section>;
}
