import { useState } from 'react';
import { useWorkspace } from '../workspace';
import TextbookReader from '../learning-core/TextbookReader';
import PracticeCore from '../learning-core/PracticeCore';
import ReviewCore from '../learning-core/ReviewCore';
import PlanCore from '../learning-core/PlanCore';
import StatisticsCore from '../learning-core/StatisticsCore';
import ManualPlan from '../pages/Plan';
import '../learning-core/core.css';
import AccountExamsPanel from '../learning-core/AccountExamsPanel';

export default function AccountLearning({ view }: { view: 'textbooks' | 'practice' | 'review' | 'plan' | 'statistics' }) {
  const w = useWorkspace(), [manual, setManual] = useState(false), [exams, setExams] = useState(false);
  if (!w.state.learningCore) return <section className="panel lc-panel"><h2>学习核心暂不可用</h2><button className="secondary" onClick={() => void w.refresh()}>重新加载</button></section>;
  return <div className="learning-core aw-learning">
    <div className="lc-hero"><div><h1>从基础开始，逐步建立理解。</h1><p>阅读目录、练习与复习形成你的账号学习记录。</p></div></div>
    {view === 'practice' && <div className="button-row aw-exam-notice"><button className={!exams ? 'primary' : 'secondary'} onClick={() => { if (w.confirmNavigation()) setExams(false); }}>基础练习</button><button className={exams ? 'primary' : 'secondary'} onClick={() => { if (w.confirmNavigation()) setExams(true); }}>账号模考</button></div>}
    {view === 'plan' && <div className="button-row aw-plan-switch"><button className={!manual ? 'primary' : 'secondary'} onClick={() => setManual(false)}>阶段计划</button><button className={manual ? 'primary' : 'secondary'} onClick={() => setManual(true)}>手动添加任务</button></div>}
    {view === 'textbooks' && <TextbookReader />}{view === 'practice' && (exams ? <AccountExamsPanel /> : <PracticeCore />)}{view === 'review' && <ReviewCore />}
    {view === 'plan' && (manual ? <ManualPlan /> : <PlanCore />)}{view === 'statistics' && <StatisticsCore />}
  </div>;
}
