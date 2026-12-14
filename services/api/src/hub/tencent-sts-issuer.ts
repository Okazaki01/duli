import { Agent as HttpsAgent } from 'node:https';
import type { ClientRequest, RequestOptions } from 'node:http';
import { sts } from 'tencentcloud-sdk-nodejs-sts';
import type { ScopedCosIssuer } from './scoped-credentials';
import type { StorageCredentialProvider, StorageCredentials } from './storage-credentials';

const ENDPOINT = 'sts.tencentcloudapi.com';
type ClientConfig = ConstructorParameters<typeof sts.v20180813.Client>[0];
type AssumeRoleRequest = Parameters<InstanceType<typeof sts.v20180813.Client>['AssumeRole']>[0];
type AssumeRoleResponse = Awaited<ReturnType<InstanceType<typeof sts.v20180813.Client>['AssumeRole']>>;
type StsClient = { AssumeRole(request: AssumeRoleRequest): Promise<AssumeRoleResponse> };
type Options = { roleArn: string; region: string; source: StorageCredentialProvider; clientFactory?: (config: ClientConfig) => StsClient };
const fail = (code: string): never => { throw new Error(code); };
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
function keys(value: unknown, allowed: string[], required: string[]): boolean {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const names = Object.keys(value);
  return names.every(name => allowed.includes(name)) && required.every(name => names.includes(name));
}

// The SDK's node-fetch follows redirects by default. A fresh agent bounds each
// issuance to one HTTPS connection to the fixed STS host and checks source TTL.
class SingleStsAgent extends HttpsAgent {
  private started = false;
  sourceExpired = false;
  constructor(private readonly expiresAtMs: number) { super({ keepAlive: false, rejectUnauthorized: true }); }
  addRequest(request: ClientRequest, options: RequestOptions): void {
    const hostname = options.hostname ?? options.host;
    const now = Date.now();
    if (!Number.isSafeInteger(now) || now >= this.expiresAtMs) {
      this.sourceExpired = true;request.destroy(new Error('STS_SOURCE_UNAVAILABLE'));return;
    }
    if (this.started || hostname !== ENDPOINT || (options.protocol !== undefined && options.protocol !== 'https:') ||
        (options.port != null && options.port !== '' && String(options.port) !== '443')) {
      request.destroy(new Error('STS_TRANSPORT_DENIED'));return;
    }
    // Node 24 invokes this Agent method for every request; @types/node omits it.
    this.started = true;
    (HttpsAgent.prototype as unknown as { addRequest(this: HttpsAgent, request: ClientRequest, options: RequestOptions): void })
      .addRequest.call(this, request, options);
  }
}

function expiryFromResponse(response: AssumeRoleResponse): StorageCredentials {
  const credentials = response?.Credentials;
  const accessKeyId = credentials?.TmpSecretId, secretAccessKey = credentials?.TmpSecretKey, sessionToken = credentials?.Token;
  const seconds = response?.ExpiredTime, iso = response?.Expiration, requestId = response?.RequestId;
  if (!nonempty(accessKeyId) || !nonempty(secretAccessKey) || !nonempty(sessionToken) || !nonempty(requestId) ||
      !Number.isSafeInteger(seconds) || Number(seconds) <= 0 || typeof iso !== 'string') return fail('STS_ASSUME_ROLE_UNKNOWN');
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(?:Z|\+00:00)$/i.exec(iso);
  if (!match) return fail('STS_ASSUME_ROLE_UNKNOWN');
  const timestamp = Date.parse(iso), expected = Number(seconds) * 1000, now = Date.now();
  if (!Number.isSafeInteger(expected) || !Number.isSafeInteger(timestamp) || !Number.isSafeInteger(now) || timestamp !== expected || timestamp <= now)
    return fail('STS_ASSUME_ROLE_UNKNOWN');
  const expiration = new Date(timestamp);
  if (expiration.toISOString() !== `${match[1]}.${(match[2] ?? '').padEnd(3, '0')}Z`) return fail('STS_ASSUME_ROLE_UNKNOWN');
  return { accessKeyId, secretAccessKey, sessionToken, expiration };
}

