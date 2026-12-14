import { z } from "zod";
import { isSafeAssetFilename } from "./formats";
export const PART = 8 * 1024 * 1024;
export const limit = 512 * 1024 * 1024;
export const categories = [
  "document",
  "presentation",
  "sheet",
  "image",
  "audio",
  "video",
  "knowledge",
  "question",
  "ai",
  "archive",
] as const;
export const importSpec = z
  .object({
    operationId: z.string().uuid(),
    assetId: z.string().uuid().optional(),
    expectedRevision: z.number().int().nonnegative().default(0),
    filename: z
      .string()
      .trim()
      .min(1)
      .max(180)
      .refine(
        (v) =>
          isSafeAssetFilename(v) &&
          !/[\\/:*?"<>|\x00-\x1f]/.test(v) &&
          !v.includes("..") &&
          !/[. ]$/.test(v),
      ),
    size: z.number().int().min(1).max(limit),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    mime: z.string().max(120).default("application/octet-stream"),
    name: z.string().trim().min(1).max(180),
    category: z.enum(categories),
    space: z.enum(["private", "public"]).default("private"),
    subject: z.string().max(80).optional(),
    year: z.number().int().min(1990).max(2100).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(30).default([]),
    stage: z
      .enum(["professional", "comprehensive", "unverified"])
      .default("unverified"),
    paper: z.enum(["I", "II"]).optional(),
    syllabusVersion: z.string().max(100).optional(),
    knowledgeRefs: z
      .array(z.string().trim().min(1).max(100))
      .max(50)
      .default([]),
    sourceVersions: z.array(z.string().uuid()).max(25).default([]),
    sourceType: z.enum([
      "private",
      "official",
      "licensed",
      "third-party",
      "ai",
      "unknown",
    ]),
    sourceRef: z.string().max(500).default(""),
    rights: z
      .enum(["private-use", "public-distribution", "unknown"])
      .default("private-use"),
  })
  .strict()
  .refine(
    (x) => !x.paper || x.stage === "comprehensive",
    "综合卷号仅适用于综合阶段",
  )
  .refine(
    (x) => (x.assetId ? x.expectedRevision > 0 : x.expectedRevision === 0),
    "新建和修订版本不匹配",
  );
export type Spec = z.infer<typeof importSpec>;
