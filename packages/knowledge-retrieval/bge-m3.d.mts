import type * as Ort from 'onnxruntime-node';

export const profile: { id: string; dimensions: number; maxTokens: number; files: Record<string, string> };
export const embeddingRevision: string;
export type BgeM3 = {
  embed(texts: string[], signal?: AbortSignal): Promise<{ vectors: Float32Array[]; tokens: number }>;
  close(): Promise<void>;
};
export function createBgeM3(directory: string, ort: typeof Ort, threads?: number): Promise<BgeM3>;
