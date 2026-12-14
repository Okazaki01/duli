import { spawn, type ChildProcess } from "node:child_process";
import { readFile, mkdir, open } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, extname } from "node:path";
import {
  inspectBundleFile,
  BUNDLE_MAGIC,
} from "../../../packages/revocable/bundle";
import { formatSchema } from "../../../packages/revocable/crypto";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { LocalCoordinator } from "../server/modules/assets/coordinator";

type Session = { cookie: string; csrf: string; userId: string };
export class NativeProtectedLauncher {
  private children = new Set<ChildProcess>();
  private opening = false;
  private coordinator: LocalCoordinator;
  constructor(
    private root: string,
    master: Buffer,
    private binary: string,
    private apiOrigin: string,
    private session: () => Session | undefined,
    private allowTest = false,
    private onFailure: (message: string) => void = () => {},
  ) {
    this.coordinator = new LocalCoordinator(join(root, "hub"), master);
  }
  private async trust() {
    if (!existsSync(this.binary)) throw Error("受保护运行时尚未构建。");
    const u = new URL(this.apiOrigin);
    if (
      u.protocol !== "https:" &&
      !(this.allowTest && u.hostname === "127.0.0.1")
    )
      throw Error("受保护账号服务需要 HTTPS。");
    const response = await fetch(
      this.apiOrigin + "/api/v2/hub/protected/trust",
      { signal: AbortSignal.timeout(2500) },
    );
    if (!response.ok) throw Error("受保护密钥服务尚未配置。");
    const trust = z
      .object({
        publicKey: z.string(),
        mode: z.enum(["TEST-CNG", "PRODUCTION"]),
        krs: z.string().url(),
        realm: z.string().uuid(),
      })
      .parse(await response.json());
    if (trust.mode === "TEST-CNG" && !this.allowTest)
      throw Error("当前为测试密钥服务，正式模式拒绝打开。");
    const krs = new URL(trust.krs);
    if (
      krs.protocol !== "https:" &&
      !(this.allowTest && krs.hostname === "127.0.0.1")
    )
      throw Error("密钥释放服务需要 HTTPS。");
    return trust;
  }
  async open(version: string) {
    z.string().uuid().parse(version);
    const info = (
      await this.coordinator.call({
        method: "GET",
        url: "/protected-packages/" + version + "?info=1",
      })
    ).json as { parts: number; sha256: string; size: number };
    const job = join(this.root, "protected-runtime", randomUUID());
    await mkdir(job, { recursive: true });
    const file = join(job, "asset.duli");
    const output = await open(file, "wx");
    const digest = createHash("sha256");
    let total = 0;
    try {
      for (let part = 1; part <= info.parts; part++) {
        const pack = await this.coordinator.call({
          method: "GET",
          url: "/protected-packages/" + version + "?part=" + part,
        });
        if (!pack.bytes) throw Error("密文包不存在。");
        digest.update(pack.bytes);
        total += pack.bytes.length;
        await output.writeFile(pack.bytes);
      }
      await output.sync();
    } finally {
      await output.close();
    }
    if (total !== info.size || digest.digest("hex") !== info.sha256)
      throw Error("密文包完整性校验失败。");
    return this.launch("view", file, file, [], job);
  }
  async importPdf(file: string, source: string, expectedCookie?: string) {
    z.string().uuid().parse(source);
    const job = join(this.root, "protected-runtime", randomUUID());
    await mkdir(job, { recursive: true });
    return this.launch(
      "import",
      file,
      join(job, "asset.duli"),
      [source],
      job,
      expectedCookie,
    );
  }
  async sourceForAsset(
    asset: string,
    version: string,
    expectedCookie?: string,
  ) {
    z.string().uuid().parse(asset);
    z.string().uuid().parse(version);
    const session = this.session();
    if (!session) throw Error("请先登录账号服务。");
    if (expectedCookie && expectedCookie !== session.cookie)
      throw Error("账号已切换，请重新选择。");
    const r = await fetch(this.apiOrigin + "/api/v2/hub/protected/sources", {
      method: "POST",
      headers: {
        Cookie: session.cookie,
        "X-CSRF-Token": session.csrf,
        Origin: this.apiOrigin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([asset, version, []]),
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) throw Error("未能建立受保护来源，请核对权利与服务状态。");
    if (this.session()?.cookie !== session.cookie)
      throw Error("账号已切换，请重新选择。");
    return z.object({ source: z.string().uuid() }).parse(await r.json()).source;
  }
  async importPackage(file: string) {
    const trust = await this.trust();
    const packet = await open(file, "r");
    const prefix = Buffer.alloc(8);
    let binary = false,
      container: unknown;
    try {
      const size = (await packet.stat()).size;
      await packet.read(prefix, 0, 8, 0);
      binary = prefix.equals(BUNDLE_MAGIC);
      if (!binary) {
        if (size < 1 || size > 2 * 1024 * 1024)
          throw Error("旧版密文包超过大小上限或格式已损坏。");
        const bytes = Buffer.alloc(size);
        if ((await packet.read(bytes, 0, size, 0)).bytesRead !== size)
          throw Error("密文包已截断。");
        container = JSON.parse(bytes.toString("utf8"));
      }
    } finally {
      await packet.close();
    }
    if (binary) await inspectBundleFile(file, trust.publicKey);
    const receipt = (
      await this.coordinator.call({
        trustedProtected: true,
        method: "POST",
        url: "/internal-protected",
        json: {
          operation: binary ? "install-bundle" : "install",
          ...(binary ? { path: file } : {}),
          container,
          trustKey: trust.publicKey,
        },
      })
    ).json as { versionId: string };
    return this.open(receipt.versionId);
  }
  async revoke(version: string) {
    const session = this.session();
    if (!session) throw Error("请先登录账号服务。");
    const info = (
      await this.coordinator.call({
        method: "GET",
        url:
          "/protected-packages/" + z.string().uuid().parse(version) + "?info=1",
      })
    ).json as { layout: string };
    const pack = await this.coordinator.call({
      method: "GET",
      url:
        "/protected-packages/" + z.string().uuid().parse(version) + "?part=1",
    });
    const container = z
      .object({ delivery: z.string().uuid() })
      .parse(
        info.layout === "RA2_BUNDLE"
          ? JSON.parse(
              pack
                .bytes!.subarray(12, 12 + pack.bytes!.readUInt32LE(8))
                .toString("utf8"),
            )
          : JSON.parse(pack.bytes!.toString("utf8")),
      );
    if (this.session()?.cookie !== session.cookie)
      throw Error("账号已切换，请重新操作。");
    const r = await fetch(this.apiOrigin + "/api/v2/hub/protected/revoke", {
      method: "POST",
      headers: {
        Cookie: session.cookie,
        "X-CSRF-Token": session.csrf,
        Origin: this.apiOrigin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(["delivery", container.delivery]),
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) throw Error("撤权尚未确认，请保留当前记录并核对服务状态。");
  }
  private async launch(
    mode: string,
    file: string,
    output: string,
    sources: string[],
    job: string,
    expectedCookie?: string,
  ) {
    if (this.opening || this.children.size >= 4)
      throw Error("受保护查看器最多同时打开四个，请先关闭其中一个。");
    this.opening = true;
    try {
      return await this.launchSingle(
        mode,
        file,
        output,
        sources,
        job,
        expectedCookie,
      );
    } finally {
      this.opening = false;
    }
  }
  private async launchSingle(
    mode: string,
    file: string,
    output: string,
    sources: string[],
    job: string,
    expectedCookie?: string,
  ) {
    const session = this.session();
    if (!session) throw Error("请先登录账号服务。");
    if (expectedCookie && expectedCookie !== session.cookie)
      throw Error("账号已切换，请重新选择。");
    const trust = await this.trust();
    if (this.session()?.cookie !== session.cookie)
      throw Error("账号已切换，请重新选择。");
    const identity = (
      await this.coordinator.call({
        trustedScheduler: true,
        method: "GET",
        url: "/internal-scheduler-identity",
      })
    ).json as { authority: string };
    const profile = join(
      this.root,
      "protected-runtime",
      "devices",
      createHash("sha256").update(session.cookie).digest("hex"),
    );
    await mkdir(profile, { recursive: true });
    const nativeEnv = Object.fromEntries(
      [
        "SystemRoot",
        "WINDIR",
        "USERPROFILE",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "PATH",
        "DOTNET_ROOT",
      ]
        .filter((name) => process.env[name])
        .map((name) => [name, process.env[name]!]),
    );
    // Existing development overrides may name the managed DLL. Start its GUI
    // apphost directly so the watchdog does not allocate a console host.
    const executable = this.binary.replace(/\.dll$/i, ".exe");
    if (!/\.exe$/i.test(executable) || !existsSync(executable))
      throw Error("缺少受保护运行时的 Windows 启动程序。");
    const child = spawn(executable, [], {
      env: nativeEnv,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.children.add(child);
    await new Promise<void>((done, reject) => {
      child.once("spawn", () => done());
      child.once("error", reject);
    });
    let resolveReady!: () => void, rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((yes, no) => {
      resolveReady = yes;
      rejectReady = no;
    });
    let wasReady = false;
    const timer = setTimeout(() => {
      rejectReady(Error("受保护查看器未能启动。"));
      child.kill();
    }, 5000);
    let buffer = "";
    child.stdout!.on("data", (bytes: Buffer) => {
      buffer += bytes.toString("utf8");
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let value: {
          kind: string;
          facts?: { version: string; reason?: string };
        };
        try {
          value = JSON.parse(line);
        } catch {
          continue;
        }
        if (value.kind === "RUNTIME_READY") {
          wasReady = true;
          clearTimeout(timer);
          resolveReady();
        }
        if (
          value.kind === "FROZEN" &&
          value.facts?.reason &&
          value.facts.reason !== "VIEW_CLOSED"
        )
          this.onFailure(
            "受保护查看已安全关闭，请核对网络、授权与文件完整性。",
          );
        if (value.kind === "REGISTRATION_READY")
          void (async () => {
            if (this.session()?.cookie !== session.cookie)
              throw Error("ACCOUNT_CHANGED");
            const reader = await open(output, "r");
            const prefix = Buffer.alloc(8);
            try {
              await reader.read(prefix, 0, 8, 0);
            } finally {
              await reader.close();
            }
            const binary = prefix.equals(BUNDLE_MAGIC);
            const container = binary
              ? undefined
              : JSON.parse(await readFile(output, "utf8"));
            const receipt = (
              await this.coordinator.call({
                trustedProtected: true,
                method: "POST",
                url: "/internal-protected",
                json: {
                  operation: binary ? "install-bundle" : "install",
                  ...(binary ? { path: output } : {}),
                  container,
                  trustKey: trust.publicKey,
                },
              })
            ).json as {
              authority: string;
              receiptId: string;
              generation: string;
            };
            child.stdin!.write(
              Buffer.from(
                JSON.stringify([
                  receipt.authority,
                  receipt.receiptId,
                  receipt.generation,
                ]),
              ).toString("base64") + "\n",
            );
          })().catch(() => child.kill());
        if (
          ["DELIVERY_ACTIVE", "PDF_VISIBLE", "ASSET_VISIBLE"].includes(
            value.kind,
          ) &&
          value.facts?.version
        )
          void this.coordinator
            .call({
              trustedProtected: true,
              method: "POST",
              url: "/internal-protected",
              json: { operation: "active", version: value.facts.version },
            })
            .catch(() => {});
      }
    });
    child.stderr!.on("data", () => {});
    child.once("exit", () => {
      this.children.delete(child);
      clearTimeout(timer);
      if (!wasReady)
        rejectReady(
          Error("受保护查看器启动失败，可能已达到四个窗口的安全上限。"),
        );
    });
    child.stdin!.write(
      Buffer.from(
        JSON.stringify({
          Mode: mode,
          Api: this.apiOrigin + "/api/v2/hub/protected",
          Krs: trust.krs,
          Cookie: session.cookie,
          Csrf: session.csrf,
          Profile: profile,
          File: file,
          Output: output,
          Log: join(job, "runtime.jsonl"),
          TrustKey: trust.publicKey,
          LocalAuthority: identity.authority,
          Sources: sources,
          Test: this.allowTest && trust.mode === "TEST-CNG",
          EnrollmentCode: "",
          Format:
            mode === "import"
              ? formatSchema.parse(extname(file).slice(1).toLowerCase())
              : undefined,
        }),
      ).toString("base64") + "\n",
    );
    await ready;
    return { started: true };
  }
  async close() {
    for (const child of this.children) child.kill();
    await this.coordinator.close();
  }
}
