import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { contentPackSchema, enrollmentInputSchema, setupSchema, unitNames, type ContentPack, type ContentProgress, type EnrollmentInput, type EnrollmentPreview, type InstalledPack, type LearningSetup, type P2Snapshot } from '../../../shared/p2-contracts.js';
import type { Profile, Task } from '../../../shared/contracts.js';
import type { createStore } from '../../storage.js';
import { legacyPack, representativePack } from './seed.js';
import { accountProfileDocumentSchema } from '../../../../../packages/contracts/src/learning-profile';
import { contentSelectionSchema, type ContentSelection } from '../../../shared/content-versions';
import { compareContentPacks } from './content-versions';
import { contentSourceFactsSchema } from '../../../shared/content-sources';
import type { contentSourceService } from './content-sources';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const packKey = (pack: ContentPack) => `${pack.id}@${pack.version}`;
const progressSchema = z.strictObject({ id: z.string().max(250), packKey: z.string().max(161), lessonId: z.string().max(80), completed: z.boolean(), draft: z.string().max(20000), updatedAt: z.string().datetime(), revision: z.number().int().positive().default(1) });
const savedSetupSchema = z.strictObject({ revision: z.number().int().nonnegative(), completed: z.boolean(), updatedAt: z.string().datetime(), value: setupSchema.optional() });
const backupSchema = z.strictObject({ version: z.literal(1), packs: z.array(contentPackSchema).max(100), progress: z.array(progressSchema).max(20000), setup: savedSetupSchema, selections: z.array(contentSelectionSchema).max(100).default([]), sourceFacts: contentSourceFactsSchema, sourcePolicyFingerprint: z.string().length(64).optional() });
export type P2Backup = z.infer<typeof backupSchema>;
type Ports = { profile(): Profile; saveProfile(input: unknown): Profile; tasks(): Task[]; addTask(input: unknown): Task };

