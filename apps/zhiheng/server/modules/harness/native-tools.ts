import { randomUUID, createHash } from 'node:crypto';
import {resolveRulePair,comparisonSchema} from '../../../shared/rule-comparison';
import {retrievalQuerySchema,type RetrievalQuery,type RetrievalResult} from '../../../shared/ai-contracts';
import { z } from 'zod';
import type { createStore } from '../../storage';
import type { workflowsService } from '../workflows';
import type { StudyHubSnapshot } from '../../../shared/hub-contracts';
import type { CoreSnapshot } from '../../../shared/learning-core';
import type { Note, Task } from '../../../shared/contracts';
import { seal, unseal } from '../model-gateway/security';

import {hitKey,shareableMemory,type LearningMemory} from '../learning-context';
import type {LearningMemoryEvent} from '../../../shared/neurons';

export type NativeToolContext = { memoryEvent?:LearningMemoryEvent; memoryHits?:Set<string>; sessionId: string; invocationId: string; projectId: string | null; assertActive(): void };
export const nativeToolMessages: Record<string, string> = {
  DULI_WORKFLOW_SCOPE: '请选择当前项目内的工作流。',
  DULI_WORKFLOW_RUN_SCOPE: '请选择当前项目内的工作流运行记录。',
  DULI_LESSON_NOT_FOUND: '这张学习卡片当前不可用，请重新查找。',
  DULI_NOTE_NOT_FOUND: '找不到这条个人学习笔记，请重新查找。',
  DULI_ASSET_UNAVAILABLE: '本机资产中心当前不可用，请稍后再试。',
  DULI_PORT_UNAVAILABLE: '当前运行环境未挂载该原生工具服务。',
};
const subjectSchema = z.enum(['accounting', 'audit', 'finance', 'strategy', 'law', 'tax']);
const listInput = z.strictObject({query: z.string().trim().max(100).default(''), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(20).default(12)});

export type NativeAssetsPort = {
  listAssetEntries(query: string, offset: number, limit: number): Promise<{items: {assetId: string; versionId: string; name: string; revision: number; mime: string; category?: string; subject?: string; available: boolean}[]; nextOffset: number | null}>;
  readAsset(assetId: string, versionId?: string): Promise<{assetId: string; versionId: string; revision: number; mime: string; title: string; version: string; content: string; sourceDigest: string; excerpt: boolean}>;
  importTextAsset(input: {operationId: string; assetId?: string; expectedRevision?: number; name: string; filename: string; content: string; mime: string; category: string; subject?: string; year?: number; tags?: string[]}): Promise<{assetId: string; versionId: string; revision: number; name: string; filename: string; mime: string; bytes: number; sha256: string}>;
};

export type NativeKnowledgePort = {
  all(): Note[];
  get(id: string): Note | undefined;
  save(input: unknown, id?: string): Note;
};

export type NativeTasksPort = {
  tasks(): Task[];
  addTask(input: unknown): Task;
};

