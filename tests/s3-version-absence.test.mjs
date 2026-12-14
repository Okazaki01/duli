import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const build = resolve(process.env.DULI_COS_TEST_BUILD ?? 'work/tasks/duli-server-s44-r3-20261110/tmp/api-build');
const { S3ObjectStore } = require(resolve(build, 'services/api/src/hub/s3-store.js'));

test('real SDK GET errors distinguish exact absence, bucket absence and unclassified 404', async () => {
  let responseCode = 'NoSuchVersion', responseStatus = 404;
  const server = createServer((request, response) => {
    response.writeHead(responseStatus, { 'Content-Type': 'application/xml' });
    response.end(request.method === 'HEAD' ? undefined : `<Error><Code>${responseCode}</Code><Message>synthetic error</Message><RequestId>synthetic-request</RequestId></Error>`);
  });
  await new Promise(yes => server.listen(0, '127.0.0.1', yes));
  const store = new S3ObjectStore({ endpoint: `http://127.0.0.1:${server.address().port}`, region: 'us-east-1',
    bucket: 'synthetic-1234567890', keyPrefix: 'owner/', encryption: 'AES256',
    credentials: { accessKeyId: 'synthetic-id', secretAccessKey: 'synthetic-secret' } });
  try {
    for (const [serviceCode, expectedKind] of [['NoSuchVersion','VERSION'], ['NoSuchKey','KEY'],
      ['NoSuchBucket','BUCKET'], ['NotFound','UNCLASSIFIED'], ['AccessDenied','UNCLASSIFIED']]) {
      responseCode = serviceCode;
      await assert.rejects(() => store.get({ key: 'owner/fixed-object', versionId: 'exact-version' }),
        error => error.code === 'NOT_FOUND' && error.status === 404 && error.missingKind === expectedKind);
    }
    responseCode = 'NoSuchVersion';
    await assert.rejects(() => store.head({ key: 'owner/fixed-object', versionId: 'exact-version' }),
      error => error.code === 'NOT_FOUND' && error.missingKind === 'UNCLASSIFIED');
    responseStatus = 403; responseCode = 'AccessDenied';
    await assert.rejects(() => store.get({ key: 'owner/fixed-object', versionId: 'exact-version' }),
      error => error.code === 'ACCESS_DENIED' && error.status === 403 && error.missingKind === undefined);
  } finally {
    store.close(); server.closeAllConnections(); await new Promise(yes => server.close(yes));
  }
});
