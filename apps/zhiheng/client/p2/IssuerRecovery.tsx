import {useEffect,useState} from 'react';
import type {IssuerView,IssuerFile} from '../../shared/content-issuer';
import {issuerRecoveryFileLimit,type IssuerRecoveryExportPreview,type IssuerRecoveryRestorePreview,type IssuerRecoveryResult} from '../../shared/issuer-recovery';
import {api,useWorkspace} from '../workspace';
import './issuer-recovery.css';

type SavedFile={id:string;issuerId:string;bundleId:string;mode:'backup'|'handover';createdAt:string};
export default function IssuerRecovery({issuers,onChanged,downloadFile}:{issuers:IssuerView[];onChanged:()=>void;downloadFile:(file:IssuerFile)=>void}){
  const workspace=useWorkspace();
  const [issuerId,setIssuerId]=useState(''),[mode,setMode]=useState<'backup'|'handover'>('backup');
  const [password,setPassword]=useState(''),[repeated,setRepeated]=useState('');
  const [prepared,setPrepared]=useState<{value:IssuerRecoveryExportPreview;operationId:string}|null>(null);
  const [file,setFile]=useState<{name:string;value:unknown}|null>(null),[restorePassword,setRestorePassword]=useState('');
  const [restoring,setRestoring]=useState<{value:IssuerRecoveryRestorePreview;operationId:string}|null>(null);
  const [acknowledge,setAcknowledge]=useState(false),[pending,setPending]=useState(false);
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[saved,setSaved]=useState<SavedFile[]>([]);
  const issuer=issuers.find(item=>item.id===issuerId),busy=pending||workspace.workspaceBusy;
  async function loadFiles(){setSaved(await api<SavedFile[]>('/learning/issuers/recovery/files'));}
  useEffect(()=>{let active=true;api<SavedFile[]>('/learning/issuers/recovery/files').then(value=>{if(active)setSaved(value);}).catch(()=>{});return()=>{active=false;};},[]);
  async function operation(action:()=>Promise<void>){
    if(busy||!workspace.beginMutation())return;
    setPending(true);setError('');setNotice('');
    try{await action();}catch(reason){setError((reason as Error).message||'操作结果暂未确认，请保留当前预览。');}
    finally{setPending(false);workspace.endMutation();}
  }
  async function previewExport(){
    await operation(async()=>{
      if(password.length<12)throw Error('请设置至少12个字符的独立恢复口令。');
      if(password!==repeated)throw Error('两次恢复口令不一致，请重新核对。');
      const value=await api<IssuerRecoveryExportPreview>('/learning/issuers/recovery/export/preview','POST',{issuerId,mode});
      setPrepared({value,operationId:crypto.randomUUID()});setAcknowledge(false);
    });
  }
  async function exportFile(){
    if(!prepared||!acknowledge)return;
    await operation(async()=>{
      const value=await api<IssuerFile>('/learning/issuers/recovery/export','POST',{input:{issuerId:prepared.value.issuerId,mode:prepared.value.mode},
        fingerprint:prepared.value.fingerprint,password,operationId:prepared.operationId,acknowledge:true});
      setPassword('');setRepeated('');setPrepared(null);setAcknowledge(false);
      setNotice(value.reused?'已重取原恢复包，解封时沿用第一次设置的恢复口令。':mode==='handover'?'交接包已生成，本机档案已停止新签发。请妥善保存恢复包和口令。':'独立恢复包已生成。请将恢复口令与文件分开保管。');
      onChanged();
      try{downloadFile(value);await loadFiles();}
      catch{setError('恢复包已经生成，本次下载或列表刷新暂未确认。请重新打开工作台，在“重新下载”中取回原文件。');}
    });
  }
  async function selectFile(selected:File|undefined){
    if(!selected)return;
    await operation(async()=>{
      if(selected.size>issuerRecoveryFileLimit)throw Error('恢复包超过9MB，请选择完整的原恢复文件。');
      let value:unknown;try{value=JSON.parse(await selected.text());}catch{throw Error('这个文件无法读取，请选择签发恢复包 JSON。');}
      setFile({name:selected.name,value});setRestoring(null);setRestorePassword('');setAcknowledge(false);
    });
  }
  async function previewRestore(){
    if(!file)return;
    await operation(async()=>{
      const value=await api<IssuerRecoveryRestorePreview>('/learning/issuers/recovery/restore/preview','POST',{file:file.value,password:restorePassword});
      setRestoring({value,operationId:crypto.randomUUID()});setRestorePassword('');setAcknowledge(false);
    });
  }
  async function restore(){
    if(!restoring||!acknowledge)return;
    await operation(async()=>{
      const result=await api<IssuerRecoveryResult>('/learning/issuers/recovery/restore','POST',{tokenId:restoring.value.tokenId,fingerprint:restoring.value.fingerprint,
        operationId:restoring.operationId,acknowledge:true,oldProfileStopped:true});
      setRestoring(null);setFile(null);setAcknowledge(false);onChanged();
      setNotice(result.reused?'已找回原恢复结果。':'签发档案已恢复，可以接续原来源和发行记录。');
      try{await workspace.refresh();}catch{setError('签发档案已经恢复，请重新读取页面核对当前状态。');}
    });
  }
  return <details className="p2-issuer-section issuer-recovery"><summary>备份与换机</summary>
    <p>独立恢复包保存此身份的私钥、签发资料、撤回记录和操作账本。请设置独立口令，换电脑后可在这里恢复。</p>
    <p>当前每包支持6MB的完整档案正文，加密文件上限9MB。</p>
    {error&&<p role="alert" className="p2-error">{error}</p>}{notice&&<p role="status">{notice}</p>}
    <details><summary>保存恢复包或交接到另一台电脑</summary>
      <fieldset className="p2-fieldset" disabled={busy}>
        <label>签发身份<select value={issuerId} onChange={event=>{setIssuerId(event.target.value);setPrepared(null);}}><option value="">选择身份</option>
          {issuers.map(item=><option key={item.id} value={item.id} disabled={item.issuanceState==='transferred'}>{item.card.name}{item.issuanceState==='transferred'?' · 已交接':''}</option>)}</select></label>
        <div className="issuer-recovery-mode"><label className="p2-check"><input type="radio" name="issuer-recovery-mode" checked={mode==='backup'} onChange={()=>{setMode('backup');setPrepared(null);}}/>保存独立备份</label>
          <label className="p2-check"><input type="radio" name="issuer-recovery-mode" checked={mode==='handover'} onChange={()=>{setMode('handover');setPrepared(null);}}/>换机交接并停用本机</label></div>
        <div className="issuer-recovery-passwords"><label>独立恢复口令<input type="password" autoComplete="new-password" minLength={12} maxLength={128} value={password} onChange={event=>{setPassword(event.target.value);setPrepared(null);}}/></label>
          <label>再次输入恢复口令<input type="password" autoComplete="new-password" maxLength={128} value={repeated} onChange={event=>{setRepeated(event.target.value);setPrepared(null);}}/></label></div>
        <p>至少12个字符。持有恢复包和正确口令的人可以恢复这个签发身份。普通学习备份继续只保存公开内容与学习记录。</p>
        <button type="button" className="secondary" disabled={!issuer||issuer.issuanceState==='transferred'} onClick={()=>void previewExport()}>预览恢复包</button>
      </fieldset>
    </details>
    <details><summary>从恢复包继续签发</summary><fieldset className="p2-fieldset" disabled={busy}>
      <label>选择签发恢复包<input type="file" accept=".json,application/json" onChange={event=>{const selected=event.currentTarget.files?.[0];event.currentTarget.value='';void selectFile(selected);}}/></label>
      {file&&<p>{file.name}</p>}<label>独立恢复口令<input type="password" autoComplete="off" maxLength={128} value={restorePassword} onChange={event=>setRestorePassword(event.target.value)}/></label>
      <button type="button" className="secondary" disabled={!file||restorePassword.length<12} onClick={()=>void previewRestore()}>解封并预览</button>
    </fieldset><p>可以先核对内容再取消。确认恢复前，请确保旧签发档案已经停用或无法继续使用。</p></details>
    {saved.length>0&&<details><summary>重新下载已生成的恢复包</summary><ul>{saved.map(row=><li key={row.id}>
      <span>{issuers.find(item=>item.id===row.issuerId)?.card.name??'签发身份'} · {row.mode==='handover'?'交接包':'独立备份'} · {new Date(row.createdAt).toLocaleString('zh-CN',{hour12:false})}</span>
      <button type="button" className="secondary" disabled={busy} onClick={()=>void operation(async()=>{downloadFile(await api<IssuerFile>('/learning/issuers/recovery/files/'+row.id));setNotice('已重取原恢复包，使用生成时设置的恢复口令解封。');})}>重新下载</button>
    </li>)}</ul></details>}
    {(prepared||restoring)&&<div className="modal-backdrop"><section className="modal panel p2-modal" role="dialog" aria-modal="true" aria-labelledby="issuer-recovery-title">
      <h2 id="issuer-recovery-title">{prepared?(prepared.value.mode==='handover'?'交接签发档案':'保存独立恢复包'):'预览签发档案恢复'}</h2>
      <p>{(prepared?.value??restoring?.value)?.name}</p><p>来源指纹</p><code className="p2-source-fingerprint">{(prepared?.value??restoring?.value)?.sourceFingerprint}</code>
      <p>{(prepared?.value??restoring?.value)?.versions} 个资料版本 · {(prepared?.value??restoring?.value)?.collections} 份资料集 · {(prepared?.value??restoring?.value)?.operations} 条发行操作 · 撤回序号 {(prepared?.value??restoring?.value)?.withdrawalSequence}</p>
      {(prepared?.value??restoring?.value)?.notices.map(line=><p key={line}>{line}</p>)}
      {restoring?.value.alreadyRestored?<p>这个恢复包此前已经完成恢复，当前档案保留现有状态。</p>:<label className="p2-check"><input type="checkbox" checked={acknowledge} disabled={busy} onChange={event=>setAcknowledge(event.target.checked)}/>
        {prepared?(prepared.value.mode==='handover'?'我确认生成交接包后，停用本机档案的新签发能力。':'我已记住独立恢复口令，并会妥善保管恢复包。'):'我确认旧签发档案已经停止使用，将在这里继续签发。'}</label>}
      {error&&<p className="p2-error" role="alert">{error}</p>}
      <div className="p2-actions"><button type="button" className="secondary" disabled={busy} onClick={()=>{setPrepared(null);setRestoring(null);setAcknowledge(false);}}>取消</button>
        {prepared&&<button type="button" className="secondary" disabled={busy||!acknowledge} onClick={()=>void exportFile()}>{pending?'正在生成…':prepared.value.mode==='handover'?'生成交接包并停用本机':'生成加密恢复包'}</button>}
        {restoring&&!restoring.value.alreadyRestored&&<button type="button" className="secondary" disabled={busy||!acknowledge} onClick={()=>void restore()}>{pending?'正在恢复…':'确认恢复签发档案'}</button>}
      </div>
    </section></div>}
  </details>;
}
