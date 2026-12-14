import type { ExactAssetReference } from './asset-publication.mjs';

export type ExactObjectMetadata = {
  versionId?: string;
  contentLength?: number;
  sha256?: string;
  encryption?: string;
  kmsKeyId?: string | null;
};
export type ExactObjectStore = {
  bucket: string;
  head(input: {key:string;versionId:string;signal:AbortSignal}): Promise<ExactObjectMetadata>;
  get(input: {key:string;versionId:string;signal:AbortSignal}): Promise<ExactObjectMetadata & {
    body: AsyncIterable<Uint8Array> & {destroy(): unknown};
  }>;
};
/** onChunk is for trusted isolated staging only and does not authorize output. */
export function verifyExactObject(store:ExactObjectStore, reference:unknown, options:{
  region:string;
  onChunk?:(chunk:Buffer)=>Promise<void>|void;
  signal?:AbortSignal;
}):Promise<{reference:ExactAssetReference;size:number}>;
