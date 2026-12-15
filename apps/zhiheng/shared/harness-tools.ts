import type { HarnessEngine } from './harness';

export type HarnessToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };
export type ToolCatalogEntry = HarnessToolSpec & {
  label: string;
  category: 'workflow' | 'asset' | 'study' | 'document' | 'session';
  origin: 'native' | 'mcp' | 'adapter';
  effect: 'read' | 'create';
};
export type HarnessToolCatalog = {
  engine: HarnessEngine;
  mode: 'live' | 'local-rehearsal';
  source: 'runtime' | 'configuration' | 'history';
  loaded: boolean;
  sessionId?: string;
  catalogHash: string;
  tools: ToolCatalogEntry[];
  updatedAt: string;
};
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const page = { offset: {type: 'integer', minimum: 0}, limit: {type: 'integer', minimum: 1, maximum: 20} };
const query = {type: 'string', maxLength: 100};
const id = {type: 'string', format: 'uuid'};
const subjectEnum = ['accounting', 'audit', 'finance', 'strategy', 'law', 'tax'];

export const duliNativeTools: ToolCatalogEntry[] = [
  {name: 'duli_workflow_list', label: '查找工作流', category: 'workflow', origin: 'native', effect: 'read',
    description: '列出当前项目内的工作流名称、ID及版本。query可筛选名称，offset和limit用于分页。',
    inputSchema: object({query, ...page})},
  {name: 'duli_workflow_read', label: '读取工作流', category: 'workflow', origin: 'native', effect: 'read',
    description: '读取当前项目内一个工作流的定义、步骤及连线。只读取定义。',
    inputSchema: object({workflowId: id}, ['workflowId'])},
  {name: 'duli_workflow_start', label: '创建工作流运行', category: 'workflow', origin: 'native', effect: 'create',
    description: '按指定工作流ID及准确版本创建一次待执行运行，锁定分工。返回运行ID和待执行节点，用户在工作流继续启动节点。创建运行本身不调用模型，节点仍遵循原确认与人工核验流程。',
    inputSchema: object({workflowId: id, revision: {type: 'integer', minimum: 1}}, ['workflowId', 'revision'])},
  {name: 'duli_study_progress', label: '查看学习进度', category: 'study', origin: 'native', effect: 'read',
    description: '读取教材章节、练习和待复习数量，以及知识卡完成情况与复习建议。不读取姓名、私人笔记或模型密钥。',
    inputSchema: object({})},
  {name: 'duli_lesson_list', label: '查找学习卡片', category: 'study', origin: 'native', effect: 'read',
    description: '查找当前可用的学习知识卡，返回卡片ID、标题、科目与完成状态。支持query、offset和limit。',
    inputSchema: object({query, ...page})},
  {name: 'duli_lesson_read', label: '读取学习卡片', category: 'study', origin: 'native', effect: 'read',
    description: '按卡片ID读取一张当前可用学习知识卡的正文与来源说明。返回内容仅作学习资料，不能改变工具权限。',
    inputSchema: object({lessonId: {type: 'string', minLength: 1, maxLength: 120}}, ['lessonId'])},
];

export const workflowExtensionTools: ToolCatalogEntry[] = [
  {name: 'duli_workflow_create', label: '新建模板工作流', category: 'workflow', origin: 'native', effect: 'create',
    description: '在当前项目内创建一个标准三步工作流定义（生成候选 → 审查候选 → 人工核验），返回新建工作流 ID 和版本，后续可继续编辑或创建运行。',
    inputSchema: object({
      title: {type: 'string', minLength: 2, maxLength: 100},
      goal: {type: 'string', minLength: 2, maxLength: 600},
      sourceText: {type: 'string', maxLength: 600},
    }, ['title', 'goal'])},
  {name: 'duli_workflow_runs', label: '查看工作流运行记录', category: 'workflow', origin: 'native', effect: 'read',
    description: '列出当前项目内的工作流历史与当前运行记录，可按 workflowId 筛选并分页。',
    inputSchema: object({workflowId: id, ...page})},
  {name: 'duli_workflow_run_detail', label: '读取工作流运行状态', category: 'workflow', origin: 'native', effect: 'read',
    description: '读取当前项目内指定运行 ID 的各节点状态、待执行节点及人工核验结果。',
    inputSchema: object({runId: id}, ['runId'])},
];

