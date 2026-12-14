// Create the self-contained runtime copy from the shared ranking source.
import { copyFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
await copyFile(resolve(root, 'packages/knowledge-retrieval/rank.mjs'), resolve(root, 'services/knowledge/rag-mcp/runtime/rank.mjs'));
