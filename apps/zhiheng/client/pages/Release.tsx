import { useEffect, useState } from 'react';
import { ArrowUpRight, Download, RefreshCw } from 'lucide-react';
import type { ReleaseInformation } from '../../shared/release';
import type { ProgramUpdateSnapshot } from '../../shared/program-update';
import { api, useWorkspace } from '../workspace';
import { Heading } from '../components/ui';
import './release.css';

export default function Release() {
  const workspace = useWorkspace();
  const [release, setRelease] = useState<ReleaseInformation | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, refresh] = useState(0);
  const [updates,setUpdates]=useState<ProgramUpdateSnapshot|null>(null);
  const [updating,setUpdating]=useState(false);
  const [updateError,setUpdateError]=useState('');
  const candidate=updates?.candidate;

  useEffect(()=>{
    const controller=new AbortController();
    api<ProgramUpdateSnapshot>('/release/update/status','GET',undefined,controller.signal)
      .then(value=>{if(!controller.signal.aborted)setUpdates(value);})
      .catch(reason=>{if(!controller.signal.aborted)setUpdateError(String(reason.message));});
    return()=>controller.abort();
  },[revision]);

  async function updateAction(operation:()=>Promise<ProgramUpdateSnapshot>){
    if(!workspace.beginMutation())return;
    setUpdating(true);setUpdateError('');
    try{setUpdates(await operation());}
    catch(reason){setUpdateError((reason as Error).message);refresh(value=>value+1);}
    finally{setUpdating(false);workspace.endMutation();}
  }
  async function selectManifest(file:File|undefined){
    if(!file)return;
    await updateAction(async()=>{
      if(file.size>32768)throw Error('更新清单超过支持大小，请选择发行目录中的原始 JSON 清单。');
      let manifest:unknown;
      try{manifest=JSON.parse(await file.text());}catch{throw Error('无法读取更新清单，请选择发行目录中的更新 JSON 文件。');}
      return api('/release/update/prepare','POST',{manifest,operationId:crypto.randomUUID()});
    });
  }

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    api<ReleaseInformation>('/release', 'GET', undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) setRelease(value); })
      .catch(reason => { if (!controller.signal.aborted) setError(String(reason.message)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [revision]);

  return <div className="release-page">
    <Heading title="版本与支持" description="查看当前版本，准备更新，遇到问题时找到下一步。"
      action={<button className="secondary" disabled={loading} onClick={() => refresh(value => value + 1)}><RefreshCw size={14} />刷新</button>} />
    {error && <div className="error-banner" role="alert">{error}<button className="secondary" onClick={() => refresh(value => value + 1)}>重试</button></div>}
    {loading && <p role="status">正在读取当前版本…</p>}
    {!loading && !error && release && <>
      <section className="panel release-current">
        <div><span className="release-channel">{release.channelName}</span><h2>独砺 <span>v{release.version}</span></h2>
          <p>{release.mode === 'desktop' ? 'Windows 桌面版' : '本机浏览器版'} · 学习资料保存在当前电脑</p></div>
        <div className="release-actions">
          <button className="secondary" onClick={workspace.exportData}><Download size={14} />导出学习备份</button>
          <button className="secondary" onClick={() => workspace.go('models')}>模型设置<ArrowUpRight size={14} /></button>
        </div>
      </section>
      <section className="panel release-updates" aria-label="程序更新">
        <div className="release-update-heading"><div><h3>程序更新</h3><p>先选择发行目录中的签名更新清单，再按提示选择安装包。准备完成后可退出并安装新版。</p></div>
          {updates?.available&&!candidate&&<label title="Alt+U" className={`release-file-button${updating?' disabled':''}`}>选择更新清单<input aria-label="选择签名更新清单" accessKey="u" type="file" accept=".json,application/json" disabled={updating} onChange={event=>{const file=event.currentTarget.files?.[0];event.currentTarget.value='';void selectManifest(file);}} /></label>}
        </div>
        {updateError&&<p role="alert" className="release-update-error">{updateError}</p>}
        {updating&&<p role="status">正在核对发行签名与安装包，请稍候…</p>}
        {updates&&!updates.available&&<p>{updates.message}</p>}
        {candidate&&<div className="release-candidate"><div className="release-update-heading"><strong>独砺 v{candidate.release.version}</strong>
          <span>{({copying:'准备中',verified:'已核对，可安装',handoff:'正在退出并交接安装', 'awaiting-verification':'安装完成，等待打开新版核对',completed:'新版已打开并完成核对',failed:'准备或安装未完成',unknown:'安装结果待核对'} as const)[candidate.state]}</span></div>
          <p className="release-update-notes">{candidate.release.notes}</p>
          {candidate.state==='verified'&&<p>发行签名与安装包内容已匹配。保存正在编辑的内容后，再安装新版。</p>}
          {candidate.state==='unknown'&&<p>请先核对当前程序版本和原安装结果。需要重新准备时，清除本次准备记录后再选择清单。</p>}
          <div className="release-actions">
            {candidate.state==='verified'&&<button className="secondary" disabled={updating} onClick={()=>void updateAction(()=>api('/release/update/install','POST',{candidateId:candidate.id,operationId:crypto.randomUUID(),acknowledge:true}))}>退出并安装</button>}
            {candidate.state!=='handoff'&&candidate.state!=='copying'&&<button className="secondary" disabled={updating} onClick={()=>void updateAction(()=>api('/release/update/dismiss','POST',{}))}>清除准备文件</button>}
            <button className="secondary" disabled={updating} onClick={()=>refresh(value=>value+1)}>核对状态</button>
          </div>
        </div>}
        <details><summary>查看发行身份</summary><p className="release-key-id">{updates?.keyId??'Windows 桌面版提供发行签名核对'}</p><p>程序使用随当前版本内置的发行公钥核对更新。Windows 发布者证书与此处的程序发行签名分别展示。</p></details>
      </section>
      <section className="release-grid" aria-label="当前功能与使用范围">
        {release.features.map(feature => <article className="panel" key={feature.name}><h3>{feature.name}</h3><p>{feature.detail}</p></article>)}
      </section>
      <section className="panel release-backup"><h3>学习备份保存什么</h3><p>{release.data.backupIncludes}。</p>
        <p>模型密钥、私人 AI 对话、插件配置和原文件需单独保管。换电脑前请一并检查。</p></section>
      <details className="panel release-boundary"><summary>资料保存与外发说明</summary>
        <ul><li>本机学习记录保存在当前 Windows 用户的资料目录，可通过原笔记、计划与学习入口管理和导出。</li>
          <li>AI 请求发送到你选择的模型供应商。教材、文件和笔记进入上下文时，按原预览与授权范围处理。</li>
          <li>账号交换使用已配置的账号服务器，按你选择的同步内容执行。本机与账号资料分别管理。</li>
          <li>反馈由你选择说明和诊断范围，提交前可核对。云端正文的撤回与到期以对应反馈页面状态为准。</li>
          <li>本机更新核验读取你选择的清单和安装包，准备文件保存在本机，使用页面按钮可清除。发行清单中包含版本、摘要与更新说明。</li>
          <li>你导出的备份和文件由你保管，保留时间与删除方式由保存位置决定。正式公共服务的运营信息与完整隐私告知随其开放范围公布。</li></ul>
      </details>
      <div className="release-grid release-guides">
        <section className="panel"><h3>更新到新版</h3><ol>{release.updateSteps.map(step => <li key={step}>{step}</li>)}</ol><p>发行目录中的“校验安装包”可核对文件大小与摘要。请从你确认的来源取得完整发行目录。</p></section>
        <section className="panel"><h3>需要回退时</h3><ol>{release.rollbackSteps.map(step => <li key={step}>{step}</li>)}</ol><p>卸载后，学习资料保留在当前 Windows 用户的数据目录。</p></section>
      </div>
      <section className="panel release-support"><div><h3>遇到问题</h3><p>先排查连接与运行状态，仍有问题时提交你选择的说明。</p></div>
        <div className="release-actions"><button className="secondary" onClick={() => workspace.go('diagnostics')}>问题排查<ArrowUpRight size={14} /></button>
          <button className="secondary" onClick={() => workspace.go('developer-bridge')}>反馈与修复<ArrowUpRight size={14} /></button></div></section>
      <details className="panel release-boundary"><summary>内测范围与后续发行条件</summary><p>此版本使用未签名的 Windows 内测包，完整安装目录中提供文件校验清单。正式发行继续完成下列事项。</p><ul>{release.pending.map(item => <li key={item}>{item}</li>)}</ul><p>本机演示题与学习软件功能的验证记录分别保存在版本交付说明中。</p></details>
    </>}
  </div>;
}
