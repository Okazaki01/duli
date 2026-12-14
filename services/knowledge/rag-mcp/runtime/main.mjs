import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createRagServer } from './server.mjs';

const path = '/run/duli-rag/mcp.sock';
try {
  const old = lstatSync(path);
  if (!old.isSocket()) throw Error('RAG_SOCKET_PATH_OCCUPIED');
  unlinkSync(path);
} catch (error) { if (error.code !== 'ENOENT') throw error; }
process.umask(0o007);
const server = createRagServer();
server.listen(path, () => { chmodSync(path, 0o660); process.stdout.write('DULI_RAG_READY\n'); });
const stop = () => server.close(() => process.exit(0));
process.on('SIGTERM', stop); process.on('SIGINT', stop);
