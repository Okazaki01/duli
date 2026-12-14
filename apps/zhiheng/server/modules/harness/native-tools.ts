import { randomUUID, createHash } from 'node:crypto';
import {resolveRulePair,comparisonSchema} from '../../../shared/rule-comparison';
import {retrievalQuerySchema,type RetrievalQuery,type RetrievalResult} from '../../../shared/ai-contracts';
import { z } from 'zod';
import type { createStore } from '../../storage';
import type { workflowsService } from '../workflows';
import type { StudyHubSnapshot } from '../../../shared/hub-contracts';
import type { CoreSnapshot } from '../../../shared/learning-core';
import { seal, unseal } from '../model-gateway/security';

import {hitKey,shareableMemory,type LearningMemory} from '../learning-context';
import type {LearningMemoryEvent} from '../../../shared/neurons';

export type NativeToolContext = { memoryEvent?:LearningMemoryEvent; memoryHits?:Set<string>; sessionId: string; invocationId: string; projectId: string | null; assertActive(): void };
export const nativeToolMessages: Record<string, string> = {
  DULI_WORKFLOW_SCOPE: '请选择当前项目内的工作流。',
  DULI_LESSON_NOT_FOUND: '这张学习卡片当前不可用，请重新查找。',
};
const listInput = z.strictObject({query: z.string().trim().max(100).default(''), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(20).default(12)});
export function nativeToolService(store: ReturnType<typeof createStore>, key: Buffer, ports: {
  workflows(): Pick<ReturnType<typeof workflowsService>, 'definition' | 'listDefinitions' | 'previewRun' | 'createRun'>;
  study(): StudyHubSnapshot;
  memory?:LearningMemory;
  searchTextbook?(query:RetrievalQuery):Promise<RetrievalResult>;
  learning?(): Pick<CoreSnapshot, 'year' | 'statistics'>;
}) {
  const requests = store.scope<{id: string; encrypted: string}>('harness.private.native_workflow_requests');
  function workflow(id: string, context: NativeToolContext) {
    const value = ports.workflows().definition(id);
    if (value.projectId !== context.projectId) throw Error('DULI_WORKFLOW_SCOPE');
    return value;
  }
  function paginate<T>(items: T[], value: z.infer<typeof listInput>) {
    return {items: items.slice(value.offset, value.offset + value.limit), total: items.length,
      nextOffset: value.offset + value.limit < items.length ? value.offset + value.limit : null};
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
