import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, PoolClient } from "pg";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing configuration: ${name}`);
  return value;
}
export class Database {
  private readonly context = new AsyncLocalStorage<{
    owner: string;
    sessionId: string;
    revision: number;
  }>();
  principal = () => this.context.getStore();
  withPrincipal<T>(
    p: { id: string; sessionId: string; permissionRevision?: number },
    work: () => T,
  ) {
    return this.context.run(
      {
        owner: p.id,
        sessionId: p.sessionId,
        revision: p.permissionRevision ?? 1,
      },
      work,
    );
  }
  readonly identity = new Pool({
    connectionString: required("IDENTITY_DATABASE_URL"),
    max: 5,
  });
  readonly privatePool = new Pool({
    connectionString: required("APP_DATABASE_URL"),
    max: 5,
  });
  readonly worker = new Pool({
    connectionString: required("WORKER_DATABASE_URL"),
    max: 2,
  });
  async asUser<T>(
    owner: string,
    action: (db: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.privatePool.connect();
    try {
      await client.query("BEGIN");
      if (
        (await client.query("SELECT to_regprocedure('hub.bus_lock()') f"))
          .rows[0].f
      )
        await client.query("SELECT hub.bus_lock()");
      const principal = this.principal();
      if (principal && principal.owner !== owner) throw Error("ACTOR_MISMATCH");
      const secured = !!(
        await client.query(
          "SELECT to_regprocedure('hub.security_require_session(text,text,bigint)') f",
        )
      ).rows[0].f;
      if (principal && secured) {
        await client.query("SELECT hub.security_lock_request($1,$2,$3)", [
          principal.sessionId,
          owner,
          principal.revision,
        ]);
      }
      await client.query("SELECT set_config('app.user_id',$1,true)", [owner]);
      const result = await action(client);
      if (principal && secured)
        await client.query("SELECT hub.security_require_session($1,$2,$3)", [
          principal.sessionId,
          owner,
          principal.revision,
        ]);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async close() {
    await Promise.all([
      this.identity.end(),
      this.privatePool.end(),
      this.worker.end(),
    ]);
  }
}
