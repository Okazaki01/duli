import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { publishedLibraryId } from '../../../../packages/contracts/src/platform-knowledge';
import type { KnowledgeWorkspaceState } from '../../shared/knowledge-workspaces';
import type { accountService } from './account';

const naming = z.string().trim().min(1).max(40);
const workspaceId = z.uuid();
const settings = z.strictObject({
  name: naming,
  home: z.enum(['personal', 'published', 'agent']),
  libraryId: z.union([z.literal(''), publishedLibraryId]),
});
// Profiles saved by the former classroom handoff may contain these fields.
// They are ignored on read and omitted when the profile is next saved.
const storedSettings = settings.extend({
  subject: z.string().optional(),
  teacherId: z.string().nullable().optional(),
});
const profileSchema = z.strictObject({
  revision: z.number().int().min(1),
  currentId: workspaceId,
  workspaces: storedSettings.extend({ id: workspaceId }).array().min(1),
}).refine(value => value.workspaces.some(item => item.id === value.currentId))
  .transform(value => ({ ...value, workspaces: value.workspaces.map(({ subject: _subject, teacherId: _teacherId, ...workspace }) => workspace) }));
type Profile = z.infer<typeof profileSchema>;
type Account = ReturnType<typeof accountService>;
const identityInput = { scope: z.string().min(1), revision: z.number().int().positive() };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export function registerKnowledgeWorkspaces(app: FastifyInstance, account: Account, directory?: string) {
  const profiles = new Map<string, Profile>();
  const base = '/api/knowledge-system/workspaces';
  const identity = () => {
    const session = account.nativeSession();
    if (!session) return { scope: 'device', identity: 'device' as const };
    const current = account.syncIdentity(session.userId);
    return { scope: digest(current.origin + '|' + current.userId), identity: 'account' as const, viewerId: current.userId };
  };

  function save(scope: string, profile: Profile) {
    if (!directory) {
      profiles.set(scope, profile);
      return;
    }
    mkdirSync(directory, { recursive: true });
    const file = join(directory, scope + '.json'), temp = file + '.' + randomUUID() + '.tmp';
    writeFileSync(temp, JSON.stringify(profile, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    try { renameSync(temp, file); }
    finally { rmSync(temp, { force: true }); }
  }

  function load(scope: string): Profile {
    if (directory) {
      const file = join(directory, scope + '.json');
      if (existsSync(file)) return profileSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } else {
      const previous = profiles.get(scope);
      if (previous) return previous;
    }
    const id = randomUUID();
    const profile: Profile = { revision: 1, currentId: id,
      workspaces: [{ id, name: '我的工作区', home: 'personal', libraryId: '' }] };
    save(scope, profile);
    return profile;
  }

  function state(): KnowledgeWorkspaceState {
    const owner = identity();
    return { ...owner, ...load(owner.scope) };
  }

  function current(expectedScope: string, expectedRevision?: number) {
    const snapshot = state();
    if (expectedScope !== snapshot.scope || (expectedRevision !== undefined && expectedRevision !== snapshot.revision)) {
      throw Object.assign(new Error('工作区已变化，请刷新后重试。'), { statusCode: 409, code: 'KNOWLEDGE_WORKSPACE_CHANGED' });
    }
    return snapshot;
  }

  function find(profile: Profile, id: string) {
    const workspace = profile.workspaces.find(item => item.id === id);
    if (!workspace) throw Object.assign(new Error('当前账号没有这个工作区。'), { statusCode: 404, code: 'KNOWLEDGE_WORKSPACE_NOT_FOUND' });
    return workspace;
  }

  function update(snapshot: KnowledgeWorkspaceState, profile: Omit<Profile, 'revision'>): KnowledgeWorkspaceState {
    const value = { ...profile, revision: snapshot.revision + 1 };
    save(snapshot.scope, value);
    return { scope: snapshot.scope, identity: snapshot.identity, viewerId: snapshot.viewerId, ...value };
  }

  app.get(base, async () => state());
  app.post(base, async req => {
    const input = z.strictObject({ ...identityInput, name: naming }).parse(req.body);
    const snapshot = current(input.scope, input.revision), id = randomUUID();
    const workspace = { id, name: input.name, home: 'personal' as const, libraryId: '' };
    return update(snapshot, { currentId: id, workspaces: [...snapshot.workspaces, workspace] });
  });
  app.post<{ Params: { id: string } }>(base + '/:id/activate', async req => {
    const input = z.strictObject(identityInput).parse(req.body);
    const snapshot = current(input.scope, input.revision), id = workspaceId.parse(req.params.id);
    find(snapshot, id);
    return update(snapshot, { currentId: id, workspaces: snapshot.workspaces });
  });
  app.put<{ Params: { id: string } }>(base + '/:id', async req => {
    const input = z.strictObject({ ...identityInput, settings }).parse(req.body);
    const snapshot = current(input.scope, input.revision), id = workspaceId.parse(req.params.id);
    find(snapshot, id);
    return update(snapshot, { currentId: snapshot.currentId,
      workspaces: snapshot.workspaces.map(item => item.id === id ? { ...input.settings, id } : item) });
  });

  return { canRead: (scope: string) => scope !== 'device' && identity().scope === scope };
}
