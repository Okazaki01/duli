import { z } from 'zod';
import type { accountService } from './index';
import type { NoteAccess } from './note-transfers';
import { changePasswordSchema, reauthenticationSchema, roleCommandSchema, auditQuerySchema } from '../../../../../packages/contracts/src/governance';

type Grant = { token: string; scope: string; expiresAt: string; session: string; accountId: string; origin: string };
export function cloudGovernance(account: ReturnType<typeof accountService>) {
  const grants = new Map<string, Grant>();
  const unsubscribe = account.observeSessionClear(() => grants.clear());
  const client = (id: string) => z.string().uuid().parse(id);
  function headers(id: string, context: NoteAccess): Record<string,string> {
    const grant = grants.get(client(id));
    if (!grant) return {};
    if (grant.session !== context.session || grant.accountId !== context.userId || grant.origin !== context.origin || Date.parse(grant.expiresAt) <= Date.now()) {
      grants.delete(id); return {};
    }
    return { 'X-Duli-Control-Token': grant.token };
  }
  function access<T>(id: string, owner: string | undefined, work: (context: NoteAccess) => Promise<T>) {
    client(id);
    return account.serviceAccess('account-governance-v1', owner, async context => {
      try { return await work(context); }
      catch (error) {
        if (['CONTROL_SESSION_REQUIRED', 'PLATFORM_ADMIN_REQUIRED'].includes((error as { code?: string }).code ?? '')) grants.delete(id);
        throw error;
      }
    });
  }
  const request = async (context: NoteAccess, id: string, path: string, method = 'GET', body?: unknown) =>
    (await context.request('/governance/' + path, method, body, headers(id, context))).data;
  return {
    headersFor: headers,
    state: (id: string, owner?: string) => access(id, owner, async context => {
      const state = await request(context, id, 'state'); if (!state.controlSession) grants.delete(id); return state;
    }),
    reauthenticate: (id: string, input: unknown, owner?: string) => access(id, owner, async context => {
      const value = reauthenticationSchema.parse(input), result = await request(context, id, 'reauth', 'POST', value);
      const grant = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/), scope: z.enum(['account-security', 'platform-admin']), expiresAt: z.string().datetime({ offset: true }) }).parse(result);
      for (const [key, old] of grants) if (Date.parse(old.expiresAt) <= Date.now()) grants.delete(key);
      if (grants.size >= 8 && !grants.has(id)) grants.delete(grants.keys().next().value!);
      context.assertActive(); grants.set(id, { ...grant, session: context.session, accountId: context.userId, origin: context.origin });
      return { scope: grant.scope, expiresAt: grant.expiresAt };
    }),
    close: (id: string, owner?: string) => access(id, owner, async context => {
      const header = headers(id, context); grants.delete(id);
      return (await context.request('/governance/close', 'POST', {}, header)).data;
    }),
    account: (id: string, target: string, owner?: string) => access(id, owner, context => request(context, id, 'accounts/' + z.string().uuid().parse(target))),
    role: (id: string, input: unknown, owner?: string) => access(id, owner, context => request(context, id, 'roles', 'POST', roleCommandSchema.parse(input))),
    receipt: (id: string, operation: string, owner?: string) => access(id, owner, context => request(context, id, 'operations/' + z.string().uuid().parse(operation))),
    audit: (id: string, input: unknown, owner?: string) => access(id, owner, context => {
      const value = auditQuerySchema.parse(input), query = new URLSearchParams(value as Record<string, string>);
      return request(context, id, 'audit' + (query.size ? '?' + query : ''));
    }),
    async password(id: string, input: unknown, owner?: string) {
      const value = changePasswordSchema.parse(input);
      const outcome = await access(id, owner, async context => ({ result: await request(context, id, 'password', 'POST', value), session: context.session, owner: context.userId }));
      if (outcome.result.status === 'APPLIED') { grants.clear(); await account.forgetSession(outcome.owner, outcome.session); }
      return outcome.result;
    },
    closeLocal() { grants.clear(); unsubscribe(); },
  };
}
