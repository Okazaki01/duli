import {
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import { promisify } from "node:util";
import type { PoolClient } from 'pg';
import { Request, Response } from "express";
import { HttpException } from "@nestjs/common";
import { Database } from "./database";
import { AdminLoginCodes } from './admin-login-codes';
const scrypt = promisify(scryptCallback);
export const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function fail(status: number, code: string, message: string): never {
  throw new HttpException({ code, message }, status);
}
export interface Principal {
  id: string;
  email: string;
  displayName: string;
  sessionId: string;
  csrfToken: string;
  permissionRevision?: number;
  credentialRevision?: number;
  generation?: string;
}
export class Identity {
  private protectionObserver:((owner?:string)=>Promise<void>)|undefined;
  private protectionFence:((owner:string,session:string)=>Promise<void>)|undefined;
  private assetSessionFence:((owner:string,session:string)=>Promise<void>)|undefined;
  setProtectionObserver(observer:(owner?:string)=>Promise<void>){this.protectionObserver=observer;}
  setProtectionFence(fence:(owner:string,session:string)=>Promise<void>){this.protectionFence=fence;}
  setAssetSessionFence(fence:(owner:string,session:string)=>Promise<void>){this.assetSessionFence=fence;}
  readonly cookieName =
    process.env.NODE_ENV === "production"
      ? "__Host-cpa_session"
      : "cpa_session";
  private readonly adminCodes: AdminLoginCodes;
  constructor(private db: Database, private readonly generation?: string, adminCodes?: AdminLoginCodes,
    private readonly webAdministration = false) {
    this.adminCodes = adminCodes ?? new AdminLoginCodes(db, generation);
  }
  private maintenance(): never {
    return fail(503, 'CLIENT_MAINTENANCE', '服务器正在维护，请先使用本机功能，维护结束后再登录。');
  }
  private async requireClientAccess(client?: PoolClient) {
    if (!this.webAdministration) return;
    const sql = 'SELECT maintenance FROM identity.client_access WHERE singleton';
    const result = client ? await client.query(sql + ' FOR SHARE') : await this.db.identity.query(sql);
    if (result.rows[0].maintenance) this.maintenance();
  }
  private async secured() {
    return (
      await this.db.identity.query(
        "SELECT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='hub' AND p.proname='security_revoke_session') f",
      )
    ).rows[0].f;
  }
  private async audit(
    owner: string | null,
    subject: string,
    action: string,
    outcome: string,
    reason: string,
  ) {
    if (await this.secured())
      await this.db.identity.query(
        "SELECT hub.security_identity_audit($1,$2,$3,$4,$5)",
        [owner, subject, action, outcome, reason],
      );
  }

  async passwordHash(password: string) {
    const salt = randomBytes(16).toString("hex");
    return (
      salt +
      ":" +
      ((await scrypt(password, salt, 64)) as Buffer).toString("hex")
    );
  }
  async register(
    input: { email: string; displayName: string; password: string },
    req: Request,
    res: Response,
  ) {
    const id = randomUUID();
    const passwordHash = await this.passwordHash(input.password);
    try {
      const sql = 'INSERT INTO identity.users(id,email,display_name,password_hash) ';
      const values = this.webAdministration
        ? 'SELECT $1::uuid,$2,$3,$4 WHERE NOT (SELECT maintenance FROM identity.client_access WHERE singleton FOR SHARE)'
        : 'VALUES($1,$2,$3,$4)';
      const result = await this.db.identity.query(sql + values, [id, input.email, input.displayName, passwordHash]);
      if (result.rowCount === 0) this.maintenance();
    } catch (e: any) {
      if (e.code === "23505")
        fail(409, "ACCOUNT_UNAVAILABLE", "该邮箱暂不可用于注册，请尝试登录。");
      throw e;
    }
    return this.newSession(id, input.email, input.displayName, req, res, passwordHash);
  }
  async login(
    input: { email: string; password: string; adminCode?: string },
    req: Request,
    res: Response,
  ) {
    await this.requireClientAccess();
    const result = await this.db.identity.query(
      "SELECT id,email,display_name,password_hash FROM identity.users WHERE email=$1 OR id=(SELECT owner_id FROM identity.login_names WHERE login_name=$1)",
      [input.email],
    );
    const user = result.rows[0];
    const validHash =
      typeof user?.password_hash === "string" &&
      /^[a-f0-9]{32}:[a-f0-9]{128}$/.test(user.password_hash);
    const [salt, stored] = (
      validHash ? user.password_hash : "0".repeat(32) + ":" + "0".repeat(128)
    ).split(":");
    const candidate = (await scrypt(input.password, salt, 64)) as Buffer;
    if (
      !timingSafeEqual(candidate, Buffer.from(stored, "hex")) ||
      !user ||
      !validHash
    ) {
      await this.audit(
        null,
        "",
        "DEVICE_AUTH_DENIED",
        "DENY",
        "INVALID_CREDENTIALS",
      );
      fail(401, "INVALID_CREDENTIALS", "邮箱、登录名或密码不正确。");
    }
    return this.newSession(user.id, user.email, user.display_name, req, res, user.password_hash, input.adminCode);
  }
  async verifyOwnPassword(owner: string, password: string): Promise<string | undefined> {
    const row = (await this.db.identity.query('SELECT password_hash FROM identity.users WHERE id=$1', [owner])).rows[0];
    const valid = typeof row?.password_hash === 'string' && /^[a-f0-9]{32}:[a-f0-9]{128}$/.test(row.password_hash);
    const encoded = valid ? row.password_hash : '0'.repeat(32) + ':' + '0'.repeat(128);
    const [salt, stored] = encoded.split(':');
    const candidate = (await scrypt(password, salt, 64)) as Buffer;
    return valid && timingSafeEqual(candidate, Buffer.from(stored, 'hex')) ? encoded : undefined;
  }
  private async newSession(
    id: string,
    email: string,
    displayName: string,
    req: Request,
    res: Response,
    verifiedHash: string,
    adminCode?: string,
  ) {
    const sessionId = randomUUID();
    const token = randomBytes(32).toString("hex"),
      csrf = randomBytes(32).toString("hex");
    const device = req.get("user-agent")?.includes("Electron")
      ? "Windows 桌面端"
      : "Web 浏览器";
    // Verify and reserve first. Rejected codes commit their counter without fencing any prior session.
    const old = req.cookies?.[this.cookieName];
    let client: import('pg').PoolClient | undefined = await this.db.identity.connect();
    let inTransaction = false;
    let accepted: any;
    let fenceResult = 'NOT_ATTEMPTED', fencing = false;
    try {
      await client.query("BEGIN");
      inTransaction = true;
      await this.requireClientAccess(client);
      accepted = await this.adminCodes.preflight(client, id, verifiedHash, adminCode, sessionId);
      await client.query("COMMIT");
      inTransaction = false;
      client.release(); client = undefined;
      if (!accepted.accepted) fail(401, accepted.code, '管理员验证码无效或已失效，请查看运维面板后重试。');
      // The existing fences may acquire hub.sched_head themselves, so never hold it here.
      if(typeof old==='string'&&(this.protectionFence||this.assetSessionFence)){
        const prior=(await this.db.identity.query('SELECT id,owner_id FROM identity.sessions WHERE token_hash=$1',[hash(old)])).rows[0];
        if(prior){
          let protectionConfirmed = false;
          if (this.protectionFence) {
            fenceResult = 'PROTECTION_UNCONFIRMED'; fencing = true;
            await this.protectionFence(prior.owner_id,prior.id);
            fencing = false; protectionConfirmed = true; fenceResult = 'PROTECTION_CONFIRMED';
          }
          if (this.assetSessionFence) {
            fenceResult = protectionConfirmed ? 'ASSET_UNCONFIRMED_AFTER_PROTECTION' : 'ASSET_UNCONFIRMED'; fencing = true;
            await this.assetSessionFence(prior.owner_id,prior.id);
            fencing = false; fenceResult = protectionConfirmed ? 'PROTECTION_AND_ASSET_CONFIRMED' : 'ASSET_CONFIRMED';
          }
        }
      }
      client = await this.db.identity.connect();
      await client.query("BEGIN");
      inTransaction = true;
      await this.requireClientAccess(client);
      const confirmation = await this.adminCodes.finish(client, id, verifiedHash, sessionId, accepted);
      if (typeof old === "string") {
        if (
          (
            await client.query(
              "SELECT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='hub' AND p.proname='security_revoke_session') f",
            )
          ).rows[0].f
        ) {
          const row = (
            await client.query(
              "SELECT id,owner_id FROM identity.sessions WHERE token_hash=$1",
              [hash(old)],
            )
          ).rows[0];
          if (row)
            await client.query("SELECT hub.security_revoke_session($1,$2)", [
              row.owner_id,
              row.id,
            ]);
        } else
          await client.query(
            "UPDATE identity.sessions SET revoked_at=now() WHERE token_hash=$1",
            [hash(old)],
          );
      }
      await client.query(
        "INSERT INTO identity.sessions(id,owner_id,token_hash,csrf_token,device_label,expires_at,sync_generation,credential_revision,admin_role_revision) VALUES($1,$2,$3,$4,$5,now()+interval '7 days',$6,$7,$8)",
        [sessionId, id, hash(token), csrf, device, this.generation ?? null, confirmation.credentialRevision, confirmation.adminRoleRevision],
      );
      if (
        (
          await client.query(
            "SELECT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='hub' AND p.proname='security_identity_audit') f",
          )
        ).rows[0].f
      )
        await client.query(
          "SELECT hub.security_identity_audit($1,$2,$3,$4,$5)",
          [id, sessionId, "DEVICE_LOGIN", "ALLOW", "AUTHENTICATED"],
        );
      await client.query("COMMIT");
      inTransaction = false;
    } catch (e) {
      if (inTransaction && client) await client.query("ROLLBACK").catch(() => {});
      client?.release(); client = undefined;
      const message = (e as { message?: string }).message;
      if (accepted?.reservationId) {
        const reason = fencing ? 'FENCE_UNCONFIRMED' : message === 'ADMIN_RESERVATION_EXPIRED' ? 'EXPIRED' :
          message === 'LOGIN_CREDENTIAL_CHANGED' || message === 'LOGIN_STATE_CHANGED' ? 'STATE_CHANGED' : 'COMMIT_UNCONFIRMED';
        try { await this.db.identity.query('SELECT governance.admin_login_post_failure($1,$2,$3,$4)', [id, sessionId, reason, fenceResult]); }
        catch { console.error('ADMIN_LOGIN_AUDIT_UNAVAILABLE'); }
      }
      if (message === 'LOGIN_CREDENTIAL_CHANGED') fail(409, 'LOGIN_CREDENTIAL_CHANGED', '登录期间账号密码已变化，请使用当前密码重新登录。');
      if (message === 'LOGIN_STATE_CHANGED' || message === 'ADMIN_RESERVATION_EXPIRED') fail(409, message, '登录期间安全状态已变化，请重新获取验证码并登录。');
      throw e;
    } finally {
      client?.release();
    }
    await this.protectionObserver?.(id);
    res.cookie(this.cookieName, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
      maxAge: 7 * 24 * 3600 * 1000,
    });
    res.setHeader("Cache-Control", "no-store");
    return { user: { id, email, displayName }, csrfToken: csrf };
  }
  async authenticate(req: Request): Promise<Principal> {
    const token = req.cookies?.[this.cookieName];
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token))
      fail(401, "AUTH_REQUIRED", "请先登录。");
    const { rows } = await this.db.identity.query(
      `SELECT s.id AS session_id,s.csrf_token,(to_jsonb(s)->>'permission_revision') AS permission_revision,(to_jsonb(s)->>'credential_revision') AS credential_revision,(to_jsonb(s)->>'sync_generation') AS sync_generation,u.id,u.email,u.display_name FROM identity.sessions s JOIN identity.users u ON u.id=s.owner_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now()`,
      [hash(token)],
    );
    if (!rows.length) {
      await this.audit(
        null,
        "",
        "DEVICE_AUTH_DENIED",
        "DENY",
        "SESSION_EXPIRED",
      );
      fail(401, "SESSION_EXPIRED", "登录已失效，请重新登录。");
    }
    const s = rows[0];
    if ((s.sync_generation ?? null) !== (this.generation ?? null)) fail(401, 'SESSION_GENERATION_EXPIRED', '服务恢复后原登录已失效，请重新登录并核对同步关系。');
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const csrf = req.get("x-csrf-token") ?? "";
      if (
        !/^[a-f0-9]{64}$/.test(csrf) ||
        Buffer.byteLength(csrf) !== Buffer.byteLength(s.csrf_token) ||
        !timingSafeEqual(Buffer.from(csrf), Buffer.from(s.csrf_token))
      )
        fail(403, "CSRF_REJECTED", "请求校验失败，请刷新页面。");
    }
    await this.db.identity.query(
      "UPDATE identity.sessions SET last_seen_at=now() WHERE id=$1",
      [s.session_id],
    );
    return {
      id: s.id,
      email: s.email,
      displayName: s.display_name,
      sessionId: s.session_id,
      csrfToken: s.csrf_token,
      permissionRevision: Number(s.permission_revision ?? 1),
      credentialRevision: Number(s.credential_revision ?? 1),
      generation: s.sync_generation ?? undefined,
    };
  }
  async logout(user: Principal, res: Response) {
    await this.protectionFence?.(user.id,user.sessionId);
    await this.assetSessionFence?.(user.id,user.sessionId);
    if (await this.secured())
      await this.db.identity.query(
        "SELECT hub.security_revoke_session($1,$2,$3)",
        [user.id, user.sessionId, user.sessionId],
      );
    else
      await this.db.identity.query(
        "UPDATE identity.sessions SET revoked_at=now() WHERE id=$1 AND owner_id=$2",
        [user.sessionId, user.id],
      );
    await this.audit(
      user.id,
      user.sessionId,
      "DEVICE_LOGOUT",
      "ALLOW",
      "SESSION_REVOKED",
    );
    await this.protectionObserver?.(user.id);
    this.clearCookie(res);
  }
  private clearCookie(res: Response) {
    res.clearCookie(this.cookieName, {
      path: "/",
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
    });
  }
  async credentialChanged(owner: string, res: Response) {
    this.clearCookie(res);
    await this.protectionObserver?.(owner);
  }
  async sessions(user: Principal) {
    const { rows } = await this.db.identity.query(
      'SELECT id,device_label AS "deviceLabel",created_at AS "createdAt",last_seen_at AS "lastSeenAt" FROM identity.sessions WHERE owner_id=$1 AND revoked_at IS NULL AND expires_at>now() ORDER BY created_at DESC',
      [user.id],
    );
    return {
      items: rows.map((s) => ({ ...s, current: s.id === user.sessionId })),
    };
  }
  async revoke(user: Principal, id: string) {
    await this.protectionFence?.(user.id,id);
    await this.assetSessionFence?.(user.id,id);
    const ok = (await this.secured())
      ? (
          await this.db.identity.query(
            "SELECT hub.security_revoke_session($1,$2,$3) ok",
            [user.id, id, user.sessionId],
          )
        ).rows[0].ok
      : !!(
          await this.db.identity.query(
            "UPDATE identity.sessions SET revoked_at=now() WHERE id=$1 AND owner_id=$2 RETURNING id",
            [id, user.id],
          )
        ).rowCount;
    if (!ok) fail(404, "NOT_FOUND", "未找到该会话。");
    await this.protectionObserver?.(user.id);
  }
}
