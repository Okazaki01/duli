import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import type { createStore } from "../../storage";
import { seal, unseal } from "../model-gateway/security";
import {
  teacherInputSchema,
  teacherPresets,
  type TeacherProfile,
  type TeacherBinding,
} from "../../../shared/teachers";

const profileSchema = teacherInputSchema.extend({
  id: z.string().uuid(),
  revision: z.number().int().positive(),
  presetId: z.string().optional(),
  archived: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
const operationFields = { operationId: z.string().uuid() };
export const teacherMessages: Record<string, string> = {
  AI_TEACHER_NOT_FOUND: "未找到这位教师，请重新选择。",
  AI_TEACHER_CHANGED: "教师配置已变化，请刷新并重新选择教师，再核对发送预览。",
  AI_TEACHER_UNAVAILABLE: "这位教师已停用或删除，请选择其他教师。",
  AI_TEACHER_STATE_INVALID: "教师配置暂时无法读取，请保留本机数据后重新打开。",
  AI_TEACHER_MODEL_NOT_FOUND:
    "默认模型已移除，请重新选择模型，或使用“跟随对话选择”。",
  AI_TEACHER_SENSITIVE_INPUT:
    "教学要求中检测到密钥格式，请将模型密钥填在“AI 模型设置”中。",
};
export function teacherService(
  store: ReturnType<typeof createStore>,
  vaultKey: Buffer,
  providerExists: (id: string) => boolean,
) {
  const rows = store.scope<{ id: string; encrypted: string }>(
    "ai.private.teachers",
  );
  const receipts = store.scope<{
    id: string;
    kind: string;
    hash: string;
    teacherId: string;
  }>("ai.private.teacher_operations");
  const aad = (id: string) => "DULI_TEACHER_PROFILE_V1/" + id;
  function decode(row: { id: string; encrypted: string }): TeacherProfile {
    try {
      const value = profileSchema.parse(
        JSON.parse(unseal(row.encrypted, vaultKey, aad(row.id))),
      );
      if (value.id !== row.id) throw Error();
      return value;
    } catch {
      throw Error("AI_TEACHER_STATE_INVALID");
    }
  }
  function get(id: string) {
    z.string().uuid().parse(id);
    const row = rows.get(id);
    if (!row) throw Error("AI_TEACHER_NOT_FOUND");
    return decode(row);
  }
  function put(profile: TeacherProfile) {
    rows.put(profile.id, {
      id: profile.id,
      encrypted: seal(JSON.stringify(profile), vaultKey, aad(profile.id)),
    });
    return profile;
  }
  store.transaction(() => {
    for (const preset of teacherPresets)
      if (!rows.get(preset.id)) {
        const at = new Date().toISOString();
        put({
          ...preset,
          revision: 1,
          archived: false,
          createdAt: at,
          updatedAt: at,
        });
      }
  });
  function checkInput(value: z.infer<typeof teacherInputSchema>) {
    if (/sk-[A-Za-z0-9-]{12,}/.test(JSON.stringify(value)))
      throw Error("AI_TEACHER_SENSITIVE_INPUT");
    if (value.providerId && !providerExists(value.providerId))
      throw Error("AI_TEACHER_MODEL_NOT_FOUND");
  }
  function mutate(
    kind: string,
    id: string | undefined,
    input: { operationId: string; revision?: number },
    change: (current?: TeacherProfile) => TeacherProfile,
  ) {
    const digest = createHmac("sha256", vaultKey)
      .update("DULI_TEACHER_OPERATION_V1\0")
      .update(JSON.stringify({ kind, id, input }))
      .digest("hex");
    return store.transaction(() => {
      const previous = receipts.get(input.operationId);
      if (previous) {
        if (previous.kind !== kind || previous.hash !== digest)
          throw Error("IDEMPOTENCY_CONFLICT");
        return get(previous.teacherId);
      }
      const current = id ? get(id) : undefined;
      if (current && current.revision !== input.revision)
        throw Error("AI_TEACHER_CHANGED");
      const value = change(current);
      put(value);
      receipts.put(input.operationId, {
        id: input.operationId,
        kind,
        hash: digest,
        teacherId: value.id,
      });
      return value;
    });
  }
  return {
    list(includeArchived = false) {
      return rows
        .all()
        .map(decode)
        .filter((profile) => includeArchived || !profile.archived);
    },
    create(raw: unknown) {
      const input = teacherInputSchema.extend(operationFields).parse(raw);
      const { operationId, ...value } = input;
      return mutate("create", undefined, input, () => {
        checkInput(value);
        const at = new Date().toISOString();
        return {
          ...value,
          id: randomUUID(),
          revision: 1,
          archived: false,
          createdAt: at,
          updatedAt: at,
        };
      });
    },
    update(id: string, raw: unknown) {
      const input = teacherInputSchema
        .extend({ ...operationFields, revision: z.number().int().positive() })
        .parse(raw);
      const { operationId, revision, ...value } = input;
      return mutate("update", id, input, (current) => {
        if (!current || current.archived) throw Error("AI_TEACHER_UNAVAILABLE");
        checkInput(value);
        return {
          ...current,
          ...value,
          revision: current.revision + 1,
          updatedAt: new Date().toISOString(),
        };
      });
    },
    archive(id: string, raw: unknown) {
      const input = z
        .strictObject({
          ...operationFields,
          revision: z.number().int().positive(),
        })
        .parse(raw);
      return mutate("archive", id, input, (current) => {
        if (!current) throw Error("AI_TEACHER_NOT_FOUND");
        return {
          ...current,
          archived: true,
          revision: current.revision + 1,
          updatedAt: new Date().toISOString(),
        };
      });
    },
    restore(id: string, raw: unknown) {
      const input = z
        .strictObject({
          ...operationFields,
          revision: z.number().int().positive(),
        })
        .parse(raw);
      return mutate("restore", id, input, (current) => {
        if (!current) throw Error("AI_TEACHER_NOT_FOUND");
        return {
          ...current,
          archived: false,
          revision: current.revision + 1,
          updatedAt: new Date().toISOString(),
        };
      });
    },
    binding(id: string, revision: number): TeacherBinding {
      const value = get(id);
      if (value.archived || !value.enabled)
        throw Error("AI_TEACHER_UNAVAILABLE");
      if (value.revision !== revision) throw Error("AI_TEACHER_CHANGED");
      return {
        id: value.id,
        revision: value.revision,
        name: value.name,
        description: value.description,
        instructions: value.instructions,
        mode: value.mode,
        providerId: value.providerId,
      };
    },
  };
}
