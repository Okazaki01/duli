// A real child process that knows only its worker identity and talks to the
// trusted scheduler host over IPC.  It never receives a database connection.
import { randomUUID } from 'node:crypto';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';

// SQLite is synchronous. Host its connections on separate threads *in the
// parent process* so concurrent child requests can actually contend in SQLite.
// These threads are scheduler hosts, not the worker child processes below.
if (!isMainThread) {
  const [{ DatabaseSync }, { Scheduler }, { sqliteStore }] = await Promise.all([
    import('node:sqlite'),
    import('../packages/scheduler/src/engine.ts'),
    import('../packages/scheduler/src/stores.ts'),
  ]);
  const db = new DatabaseSync(workerData.sqlitePath);
  const scheduler = new Scheduler(sqliteStore(db), workerData.options);
  parentPort.on('message', async ({ id, method, args }) => {
    try {
      if (method === 'close') {
        db.close();
        parentPort.postMessage({ id });
        parentPort.close();
      } else {
        const value = await scheduler[method](...args);
        parentPort.postMessage({ id, value });
      }
    } catch (error) {
      parentPort.postMessage({ id, error: String(error.message || error) });
    }
  });
  parentPort.postMessage({ ready: true });
} else {
const pending = new Map();
let workerId;
let registrationSecret;
let session;

function request(method, args) {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    process.send({ type: 'request', id, method, args }, (error) => {
      if (error && pending.delete(id)) reject(error);
    });
  });
}

async function run(command, args) {
  switch (command) {
    case 'init':
      workerId = args.workerId;
      registrationSecret = args.secret;
      return { pid: process.pid };
    case 'environment':
      return {
        pid: process.pid,
        keys: Object.keys(process.env).sort(),
        hasDatabaseCredentials: Object.keys(process.env).some((key) =>
          /DATABASE|POSTGRES|^PG(?:HOST|PORT|USER|PASSWORD|DATABASE|SERVICE)/i.test(key)),
      };
    case 'register':
      session = await request('register', [workerId, registrationSecret]);
      return { registered: true };
    case 'beat': return request('beat', [session]);
    case 'unregister': return request('unregister', [session]);
    case 'claim': return request('claim', [session]);
    case 'renew': return request('renew', [session, args.ticket]);
    case 'validate': return request('validate', [session, args.ticket]);
    case 'complete': return request('complete', [session, args.ticket, args.result]);
    default: throw new Error('Unknown worker command');
  }
}

process.on('message', async (message) => {
  if (message.type === 'response') {
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    if (message.error) item.reject(new Error(message.error));
    else item.resolve(message.value);
    return;
  }
  if (message.type !== 'command') return;
  try {
    const value = await run(message.command, message.args ?? {});
    process.send({ type: 'answer', id: message.id, value });
  } catch (error) {
    process.send({ type: 'answer', id: message.id, error: String(error.message || error) });
  }
});

process.on('disconnect', () => process.exit(0));
}