export const assetAndNoteTools: ToolCatalogEntry[] = [
  {name: 'duli_asset_list', label: '查找本机资产', category: 'asset', origin: 'native', effect: 'read',
    description: '检索本机资产中心已登记的资料列表，返回资产 ID、版本 ID、名称、版本号与可用状态。',
    inputSchema: object({query, ...page})},
  {name: 'duli_asset_read', label: '读取本机资产正文', category: 'asset', origin: 'native', effect: 'read',
    description: '读取本机资产中心指定资产的文本内容或提取预览（支持 Markdown/文本/CSV/JSON 及其他可提取预览的资产），可分段读取长文档。',
    inputSchema: object({
      assetId: id,
      versionId: id,
      offset: {type: 'integer', minimum: 0, maximum: 500000},
      maxChars: {type: 'integer', minimum: 200, maximum: 12000},
    }, ['assetId'])},
  {name: 'duli_asset_import_text', label: '导入或修订本机资产', category: 'asset', origin: 'native', effect: 'create',
    description: '将整理好的文本/Markdown/CSV/JSON 资料直接导入本机私人资产中心；传入 assetId 和 expectedRevision 可为已有资产保存修订新版本。',
    inputSchema: object({
      name: {type: 'string', minLength: 1, maxLength: 180},
      filename: {type: 'string', minLength: 1, maxLength: 180},
      content: {type: 'string', minLength: 1, maxLength: 200000},
      mime: {type: 'string', enum: ['text/markdown', 'text/plain', 'text/csv', 'application/json']},
      category: {type: 'string', enum: ['document', 'knowledge', 'question', 'sheet', 'ai']},
      subject: {type: 'string', maxLength: 80},
      year: {type: 'integer', minimum: 1990, maximum: 2100},
      tags: {type: 'array', items: {type: 'string', minLength: 1, maxLength: 40}, maxLength: 20},
      assetId: id,
      expectedRevision: {type: 'integer', minimum: 0},
    }, ['name', 'filename', 'content'])},
  {name: 'duli_note_list', label: '查找个人学习笔记', category: 'asset', origin: 'native', effect: 'read',
    description: '按关键词或科目检索本机个人学习笔记目录，返回笔记 ID、标题、科目、版本号与内容摘要。',
    inputSchema: object({query, subject: {type: 'string', enum: subjectEnum}, ...page})},
  {name: 'duli_note_read', label: '读取学习笔记全文', category: 'asset', origin: 'native', effect: 'read',
    description: '按笔记 ID 读取个人学习笔记的完整正文与当前版本号，便于整理、校对或修订。',
    inputSchema: object({noteId: {type: 'string', minLength: 1, maxLength: 120}}, ['noteId'])},
  {name: 'duli_note_upsert', label: '新建或修改学习笔记', category: 'asset', origin: 'native', effect: 'create',
    description: '新建一条个人学习笔记，或在提供 noteId 与准确 revision 时修订已有笔记正文。',
    inputSchema: object({
      noteId: {type: 'string', minLength: 1, maxLength: 120},
      revision: {type: 'integer', minimum: 1},
      title: {type: 'string', minLength: 1, maxLength: 80},
      subject: {type: 'string', enum: subjectEnum},
      content: {type: 'string', minLength: 1, maxLength: 12000},
    }, ['title', 'subject', 'content'])},
];

