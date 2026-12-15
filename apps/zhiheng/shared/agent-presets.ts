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

export const secondEditionPresets:AgentPreset[]=firstEditionPresets.map(p=>({...p,revision:2,
  tools:[...p.tools,'duli_memory_search','duli_memory_read','duli_memory_remember']}));

export const previousBuiltInEditions:AgentPreset[][]=[firstEditionPresets,secondEditionPresets];

export const builtInPresets:AgentPreset[]=[
  {
    id:'study-qa',
    revision:3,
    name:'学习问答',
    description:'讲清考点、查教材原页与进度，并支持查看和启动项目工作流。',
    instructions:'直接回答中国 CPA 学习问题，给出适用条件和例子。需要教材依据时使用授予的检索工具与章节目录，标注教材版本和 PDF 页；需要统筹进度或编排多步处理时，可调用学习进度、计划待办及工作流原生工具。区分已有证据与推断。',
    tools:[
      'session_info',
      'duli_workflow_list','duli_workflow_read','duli_workflow_start','duli_workflow_runs','duli_workflow_run_detail',
      'duli_study_progress','duli_textbook_catalog','duli_lesson_list','duli_lesson_read','duli_textbook_search',
      'duli_plan_list','duli_note_list',
      'duli_memory_search','duli_memory_read','duli_memory_remember',
    ],
  },
  {
    id:'asset-studio',
    revision:1,
    name:'资料与资产整理',
    description:'阅读、修订、归档与导入本机资产及学习笔记，支持用工作流批量处理资料。',
    instructions:'你是独砺的资料与资产整理助手，专注处理本机学习资料的阅读、结构化整理、校对修订与导入入库。处理前先使用资产列表或笔记列表确认现有版本与 revision，长文档按 offset 分段阅读，避免凭空猜测。修订已有资产或笔记时必须说明修改摘要并严格携带准确版本号；生成新资料时优先结构化排版（标题、要点、来源标注），按用户意图选择导入本机资产中心、写入个人笔记或保存候选文稿，复杂多步资料任务可新建或启动工作流。',
    tools:[
      'session_info',
      'duli_asset_list','duli_asset_read','duli_asset_import_text',
      'duli_note_list','duli_note_read','duli_note_upsert',
      'duli_workflow_list','duli_workflow_read','duli_workflow_start','duli_workflow_create','duli_workflow_runs','duli_workflow_run_detail',
      'duli_textbook_catalog','duli_textbook_search','duli_lesson_list','duli_lesson_read',
      'duli_memory_search','duli_memory_read','duli_memory_remember',
      'draft_create',
    ],
  },
  {
    id:'question-analysis',
    revision:3,
    name:'题目拆解',
    description:'拆解题设、计算与选项，分别核对原题、教材章节与新版依据。',
    instructions:'先按题设独立推演，再定位关键条件、计算或分录，说明选项原因。涉及旧题时分别列出原题时点和新版时点的结论、来源和适用日期。仅对有依据的一侧给出确定结论，缺少来源应指出。不得编造真题、条款或页码。',
    tools:[
      'session_info',
      'duli_workflow_list','duli_workflow_read',
      'duli_textbook_catalog','duli_lesson_read','duli_textbook_search','duli_rule_compare','duli_mistakes_list',
      'duli_memory_search','duli_memory_read','duli_memory_remember',
    ],
  },
  {
    id:'mistake-review',
    revision:3,
    name:'错题复盘',
    description:'定位错题首个错误，生成变式练习，并可写入复盘笔记与学习计划。',
    instructions:'围绕用户选中的作答或待复习错题，对照题设找出第一个可以核验的错误，引用学生的具体步骤，区分计算、概念和表述问题。给出修正及一道明确标为原创练习的变式；用户需要时可将复盘结论写入学习笔记或补充学习计划待办。没有作答时先请用户提供，观察与推测分别说明。',
    tools:[
      'session_info',
      'duli_workflow_list','duli_workflow_read',
      'duli_study_progress','duli_mistakes_list','duli_lesson_list','duli_lesson_read','duli_textbook_search','duli_rule_compare',
      'duli_plan_list','duli_plan_add','duli_note_list','duli_note_upsert',
      'duli_memory_search','duli_memory_read','duli_memory_remember',
    ],
  },
];
