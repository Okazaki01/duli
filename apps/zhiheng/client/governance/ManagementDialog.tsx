import { useEffect, useRef, useState, type FormEvent } from "react";
import { LockKeyhole, X } from "lucide-react";
import type { ManagementResult } from "../../shared/founder";
import { api, setManagementToken } from "../workspace";
import "./founder.css";

/** The dialog lives above the current page, so closing it leaves that page's draft alone. */
export default function ManagementDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const requestInFlight = useRef(false);
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unlocked, setUnlocked] = useState(false);

  useEffect(() => {
    const requestUnlock = () => setOpen(true);
    window.addEventListener("duli-management-required", requestUnlock);
    return () => window.removeEventListener("duli-management-required", requestUnlock);
  }, []);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) {
      element.showModal();
      input.current?.focus();
    } else if (!open && element.open) element.close();
  }, [open]);

  function close() {
    if (requestInFlight.current) return;
    setOpen(false);
    setPassword("");
    setError("");
    setUnlocked(false);
  }

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (requestInFlight.current || !password) return;
    requestInFlight.current = true;
    setBusy(true);
    setError("");
    try {
      // The state endpoint establishes the HttpOnly browser cookie when this is
      // the first management action in the current browser.
      await api("/founder/state");
      const result = await api<ManagementResult>("/founder/unlock", "POST", { password });
      if (!result.token) throw new Error("服务未返回管理会话，请重试或检查治理状态。");
      setManagementToken(result.token);
      setPassword("");
      setUnlocked(true);
    } catch (reason) {
      setError((reason as Error).message || "解锁失败，请重试。");
    } finally {
      requestInFlight.current = false;
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="founder-dialog" aria-labelledby="management-dialog-title" onCancel={event => { event.preventDefault(); close(); }}>
    <div className="founder-dialog-head">
      <span className="founder-dialog-icon"><LockKeyhole size={19} /></span>
      <div><h2 id="management-dialog-title">{unlocked ? "已解锁本机管理" : "解锁本机管理"}</h2></div>
      <button type="button" className="founder-icon-button" aria-label="关闭" disabled={busy} onClick={close}><X size={18} /></button>
    </div>
    {unlocked ? <div className="founder-dialog-body">
      <p>请返回原操作，重新核对并确认。刚才的请求不会自动重试。</p>
      <div className="founder-actions"><button type="button" className="founder-primary" onClick={close}>返回原操作</button></div>
    </div> : <form className="founder-dialog-body" onSubmit={event => void unlock(event)}>
      <p>请输入这台电脑的管理口令，解锁后继续刚才的操作。</p>
      <label className="founder-field">管理口令<input ref={input} type="password" autoComplete="current-password" maxLength={128} value={password} onChange={event => setPassword(event.target.value)} required disabled={busy} /></label>
      {error && <p className="founder-error" role="alert">{error}</p>}
      <div className="founder-actions"><button type="button" className="founder-button" disabled={busy} onClick={close}>取消</button><button className="founder-primary" disabled={busy || !password}>{busy ? "正在解锁…" : "解锁"}</button></div>
    </form>}
  </dialog>;
}
