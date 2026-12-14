import { z } from 'zod';

export const accountOriginSchema = z.string().trim().max(2048).transform((value, context) => {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw Error();
    return url.origin;
  } catch {
    context.addIssue({ code: 'custom', message: '请填写完整的HTTPS服务地址；本机测试可使用127.0.0.1的HTTP地址。' });
    return z.NEVER;
  }
});

export type AccountConnection = {
  activeOrigin: string;
  configuredOrigin: string;
  revision: number;
  source: 'runtime' | 'environment' | 'saved' | 'default';
  editable: boolean;
  restartRequired: boolean;
  configurationError?: boolean;
};

export type AccountStatus = {
  available: boolean;
  authenticated: boolean;
  user?: { id: string; email: string; displayName: string };
  serviceLabel: string;
  connection: AccountConnection;
  server?: { apiProtocol?: string; releaseId?: string; scope?: string; capabilities?: string[]; generation?: string };
  code?: string;
  message?: string;
};
