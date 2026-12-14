import { z } from "zod";
/** P1.2 exposes capability discovery; no assistant or uploaded document chooses executable code. */
export const processorCapabilities = [
  {
    id: "identify_format",
    version: 1,
    available: true,
    executor: "asset-intake",
  },
  {
    id: "verify_sha256",
    version: 1,
    available: true,
    executor: "asset-intake",
  },
  {
    id: "pdf_page_pixels",
    version: 1,
    available: true,
    executor: "client-preview",
  },
  ...[
    "pdf_text",
    "ocr",
    "word_text",
    "ppt_text",
    "sheet_cells",
    "image_transform",
    "audio_transcribe",
    "video_metadata",
  ].map((id) => ({
    id,
    version: 1,
    available: false,
    executor: "future-isolated-worker",
  })),
] as const;
export const processRequestSchema = z
  .object({
    operationId: z.string().uuid(),
    assetVersionId: z.string().uuid(),
    authorityId: z.string().uuid(),
    processor: z.string().max(60),
    processorVersion: z.number().int().positive(),
    grantRevision: z.number().int().nonnegative(),
    deadline: z.string().datetime(),
  })
  .strict();
export type ProcessRequest = z.infer<typeof processRequestSchema>;
export type ProcessResult = {
  operationId: string;
  inputSha256: string;
  status: "candidate" | "rejected" | "failed";
  outputs: { contentHash: string; mime: string; size: number }[];
  reason?: string;
};
export interface FileProcessor {
  readonly id: string;
  readonly version: number;
  run(
    req: ProcessRequest,
    input: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
  ): Promise<ProcessResult>;
}
