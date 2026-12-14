import { z } from 'zod';
import type { createStore } from '../../storage.js';
import { accountOriginSchema, type AccountConnection } from '../../../shared/account-connection.js';

const savedSchema = z.object({ origin: accountOriginSchema, revision: z.number().int().positive() });
const changeSchema = z.object({ origin: accountOriginSchema, expectedRevision: z.number().int().nonnegative(), confirmSignOut: z.literal(true) }).strict();

export class ConnectionError extends Error {
  constructor(readonly code: string) { super(code); }
}

export function accountConnection(store: ReturnType<typeof createStore>, runtime?: string, environment?: string,
  defaultOrigin = 'http://127.0.0.1:4317') {
  const settings = store.scope<z.infer<typeof savedSchema>>('account.connection');
  const saved = () => {
    let value: z.infer<typeof savedSchema> | undefined;
    try { value = settings.get('current'); } catch { return { value: undefined, invalid: true, revision: 0 }; }
    const parsed = savedSchema.safeParse(value);
    return { value: parsed.success ? parsed.data : undefined, invalid: value !== undefined && !parsed.success,
      revision: value && Number.isSafeInteger(value.revision) && value.revision > 0 ? value.revision : 0 };
  };
  const initial = saved();
  const source: AccountConnection['source'] = runtime !== undefined ? 'runtime'
    : environment !== undefined ? 'environment' : initial.value ? 'saved' : 'default';
  const chosen = accountOriginSchema.safeParse(runtime ?? environment ?? initial.value?.origin ?? defaultOrigin);
  const activeOrigin = chosen.success ? chosen.data : 'http://127.0.0.1:4317';
  const editable = source !== 'runtime' && source !== 'environment';
  function snapshot(): AccountConnection {
    const current = saved();
    const configuredOrigin = editable ? current.value?.origin ?? activeOrigin : activeOrigin;
    return { activeOrigin, configuredOrigin, revision: current.revision, source, editable,
      restartRequired: configuredOrigin !== activeOrigin,
      configurationError: !chosen.success || (editable && current.invalid) };
  }
  return {
    snapshot,
    save(input: unknown) {
      const next = changeSchema.parse(input);
      if (!editable) throw new ConnectionError('ACCOUNT_CONNECTION_MANAGED');
      return store.transaction(() => {
        const current = saved();
        if (next.expectedRevision !== current.revision) throw new ConnectionError('ACCOUNT_CONNECTION_CHANGED');
        if (current.value?.origin !== next.origin) settings.put('current', { origin: next.origin, revision: current.revision + 1 });
        return snapshot();
      });
    },
  };
}
