import { z } from "zod";
import { keyContext } from "./crypto";

export interface WrappedRoot {
  blob: string;
  version: string;
  mode: "TEST-CNG" | "PRODUCTION";
}
export class KmsClient {
  constructor(
    private endpoint: string,
    private token: string,
    private allowTest = false,
  ) {
    const u = new URL(endpoint);
    if (
      u.protocol !== "https:" &&
      !(allowTest && u.protocol === "http:" && u.hostname === "127.0.0.1")
    )
      throw Error("KMS_HTTPS_REQUIRED");
  }
  private async request(path: string, body: unknown) {
    const r = await fetch(this.endpoint + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + this.token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2000),
    });
    if (!r.ok) throw Error("KMS_UNAVAILABLE");
    const value = z
      .object({ mode: z.enum(["TEST-CNG", "PRODUCTION"]) })
      .passthrough()
      .parse(await r.json());
    if (value.mode === "TEST-CNG" && !this.allowTest)
      throw Error("TEST_KMS_FORBIDDEN");
    return value;
  }
  async health() {
    return this.request("/health", []);
  }
  async generate(
    delivery: string,
    version: string,
    record: string,
    realm: string,
  ): Promise<WrappedRoot> {
    return z
      .object({
        blob: z.string(),
        version: z.string(),
        mode: z.enum(["TEST-CNG", "PRODUCTION"]),
      })
      .parse(
        await this.request("/generate", [
          keyContext(delivery, version, record, realm),
        ]),
      );
  }
  async unwrap(
    root: WrappedRoot,
    delivery: string,
    version: string,
    record: string,
    realm: string,
  ): Promise<Buffer> {
    const reply = await this.request("/unwrap", [
      root.blob,
      root.version,
      keyContext(delivery, version, record, realm),
    ]);
    const key = Buffer.from(z.string().parse(reply.key), "base64");
    if (key.length !== 32) throw Error("KMS_INVALID_KEY");
    return key;
  }
  async rotate() {
    return this.request("/rotate", []);
  }
  async signingKey(): Promise<string> {
    return z.string().parse((await this.request("/signing-key", [])).publicKey);
  }
  async sign(payload: string): Promise<string> {
    return z
      .string()
      .parse(
        (await this.request("/sign", [Buffer.from(payload).toString("base64")]))
          .signature,
      );
  }
  async disable(version: string) {
    return this.request("/disable", [version]);
  }
  async testFault(
    fault: "none" | "unavailable" | "wrong-key" | "drop-generate",
  ) {
    if (!this.allowTest) throw Error("TEST_ONLY");
    return this.request("/fault", [fault]);
  }
  async testProperties() {
    if (!this.allowTest) throw Error("TEST_ONLY");
    return this.request("/guard-properties", []);
  }
  async rewrap(
    root: WrappedRoot,
    delivery: string,
    version: string,
    record: string,
    realm: string,
  ): Promise<WrappedRoot> {
    return z
      .object({
        blob: z.string(),
        version: z.string(),
        mode: z.enum(["TEST-CNG", "PRODUCTION"]),
      })
      .parse(
        await this.request("/rewrap", [
          root.blob,
          root.version,
          keyContext(delivery, version, record, realm),
        ]),
      );
  }
}
