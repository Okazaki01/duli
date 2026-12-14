import { z } from "zod";
import { aiModes } from "./ai-contracts";

export const teacherInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(40),
  description: z.string().trim().max(160),
  instructions: z.string().trim().min(1).max(4000),
  mode: z.enum(aiModes),
  providerId: z.string().uuid().nullable(),
  enabled: z.boolean(),
});
export type TeacherInput = z.infer<typeof teacherInputSchema>;
export type TeacherProfile = TeacherInput & {
  id: string;
  revision: number;
  presetId?: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
};
export type TeacherBinding = Pick<
  TeacherProfile,
  | "id"
  | "revision"
  | "name"
  | "description"
  | "instructions"
  | "mode"
  | "providerId"
>;
export const teacherModes = [
  { id: "concept", name: "概念讲解" },
  { id: "socratic", name: "启发提问" },
  { id: "reviewer", name: "思路复盘" },
  { id: "planner", name: "学习规划" },
] as const;
export const teacherPresets: (TeacherInput & {
  id: string;
  presetId: string;
})[] = [
  {
    id: "d0580001-0000-4000-8000-000000000001",
    presetId: "foundation",
    name: "基础讲解老师",
    description: "从零开始，先讲概念，再看例子。",
    instructions:
      "面向零基础学习者，用常见语言解释术语。先说明概念与适用条件，再给简短例子，最后留一个自查问题。",
    mode: "concept",
    providerId: null,
    enabled: true,
  },
  {
    id: "d0580001-0000-4000-8000-000000000002",
    presetId: "socratic",
    name: "启发提问老师",
    description: "逐步提问，引导你说出自己的推理。",
    instructions:
      "每次聚焦一个关键问题，先了解学习者的理解，再逐步提示。发现错误时指出具体依据，避免一次给出过多新概念。",
    mode: "socratic",
    providerId: null,
    enabled: true,
  },
  {
    id: "d0580001-0000-4000-8000-000000000003",
    presetId: "reviewer",
    name: "复盘老师",
    description: "检查思路、条件和容易遗漏的地方。",
    instructions:
      "围绕学习者给出的解题思路，按条件、方法、结论逐项核对。明确指出正确部分、待补依据和下一次练习重点。",
    mode: "reviewer",
    providerId: null,
    enabled: true,
  },
  {
    id: "d0580001-0000-4000-8000-000000000004",
    presetId: "planner",
    name: "备考规划老师",
    description: "结合已选择的学习信息，安排可执行的小目标。",
    instructions:
      "根据本次已选择的学习信息提出可执行的阶段目标。把任务拆成适量步骤，给出复习安排和检查点，提醒学习者确认后再保存计划。",
    mode: "planner",
    providerId: null,
    enabled: true,
  },
];