/** Uses only an explicitly supplied, currently valid temporary source identity. */
export function createTencentAssumeRoleIssuer(options: Options): ScopedCosIssuer {
  let roleArn: string, region: string, source: StorageCredentialProvider, clientFactory: (config: ClientConfig) => StsClient;
  try {
    if (!keys(options, ['roleArn','region','source','clientFactory'], ['roleArn','region','source']) ||
        typeof options.roleArn !== 'string' || options.roleArn.length > 300 ||
        !/^qcs::cam::uin\/[0-9]+:(?:role\/[0-9]+|roleName\/[a-zA-Z0-9+=,.@_-]+)$/.test(options.roleArn) ||
        typeof options.region !== 'string' || options.region.length > 80 ||
        !/^[a-z]{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(options.region) || typeof options.source !== 'function' ||
        (options.clientFactory !== undefined && typeof options.clientFactory !== 'function')) throw Error();
    ({ roleArn, region, source } = options);
    clientFactory = options.clientFactory ?? (config => new sts.v20180813.Client(config));
  } catch { return fail('STS_CONFIG_INVALID'); }

  return async input => {
    let policy: string, durationSeconds: number, sessionName: string;
    try {
      if (!keys(input, ['scope','policy','durationSeconds','sessionName'], ['scope','policy','durationSeconds','sessionName']) ||
          !input.scope || typeof input.scope !== 'object' || !input.policy || typeof input.policy !== 'object' ||
          !Number.isInteger(input.durationSeconds) || input.durationSeconds < 900 || input.durationSeconds > 3600 ||
          typeof input.sessionName !== 'string' || input.sessionName.length > 128 ||
          !/^duli-[a-zA-Z0-9+=,.@_-]+$/.test(input.sessionName)) throw Error();
      const json = JSON.stringify(input.policy);
      if (typeof json !== 'string' || !json) throw Error();
      policy = encodeURIComponent(json);durationSeconds = input.durationSeconds;sessionName = input.sessionName;
    } catch { return fail('STS_REQUEST_INVALID'); }

    let accessKeyId: string, secretAccessKey: string, sessionToken: string, expirationMs: number;
    try {
      const result = await source();
      const id = result?.accessKeyId, secret = result?.secretAccessKey, token = result?.sessionToken, expiration = result?.expiration;
      if (!nonempty(id) || !nonempty(secret) || !nonempty(token) || !(expiration instanceof Date)) throw Error();
      const expires = expiration.getTime(), now = Date.now();
      if (!Number.isSafeInteger(expires) || !Number.isSafeInteger(now) || expires <= now) throw Error();
      accessKeyId = id;secretAccessKey = secret;sessionToken = token;expirationMs = expires;
    } catch { return fail('STS_SOURCE_UNAVAILABLE'); }

    const agent = new SingleStsAgent(expirationMs);
    let expiredBeforeCall = false;
    try {
      const client = clientFactory({ credential: { secretId: accessKeyId, secretKey: secretAccessKey, token: sessionToken }, region,
        profile: { signMethod: 'TC3-HMAC-SHA256', httpProfile: { endpoint: ENDPOINT, protocol: 'https://', reqMethod: 'POST', reqTimeout: 15, agent } } });
      if (!client || typeof client.AssumeRole !== 'function') return fail('STS_ASSUME_ROLE_UNKNOWN');
      const now = Date.now();
      if (!Number.isSafeInteger(now) || now >= expirationMs) { expiredBeforeCall = true;return fail('STS_SOURCE_UNAVAILABLE'); }
      const response = await client.AssumeRole({ RoleArn: roleArn, RoleSessionName: sessionName, DurationSeconds: durationSeconds, Policy: policy });
      return expiryFromResponse(response);
    } catch {
      if (agent.sourceExpired || expiredBeforeCall) return fail('STS_SOURCE_UNAVAILABLE');
      return fail('STS_ASSUME_ROLE_UNKNOWN');
    } finally { agent.destroy(); }
  };
}
