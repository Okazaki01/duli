import {ArrowUpRight} from 'lucide-react';
import {subjects} from '../../shared/contracts';
import {useWorkspace} from '../workspace';
export default function LearningPortrait({full=false}:{full?:boolean}){
 const w=useWorkspace(),hub=w.state.studyHub;
 return <section className={`hub-card portrait-card ${full?'full':''}`}><div className="hub-card-heading"><div><h2>六科学习画像</h2></div><button className="icon-button" aria-label="查看完整学习分析" onClick={()=>w.go('analytics')}><ArrowUpRight size={18}/></button></div>
 <p className="portrait-caption">已练内容的最新表现<span>非考试掌握度</span></p><div className="portrait-bars">{subjects.map(s=>{const evidence=hub?.subjects.find(x=>x.subject===s.id),value=evidence?.latestAccuracy;return <div key={s.id}><div className="portrait-label"><span>{s.name}</span><strong>{value==null?'待积累':`${value}%`}</strong></div><div className="portrait-track" role="progressbar" aria-label={s.name+'最新作答表现'} aria-valuenow={value??0} aria-valuemin={0} aria-valuemax={100}><i className={value!=null&&value<60?'weak':''} style={{width:`${value??0}%`}}/></div>{full&&<small>已练 {evidence?.uniqueQuestions??0} 道不同演示题 · {evidence?.completed??0}/{evidence?.lessons??0} 张基础卡完成 · 样本不足，不能推断全科掌握度</small>}</div>;})}</div>
 <p className="portrait-foot">没有证据时留白，让每一步进步有据可循。</p></section>;
}
