import { useId, useRef, useState } from "react";
import { Plug } from "lucide-react";
import {
  providerSchema,
  type Provider,
  type ProviderInput,
} from "../../shared/contracts";
import {
  reasoningCapabilities,
  reasoningPreset,
  reasoningProfileSchema,
  supportsTextConversation,
  validateReasoning,
  type ReasoningProfile,
} from "../../shared/reasoning";
import ReasoningControl from "../components/ReasoningControl";
import { api, useWorkspace } from "../workspace";
import { supplierModelSchema, type ModelSupplier } from "../../shared/model-suppliers";
import "../ai-tutor/ai.css";

type ReasoningTemplate =
  "auto" | "deepseek" | "openai" | "anthropic" | "ollama" | "custom";
const adapterForType = (
  type: ProviderInput["type"],
): ReasoningProfile["adapter"] =>
  type === "openai-responses"
    ? "responses-effort"
    : type === "anthropic"
      ? "anthropic-adaptive"
      : type === "ollama"
        ? "ollama-think"
        : "chat-effort";
const levelsToText = (levels: ReasoningProfile["levels"]) =>
  levels.map((level) => level.value + "=" + level.label).join("\n");

export default function ProviderModelForm({
  selected,
  supplier,
  onDone,
  onDirty,
}: {
  selected: Provider | null;
  supplier: ModelSupplier;
  onDone: (supplier: ModelSupplier) => void;
  onDirty: () => void;
}) {
  const w = useWorkspace();
  const formId = useId();
  const type = supplier.type, baseUrl = supplier.baseUrl;
  const [model, setModel] = useState(selected?.model ?? '');
  const saveOperation = useRef<string | null>(null);
  function markDirty() { saveOperation.current = null; onDirty(); }
  const [thinking, setThinking] = useState<
      NonNullable<ProviderInput["thinking"]>
    >(selected?.thinking ?? "auto"),
    [reasoningEffort, setReasoningEffort] = useState<string | undefined>(
      selected?.reasoningEffort,
    );
  const [template, setTemplate] = useState<ReasoningTemplate>(
      selected?.reasoning ? "custom" : "auto",
    ),
    [levelText, setLevelText] = useState(
      selected?.reasoning ? levelsToText(selected.reasoning.levels) : "",
    ),
    [defaultEffort, setDefaultEffort] = useState(
      selected?.reasoning?.defaultEffort ?? "",
    ),
    [canDisable, setCanDisable] = useState(
      selected?.reasoning?.canDisable ?? false,
    ),
    [adapter, setAdapter] = useState<ReasoningProfile["adapter"]>(
      selected?.reasoning?.adapter ??
        adapterForType(selected?.type ?? "openai-chat"),
    );
  const [pricing, setPricing] = useState(!!selected?.pricing),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const lines = levelText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const levels = lines.map((line) => {
    const index = line.indexOf("=");
    return index < 1
      ? { value: "", label: "" }
      : {
          value: line.slice(0, index).trim(),
          label: line.slice(index + 1).trim(),
        };
  });
  const chosenDefault = levels.some((level) => level.value === defaultEffort)
    ? defaultEffort
    : (levels[0]?.value ?? "");
  const registered =
    template === "auto"
      ? undefined
      : reasoningProfileSchema.safeParse({
          adapter,
          levels,
          defaultEffort: chosenDefault,
          canDisable,
        });
  const registeredProfile = registered?.success ? registered.data : undefined;
  const maybeProvider = {
    type,
    baseUrl,
    model,
    thinking,
    reasoning: registeredProfile,
  };
  const caps = reasoningCapabilities(maybeProvider);
  const effectiveThinking =
    caps.profile &&
    !caps.profile.canDisable &&
    thinking === "disabled" &&
    reasoningEffort === undefined
      ? "auto"
      : thinking;
  const controlProvider = {
    ...maybeProvider,
    thinking: effectiveThinking as NonNullable<ProviderInput["thinking"]>,
  };
  function clearForIdentity() {
    setTemplate("auto");
    setLevelText("");
    setDefaultEffort("");
    setCanDisable(false);
    setReasoningEffort(undefined);
    setThinking("auto");
  }
  function selectTemplate(next: ReasoningTemplate) {
    setTemplate(next);
    setReasoningEffort(undefined);
    setThinking("auto");
    if (next === "auto" || next === "custom") {
      setLevelText("");
      setDefaultEffort("");
      setCanDisable(false);
      setAdapter(adapterForType(type));
      return;
    }
    const preset = reasoningPreset(next, type);
    setLevelText(levelsToText(preset.levels));
    setDefaultEffort(preset.defaultEffort);
    setCanDisable(preset.canDisable);
    setAdapter(preset.adapter);
  }
  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    const form = e.currentTarget,
      fd = new FormData(form);
    let submitted = false;
    try {
      if (template !== "auto" && !registeredProfile) {
        const section = form.querySelector<HTMLDetailsElement>('[data-model-reasoning]');
        if (section) section.open = true;
        throw Error(
          '请在“调整可用档位”中按“low=轻度”的格式填写，并选择默认档位。',
        );
      }
      const checked = String(fd.get("checkedAt") ?? ""),
        outputLimit = String(fd.get("maxOutputTokens") ?? "").trim();
      const raw = {
        name: String(fd.get("name") ?? "").trim() || model.slice(0, 50),
        type,
        baseUrl,
        model,
        apiKey: undefined,
        enabled: fd.get("enabled") === "on",
        maxOutputTokens: outputLimit ? Number(outputLimit) : null,
        thinking: reasoningEffort === undefined ? effectiveThinking : "auto",
        reasoning: registeredProfile,
        reasoningEffort,
        jsonOutput: fd.get("jsonOutput") === "on",
        publicDns: supplier.publicDns,
        pricing: pricing
          ? {
              inputPerMillionUsd: Number(fd.get("inputPrice")),
              outputPerMillionUsd: Number(fd.get("outputPrice")),
              source: fd.get("priceSource"),
              checkedAt: checked ? new Date(checked).toISOString() : "",
              status: fd.get("priceStatus"),
            }
          : undefined,
      };
      const parsed = providerSchema.safeParse(raw);
      if (!parsed.success)
        throw Error('请检查服务地址、模型名称，以及选填设置中的回答长度、思考档位和价格。');
      validateReasoning(parsed.data);
      const { type: _type, baseUrl: _url, apiKey: _key, publicDns: _dns, ...modelFields } = parsed.data;
      const input = supplierModelSchema.parse(modelFields);
      saveOperation.current ??= crypto.randomUUID();
      submitted = true;
      const saved = await api<ModelSupplier>('/model-suppliers/' + supplier.id + '/models/' + (selected ? selected.id : 'manual'),
        selected ? 'PUT' : 'POST', { revision: supplier.revision, operationId: saveOperation.current, model: input });
      onDone(saved);
      const refreshed = await w.refresh().then(
        () => true,
        () => false,
      );
      w.setToast(
        refreshed
          ? selected
            ? "模型参数已保存，相关旧外发预览已撤回。"
            : "模型参数已保存。"
          : "配置已保存，但列表刷新失败；请手动刷新页面核对。",
      );
    } catch (err) {
      setError(
        (err as Error).message +
          (submitted ? ' 连接中断时，请先刷新列表确认保存情况。' : ''),
      );
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  const initialInstant = selected?.pricing?.checkedAt
    ? new Date(selected.pricing.checkedAt)
    : new Date();
  const initialDate = new Date(
    initialInstant.getTime() - initialInstant.getTimezoneOffset() * 60000,
  )
    .toISOString()
    .slice(0, 16);
  return (
    <><form
      id={formId}
      className="at-provider-form"
      onSubmit={(e) => void save(e)}
      onChangeCapture={markDirty}
    >
      <h2>{selected ? "编辑模型参数" : "添加模型"}</h2>
      {error && (
        <p role="alert" className="at-error">
          {error}
        </p>
      )}
      <label>
        显示名称（选填）
        <input
          name="name"
          placeholder="可填写容易识别的模型名称"
          defaultValue={selected?.name ?? ""}
          maxLength={50}
        />
      </label>
      <label>
        模型 ID
        <input
          name="model"
          value={model}
          onChange={(e) => {
            setModel(e.target.value);
            clearForIdentity();
          }}
          required
          maxLength={120}
          placeholder="粘贴服务商给出的模型名称"
        />
      </label>
      {model.trim() && !supportsTextConversation({baseUrl,model}) && <p className="at-muted" role="status">这是官方 OpenAI 的专用模型，不能用于 DSH 或导师课堂的文本对话。</p>}
      <label className="at-check">
        <input
          name="enabled"
          type="checkbox"
          defaultChecked={selected?.modelEnabled ?? selected?.enabled ?? true}
        />
        启用这个模型
      </label>
      {model.trim() && <fieldset className="at-fieldset">
        <legend>思考强度</legend>
        <details className="ux-advanced" data-model-reasoning>
          <summary>调整可用档位（高级）</summary>
        <label>
          选择思考档位
          <select
            aria-label="思考强度模板"
            value={template}
            onChange={(e) =>
              selectTemplate(e.target.value as ReasoningTemplate)
            }
          >
            <option value="auto">自动识别</option>
            {(type === "openai-chat" || type === "openai-responses") && (
              <>
                <option value="deepseek">DeepSeek 常用档位</option>
                <option value="openai">OpenAI 常用档位</option>
              </>
            )}
            {type === "anthropic" && (
              <option value="anthropic">
                Claude 自适应思考
              </option>
            )}
            {type === "ollama" && (
              <option value="ollama">Ollama 常用档位</option>
            )}
            <option value="custom">自定义档位</option>
          </select>
        </label>
        {template !== "auto" && (
          <>
            <label>
              服务商的思考参数格式
              <select
                aria-label="思考请求字段适配"
                value={adapter}
                onChange={(e) => {
                  setAdapter(e.target.value as ReasoningProfile["adapter"]);
                  setReasoningEffort(undefined);
                }}
              >
                {type === "openai-chat" && (
                  <>
                    <option value="chat-effort">Chat reasoning_effort</option>
                    <option value="deepseek-chat">
                      DeepSeek Chat thinking + reasoning_effort
                    </option>
                  </>
                )}
                {type === "openai-responses" && (
                  <option value="responses-effort">
                    Responses reasoning.effort
                  </option>
                )}
                {type === "anthropic" && (
                  <option value="anthropic-adaptive">Anthropic adaptive</option>
                )}
                {type === "ollama" && (
                  <option value="ollama-think">Ollama think</option>
                )}
              </select>
            </label>
            <label>
              档位列表（每行 value=标签）
              <textarea
                aria-label="思考强度档位列表"
                rows={5}
                value={levelText}
                onChange={(e) => {
                  setLevelText(e.target.value);
                  setReasoningEffort(undefined);
                }}
                placeholder={"low=轻度\nmedium=中等\nhigh=高"}
              />
            </label>
            <label>
              默认档位
              <select
                aria-label="默认档位"
                value={chosenDefault}
                onChange={(e) => setDefaultEffort(e.target.value)}
              >
                <option value="">请选择</option>
                {levels
                  .filter((level) => level.value)
                  .map((level, i) => (
                    <option key={i} value={level.value}>
                      {level.label || level.value}
                    </option>
                  ))}
              </select>
            </label>
            <label className="at-check">
              <input
                type="checkbox"
                checked={canDisable}
                onChange={(e) => {
                  setCanDisable(e.target.checked);
                  if (!e.target.checked && reasoningEffort === "off")
                    setReasoningEffort(undefined);
                }}
              />
              该模型支持关闭思考
            </label>
            <p className="at-muted">
              请按服务商说明选择。更换模型或服务地址后，需要重新核对。
            </p>
          </>
        )}
        </details>
        {template !== "auto" && !registeredProfile ? (
          <p className="at-muted">
            填写有效档位后可调整默认强度。value
            仅用小写字母、数字、下划线或短横线，不能重复。
          </p>
        ) : (
          <>
            <p className="at-muted">模型默认思考强度</p>
            <ReasoningControl
              provider={controlProvider}
              value={reasoningEffort}
              onChange={(value) => {
                setReasoningEffort(value);
                markDirty();
              }}
            />
          </>
        )}
        {template === "auto" && !caps.profile && (
          <label>
            思考开关（未识别档位的模型）
            <select
              aria-label="旧版思考模式"
              value={thinking}
              onChange={(e) =>
                setThinking(
                  e.target.value as NonNullable<ProviderInput["thinking"]>,
                )
              }
            >
              <option value="auto">自动</option>
              <option value="disabled">关闭</option>
              <option value="enabled">启用</option>
            </select>
          </label>
        )}
        {thinking !== effectiveThinking && (
          <p className="at-muted">
            此模型未登记关闭能力，旧版关闭设置保存时将改为自动。
          </p>
        )}
      </fieldset>}
      <details className="ux-advanced">
        <summary>回答长度、输出格式和价格（选填）</summary>
        <div className="ux-advanced-body">
      <label>
        单次回答长度限制（选填，token）
        <input
          name="maxOutputTokens"
          type="number"
          min={1}
          max={1000000}
          step={1}
          defaultValue={selected?.maxOutputTokens ?? ""}
        />
        <small>
          留空即可。只有服务商要求或你想限制回答长度时才填写。
        </small>
      </label>
      <label className="at-check">
        <input
          name="jsonOutput"
          type="checkbox"
          defaultChecked={selected?.jsonOutput ?? false}
        />
        请求 JSON 输出（须由供应商支持）
      </label>
      <label className="at-check">
        <input
          type="checkbox"
          checked={pricing}
          onChange={(e) => setPricing(e.target.checked)}
        />
        填写价格，用于估算费用（选填）
      </label>
      {pricing && (
        <fieldset className="at-fieldset">
          <legend>用户登记费率 · 美元／百万 token</legend>
          <div className="at-form-grid">
            <label>
              输入价格
              <input
                name="inputPrice"
                type="number"
                min={0}
                max={10000}
                step="any"
                defaultValue={selected?.pricing?.inputPerMillionUsd ?? ""}
                required
              />
            </label>
            <label>
              输出价格
              <input
                name="outputPrice"
                type="number"
                min={0}
                max={10000}
                step="any"
                defaultValue={selected?.pricing?.outputPerMillionUsd ?? ""}
                required
              />
            </label>
            <label>
              费率类型
              <select
                name="priceStatus"
                defaultValue={selected?.pricing?.status ?? "user-estimate"}
              >
                <option value="user-estimate">用户估算</option>
                <option value="public-ceiling">用户登记的公开上限</option>
              </select>
            </label>
          </div>
          <label>
            费率来源
            <input
              name="priceSource"
              defaultValue={selected?.pricing?.source ?? ""}
              required
              maxLength={1000}
              placeholder="来源说明或网址"
            />
          </label>
          <label>
            核对时间
            <input
              name="checkedAt"
              type="datetime-local"
              defaultValue={initialDate}
              required
            />
          </label>
          <p>价格由你填写，实际费用以服务商账单为准。</p>
        </fieldset>
      )}
        </div>
      </details>
    </form><footer className="mc-model-form-actions"><button
        className="primary"
        type="submit"
        form={formId}
        disabled={pending || w.workspaceBusy}
      >
        {selected ? "保存修改" : "保存模型"}
      </button></footer></>
  );
}