export function p2Service(store: ReturnType<typeof createStore>, ports: Ports, sources?: ReturnType<typeof contentSourceService>) {
  const packs = store.scope<InstalledPack>('learning.content_packs');
  const progress = store.scope<ContentProgress>('learning.content_progress');
  const selections = store.scope<ContentSelection>('learning.content_selections');
  const setups = store.scope<LearningSetup>('learning.setup');
  const receipts = store.scope<{ fingerprint: string; requestHash: string; taskIds: string[]; revision: number }>('learning.enrollment_receipts');
  for (const pack of [legacyPack, representativePack]) {
    const valid = contentPackSchema.parse(pack), key = packKey(valid);
    const old = packs.get(key);
    if (old && old.digest !== hash(valid)) throw new Error('CONTENT_VERSION_CONFLICT');
    if (!old) packs.put(key, { key, digest: hash(valid), importedAt: new Date().toISOString(), pack: valid });
  }
  const setup = (): LearningSetup => setups.get('local') ?? { revision: 0, completed: false, updatedAt: '1970-01-01T00:00:00.000Z' };
  const list = () => packs.all();
  function validatePack(input: unknown, verifiedSourceId?: string, checkSource = true): ContentPack {
    const pack = contentPackSchema.parse(input);
    const old = packs.get(packKey(pack));
    if (old && old.digest !== hash(pack)) throw new Error('CONTENT_VERSION_CONFLICT');
    if (checkSource) sources?.assertImport(pack, verifiedSourceId);
    return pack;
  }
  function requireLesson(key: string, id: string) {
    const installed = packs.get(key), lesson = installed?.pack.lessons.find(l => l.id === id);
    if (!installed || !lesson) throw new Error('CONTENT_NOT_FOUND');
    return { installed, lesson };
  }
  function preview(input: unknown): EnrollmentPreview {
    const value = enrollmentInputSchema.parse(input);
    if (setup().revision !== value.revision) throw new Error('PROFILE_CHANGED');
    const { profile, setup: s, startDate, days } = value;
    const units = profile.stage === 'professional' ? s.annualSubjects : s.annualPapers;
    const notices = ['按规则生成，不调用模型；通过年限是个人目标，不是成绩有效期保证。', '仅预览未来最多7天；其余年度安排作为档案目标保存，不虚构未来大纲或考试日期。'];
    const contents = list().filter(p => p.pack.year === profile.targetYear);
    if (!contents.length) notices.push(`${profile.targetYear} 年暂无内容包。计划只安排自主复习，不静默改用其他年度。`);
    if (!contents.some(p => p.pack.syllabus.status === 'verified' && p.pack.review.status === 'reviewed')) notices.push('目标年度暂无同时声明大纲已核验、内容已审核的包；所有本地导入声明仍需用户核验来源。');
    if (s.passedSubjects.some(p => profile.targetYear - p.year >= 5)) notices.push('部分已过科目距目标年度已达5年；请向官方核对成绩有效性，应用不代为认定。');
    if (profile.stage === 'comprehensive') notices.push('综合报考资格与专业合格证明需自行核验；不依据画像自动认定资格。');
    const tasks = ports.tasks();
    const items: EnrollmentPreview['items'] = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(startDate + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + i);
      const dueDate = d.toISOString().slice(0,10), weekday = d.getUTCDay();
      if (s.unavailableWeekdays.includes(weekday) || (s.examDate && dueDate > s.examDate) || Number(dueDate.slice(0,4)) > profile.targetYear) continue;
      const budget = weekday === 0 || weekday === 6 ? s.weekendMinutes : s.weekdayMinutes;
      const used = tasks.filter(t => t.dueDate === dueDate).reduce((n,t) => n + t.minutes,0);
      const minutes = Math.min(60, Math.max(0,budget-used));
      if (!minutes) continue;
      const unit = units[i % units.length];
      const title = `自主复习 · ${profile.targetYear} · ${unitNames[unit]}`;
      if (tasks.some(t => t.dueDate === dueDate && t.subject === unit && t.title === title)) continue;
      items.push({ title, subject: unit, minutes, dueDate, reason: `按${profile.targetYear}年报考科目轮转；${weekday===0||weekday===6?'周末':'工作日'}预算${budget}分钟，已扣除已有待办${used}分钟（含已完成）；本项最多60分钟。${contents.some(p=>p.pack.lessons.some(l=>l.unit===unit))?'有同年度演练材料可自行选择，尚不代表完整覆盖。':'该科目暂无同年度材料，请使用自己核验的资料。'}` });
    }
    return { input: value, items, notices, algorithmVersion: 'p2-rules-v1', fingerprint: hash({ value, tasks, profile: ports.profile(), setup: setup(), contents: contents.map(p => p.digest), items }) };
  }
  return {
    accountSnapshot: () => ({ profile: ports.profile(), setup: setup() }),
    adoptAccountProfile(input: unknown) {
      const document = accountProfileDocumentSchema.parse(input);
      return store.transaction(() => {
        ports.saveProfile(document.profile);
        const next = { revision: setup().revision + 1, completed: document.setup.completed, value: document.setup.value, updatedAt: new Date().toISOString() };
        setups.put('local', next);
        return next;
      });
    },
    snapshot(): P2Snapshot {
      const targetYear = ports.profile().targetYear, installed = list();
      const sourceStatuses = sources && installed.map(item => sources.status(item.pack));
      const blocked = new Set(sourceStatuses?.filter(item => !['unverified', 'verified'].includes(item.status)).map(item => item.key));
      return { packs: installed, setup: setup(), progress: progress.all(), targetYear,
        verifiedPackKeys: installed.filter(p => p.pack.year === targetYear && p.pack.syllabus.status === 'verified' &&
          p.pack.review.status === 'reviewed' && !blocked.has(p.key)).map(p => p.key),
        packSelections: selections.all(), sourceStatuses };
    },
    assertContentUse(key: string) {
      const installed = packs.get(key);
      if (!installed) throw Error('CONTENT_NOT_FOUND');
      sources?.assertUsable(installed.pack);
    },
    exportPack(input: unknown) {
      const request = z.strictObject({ packKey: z.string().min(1).max(161), digest: z.string().length(64) }).parse(input);
      const installed = packs.get(request.packKey);
      if (!installed) throw Error('CONTENT_NOT_FOUND');
      sources?.assertUsable(installed.pack);
      if (installed.digest !== request.digest) throw Error('CONTENT_PREVIEW_CHANGED');
      const title = installed.pack.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 70);
      return { filename: `${title}-${installed.pack.version}.json`, contents: JSON.stringify(installed.pack, null, 2) };
    },
    compareVersions(input: unknown) {
      const request = z.strictObject({ fromKey: z.string().min(1).max(161), toKey: z.string().min(1).max(161) }).parse(input);
      const before = packs.get(request.fromKey), after = packs.get(request.toKey);
      if (!before || !after) throw Error('CONTENT_NOT_FOUND');
      return compareContentPacks(before.pack, after.pack);
    },
    selectPack(input: unknown) {
      const request = z.strictObject({ packKey: z.string().min(1).max(161), digest: z.string().regex(/^[a-f0-9]{64}$/),
        expectedRevision: z.number().int().nonnegative() }).parse(input);
      return store.transaction(() => {
        const installed = packs.get(request.packKey);
        if (!installed) throw Error('CONTENT_NOT_FOUND');
        sources?.assertUsable(installed.pack);
        if (installed.digest !== request.digest) throw Error('CONTENT_PREVIEW_CHANGED');
        const id = `${installed.pack.year}/${installed.pack.id}`;
        const previous = selections.get(id);
        if (previous?.packKey === request.packKey) return { ...previous, reused: true };
        if (request.expectedRevision !== (previous?.revision ?? 0)) throw Error('CONTENT_SELECTION_CHANGED');
        const selected: ContentSelection = { id, packId: installed.pack.id, year: installed.pack.year,
          packKey: installed.key, revision: (previous?.revision ?? 0) + 1, updatedAt: new Date().toISOString() };
        selections.put(id, selected);
        return { ...selected, reused: false };
      });
    },
    previewImport(input: unknown, verifiedSourceId?: string) { const pack = validatePack(input, verifiedSourceId); return { key: packKey(pack), digest: hash(pack), pack, existing: !!packs.get(packKey(pack)), notice: '来源、授权和审核均为包作者声明，应用只校验格式与版本完整性，不认证专业质量。' }; },
    importPack(input: unknown, verifiedSourceId?: string) {
      const data = z.strictObject({ pack: contentPackSchema, digest: z.string().length(64), acknowledge: z.literal(true) }).parse(input);
      return store.transaction(() => {
        const pack = validatePack(data.pack, verifiedSourceId); if (hash(pack)!==data.digest) throw new Error('CONTENT_PREVIEW_CHANGED');
        const key = packKey(pack), old = packs.get(key);
        if (old) return { key, reused: true };
        if (list().length>=100) throw new Error('CONTENT_LIMIT_REACHED');
        packs.put(key,{ key, pack, digest: data.digest, importedAt: new Date().toISOString() });
        return { key, reused: false };
      });
    },
    restoreIssuerHistory(values:ContentPack[]){
      return store.transaction(()=>{
        const checked=values.map(value=>validatePack(value,undefined,false));
        const keys=checked.map(packKey);
        if(new Set(keys).size!==keys.length)throw Error('CONTENT_VERSION_CONFLICT');
        if(list().length+keys.filter(key=>!packs.get(key)).length>100)throw Error('CONTENT_LIMIT_REACHED');
        for(const pack of checked){const key=packKey(pack);if(!packs.get(key))packs.put(key,{key,pack,digest:hash(pack),importedAt:new Date().toISOString()});}
      });
    },
    saveProgress(input: unknown) {
      const data = z.strictObject({ packKey: z.string().max(161), lessonId: z.string().max(80), completed: z.boolean(), draft: z.string().max(20000), acknowledgePractice: z.boolean(), expectedRevision: z.number().int().nonnegative().default(0) }).parse(input);
      const {installed} = requireLesson(data.packKey,data.lessonId);
      if ((installed.pack.year !== ports.profile().targetYear || installed.pack.review.status !== 'reviewed' || installed.pack.syllabus.status !== 'verified') && !data.acknowledgePractice) throw new Error('CONTENT_PRACTICE_ACK_REQUIRED');
      const id = `${data.packKey}/${data.lessonId}`;
      return store.transaction(()=>{
        sources?.assertUsable(installed.pack);
        const old=progress.get(id), revision=old?.revision ?? (old ? 1 : 0);
        if(data.expectedRevision!==revision)throw new Error('CONTENT_DRAFT_CHANGED');
        const record = { id, packKey:data.packKey, lessonId:data.lessonId, completed:data.completed, draft:data.draft, updatedAt:new Date().toISOString(), revision:revision+1 };
        progress.put(id,record); return record;
      });
    },
    previewEnrollment: preview,
    confirmEnrollment(input: unknown) {
      const data = z.strictObject({ input: enrollmentInputSchema, fingerprint: z.string().length(64), operationId: z.string().uuid() }).parse(input);
      return store.transaction(() => {
        const old=receipts.get(data.operationId), requestHash=hash(data.input);
        if (old) { if (old.fingerprint!==data.fingerprint || old.requestHash!==requestHash) throw new Error('IDEMPOTENCY_CONFLICT'); return { ...old, reused:true }; }
        const next=preview(data.input); if(next.fingerprint!==data.fingerprint) throw new Error('PLAN_CHANGED');
        ports.saveProfile(data.input.profile);
        const revision=data.input.revision+1;
        setups.put('local',{ revision, completed:true, value:data.input.setup, updatedAt:new Date().toISOString() });
        const taskIds=next.items.map(item=>ports.addTask(item).id);
        const receipt={ fingerprint:data.fingerprint, requestHash, taskIds, revision }; receipts.put(data.operationId,receipt);
        return { ...receipt,reused:false };
      });
    },
    resetEnrollment(input: unknown) {
      const {revision}=z.strictObject({revision:z.number().int().min(0)}).parse(input);
      return store.transaction(()=>{if(setup().revision!==revision)throw new Error('PROFILE_CHANGED'); const next={revision:revision+1,completed:false,updatedAt:new Date().toISOString()};setups.put('local',next);return next;});
    },
    exportData(): P2Backup { return {version:1,packs:list().map(p=>p.pack),progress:progress.all(),setup:setup(),selections:selections.all(),sourceFacts:sources?.exportFacts()??[],sourcePolicyFingerprint:sources?.stateFingerprint()}; },
    validateImport(input: unknown): P2Backup {
      const valid=backupSchema.parse(input), keys=valid.packs.map(packKey), ids=valid.progress.map(p=>p.id);
      if(new Set(keys).size!==keys.length || new Set(ids).size!==ids.length) throw new Error('BACKUP_DUPLICATE_RECORD');
      valid.packs.forEach(pack => validatePack(pack, undefined, false));
      sources?.validateRestoreFacts(valid.sourceFacts);
      if (new Set(valid.selections.map(item => item.id)).size !== valid.selections.length) throw Error('BACKUP_DUPLICATE_RECORD');
      for (const selection of valid.selections) {
        const selectedPack = valid.packs.find(pack => packKey(pack) === selection.packKey) ?? packs.get(selection.packKey)?.pack;
        if (!selectedPack || selectedPack.id !== selection.packId || selectedPack.year !== selection.year ||
            selection.id !== `${selection.year}/${selection.packId}`) throw Error('BACKUP_CONFLICT');
      }
      for(const p of valid.progress){const pack=valid.packs.find(c=>packKey(c)===p.packKey)??packs.get(p.packKey)?.pack;if(!pack?.lessons.some(l=>l.id===p.lessonId)||p.id!==`${p.packKey}/${p.lessonId}`)throw new Error('BACKUP_CONFLICT');}
      if(new Set([...list().map(p=>p.key),...keys]).size>100)throw new Error('CONTENT_LIMIT_REACHED');
      return valid;
    },
    restoreData(valid: P2Backup) {
      return store.transaction(() => {
        sources?.restoreFacts(valid.sourceFacts, [...list().map(item => ({ key: item.key, digest: item.digest })),
          ...valid.packs.map(pack => ({ key: packKey(pack), digest: hash(pack) }))]);
        for(const pack of valid.packs){const key=packKey(pack);if(!packs.get(key))packs.put(key,{key,pack,digest:hash(pack),importedAt:new Date().toISOString()});}
        for(const p of valid.progress)if(!progress.get(p.id))progress.put(p.id,p);
        for (const selection of valid.selections) {
          const selected = packs.get(selection.packKey);
          const sourceState = selected && sources?.status(selected.pack).status;
          if (!selections.get(selection.id) && (!sourceState || sourceState === 'verified' || sourceState === 'unverified')) selections.put(selection.id, selection);
        }
        if(!setups.get('local'))setups.put('local',valid.setup);
      });
    },
    keepCurrentProfileOnRestore: () => setup().completed,
  };
}
