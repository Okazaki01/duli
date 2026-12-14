import {resolveRulePair,ruleCheckDate,type ComparisonInput,type RulePair,type ComparedAnswer} from '../../shared/rule-comparison';
import './rule-comparison.css';

const sides=['original','revised'] as const;
const names={original:'按原题当年规定',revised:'按指定新版规定'};
const manualFields=[['title','文件名称'],['locator','条号或版本及页码'],['from','适用起日'],['through','依据覆盖到'],['excerpt','该时点的依据摘记']] as const;
const emptySource={title:'',locator:'',excerpt:'',from:'',through:''};
export function RuleColumns({pair,answers}:{pair:RulePair;answers?:ComparedAnswer}){
  return <div className="rule-columns">{sides.map(side=>{const {source,date}=pair[side],quote=side==='original'?answers?.originalQuote:answers?.revisedQuote;
    return <article key={side}><h4>{names[side]}</h4><small>{date||'尚未指定日期'}</small>
    {source?<>{answers&&<p className="rule-answer">{answers[side]}</p>}
    <strong>{source.title}</strong><small>{source.locator} · {source.origin==='official'?'官方文件摘记':'自行提供的依据'}</small>
    <p>{source.excerpt}</p>{quote&&<blockquote>{quote}</blockquote>}
    {source.url&&<details><summary>官方来源地址</summary><span className="rule-url">{source.url}</span></details>}</>:
    <p>{date?'缺少可用于此日期的依据，暂无法给出这一版答案。':'选择日期后显示相应依据。'}</p>}</article>;})}</div>;
}

export function ComparisonEditor({value,change,disabled}:{value:ComparisonInput;change:(v:ComparisonInput)=>void;disabled:boolean}){
  return <fieldset className="rule-editor" disabled={disabled}><legend>同一道题，两种口径</legend>
    <div className="rule-fields">
    <label>依据主题<select value={value.topic} onChange={e=>change({...value,topic:e.target.value as ComparisonInput['topic'],originalSource:undefined,revisedSource:undefined})}>
      <option value="manual">自行提供两版依据</option>
      <option value="vat-goods">增值税一般计税 · 普通货物原 17% 档</option>
      <option value="vat-transport">增值税一般计税 · 交通运输原 11% 档</option>
    </select></label>
    <label>原题业务日期<input type="date" value={value.originalDate} onChange={e=>change({...value,originalDate:e.target.value})}/></label>
    <label>新版对照日期<input type="date" value={value.revisedDate} onChange={e=>change({...value,revisedDate:e.target.value})}/></label></div>
    {value.topic==='manual'?<div className="rule-manual">{sides.map(side=>{
      const key=side==='original'?'originalSource':'revisedSource',source=value[key];
      return <details key={side}><summary>{names[side]} · {source?'编辑依据':'填写依据'}</summary>
        {manualFields.map(([field,label])=><label key={field}>{label}{field==='excerpt'?<textarea maxLength={1200} rows={3} value={source?.excerpt??''} onChange={e=>change({...value,[key]:{...emptySource,...source,excerpt:e.target.value}})}/>:
        <input type={['from','through'].includes(field)?'date':'text'} maxLength={200} value={source?.[field]??''} onChange={e=>change({...value,[key]:{...emptySource,...source,[field]:e.target.value}})}/>}</label>)}
        {source&&<button type="button" className="text-button" onClick={()=>change({...value,[key]:undefined})}>移除这一侧依据</button>}
      </details>;
    })}</div>:<p>适用于题设明确为对应一般计税档次的情形。内置文件覆盖 2018-05-01 至 {ruleCheckDate}。</p>}
    <RuleColumns pair={resolveRulePair(value)}/></fieldset>;
}

