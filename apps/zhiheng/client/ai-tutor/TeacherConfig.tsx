import { useEffect, useRef, useState } from "react";
import { Plus, Save, Trash2, RotateCcw, ArrowUpRight } from "lucide-react";
import {
  teacherModes,
  type TeacherInput,
  type TeacherProfile,
} from "../../shared/teachers";
import { api, useWorkspace } from "../workspace";
import "./teachers.css";

const blank: TeacherInput = {
  name: "",
  description: "",
  instructions: "请用清晰易懂的语言讲解，结合适用条件和例子，逐步帮助我理解。",
  mode: "concept",
  providerId: null,
  enabled: true,
};
function fields(profile: TeacherInput): TeacherInput {
  return {
    name: profile.name,
    description: profile.description,
    instructions: profile.instructions,
    mode: profile.mode,
    providerId: profile.providerId,
    enabled: profile.enabled,
  };
}

export default function TeacherConfig() {
  const w = useWorkspace();
  const [profiles, setProfiles] = useState<TeacherProfile[]>([]),
    [selected, setSelected] = useState<string | null>(null),
    [draft, setDraft] = useState<TeacherInput>({ ...blank });
  const [loading, setLoading] = useState(true),
    [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [deleted, setDeleted] = useState(false),
    [query, setQuery] = useState("");
  const [deleting, setDeleting] = useState<{
    profile: TeacherProfile;
    operationId: string;
  } | null>(null);
  const operation = useRef(crypto.randomUUID());
  const current = profiles.find((profile) => profile.id === selected);
  const dirty = current
    ? JSON.stringify(fields(current)) !== JSON.stringify(draft)
    : draft.name !== "" ||
      draft.description !== "" ||
      draft.instructions !== blank.instructions ||
      draft.mode !== blank.mode ||
      draft.providerId !== null ||
      draft.enabled !== true;
  const busy = pending || w.workspaceBusy;
  function apply(profile: TeacherProfile | null) {
    setSelected(profile?.id ?? null);
    setDraft(profile ? fields(profile) : { ...blank });
    setError("");
    setNotice("");
    operation.current = crypto.randomUUID();
  }
  function mayLeave() {
    return !dirty || window.confirm("教师配置尚未保存，确定离开当前编辑吗？");
  }
  useEffect(() => {
    w.setNavigationGuard(mayLeave);
    return () => w.setNavigationGuard(null);
  }, [dirty]);
  useEffect(() => {
    let active = true;
    api<TeacherProfile[]>("/ai/teachers?archived=1")
      .then((value) => {
        if (active) {
          setProfiles(value);
          const first = value.find((profile) => !profile.archived);
          if (first) {
            setSelected(first.id);
            setDraft(fields(first));
          }
        }
      })
      .catch((reason) => {
        if (active) setError(reason.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);
  function edit(patch: Partial<TeacherInput>) {
    setDraft((value) => ({ ...value, ...patch }));
    setError("");
    setNotice("");
    operation.current = crypto.randomUUID();
  }
  function updateList(profile: TeacherProfile) {
    setProfiles((value) =>
      value.some((item) => item.id === profile.id)
        ? value.map((item) => (item.id === profile.id ? profile : item))
        : [...value, profile],
    );
    setDeleted(profile.archived);
    setSelected(profile.id);
    setDraft(fields(profile));
    operation.current = crypto.randomUUID();
  }
  async function reload() {
    if (!mayLeave()) return;
    setLoading(true);
    setError("");
    try {
      const value = await api<TeacherProfile[]>("/ai/teachers?archived=1");
      setProfiles(value);
      apply(
        value.find((item) => item.id === selected) ??
          value.find((item) => !item.archived) ??
          null,
      );
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setLoading(false);
    }
  }
  async function mutate(
    action: () => Promise<TeacherProfile>,
    message: string,
  ) {
    if (busy || !w.beginMutation()) return;
    setPending(true);
    setError("");
    setNotice("");
    try {
      updateList(await action());
      setNotice(message);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function save() {
    await mutate(
      () =>
        api<TeacherProfile>(
          selected ? "/ai/teachers/" + selected : "/ai/teachers",
          selected ? "PUT" : "POST",
          {
            ...draft,
            ...(current ? { revision: current.revision } : {}),
            operationId: operation.current,
          },
        ),
      "教师配置已保存，可在导师课堂中选择。",
    );
  }
  const visible = profiles.filter(
    (profile) =>
      profile.archived === deleted &&
      (!query ||
        (profile.name + " " + profile.description)
          .toLowerCase()
          .includes(query.toLowerCase())),
  );
  const modelMissing =
    !!draft.providerId &&
    !w.state.providers.some((provider) => provider.id === draft.providerId);
  return (
    <div className="teacher-page">
      <header className="teacher-heading">
        <div>
          <h1>智能体配置</h1>
          <p>设置教师的讲解习惯和默认模型。</p>
        </div>
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => w.go("mentor")}
        >
          进入导师课堂
          <ArrowUpRight size={13} />
        </button>
      </header>
      {error && (
        <div className="teacher-message teacher-error" role="alert">
          {error}
          <button type="button" disabled={busy} onClick={() => void reload()}>
            重新读取
          </button>
        </div>
      )}
      {notice && (
        <p className="teacher-message" role="status">
          {notice}
        </p>
      )}
      <div className="teacher-console">
        <section className="panel teacher-directory" aria-label="教师列表">
          <div className="teacher-directory-heading">
            <strong>教师</strong>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => {
                if (mayLeave()) {
                  setDeleted(false);
                  apply(null);
                }
              }}
            >
              <Plus size={13} />
              新建
            </button>
          </div>
          <input
            className="teacher-search"
            aria-label="查找教师"
            placeholder="查找教师"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="teacher-directory-tabs">
            <button
              type="button"
              aria-pressed={!deleted}
              disabled={busy}
              onClick={() => {
                if (mayLeave()) {
                  setDeleted(false);
                  apply(profiles.find((item) => !item.archived) ?? null);
                }
              }}
            >
              使用中
            </button>
            <button
              type="button"
              aria-pressed={deleted}
              disabled={busy}
              onClick={() => {
                if (mayLeave()) {
                  setDeleted(true);
                  apply(profiles.find((item) => item.archived) ?? null);
                }
              }}
            >
              已删除
            </button>
          </div>
          {loading ? (
            <p role="status">正在读取…</p>
          ) : (
            <div className="teacher-directory-list">
              {visible.map((profile) => (
                <button
                  type="button"
                  key={profile.id}
                  disabled={busy}
                  className={selected === profile.id ? "selected" : ""}
                  aria-pressed={selected === profile.id}
                  onClick={() => {
                    if (mayLeave()) apply(profile);
                  }}
                >
                  <span className="teacher-avatar" aria-hidden="true">
                    {Array.from(profile.name)[0]}
                  </span>
                  <span>
                    <strong>{profile.name}</strong>
                    <small>
                      {profile.description ||
                        teacherModes.find((mode) => mode.id === profile.mode)
                          ?.name}
                    </small>
                  </span>
                  <i>
                    {profile.archived
                      ? "已删除"
                      : !profile.enabled
                        ? "停用"
                        : profile.presetId
                          ? "预设"
                          : ""}
                  </i>
                </button>
              ))}
              {!visible.length && (
                <p className="teacher-empty">
                  {deleted
                    ? "暂无已删除的教师。"
                    : query
                      ? "没有匹配的教师。"
                      : "点击“新建”添加教师。"}
                </p>
              )}
            </div>
          )}
        </section>
        <section className="panel teacher-editor" aria-label="教师配置">
          <div className="teacher-editor-heading">
            <div>
              <h2>{current ? current.name : "新建教师"}</h2>
              <p>
                {current?.archived
                  ? "恢复后可继续编辑和使用。"
                  : current?.presetId
                    ? "预设教师可按你的习惯修改。"
                    : "名称、教学方式和讲解要求都可自定义。"}
              </p>
            </div>
            {current && !current.archived && (
              <button
                type="button"
                className="teacher-delete"
                aria-label="删除当前教师"
                title="删除教师"
                disabled={busy}
                onClick={() =>
                  setDeleting({
                    profile: current,
                    operationId: crypto.randomUUID(),
                  })
                }
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <fieldset disabled={busy || loading || current?.archived}>
              <div className="teacher-form-grid">
                <label>
                  教师名称
                  <input
                    aria-label="教师名称"
                    required
                    maxLength={40}
                    value={draft.name}
                    onChange={(event) => edit({ name: event.target.value })}
                    placeholder="例如：税法白话老师"
                  />
                </label>
                <label>
                  默认教学方式
                  <select
                    aria-label="默认教学方式"
                    value={draft.mode}
                    onChange={(event) =>
                      edit({ mode: event.target.value as TeacherInput["mode"] })
                    }
                  >
                    {teacherModes.map((mode) => (
                      <option key={mode.id} value={mode.id}>
                        {mode.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label>
                一句话介绍
                <input
                  aria-label="教师介绍"
                  maxLength={160}
                  value={draft.description}
                  onChange={(event) =>
                    edit({ description: event.target.value })
                  }
                  placeholder="这位教师擅长什么，怎样帮助你"
                />
              </label>
              <label>
                默认模型
                <select
                  aria-label="教师默认模型"
                  value={draft.providerId ?? ""}
                  onChange={(event) =>
                    edit({ providerId: event.target.value || null })
                  }
                >
                  <option value="">跟随对话选择</option>
                  {modelMissing && (
                    <option value={draft.providerId!}>原默认模型已移除</option>
                  )}
                  {w.state.providers.map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {provider.name} · {provider.model}
                      {provider.enabled ? "" : " · 已停用"}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                教学要求
                <textarea
                  aria-label="教学要求"
                  required
                  rows={6}
                  maxLength={4000}
                  value={draft.instructions}
                  onChange={(event) =>
                    edit({ instructions: event.target.value })
                  }
                  placeholder="说明擅长的科目、讲解顺序、举例方式和复习习惯。"
                />
              </label>
              <label className="teacher-enabled">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(event) => edit({ enabled: event.target.checked })}
                />
                在导师课堂中启用这位教师
              </label>
            </fieldset>
            <footer className="teacher-editor-footer">
              <span>
                {current?.archived
                  ? "已移入已删除"
                  : dirty
                    ? "有未保存的修改"
                    : current
                      ? "配置已保存"
                      : "填写后保存即可使用"}
              </span>
              {current?.archived ? (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() =>
                    void mutate(
                      () =>
                        api("/ai/teachers/" + current.id + "/restore", "POST", {
                          revision: current.revision,
                          operationId: operation.current,
                        }),
                      "教师已恢复。",
                    )
                  }
                >
                  <RotateCcw size={13} />
                  恢复教师
                </button>
              ) : (
                <button
                  type="submit"
                  className="secondary teacher-save"
                  disabled={
                    busy ||
                    loading ||
                    !draft.name.trim() ||
                    !draft.instructions.trim() ||
                    (!!current && !dirty)
                  }
                >
                  <Save size={13} />
                  {pending ? "正在保存…" : "保存教师"}
                </button>
              )}
            </footer>
          </form>
        </section>
      </div>
      {deleting && (
        <div className="modal-backdrop">
          <section
            className="modal panel teacher-confirm"
            role="dialog"
            aria-modal="true"
            aria-labelledby="teacher-delete-title"
          >
            <h2 id="teacher-delete-title">删除“{deleting.profile.name}”？</h2>
            <p>删除后移入“已删除”，可随时恢复。已有回答保留原教师记录。</p>
            <div>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => setDeleting(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() =>
                  void mutate(async () => {
                    const value = await api<TeacherProfile>(
                      "/ai/teachers/" + deleting.profile.id,
                      "DELETE",
                      {
                        revision: deleting.profile.revision,
                        operationId: deleting.operationId,
                      },
                    );
                    setDeleted(true);
                    setDeleting(null);
                    return value;
                  }, "教师已移入已删除。")
                }
              >
                确认删除
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