export function nativeToolService(store: ReturnType<typeof createStore>, key: Buffer, ports: {
  workflows(): Pick<ReturnType<typeof workflowsService>, 'definition' | 'listDefinitions' | 'previewRun' | 'createRun'> & Partial<Pick<ReturnType<typeof workflowsService>, 'template' | 'create' | 'reviewRows' | 'runView'>>;
  study(): StudyHubSnapshot;
  memory?:LearningMemory;
  searchTextbook?(query:RetrievalQuery):Promise<RetrievalResult>;
  learning?(): Pick<CoreSnapshot, 'year' | 'statistics'>;
  coreSnapshot?(): CoreSnapshot;
  assets?(): NativeAssetsPort | undefined;
  knowledge?: NativeKnowledgePort;
  tasks?: NativeTasksPort;
}) {
  const requests = store.scope<{id: string; encrypted: string}>('harness.private.native_workflow_requests');
  function workflow(id: string, context: NativeToolContext) {
    const value = ports.workflows().definition(id);
    if (value.projectId !== context.projectId) throw Error('DULI_WORKFLOW_SCOPE');
    return value;
  }
  function paginate<T>(items: T[], value: {offset: number; limit: number}) {
    return {items: items.slice(value.offset, value.offset + value.limit), total: items.length,
      nextOffset: value.offset + value.limit < items.length ? value.offset + value.limit : null};
  }
  function deterministicOperationId(context: NativeToolContext, namespace: string) {
    const hex = createHash('sha256').update(`${namespace}\0${context.sessionId}\0${context.invocationId}`).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }
  return {
    async invoke(name: string, raw: unknown, context: NativeToolContext): Promise<unknown> {
      context.assertActive();
      if(name.startsWith('duli_memory_')){
        const memory=ports.memory,event=context.memoryEvent,known=context.memoryHits;
        if(!memory||!event||!known)throw Error('LEARNING_MEMORY_SCOPE');
        if(name==='duli_memory_search'){
          const {query}=z.strictObject({query:z.string().trim().min(2).max(240)}).parse(raw);
          const items=memory.search(query,{project:context.projectId??'',limit:4,excludeOwner:event.ownerId}).filter(shareableMemory);
          for(const h of items)known.add(hitKey(h.id,h.turnId));
          return {items};
        }
        if(name==='duli_memory_read'){
          const {id,turnId}=z.strictObject({id:z.string().min(1).max(256),turnId:z.string().min(1).max(160).optional()}).parse(raw);
          if(!known.has(hitKey(id,turnId)))throw Error('LEARNING_MEMORY_SCOPE');
          const item=memory.read(id,turnId);if(!item)throw Error('LEARNING_MEMORY_NOT_FOUND');if(!shareableMemory(item))throw Error('SENSITIVE_INPUT_BLOCKED');
          return {item};
        }
        if(name==='duli_memory_remember'){
          const {quote}=z.strictObject({quote:z.string().min(1).max(1600)}).parse(raw);
          const saved=memory.remember(event,quote);
          return {saved:true,id:saved.id,turnId:saved.turnId,quote};
        }
        throw Error('HARNESS_TOOLSET_MISMATCH');
      }

      /* ---------- Workflow Native Tools (Restored + Expanded) ---------- */
      if (name === 'duli_workflow_list') {
        const value = listInput.parse(raw);
        const items = ports.workflows().listDefinitions().filter(item => item.projectId === context.projectId && item.title.toLowerCase().includes(value.query.toLowerCase()))
          .map(item => ({id: item.id, title: item.title, revision: item.revision, mode: item.mode, nodes: item.nodes.length}));
        return paginate(items, value);
      }
      if (name === 'duli_workflow_read') {
        const value = z.strictObject({workflowId: z.string().uuid()}).parse(raw);
        return workflow(value.workflowId, context);
      }
      if (name === 'duli_workflow_start') {
        const value = z.strictObject({workflowId: z.string().uuid(), revision: z.number().int().positive()}).parse(raw);
        const definition = workflow(value.workflowId, context);
        if (definition.revision !== value.revision) throw Error('WORKFLOW_CHANGED');
        const id = createHash('sha256').update(context.sessionId + '\0' + context.invocationId).digest('hex');
        const inputHash = createHash('sha256').update(JSON.stringify(value)).digest('hex');
        const previous = requests.get(id);
        let prepared: {inputHash: string; request: {previewId: string; payloadHash: string; operationId: string; acknowledge: true}};
        if (previous) {
          prepared = JSON.parse(unseal(previous.encrypted, key, id));
          if (prepared.inputHash !== inputHash) throw Error('IDEMPOTENCY_CONFLICT');
        } else {
          const preview = await ports.workflows().previewRun(value.workflowId, {revision: value.revision});
          context.assertActive();
          prepared = {inputHash, request: {previewId: preview.id, payloadHash: preview.payloadHash, operationId: randomUUID(), acknowledge: true}};
          requests.put(id, {id, encrypted: seal(JSON.stringify(prepared), key, id)});
        }
        const result = await ports.workflows().createRun(value.workflowId, prepared.request, context.assertActive);
        return {runId: result.run.id, workflowId: result.run.workflowId, title: result.run.title,
          status: result.status, readyNodeIds: result.readyNodeIds, notice: '已创建待执行运行。请在工作流继续启动节点，尚未执行模型节点。'};
      }
      if (name === 'duli_workflow_create') {
        const value = z.strictObject({
          title: z.string().trim().min(2).max(100),
          goal: z.string().trim().min(2).max(600),
          sourceText: z.string().max(600).default(''),
        }).parse(raw);
        const wf = ports.workflows();
        if (!wf.template || !wf.create) throw Error('DULI_PORT_UNAVAILABLE');
        const id = createHash('sha256').update('workflow_create\0' + context.sessionId + '\0' + context.invocationId).digest('hex');
        const inputHash = createHash('sha256').update(JSON.stringify({ ...value, projectId: context.projectId })).digest('hex');
        const previous = requests.get(id);
        let prepared: { inputHash: string; payload: Record<string, unknown> };
        if (previous) {
          prepared = JSON.parse(unseal(previous.encrypted, key, id));
          if (prepared.inputHash !== inputHash) throw Error('IDEMPOTENCY_CONFLICT');
        } else {
          const tpl = wf.template({ title: value.title, goal: value.goal, sourceText: value.sourceText, projectId: context.projectId });
          prepared = { inputHash, payload: { ...tpl, operationId: randomUUID() } };
          requests.put(id, { id, encrypted: seal(JSON.stringify(prepared), key, id) });
        }
        const created = wf.create(prepared.payload);
        return {
          workflowId: created.id,
          title: created.title,
          revision: created.revision,
          mode: created.mode,
          nodes: created.nodes.map(n => ({ id: n.id, title: n.title, kind: n.kind })),
          notice: '已在当前项目创建三步工作流模板（生成候选 → 审查候选 → 人工核验），可在工作流画布中调整或创建运行。',
        };
      }
      if (name === 'duli_workflow_runs') {
        const value = z.strictObject({
          workflowId: z.string().uuid().optional(),
          offset: z.number().int().min(0).default(0),
          limit: z.number().int().min(1).max(20).default(12),
        }).parse(raw);
        const wf = ports.workflows();
        if (!wf.reviewRows) throw Error('DULI_PORT_UNAVAILABLE');
        const projectWorkflowIds = new Set(
          wf.listDefinitions().filter(item => item.projectId === context.projectId).map(item => item.id),
        );
        const rows = wf.reviewRows().rows.filter(row => {
          if (!projectWorkflowIds.has(row.run.workflowId)) return false;
          if (value.workflowId && row.run.workflowId !== value.workflowId) return false;
          return true;
        }).map(row => ({
          runId: row.run.id,
          workflowId: row.run.workflowId,
          title: row.run.title,
          definitionRevision: row.run.definitionRevision,
          mode: row.run.mode,
          status: row.status,
          createdAt: row.run.createdAt,
          cancelled: row.run.cancelled,
          readyNodes: row.nodes.filter(n => n.canPrepare || n.canReview).map(n => ({ id: n.id, title: n.title })),
        }));
        return paginate(rows, value);
      }
      if (name === 'duli_workflow_run_detail') {
        const value = z.strictObject({ runId: z.string().uuid() }).parse(raw);
        const wf = ports.workflows();
        if (!wf.runView) throw Error('DULI_PORT_UNAVAILABLE');
        const detail = wf.runView(value.runId);
        if (detail.definition.projectId !== context.projectId) throw Error('DULI_WORKFLOW_RUN_SCOPE');
        return {
          run: detail.run,
          status: detail.status,
          readyNodeIds: detail.readyNodeIds,
          nodes: detail.nodes.map(n => ({
            id: n.node.id,
            title: n.node.title,
            kind: n.node.kind,
            status: n.status,
            reason: n.reason,
            canPrepare: n.canPrepare,
            canReview: n.canReview,
            reviewDecision: n.review?.decision,
          })),
        };
      }

      /* ---------- Asset & Personal Notes Native Tools ---------- */
      if (name === 'duli_asset_list') {
        const value = listInput.parse(raw);
        const assets = ports.assets?.();
        if (!assets) throw Error('DULI_ASSET_UNAVAILABLE');
        const result = await assets.listAssetEntries(value.query, value.offset, value.limit);
        context.assertActive();
        return result;
      }
      if (name === 'duli_asset_read') {
        const value = z.strictObject({
          assetId: z.string().uuid(),
          versionId: z.string().uuid().optional(),
          offset: z.number().int().min(0).max(500000).default(0),
          maxChars: z.number().int().min(200).max(12000).default(6000),
        }).parse(raw);
        const assets = ports.assets?.();
        if (!assets) throw Error('DULI_ASSET_UNAVAILABLE');
        const loaded = await assets.readAsset(value.assetId, value.versionId);
        context.assertActive();
        const totalChars = loaded.content.length;
        const slice = loaded.content.slice(value.offset, value.offset + value.maxChars);
        return {
          assetId: loaded.assetId,
          versionId: loaded.versionId,
          revision: loaded.revision,
          title: loaded.title,
          mime: loaded.mime,
          excerpt: loaded.excerpt,
          totalChars,
          offset: value.offset,
          nextOffset: value.offset + slice.length < totalChars ? value.offset + slice.length : null,
          content: slice,
          sourceDigest: loaded.sourceDigest,
        };
      }
      if (name === 'duli_asset_import_text') {
        const value = z.strictObject({
          name: z.string().trim().min(1).max(180),
          filename: z.string().trim().min(1).max(180),
          content: z.string().min(1).max(200000),
          mime: z.enum(['text/markdown', 'text/plain', 'text/csv', 'application/json']).default('text/markdown'),
          category: z.enum(['document', 'knowledge', 'question', 'sheet', 'ai']).default('document'),
          subject: z.string().trim().max(80).optional(),
          year: z.number().int().min(1990).max(2100).optional(),
          tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
          assetId: z.string().uuid().optional(),
          expectedRevision: z.number().int().min(0).optional(),
        }).parse(raw);
        const assets = ports.assets?.();
        if (!assets) throw Error('DULI_ASSET_UNAVAILABLE');
        const operationId = deterministicOperationId(context, 'asset_import_text');
        const imported = await assets.importTextAsset({
          operationId,
          name: value.name,
          filename: value.filename,
          content: value.content,
          mime: value.mime,
          category: value.category,
          subject: value.subject,
          year: value.year,
          tags: value.tags,
          assetId: value.assetId,
          expectedRevision: value.expectedRevision,
        });
        context.assertActive();
        return {
          ...imported,
          mode: value.assetId ? 'revised' : 'imported',
          notice: value.assetId ? '已为该本机资产保存修订新版本。' : '已将文本资料导入本机私人资产中心。',
        };
      }
      if (name === 'duli_note_list') {
        const value = z.strictObject({
          query: z.string().trim().max(100).default(''),
          subject: subjectSchema.optional(),
          offset: z.number().int().min(0).default(0),
          limit: z.number().int().min(1).max(20).default(12),
        }).parse(raw);
        if (!ports.knowledge) throw Error('DULI_PORT_UNAVAILABLE');
        const q = value.query.toLowerCase();
        const items = ports.knowledge.all()
          .filter(n => (!value.subject || n.subject === value.subject) && (!q || n.title.toLowerCase().includes(q) || n.content.toLowerCase().includes(q)))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .map(n => ({
            noteId: n.id,
            title: n.title,
            subject: n.subject,
            revision: n.revision ?? 1,
            updatedAt: n.updatedAt,
            preview: n.content.slice(0, 140),
          }));
        return paginate(items, value);
      }
      if (name === 'duli_note_read') {
        const value = z.strictObject({ noteId: z.string().min(1).max(120) }).parse(raw);
        if (!ports.knowledge) throw Error('DULI_PORT_UNAVAILABLE');
        const note = ports.knowledge.get(value.noteId);
        if (!note) throw Error('DULI_NOTE_NOT_FOUND');
        return { noteId: note.id, title: note.title, subject: note.subject, revision: note.revision ?? 1, updatedAt: note.updatedAt, content: note.content };
      }
      if (name === 'duli_note_upsert') {
        const value = z.strictObject({
          noteId: z.string().min(1).max(120).optional(),
          revision: z.number().int().positive().optional(),
          title: z.string().trim().min(1).max(80),
          subject: subjectSchema,
          content: z.string().min(1).max(12000),
        }).parse(raw);
        if (!ports.knowledge) throw Error('DULI_PORT_UNAVAILABLE');
        const operationId = value.noteId ? undefined : deterministicOperationId(context, 'note_create');
        const saved = ports.knowledge.save({
          title: value.title,
          subject: value.subject as Note['subject'],
          content: value.content,
          ...(value.noteId ? { revision: value.revision } : { operationId }),
        }, value.noteId);
        return {
          noteId: saved.id,
          title: saved.title,
          subject: saved.subject,
          revision: saved.revision ?? 1,
          updatedAt: saved.updatedAt,
          action: value.noteId ? 'updated' : 'created',
        };
      }

      /* ---------- Study & Planning Native Tools ---------- */
      if (name === 'duli_textbook_catalog') {
        const value = z.strictObject({ subject: subjectSchema.optional() }).parse(raw);
        const snapshot = ports.coreSnapshot?.();
        if (!snapshot) throw Error('DULI_PORT_UNAVAILABLE');
        const books = snapshot.catalog.books
          .filter(b => !value.subject || b.subject === value.subject)
          .map(b => ({
            bookId: b.id,
            subject: b.subject,
            title: b.title,
            edition: b.edition,
            pages: b.pages,
            chapters: b.chapters.map(c => ({
              id: c.id,
              number: c.number,
              title: c.title,
              startPage: c.startPage,
              endPage: c.endPage,
              estimatedMinutes: c.estimatedMinutes,
            })),
          }));
        return { year: snapshot.year, books };
      }
      if (name === 'duli_mistakes_list') {
        const value = z.strictObject({
          subject: subjectSchema.optional(),
          limit: z.number().int().min(1).max(20).default(12),
        }).parse(raw);
        const snapshot = ports.coreSnapshot?.();
        if (!snapshot) throw Error('DULI_PORT_UNAVAILABLE');
        const due = snapshot.reviewQueue
          .filter(r => !value.subject || r.question.unit === value.subject)
          .slice(0, value.limit)
          .map(r => ({
            attemptId: r.id,
            questionId: r.question.id,
            subject: r.question.unit,
            title: r.question.title,
            nextReviewDate: r.nextReviewDate,
            reviewLevel: r.reviewLevel,
            objectiveScore: r.objectiveScore,
            objectiveMax: r.objectiveMax,
            wrongReason: r.wrongReason ?? null,
          }));
        return { dueReviews: snapshot.statistics.dueReviews, totalMatched: due.length, items: due };
      }
      if (name === 'duli_plan_list') {
        const value = z.strictObject({
          subject: subjectSchema.optional(),
          done: z.boolean().optional(),
          offset: z.number().int().min(0).default(0),
          limit: z.number().int().min(1).max(20).default(12),
        }).parse(raw);
        if (!ports.tasks) throw Error('DULI_PORT_UNAVAILABLE');
        const items = ports.tasks.tasks()
          .filter(t => (!value.subject || t.subject === value.subject) && (value.done === undefined || t.done === value.done))
          .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
        return paginate(items, value);
      }
      if (name === 'duli_plan_add') {
        const value = z.strictObject({
          title: z.string().trim().min(1).max(80),
          subject: subjectSchema,
          dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          minutes: z.number().int().min(5).max(600),
        }).parse(raw);
        if (!ports.tasks) throw Error('DULI_PORT_UNAVAILABLE');
        const task = ports.tasks.addTask(value);
        return { task, notice: '已添加到本机学习计划待办。' };
      }

      if (name==='duli_rule_compare') {
        const data=comparisonSchema.parse(raw);
        if(data.topic==='manual')throw Error('DULI_RULE_TOPIC_INVALID');
        return resolveRulePair(data);
      }
      if (name==='duli_textbook_search'){
        const v=z.strictObject({subject:retrievalQuerySchema.shape.subjects.element, query:retrievalQuerySchema.shape.query,year:retrievalQuerySchema.shape.year}).parse(raw);
        if(!ports.searchTextbook)throw Error('KNOWLEDGE_SOURCE_UNAVAILABLE');
        const result=await ports.searchTextbook({query:v.query,subjects:[v.subject],year:v.year,limit:3,strategy:'hybrid'});
        context.assertActive();
        return {notice:result.notice,evidence:result.evidence.map(({id,bookTitle,bookId,year,pdfPage,text,sourceSha256,quality})=>({id,bookTitle,bookId,year,pdfPage,text,sourceSha256,quality}))};
      }
      const study = ports.study();
      if (name === 'duli_study_progress') {
        z.strictObject({}).parse(raw);
        return {learning: ports.learning?.(), knowledgeCards: {completedLessons: study.completedLessons, totalLessons: study.totalLessons,
          subjects: study.subjects, sourceNotice: study.sourceNotice}, recommendations: study.recommendations};
      }
      if (name === 'duli_lesson_list') {
        const value = listInput.parse(raw);
        return paginate(study.lessons.filter(item => item.title.toLowerCase().includes(value.query.toLowerCase())).map(item => ({id: item.id,
          title: item.title, subject: item.subject, completed: study.progress.some(progress => progress.lessonId === item.id && progress.completed)})), value);
      }
      if (name === 'duli_lesson_read') {
        const value = z.strictObject({lessonId: z.string().min(1).max(120)}).parse(raw);
        const lesson = study.lessons.find(item => item.id === value.lessonId);
        if (!lesson) throw Error('DULI_LESSON_NOT_FOUND');
        return {lesson, sourceNotice: study.sourceNotice};
      }
      throw Error('HARNESS_TOOLSET_MISMATCH');
    },
  };
}
