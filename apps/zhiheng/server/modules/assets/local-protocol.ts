import { createHash } from "node:crypto";
import { z } from "zod";
export class LocalError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export function bad(status: number, code: string, msg: string): never {
  throw new LocalError(status, code, msg);
}
export const sha = (b: Buffer | string) =>
  createHash("sha256").update(b).digest("hex");
export type Import = {
  id: string;
  spec: string;
  state: string;
  result: string | null;
  parts: string;
  expires: number;
  source: string;
};
export type Asset = {
  id: string;
  name: string;
  category: string;
  revision: number;
  deleted_at: string | null;
  source_ref: string;
  rights: string;
};
export type Version = {
  id: string;
  asset_id: string;
  seq: number;
  filename: string;
  mime: string;
  size_bytes: number;
  sha256: string;
  state: string;
  object_id: string;
};
export const uid = (v: string) => z.string().uuid().parse(v);

export type LocalCall = {
  trustedTaskConfig?: true;
  uiChannel?: "desktop" | "web";
  trustedDesktop?: true;
  trustedScheduler?: true;
  trustedProtected?: true;
  method: string;
  url: string;
  json?: unknown;
  bytes?: Buffer;
  generation?: string;
};
export type LocalResponse = {
  status?: number;
  json?: unknown;
  bytes?: Buffer;
  headers?: Record<string, string>;
};
