import { lazy, Suspense, useEffect, useState } from "react";
import { FileText, X } from "lucide-react";
import { formatSize, type Detail } from "./types";
import {useWorkspace} from '../workspace';
import {supportsProtectedFilename} from '../../../../packages/hub-contracts/src/protected-formats';

const PdfPage = lazy(() => import("./PdfPage"));

interface AssetDetailProps {
  detail: Detail;
  version: string;
  url: string;
  local: boolean;
  canManage: boolean;
  grantor: string;
  days: string;
  onClose: () => void;
  onVersion: (value: string) => void;
  onCopyReference: () => void;
  onUploadVersion: () => void;
  onTrash: () => void;
  onGrantor: (value: string) => void;
  onDays: (value: string) => void;
  onGrant: (revoked: boolean) => void;
}

export function AssetDetail({
  detail,
  version,
  url,
  local,
  canManage,
  grantor,
  days,
  onClose,
  onVersion,
  onCopyReference,
  onUploadVersion,
  onTrash,
  onGrantor,
  onDays,
  onGrant,
}: AssetDetailProps) {
  const chosen = detail.versions.find((item) => item.id === version);
  const workspace=useWorkspace();
  const desktop=workspace.state.runtime?.mode==='desktop';
  const protectedFile=chosen?.protected||chosen?.mime==='application/vnd.duli.protected';
  return (
    <aside className="ac-detail" aria-label="资产详情">
      <button aria-label="关闭详情" onClick={onClose}>
        <X size={16} />
      </button>
      <FileText />
      <h2>{detail.asset.name}</h2>
      <p>
        {detail.asset.subject ?? "未指定科目"} ·{" "}
        {detail.asset.exam_year ?? "年度未核对"} · {detail.asset.review}
      </p>
      <label>
        版本历史
        <select value={version} onChange={(e) => onVersion(e.target.value)}>
          {detail.versions.map((item) => (
            <option key={item.id} value={item.id}>
              v{item.seq} · {formatSize(Number(item.size_bytes))}
            </option>
          ))}
        </select>
      </label>
      {chosen && (
        <>
          <p>
            {chosen.filename} · {chosen.mime}
          </p>
          <code>{chosen.sha256}</code>
          {protectedFile ? <div><p>受保护资料 · 需联网核权</p>{desktop&&local?<><button onClick={()=>window.open('duli-protected://open/'+chosen.id)}>在受信查看器中打开</button><button onClick={()=>window.open('duli-protected://revoke/'+chosen.id)}>撤销交付授权</button></>:<p>请使用 Windows 受信查看器阅读正文。</p>}</div> : chosen.state === "ACTIVE" ? (
            <>
              {desktop&&!local&&supportsProtectedFilename(chosen.filename)&&<button onClick={()=>window.open('duli-protected://create/'+detail.asset.id+'/'+chosen.id)}>建立受保护交付</button>}
              <a href={url} download={chosen.filename}>
                下载这一版
              </a>
              <button onClick={onCopyReference}>复制 @ 引用</button>
              {chosen.mime.startsWith("image/") ? (
                <img src={url} alt="资产预览" />
              ) : chosen.mime.startsWith("text/") ? (
                <TextPreview key={url} url={url} />
              ) : chosen.mime.startsWith(
                  "application/vnd.openxmlformats-officedocument",
                ) ? (
                <>
                  <small>安全文字摘录 · 非原版排版</small>
                  <TextPreview
                    key={url}
                    url={url.replace("/content", "/preview")}
                  />
                </>
              ) : chosen.mime === "application/pdf" ? (
                <Suspense fallback={<p>正在载入安全预览…</p>}>
                  <PdfPage key={url} url={url} />
                </Suspense>
              ) : chosen.mime.startsWith("audio/") ? (
                <audio controls preload="metadata" src={url} />
              ) : chosen.mime.startsWith("video/") ? (
                <video controls preload="metadata" src={url} />
              ) : (
                <p>该格式未启用安全的内嵌预览，可下载原件。</p>
              )}
            </>
          ) : (
            <p>安全隔离：禁止预览、下载和引用。</p>
          )}
        </>
      )}
      <p>
        来源：{chosen?.source_type ?? detail.asset.source_type} ·{" "}
        {chosen?.source_ref || detail.asset.source_ref || "未提供出处"}
      </p>
      <p>版权：{detail.asset.rights}</p>
      <p>
        关联知识点：
        {detail.relations
          ?.filter((relation) => relation.kind === "knowledge")
          .map((relation) => relation.target)
          .join("、") || "无"}
      </p>
      <p>
        来源任务：
        {detail.relations
          ?.filter((relation) => relation.kind === "task")
          .map((relation) => relation.target)
          .join("、") || "手工导入，无生成任务"}
      </p>
      {canManage && (
        <>
          <button onClick={onUploadVersion}>上传新版</button>{" "}
          <button onClick={onTrash}>移入回收站</button>
          {!local && (
            <details>
              <summary>访问授权</summary>
              <label>
                被授权账号 ID
                <input
                  value={grantor}
                  onChange={(e) => onGrantor(e.target.value)}
                />
              </label>
              <label>
                有效天数
                <input
                  type="number"
                  min="1"
                  max="365"
                  value={days}
                  onChange={(e) => onDays(e.target.value)}
                />
              </label>
              {[false, true].map((revoked) => (
                <button key={String(revoked)} onClick={() => onGrant(revoked)}>
                  {revoked ? "撤权" : "授权访问"}
                </button>
              ))}
            </details>
          )}
        </>
      )}
      <h3>处理记录</h3>
      {detail.processing
        ?.filter((item) => item.version_id === version)
        .map((item) => (
          <p key={item.at}>
            文件检查 · {item.state} · {item.reason}
          </p>
        ))}
      <h3>使用记录</h3>
      {detail.history.map((item, index) => (
        <p key={index}>
          {item.action} · {new Date(item.at).toLocaleString()}
        </p>
      ))}
    </aside>
  );
}

function TextPreview({ url }: { url: string }) {
  const [text, setText] = useState("正在预览…");
  useEffect(() => {
    const controller = new AbortController();
    fetch(url, {
      signal: controller.signal,
      headers: { Range: "bytes=0-65535" },
    })
      .then(async (response) => {
        if (!response.ok) throw Error();
        return response.text();
      })
      .then((value) => setText(value.slice(0, 10000)))
      .catch(() => {
        if (!controller.signal.aborted) setText("预览不可用");
      });
    return () => controller.abort();
  }, [url]);
  return (
    <>
      <small>安全文本预览 · 最多显示开头 10,000 字符</small>
      <pre>{text}</pre>
    </>
  );
}
