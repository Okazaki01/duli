import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { createStore } from '../../storage';
import type { contentWorkshopService } from './index';
import type { p2Service } from '../p2/index';
import { contentPackSchema, type ContentPack } from '../../../shared/p2-contracts';
import type { WorkshopDocument, WorkshopSection } from '../../../shared/content-workshop';
import {
  workshopLearningPackInputSchema,
  type WorkshopLearningPackInput,
  type WorkshopLearningPackPreview,
  type WorkshopLearningPackFile,
} from '../../../shared/workshop-learning-pack';

export const workshopLearningPackMessages: Record<string, string> = {
  WORKSHOP_PACK_SECTION_MISSING: '所选章节已变化，请重新选择并预览。',
  WORKSHOP_PACK_LESSON_INCOMPLETE: '请为每个所选章节填写讲解稿和参考答案，再生成学习包。',
  WORKSHOP_PACK_SOURCE_INVALID: '章节引用与来源快照不一致，请先在工坊核对来源。',
  WORKSHOP_PACK_PREVIEW_CHANGED: '文稿或学习包信息已变化，请重新预览。',
  WORKSHOP_PACK_RESULT_MISSING: '原学习包已不在课程库中，请先核对已有版本。',
};

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const confirmationSchema = z.strictObject({
  input: workshopLearningPackInputSchema,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  acknowledge: z.literal(true),
});

function lessonBody(section: WorkshopSection, document: WorkshopDocument) {
  const parts = [section.body];
  if (section.table) {
    parts.push([section.table.headers, ...section.table.rows].map(row => row.join(' / ')).join('\n'));
  }
  for (const citation of section.citations) {
    const source = document.sources.find(item => item.id === citation.sourceId);
    if (!source || !source.text.includes(citation.quote)) throw Error('WORKSHOP_PACK_SOURCE_INVALID');
    parts.push(`引用原文\n${citation.quote}\n来源 ${source.title}\n${source.locator}\n版本 ${source.version}`);
  }
  return parts.join('\n\n');
}

export function workshopContentPack(document: WorkshopDocument, input: WorkshopLearningPackInput): ContentPack {
  if (document.revision !== input.revision) throw Error('WORKSHOP_CHANGED');
  const selected = new Set(input.sectionIds);
  const sections = document.content.sections.filter(section => selected.has(section.id));
  if (sections.length !== selected.size) throw Error('WORKSHOP_PACK_SECTION_MISSING');
  if (sections.some(section => !section.notes.trim() || !section.answer.trim())) {
    throw Error('WORKSHOP_PACK_LESSON_INCOMPLETE');
  }
  const citedIds = new Set(sections.flatMap(section => section.citations.map(citation => citation.sourceId)));
  const references = document.sources.filter(source => citedIds.has(source.id))
    .map(source => `${source.title}；${source.locator}；版本 ${source.version}`);
  const locator = [`独砺内容工坊文稿 ${document.id}，第${document.revision}版`, ...references].join('\n');
  const pack = contentPackSchema.parse({
    formatVersion: 1,
    systemId: 'CN_CPA',
    id: 'workshop-' + document.id,
    version: input.version,
    title: document.content.title,
    year: input.year,
    syllabus: { status: 'unverified', version: '', source: '作者自编材料，目标年度大纲待核对' },
    regulationAsOf: input.regulationAsOf,
    source: {
      author: input.author,
      title: document.content.title,
      locator,
      rights: input.rights,
      rightsStatement: input.rightsStatement,
    },
    review: {
      status: 'unreviewed',
      reviewer: '',
      scope: `内容来自工坊文稿第${document.revision}版的所选章节，需专业审定；来源和权利为作者声明。`,
    },
    coverage: [{ unit: input.unit, covered: [...new Set(sections.map(section => section.title))], gaps: input.gaps }],
    lessons: sections.map(section => ({
      id: section.id,
      unit: input.unit,
      chapter: section.title,
      knowledgePoint: section.title,
      relatedIds: [],
      title: section.title,
      minutes: input.minutesPerLesson,
      body: lessonBody(section, document),
      example: section.notes,
      referenceAnswer: [section.answer, section.explanation].filter(Boolean).join('\n\n'),
    })),
  });
  if (Buffer.byteLength(JSON.stringify(pack), 'utf8') > 2 * 1024 * 1024) throw Error('WORKSHOP_TOO_LARGE');
  return pack;
}

type Receipt = { id: string; requestHash: string; key: string; digest: string };
type Ports = {
  workshop: Pick<ReturnType<typeof contentWorkshopService>, 'view'>;
  learning: Pick<ReturnType<typeof p2Service>, 'previewImport' | 'importPack' | 'snapshot' | 'assertContentUse'>;
};

export function workshopLearningPackService(store: ReturnType<typeof createStore>, ports: Ports) {
  const receipts = store.scope<Receipt>('p71.workshop.content_imports');

  function prepare(documentId: string, raw: unknown) {
    const input = workshopLearningPackInputSchema.parse(raw);
    const document = ports.workshop.view(documentId).document;
    const pack = workshopContentPack(document, input);
    const checked = ports.learning.previewImport(pack);
    const fingerprint = digest({ documentId, revision: document.revision,
      contentHash: document.contentHash, sourcesDigest: document.sourcesDigest, input, digest: checked.digest });
    const notices = [
      '每节正文、讲解稿和答案将保存为可学习的课程，并随学习备份导出。',
      '作者与授权为填写者声明，专业审核和大纲核验状态为待核对。',
    ];
    if (document.content.targetYear && document.content.targetYear !== input.year) {
      notices.push(`草稿适用年度为${document.content.targetYear}，本包选择${input.year}，请核对法规及年度适用性。`);
    }
    return { input, preview: { fingerprint, digest: checked.digest, pack, existing: checked.existing, notices } satisfies WorkshopLearningPackPreview };
  }

  return {
    preview(documentId: string, input: unknown) {
      return prepare(documentId, input).preview;
    },
    importPack(documentId: string, raw: unknown) {
      const request = confirmationSchema.parse(raw);
      const requestHash = digest({ documentId, input: request.input });
      return store.transaction(() => {
        const previous = receipts.get(request.fingerprint);
        if (previous) {
          if (previous.requestHash !== requestHash) throw Error('WORKSHOP_PACK_PREVIEW_CHANGED');
          const installed = ports.learning.snapshot().packs.find(pack => pack.key === previous.key);
          if (!installed || installed.digest !== previous.digest) throw Error('WORKSHOP_PACK_RESULT_MISSING');
          ports.learning.assertContentUse(previous.key);
          return { key: previous.key, reused: true };
        }
        const { preview } = prepare(documentId, request.input);
        if (preview.fingerprint !== request.fingerprint) throw Error('WORKSHOP_PACK_PREVIEW_CHANGED');
        const result = ports.learning.importPack({ pack: preview.pack, digest: preview.digest, acknowledge: true });
        receipts.put(request.fingerprint, { id: request.fingerprint, requestHash, key: result.key, digest: preview.digest });
        return result;
      });
    },
    exportPack(documentId: string, raw: unknown): WorkshopLearningPackFile {
      const request = confirmationSchema.parse(raw);
      return store.transaction(() => {
        const { preview } = prepare(documentId, request.input);
        if (preview.fingerprint !== request.fingerprint) throw Error('WORKSHOP_PACK_PREVIEW_CHANGED');
        const title = preview.pack.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 60);
        return { filename: `${title}-学习包-${preview.pack.version}.json`, digest: preview.digest, pack: preview.pack };
      });
    },
  };
}