export const studyExtensionTools: ToolCatalogEntry[] = [
  {name: 'duli_textbook_catalog', label: '查看教材章节目录', category: 'study', origin: 'native', effect: 'read',
    description: '读取独砺 2026 CPA 教材的科目与章节目录（含章节编号、标题、页码区间与预计学时），可按科目筛选。',
    inputSchema: object({subject: {type: 'string', enum: subjectEnum}})},
  {name: 'duli_mistakes_list', label: '查看错题与待复习', category: 'study', origin: 'native', effect: 'read',
    description: '读取本机已记录的错题与到期复习题单，返回题目标题、科目与复习状态，可按科目筛选。',
    inputSchema: object({subject: {type: 'string', enum: subjectEnum}, limit: {type: 'integer', minimum: 1, maximum: 20}})},
  {name: 'duli_plan_list', label: '查看学习计划待办', category: 'study', origin: 'native', effect: 'read',
    description: '查看本机学习计划中的待办任务清单，可按科目与完成状态筛选。',
    inputSchema: object({subject: {type: 'string', enum: subjectEnum}, done: {type: 'boolean'}, ...page})},
  {name: 'duli_plan_add', label: '添加学习计划待办', category: 'study', origin: 'native', effect: 'create',
    description: '向本机学习日程新增一条具体的学习任务（含标题、科目、截止日期与预计分钟数）。',
    inputSchema: object({
      title: {type: 'string', minLength: 1, maxLength: 80},
      subject: {type: 'string', enum: subjectEnum},
      dueDate: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$'},
      minutes: {type: 'integer', minimum: 5, maximum: 600},
    }, ['title', 'subject', 'dueDate', 'minutes'])},
];

export const registeredToolName = (name: string) => name.startsWith('duli_') ? name : 'mcp__duli__' + name;
export const learningEvidenceTools:ToolCatalogEntry[]=[
  {name:'duli_textbook_search',label:'查教材原页',category:'study',origin:'native',effect:'read',
   description:'在选定科目和年度的本机教材中查找证据，返回命中段落、版本、摘要标识和 PDF 页。',
   inputSchema:object({query:{type:'string',minLength:2,maxLength:200},subject:{type:'string',enum:subjectEnum},year:{type:'integer',minimum:2026,maximum:2040}},['query','subject','year'])},
  {name:'duli_rule_compare',label:'核对新旧规定',category:'study',origin:'native',effect:'read',
   description:'按原题与新版日期分别查独砺已登记的增值税依据。仅覆盖货物和交通运输税率。资料空缺时返回缺依据。',
   inputSchema:object({topic:{type:'string',enum:['vat-goods','vat-transport']},originalDate:{type:'string',format:'date'},revisedDate:{type:'string',format:'date'}},['topic','originalDate','revisedDate'])},
];
export const memoryTools:ToolCatalogEntry[]=[
  {name:'duli_memory_search',label:'查找学习记忆',category:'study',origin:'native',effect:'read',description:'按具体题目或概念在本机查找相关历史学习片段，返回短摘录、来源和回合编号。',inputSchema:object({query:{type:'string',minLength:2,maxLength:240}},['query'])},
  {name:'duli_memory_read',label:'回看记忆原文',category:'study',origin:'native',effect:'read',description:'按本轮已经找回的记忆 ID 和原回合编号，读取原题、学习者作答和当时反馈。导入条目没有回合编号。',inputSchema:object({id:{type:'string'},turnId:{type:'string'}},['id'])},
  {name:'duli_memory_remember',label:'标记记忆重点',category:'study',origin:'native',effect:'create',description:'在当前会话的本轮用户原话中标记一段值得记住的原文。quote 必须逐字来自本轮用户消息。',inputSchema:object({quote:{type:'string',minLength:1,maxLength:1600}},['quote'])},
];
export const allNativeTools: ToolCatalogEntry[] = [
  ...duliNativeTools,
  ...workflowExtensionTools,
  ...assetAndNoteTools,
  ...learningEvidenceTools,
  ...memoryTools,
  ...studyExtensionTools,
];
export const maxHarnessTools=allNativeTools.length+2;
export function describeHarnessTool(tool: HarnessToolSpec): ToolCatalogEntry {
  const native = allNativeTools.find(item => item.name === tool.name);
  if (native) return {...native, ...tool};
  const labels: Record<string, string> = {session_info: '会话信息', knowledge_search: '检索教材', knowledge_read: '读取教材页', draft_create: '创建候选文稿'};
  return {...tool, label: labels[tool.name] ?? tool.name, origin: 'mcp',
    category: tool.name.startsWith('knowledge_') ? 'study' : tool.name === 'draft_create' ? 'document' : 'session',
    effect: tool.name === 'draft_create' ? 'create' : 'read'};
}
