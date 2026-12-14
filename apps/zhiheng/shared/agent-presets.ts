import {z} from 'zod';
import {allNativeTools} from './harness-tools';

export const presetTools = ['session_info', ...allNativeTools.map(t=>t.name), 'draft_create'];
export const presetIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const presetFields = z.strictObject({
  name:z.string().trim().min(1).max(60),
  description:z.string().trim().max(220),
  instructions:z.string().trim().min(1).max(8000),
  tools:z.array(z.string().refine(n=>presetTools.includes(n))).max(presetTools.length)
    .refine(names=>new Set(names).size===names.length && names.includes('session_info')),
});
export const presetFile = presetFields.extend({id:presetIdSchema,revision:z.number().int().positive()});
export type AgentPreset = z.infer<typeof presetFile>;
export type PresetSnapshot = AgentPreset & {digest:string};
export type PresetLibrary = {presets:PresetSnapshot[];defaultId:string;directory:string;invalidFiles:string[]};
export const firstEditionPresets:AgentPreset[]=[
  {id:'study-qa',revision:1,name:'学习问答',description:'讲清一个考点，需要时查知识卡或教材原页。',
    instructions:'直接回答中国 CPA 学习问题，给出适用条件和例子。需要教材依据时使用授予的检索工具，标注教材版本和 PDF 页。区分已有证据与推断。',
    tools:['session_info','duli_lesson_list','duli_lesson_read','duli_textbook_search']},
  {id:'question-analysis',revision:1,name:'题目拆解',description:'拆解题设、计算与选项，分别核对原题和新版依据。',
    instructions:'先按题设独立推演，再定位关键条件、计算或分录，说明选项原因。涉及旧题时分别列出原题时点和新版时点的结论、来源和适用日期。仅对有依据的一侧给出确定结论，缺少来源应指出。不得编造真题、条款或页码。',
    tools:['session_info','duli_lesson_read','duli_textbook_search','duli_rule_compare']},
  {id:'mistake-review',revision:1,name:'错题复盘',description:'从选中的作答定位第一个错误，再练一道针对性变式。',
    instructions:'围绕用户选中的作答，对照题设找出第一个可以核验的错误，引用学生的具体步骤，区分计算、概念和表述问题。给出修正及一道明确标为原创练习的变式。没有作答时先请用户提供，观察与推测分别说明。',
    tools:['session_info','duli_lesson_list','duli_lesson_read','duli_textbook_search','duli_rule_compare']},
];

export const builtInPresets:AgentPreset[]=firstEditionPresets.map(p=>({...p,revision:2,
  tools:[...p.tools,'duli_memory_search','duli_memory_read','duli_memory_remember']}));
