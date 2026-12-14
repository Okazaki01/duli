import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
export interface Repository<T> {
  all(): T[];
  get(id: string): T | undefined;
  put(id: string, value: T): void;
  remove(id: string): void;
}
export function createStore(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  const currentVersion = Number(
    db.prepare("PRAGMA user_version").get()?.user_version ?? 0,
  );
  if (currentVersion > 1) {
    db.close();
    throw new Error("Database schema is newer than this application");
  }
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS records (namespace TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(namespace,id)); PRAGMA user_version=1;",
  );
  function scope<T>(namespace: string): Repository<T> {
    return {
      all() {
        return db
          .prepare("SELECT value FROM records WHERE namespace=? ORDER BY rowid")
          .all(namespace)
          .map((r) => JSON.parse(String(r.value)) as T);
      },
      get(id) {
        const row = db
          .prepare("SELECT value FROM records WHERE namespace=? AND id=?")
          .get(namespace, id);
        return row ? (JSON.parse(String(row.value)) as T) : undefined;
      },
      put(id, value) {
        db.prepare(
          "INSERT INTO records(namespace,id,value) VALUES(?,?,?) ON CONFLICT(namespace,id) DO UPDATE SET value=excluded.value",
        ).run(namespace, id, JSON.stringify(value));
      },
      remove(id) {
        db.prepare("DELETE FROM records WHERE namespace=? AND id=?").run(
          namespace,
          id,
        );
      },
    };
  }
  let transactionDepth=0,savepointSequence=0;
  return {
    scope,
    entries<T>(namespace:string):{id:string;value:T}[]{
      return db.prepare('SELECT id,value FROM records WHERE namespace=? ORDER BY rowid').all(namespace)
        .map(row=>({id:String(row.id),value:JSON.parse(String(row.value)) as T}));
    },
    durability(){return {journalMode:String(db.prepare("PRAGMA journal_mode").get()?.journal_mode),synchronous:Number(db.prepare("PRAGMA synchronous").get()?.synchronous)};},
    transaction<T>(operation: () => T): T {
      const outer=transactionDepth===0,name='duli_nested_'+(++savepointSequence);
      db.exec(outer?"BEGIN IMMEDIATE":`SAVEPOINT ${name}`);
      transactionDepth++;
      try {
        const result = operation();
        if(result&&typeof (result as any).then==='function')throw Error('ASYNC_TRANSACTION_NOT_SUPPORTED');
        db.exec(outer?"COMMIT":`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (error) {
        db.exec(outer?"ROLLBACK":`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`);
        throw error;
      }finally{transactionDepth--;}
    },
    close() {
      db.close();
    },
  };
}
