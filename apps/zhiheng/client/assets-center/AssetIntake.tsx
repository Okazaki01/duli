import type { RefObject } from "react";
import { Upload } from "lucide-react";
import { labels, type Asset, type Job } from "./types";

export interface ImportFields {
  kind: string;
  setKind: (value: string) => void;
  source: string;
  setSource: (value: string) => void;
  rights: string;
  setRights: (value: string) => void;
  reference: string;
  setReference: (value: string) => void;
  subject: string;
  setSubject: (value: string) => void;
  year: string;
  setYear: (value: string) => void;
  links: string;
  setLinks: (value: string) => void;
  tags: string;
  setTags: (value: string) => void;
}

interface AssetIntakeProps {
  scope: string;
  mayPublish: boolean;
  accountReady: boolean;
  formats: string[];
  jobs: Job[];
  target?: Asset;
  fields: ImportFields;
  filesRef: RefObject<HTMLInputElement | null>;
  directoryRef: RefObject<HTMLInputElement | null>;
  updateRef: RefObject<HTMLInputElement | null>;
  onQueue: (files: FileList | null, target?: Asset) => void;
  onSendAll: () => void;
  onSend: (job: Job) => void;
  onPause: () => void;
  onCancel: (job: Job) => void;
}

export function AssetIntake({
  scope,
  mayPublish,
  accountReady,
  formats,
  jobs,
  target,
  fields,
  filesRef,
  directoryRef,
  updateRef,
  onQueue,
  onSendAll,
  onSend,
  onPause,
  onCancel,
}: AssetIntakeProps) {
  return (
    <aside className="ac-intake">
      <h2>资料接收台</h2>
      <p>选择文件后，确认用途再入库。</p>
      <div
        className="ac-drop"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          onQueue(e.dataTransfer.files);
        }}
      >
        <Upload />
        <p>拖入文件，或从本机选择</p>
        <button
          disabled={!accountReady || (scope === "public" && !mayPublish)}
          onClick={() => filesRef.current?.click()}
        >
          选文件
        </button>{" "}
        <button
          disabled={!accountReady || (scope === "public" && !mayPublish)}
          onClick={() => directoryRef.current?.click()}
        >
          选文件夹
        </button>
      </div>
      <input
        ref={filesRef}
        hidden
        type="file"
        multiple
        onChange={(e) => {
          onQueue(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={directoryRef}
        hidden
        type="file"
        multiple
        onChange={(e) => {
          onQueue(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={updateRef}
        hidden
        type="file"
        onChange={(e) => {
          if (target) onQueue(e.target.files, target);
          e.target.value = "";
        }}
      />
      <details open={jobs.some((j) => j.status !== "done")}>
        <summary>导入信息</summary>
        <label>
          资产类型
          <select
            value={fields.kind}
            onChange={(e) => fields.setKind(e.target.value)}
          >
            <option value="auto">按文件格式识别</option>
            {formats.map((f) => (
              <option key={f} value={f}>
                {labels[f] ?? f}
              </option>
            ))}
          </select>
        </label>
        <label>
          来源
          <select
            value={fields.source}
            onChange={(e) => fields.setSource(e.target.value)}
          >
            {Object.entries({
              private: "用户私人",
              official: "官方公开",
              licensed: "获得授权",
              "third-party": "第三方",
              ai: "AI 生成",
              unknown: "来源不明",
            }).map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          版权
          <select
            value={fields.rights}
            onChange={(e) => fields.setRights(e.target.value)}
          >
            <option value="private-use">仅个人使用</option>
            <option value="public-distribution">已获分发许可</option>
            <option value="unknown">待核实</option>
          </select>
        </label>
        <label>
          出处或授权凭据说明
          <input
            value={fields.reference}
            onChange={(e) => fields.setReference(e.target.value)}
          />
        </label>
        <label>
          科目
          <input
            value={fields.subject}
            onChange={(e) => fields.setSubject(e.target.value)}
          />
        </label>
        <label>
          适用年度
          <input
            type="number"
            value={fields.year}
            onChange={(e) => fields.setYear(e.target.value)}
          />
        </label>
        <label>
          关联知识点 ID（逗号分隔）
          <input
            value={fields.links}
            onChange={(e) => fields.setLinks(e.target.value)}
          />
        </label>
        <label>
          标签（逗号分隔）
          <input
            value={fields.tags}
            onChange={(e) => fields.setTags(e.target.value)}
          />
        </label>
      </details>
      {scope === "public" && !mayPublish && (
        <p>公共资料由平台维护。可按许可浏览、收藏和引用。</p>
      )}
      {!accountReady && <p>请先在“账号与设备”登录，再选择文件。</p>}
      <small>
        ZIP 只接收并隔离，不解压。私人资料不会自动发布。回收站保留至少 30
        天；有引用的版本继续保留。
      </small>
      {jobs.some((j) => j.status === "ready") && (
        <button
          disabled={jobs.some((j) => j.status === "running")}
          onClick={onSendAll}
        >
          接收全部待上传文件
        </button>
      )}
      {jobs.map((job) => (
        <div className="ac-job" key={job.key}>
          <b>{job.name}</b>
          <progress value={job.progress} max={100} />
          <small>{job.message}</small>
          {job.status === "running" ? (
            <button onClick={onPause}>暂停</button>
          ) : (
            job.status !== "done" && (
              <>
                <button onClick={() => onSend(job)}>
                  {job.status === "failed" ? "继续 / 重试" : "开始上传"}
                </button>
                <button onClick={() => onCancel(job)}>取消</button>
              </>
            )
          )}
        </div>
      ))}
    </aside>
  );
}
