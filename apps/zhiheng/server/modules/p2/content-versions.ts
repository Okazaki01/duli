import type { ContentPack } from '../../../shared/p2-contracts';
import { unitNames } from '../../../shared/p2-contracts';
import type { ContentComparison, ContentDifference, LessonDifference } from '../../../shared/content-versions';

type ValueField = { field: string; label: string; value: string };
type Lesson = ContentPack['lessons'][number];

function metadata(pack: ContentPack): ValueField[] {
  return [
    { field: 'title', label: '资料包名称', value: pack.title },
    { field: 'year', label: '内容年度', value: String(pack.year) },
    { field: 'regulationAsOf', label: '法规适用日期', value: pack.regulationAsOf },
    { field: 'syllabus.status', label: '大纲核验', value: pack.syllabus.status === 'verified' ? '作者声明已核验' : '未核验' },
    { field: 'syllabus.version', label: '大纲版本', value: pack.syllabus.version },
    { field: 'syllabus.source', label: '大纲来源', value: pack.syllabus.source },
    { field: 'source.author', label: '作者', value: pack.source.author },
    { field: 'source.title', label: '来源名称', value: pack.source.title },
    { field: 'source.locator', label: '来源位置', value: pack.source.locator },
    { field: 'source.rights', label: '权利声明', value: pack.source.rights === 'original' ? '作者声明原创' : '作者声明已授权' },
    { field: 'source.rightsStatement', label: '权利说明', value: pack.source.rightsStatement },
    { field: 'review.status', label: '审核状态', value: pack.review.status === 'reviewed' ? '作者声明已审核' : '未经专业审核' },
    { field: 'review.reviewer', label: '审核人', value: pack.review.reviewer },
    { field: 'review.reviewedAt', label: '审核时间', value: pack.review.reviewedAt ?? '' },
    { field: 'review.scope', label: '审核范围', value: pack.review.scope },
    { field: 'coverage', label: '覆盖范围与缺口', value: pack.coverage.map(item =>
      `${unitNames[item.unit]}\n已包含 ${item.covered.join('、')}\n尚未包含 ${item.gaps.join('、')}`).join('\n\n') },
  ];
}

function lessonFields(lesson: Lesson): ValueField[] {
  return [
    { field: 'title', label: '材料名称', value: lesson.title },
    { field: 'unit', label: '科目或试卷', value: unitNames[lesson.unit] },
    { field: 'chapter', label: '章节', value: lesson.chapter },
    { field: 'knowledgePoint', label: '知识点', value: lesson.knowledgePoint },
    { field: 'relatedIds', label: '关联材料', value: lesson.relatedIds.join('\n') },
    { field: 'minutes', label: '预计学习分钟数', value: String(lesson.minutes) },
    { field: 'body', label: '正文', value: lesson.body },
    { field: 'example', label: '材料与练习', value: lesson.example },
    { field: 'referenceAnswer', label: '参考复盘', value: lesson.referenceAnswer },
  ];
}

function differences(before: ValueField[], after: ValueField[]): ContentDifference[] {
  const values = new Map(before.map(item => [item.field, item.value]));
  return after.filter(item => values.get(item.field) !== item.value).map(item => ({
    field: item.field,
    label: item.label,
    before: values.get(item.field) ?? '',
    after: item.value,
  }));
}

export function compareContentPacks(before: ContentPack, after: ContentPack): ContentComparison {
  if (before.id !== after.id) throw Error('CONTENT_FAMILY_MISMATCH');
  const oldLessons = new Map(before.lessons.map(lesson => [lesson.id, lesson]));
  const newLessons = new Map(after.lessons.map(lesson => [lesson.id, lesson]));
  const lessons: LessonDifference[] = after.lessons.map(lesson => {
    const previous = oldLessons.get(lesson.id);
    if (!previous) return { id: lesson.id, title: lesson.title, unit: lesson.unit, status: 'added', fields: [], after: lesson };
    const fields = differences(lessonFields(previous), lessonFields(lesson));
    return { id: lesson.id, title: lesson.title, unit: lesson.unit,
      status: fields.length ? 'changed' : 'unchanged', fields, before: previous, after: lesson };
  });
  for (const lesson of before.lessons) {
    if (!newLessons.has(lesson.id)) lessons.push({ id: lesson.id, title: lesson.title, unit: lesson.unit,
      status: 'removed', fields: [], before: lesson });
  }
  const counts = { added: 0, removed: 0, changed: 0, unchanged: 0 };
  for (const lesson of lessons) counts[lesson.status]++;
  const oldOrder = before.lessons.filter(lesson => newLessons.has(lesson.id)).map(lesson => lesson.id);
  const newOrder = after.lessons.filter(lesson => oldLessons.has(lesson.id)).map(lesson => lesson.id);
  return {
    fromKey: `${before.id}@${before.version}`,
    toKey: `${after.id}@${after.version}`,
    metadata: differences(metadata(before), metadata(after)),
    lessons,
    counts,
    lessonOrderChanged: JSON.stringify(oldOrder) !== JSON.stringify(newOrder),
  };
}
