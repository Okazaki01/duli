import { Readable, PassThrough } from "node:stream";
import type { StorageCredentials, StorageCredentialProvider } from "./storage-credentials";
import type { FinalizeRequestMiddleware, SerializeMiddleware } from "@smithy/types";
import { SignatureV4 } from "@smithy/signature-v4";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  HeadBucketCommand,
  ListPartsCommand,
  ListMultipartUploadsCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
  type ServiceInputTypes,
  type ServiceOutputTypes,
  UploadPartCommand,
} from "@aws-sdk/client-s3";

export type S3StoreConfig = {
  endpoint: string;
  region: string;
  bucket: string;
  credentials: StorageCredentials | StorageCredentialProvider;
  forcePathStyle?: boolean;
  keyPrefix?: string;
  encryption?: "AES256" | "aws:kms";
  kmsKeyId?: string;
};

export type S3Body = string | Uint8Array | Readable;
type RequestOptions = { signal?: AbortSignal };
type ObjectRequest = RequestOptions & { key: string; versionId?: string };
type UploadRequest = RequestOptions & { key: string; uploadId: string };
type BodyRequest = { body: S3Body; contentLength?: number };

export type S3Part = { partNumber: number; etag: string; size?: number };
export type S3PartPage = {
  parts: S3Part[];
  isTruncated: boolean;
  nextPartNumberMarker?: string;
};

export type S3StoreErrorCode =
  | "INVALID_REQUEST"
  | "INVALID_RESPONSE"
  | "NOT_FOUND"
  | "PRECONDITION_FAILED"
  | "CONFLICT"
  | "ACCESS_DENIED"
  | "INVALID_RANGE"
  | "CONDITIONAL_WRITE_UNSUPPORTED"
  | "ABORTED"
  | "UNAVAILABLE";

/** Public errors contain no original SDK error, key, endpoint, credential or response body. */
export class S3StoreError extends Error {
  readonly code: S3StoreErrorCode;
  readonly status?: number;
  readonly missingKind?: 'VERSION' | 'KEY' | 'BUCKET' | 'UNCLASSIFIED';

  constructor(code: S3StoreErrorCode, status?: number, missingKind?: 'VERSION' | 'KEY' | 'BUCKET' | 'UNCLASSIFIED') {
    super(`Object storage operation failed: ${code}`);
    this.name = "S3StoreError";
    this.code = code;
    this.status = status;
    this.missingKind = missingKind;
  }
}

function invalid(): never {
  throw new S3StoreError("INVALID_REQUEST");
}

function safeError(error: unknown): S3StoreError {
  if (error instanceof S3StoreError) return error;
  const value = error as {
    name?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  } | null;
  const rawStatus = value?.$metadata?.httpStatusCode;
  const status =
    typeof rawStatus === "number" &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
      ? rawStatus
      : undefined;
  const name = value?.name;
  if (name === "AbortError") return new S3StoreError("ABORTED", status);
  if (
    status === 404 ||
    name === "NoSuchKey" ||
    name === "NoSuchVersion" ||
    name === "NoSuchUpload" ||
    name === "NotFound"
  ) {
    const missingKind = name === 'NoSuchVersion' ? 'VERSION' : name === 'NoSuchKey' ? 'KEY' :
      name === 'NoSuchBucket' ? 'BUCKET' : 'UNCLASSIFIED';
    return new S3StoreError("NOT_FOUND", status, missingKind);
  }
  if (status === 412 || name === "PreconditionFailed")
    return new S3StoreError("PRECONDITION_FAILED", status);
  if (status === 409 || name === "ConditionalRequestConflict")
    return new S3StoreError("CONFLICT", status);
  if (status === 401 || status === 403 || name === "AccessDenied")
    return new S3StoreError("ACCESS_DENIED", status);
  if (status === 416 || name === "InvalidRange")
    return new S3StoreError("INVALID_RANGE", status);
  return new S3StoreError("UNAVAILABLE", status);
}

function nonempty(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) invalid();
}

function integer(
  value: unknown,
  min: number,
  max: number,
): asserts value is number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    invalid();
}

function digest(value: string): string {
  if (typeof value !== "string" || !/^[a-f\d]{64}$/i.test(value)) invalid();
  return value.toLowerCase();
}

function bodyLength(input: BodyRequest): number {
  let actual: number | undefined;
  if (typeof input.body === "string") actual = Buffer.byteLength(input.body);
  else if (input.body instanceof Uint8Array) actual = input.body.byteLength;
  else if (!(input.body instanceof Readable)) invalid();
  if (input.contentLength !== undefined) {
    integer(input.contentLength, 0, Number.MAX_SAFE_INTEGER);
    if (actual !== undefined && input.contentLength !== actual) invalid();
    return input.contentLength;
  }
  if (actual === undefined) invalid();
  return actual;
}

function objectFields(output: {
  ContentLength?: number;
  ContentType?: string;
  ServerSideEncryption?: string;
  SSEKMSKeyId?: string;
  ContentRange?: string;
  ETag?: string;
  VersionId?: string;
  Metadata?: Record<string, string>;
}) {
  const hash = output.Metadata?.sha256;
  return {
    encryption: output.ServerSideEncryption,
    kmsKeyId: output.SSEKMSKeyId,
    contentLength: output.ContentLength,
    contentType: output.ContentType,
    contentRange: output.ContentRange,
    etag: output.ETag,
    versionId: output.VersionId,
    sha256:
      typeof hash === "string" && /^[a-f\d]{64}$/i.test(hash)
        ? hash.toLowerCase()
        : undefined,
  };
}

function checkCredentialExpiration(credentials: StorageCredentials): void {
  if (credentials.expiration === undefined) return;
  const expires = credentials.expiration.valueOf();
  if (!Number.isFinite(expires) || expires <= Date.now())
    throw new S3StoreError("ACCESS_DENIED");
}

// Native COS headers differ from the S3 model used by our callers. Reject
// contradictory aliases instead of silently selecting an object identity.
function cosResponseHeaders(headers: Record<string, string>): Record<string, string> {
  const result = { ...headers };
  const aliases = [
    ["x-cos-version-id", "x-amz-version-id"],
    ["x-cos-delete-marker", "x-amz-delete-marker"],
    ["x-cos-meta-sha256", "x-amz-meta-sha256"],
    ["x-cos-server-side-encryption", "x-amz-server-side-encryption"],
    ["x-cos-server-side-encryption-cos-kms-key-id", "x-amz-server-side-encryption-aws-kms-key-id"],
  ];
  for (const [native, standard] of aliases) {
    if (headers[native] === undefined) continue;
    const value = native === "x-cos-server-side-encryption" && headers[native] === "cos/kms"
      ? "aws:kms" : headers[native];
    if (headers[standard] !== undefined && headers[standard] !== value)
      throw new S3StoreError("INVALID_RESPONSE");
    result[standard] = value;
  }
  return result;
}

// S3 returns a Node Readable in this server runtime. Replace late transport errors too:
// callers must never receive an SDK/socket error that might contain request details.
function safeStream(source: Readable): Readable {
  const output = new PassThrough();
  source.on("error", (error: unknown) => output.destroy(safeError(error)));
  output.on("close", () => source.destroy());
  source.pipe(output);
  return output;
}

/**
 * Thin S3-compatible storage adapter. Callers own authorization, idempotency,
 * lifecycle/reconciliation, and verification of actual bytes against SHA-256.
 * A versioned private bucket and transport/at-rest encryption are deployment concerns.
 */
export class S3ObjectStore {
  private readonly client: S3Client;
  readonly bucket: string;
  readonly encryption?: "AES256" | "aws:kms";
  readonly kmsKeyId?: string;
  readonly keyPrefix: string;
  readonly inventoryScope: string;
  private readonly credentials: StorageCredentials | StorageCredentialProvider;
  readonly supportsConditionalWrites: boolean;

  constructor(config: S3StoreConfig) {
    nonempty(config?.endpoint);
    nonempty(config?.region);
    nonempty(config?.bucket);
    if (typeof config?.credentials !== "function") {
      nonempty(config?.credentials?.accessKeyId);
      nonempty(config?.credentials?.secretAccessKey);
    }
    let endpoint: URL;
    try {
      endpoint = new URL(config.endpoint);
    } catch {
      throw new S3StoreError("INVALID_REQUEST");
    }
    if (
      !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    )
      invalid();
    this.bucket = config.bucket;
    this.encryption = config.encryption;
    this.kmsKeyId = config.kmsKeyId;
    if (this.kmsKeyId !== undefined) {
      nonempty(this.kmsKeyId);
      if (this.encryption !== "aws:kms") invalid();
    }
    this.credentials = config.credentials;
    this.keyPrefix = config.keyPrefix ?? "";
    if (this.keyPrefix && (
      !this.keyPrefix.endsWith("/") ||
      this.keyPrefix.slice(0, -1).split("/").some(part => !part || part === "." || part === "..") ||
      /[\\\x00-\x1f\x7f]/.test(this.keyPrefix)
    )) invalid();
    this.inventoryScope = this.keyPrefix ? this.bucket + "#prefix=" + encodeURIComponent(this.keyPrefix) : this.bucket;
    const cosRegional = endpoint.hostname === `cos.${config.region}.myqcloud.com`;
    const cosBucket = endpoint.hostname === `${config.bucket}.cos.${config.region}.myqcloud.com`;
    const cosDomain = /(^|\.)cos(?:-internal)?\.[a-z0-9-]+\.myqcloud\.com(?:\.cn)?$/.test(endpoint.hostname);
    if (cosDomain && !cosRegional && !cosBucket) invalid();
    if ((cosRegional || cosBucket) && this.encryption === "aws:kms" && !this.kmsKeyId) invalid();
    this.supportsConditionalWrites = !(cosRegional || cosBucket);
    if ((cosRegional || cosBucket) && config.forcePathStyle === true) invalid();
    // AWS SDK appends Bucket in virtual-hosted mode. Normalize the supplied
    // COS bucket domain to its regional endpoint to avoid a duplicated bucket.
    if (cosBucket) {
      if (endpoint.pathname !== "/") invalid();
      endpoint.hostname = `cos.${config.region}.myqcloud.com`;
    }
    this.client = new S3Client({
      endpoint: endpoint.toString(),
      region: config.region,
      bucketEndpoint: false,
      credentials: config.credentials,
      forcePathStyle: config.forcePathStyle ?? !(cosRegional || cosBucket),
      // S3-compatible services tested in P0 may not support SDK-added checksums.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      // A lost mutation response is an unknown outcome; reconciliation belongs to the caller.
      maxAttempts: 1,
    });
    // Bind a fresh provider snapshot to this request's authentication context.
    // The SDK's cached identity must not outlive a removed/replaced STS file.
    const bindIdentity: SerializeMiddleware<ServiceInputTypes, ServiceOutputTypes> = (next, context) => async args => {
      const selected = context.__smithy_context?.selectedHttpAuthScheme;
      if (!selected) throw new S3StoreError("ACCESS_DENIED");
      const current = typeof this.credentials === "function"
        ? await this.credentials() : this.credentials;
      checkCredentialExpiration(current);
      const snapshot = {
        ...current,
        expiration: current.expiration === undefined ? undefined : new Date(current.expiration.valueOf()),
      };
      selected.identity = snapshot;
      const signer = new SignatureV4({
        credentials: snapshot, region: config.region, service: "s3",
        sha256: this.client.config.sha256, uriEscapePath: false,
      });
      const properties = selected.httpAuthOption.signingProperties;
      if (!properties?.config) throw new S3StoreError("ACCESS_DENIED");
      // This SDK's auth signer reads config.signer instead of its identity
      // argument. Override only that lookup for this request. All other reads
      // and writes, including clock-skew correction, keep the original config.
      properties.config = new Proxy(properties.config as object, {
        get(target, property, receiver) {
          return property === "signer" ? async () => signer : Reflect.get(target, property, receiver);
        },
      });
      return next(args);
    };
    this.client.middlewareStack.addRelativeTo(bindIdentity,
      { name: "duliStorageIdentity", relation: "after", toMiddleware: "httpAuthSchemeMiddleware" });
    const checkSignedIdentity: FinalizeRequestMiddleware<ServiceInputTypes, ServiceOutputTypes> = (next, context) => async args => {
      const identity = context.__smithy_context?.selectedHttpAuthScheme?.identity;
      if (!identity) throw new S3StoreError("ACCESS_DENIED");
      // Signing can wait asynchronously. Check the exact selected identity again
      // immediately before handing the signed request to the transport.
      checkCredentialExpiration(identity as StorageCredentials);
      return next(args);
    };
    this.client.middlewareStack.addRelativeTo(checkSignedIdentity,
      { name: "duliStorageExpiry", relation: "after", toMiddleware: "httpSigningMiddleware" });
    if (cosRegional || cosBucket) {
      this.client.middlewareStack.add(next => async args => {
        const request = args.request as { headers: Record<string, string> };
        const headers = request.headers;
        if (headers["x-amz-server-side-encryption"] !== undefined) {
          headers["x-cos-server-side-encryption"] = headers["x-amz-server-side-encryption"] === "aws:kms"
            ? "cos/kms" : headers["x-amz-server-side-encryption"];
          delete headers["x-amz-server-side-encryption"];
        }
        if (headers["x-amz-server-side-encryption-aws-kms-key-id"] !== undefined) {
          headers["x-cos-server-side-encryption-cos-kms-key-id"] = headers["x-amz-server-side-encryption-aws-kms-key-id"];
          delete headers["x-amz-server-side-encryption-aws-kms-key-id"];
        }
        return next(args);
      }, { step: "build", priority: "low", name: "duliCosRequest" });
      this.client.middlewareStack.add(next => async args => {
        const result = await next(args);
        const response = result.response as { headers: Record<string, string>; body?: unknown };
        try {
          response.headers = cosResponseHeaders(response.headers);
        } catch (error) {
          if (response.body instanceof Readable) response.body.destroy();
          throw error;
        }
        return result;
      }, { step: "deserialize", priority: "low", name: "duliCosResponse" });
    }
  }

  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      if (typeof this.credentials !== "function") checkCredentialExpiration(this.credentials);
      return await action();
    } catch (error) {
      throw safeError(error);
    }
  }

  /** New objects persist their full scoped key, so later reads keep the same identity. */
  objectKey(relativeKey: string): string {
    nonempty(relativeKey);
    if (relativeKey.startsWith("/")) invalid();
    return this.keyPrefix + relativeKey;
  }

  private scopedKey(key: string): void {
    nonempty(key);
    if (this.keyPrefix && (
      !key.startsWith(this.keyPrefix) || key.length === this.keyPrefix.length ||
      /[\\\x00-\x1f\x7f]/.test(key) || key.split("/").some(part => part === "." || part === "..")
    )) invalid();
  }

  /** Bounded, read-only bucket reachability. Does not claim object integrity or write permissions. */
  async health() {
    await this.run(()=>this.client.send(new HeadBucketCommand({Bucket:this.bucket}),{abortSignal:AbortSignal.timeout(2000)}));
  }

  async put(
    input: RequestOptions &
      BodyRequest & {
        key: string;
        sha256: string;
        contentType?: string;
        ifAbsent?: boolean;
      },
  ) {
    this.scopedKey(input.key);
    // The target COS test accepted If-None-Match but overwrote the owned test
    // object. Preserve the caller's required condition by rejecting locally.
    if (!this.supportsConditionalWrites && input.ifAbsent !== false)
      throw new S3StoreError("CONDITIONAL_WRITE_UNSUPPORTED");
    const contentLength = bodyLength(input),
      sha256 = digest(input.sha256);
    const output = await this.run(() =>
      this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: input.key,
          Body: input.body,
          ContentLength: contentLength,
          ContentType: input.contentType,
          ServerSideEncryption: this.encryption,
          SSEKMSKeyId: this.kmsKeyId,
          Metadata: { sha256 },
          IfNoneMatch: input.ifAbsent === false ? undefined : "*",
        }),
        { abortSignal: input.signal },
      ),
    );
    return { etag: output.ETag, versionId: output.VersionId };
  }

  async head(input: ObjectRequest) {
    this.scopedKey(input.key);
    if (input.versionId !== undefined) nonempty(input.versionId);
    const output = await this.run(() =>
      this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: input.key,
          VersionId: input.versionId,
        }),
        { abortSignal: input.signal },
      ),
    );
    return objectFields(output);
  }

  async get(
    input: ObjectRequest & { range?: { start: number; end?: number } },
  ) {
    this.scopedKey(input.key);
    if (input.versionId !== undefined) nonempty(input.versionId);
    let range: string | undefined;
    if (input.range) {
      integer(input.range.start, 0, Number.MAX_SAFE_INTEGER);
      if (input.range.end !== undefined)
        integer(input.range.end, input.range.start, Number.MAX_SAFE_INTEGER);
      range = `bytes=${input.range.start}-${input.range.end ?? ""}`;
    }
    const output = await this.run(() =>
      this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: input.key,
          VersionId: input.versionId,
          Range: range,
        }),
        { abortSignal: input.signal },
      ),
    );
    if (!(output.Body instanceof Readable))
      throw new S3StoreError("INVALID_RESPONSE");
    return { ...objectFields(output), body: safeStream(output.Body) };
  }

  async deleteVersion(
    input: RequestOptions & { key: string; versionId: string },
  ) {
    this.scopedKey(input.key);
    nonempty(input.versionId);
    const output = await this.run(() =>
      this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: input.key,
          VersionId: input.versionId,
        }),
        { abortSignal: input.signal },
      ),
    );
    return { versionId: output.VersionId, deleteMarker: output.DeleteMarker };
  }

  async inventory(keyMarker?: string, versionMarker?: string) {
    if (!this.supportsConditionalWrites && !this.keyPrefix) invalid();
    if (keyMarker !== undefined) this.scopedKey(keyMarker);
    const page = await this.run(() =>
      this.client.send(
        new ListObjectVersionsCommand({
          Bucket: this.bucket,
          Prefix: this.keyPrefix || undefined,
          KeyMarker: keyMarker,
          VersionIdMarker: versionMarker,
          MaxKeys: 200,
        }),
        { abortSignal: AbortSignal.timeout(12000) },
      ),
    );
    if (
      page.IsTruncated &&
      (!page.NextKeyMarker ||
        (page.NextKeyMarker === keyMarker &&
          page.NextVersionIdMarker === versionMarker))
    )
      throw new S3StoreError("INVALID_RESPONSE");
    if (this.keyPrefix && (
      (page.Versions ?? []).some(item => !item.Key?.startsWith(this.keyPrefix)) ||
      (page.DeleteMarkers ?? []).some(item => !item.Key?.startsWith(this.keyPrefix)) ||
      (page.NextKeyMarker !== undefined && !page.NextKeyMarker.startsWith(this.keyPrefix))
    )) throw new S3StoreError("INVALID_RESPONSE");
    return {
      objects: (page.Versions ?? []).map((x) => ({
        key: x.Key,
        version: x.VersionId,
        size: x.Size ?? 0,
        at: x.LastModified,
      })),
      more: !!page.IsTruncated,
      keyMarker: page.NextKeyMarker,
      versionMarker: page.NextVersionIdMarker,
    };
  }
  async findMultipart(key: string): Promise<string[]> {
    this.scopedKey(key);
    const ids: string[] = [];
    let k: string | undefined, u: string | undefined;
    for (let page = 0; page < 32; page++) {
      const out = await this.run(() =>
        this.client.send(
          new ListMultipartUploadsCommand({
            Bucket: this.bucket,
            Prefix: key,
            KeyMarker: k,
            UploadIdMarker: u,
            MaxUploads: 100,
          }),
          { abortSignal: AbortSignal.timeout(10000) },
        ),
      );
      for (const x of out.Uploads ?? [])
        if (x.Key === key && x.UploadId) ids.push(x.UploadId);
      if (!out.IsTruncated) return ids;
      if (
        !out.NextKeyMarker ||
        (k === out.NextKeyMarker && u === out.NextUploadIdMarker)
      )
        throw new S3StoreError("INVALID_RESPONSE");
      k = out.NextKeyMarker;
      u = out.NextUploadIdMarker;
    }
    throw new S3StoreError("INVALID_RESPONSE");
  }
  async createMultipart(
    input: RequestOptions & {
      key: string;
      sha256: string;
      contentType?: string;
    },
  ) {
    this.scopedKey(input.key);
    const sha256 = digest(input.sha256);
    const output = await this.run(() =>
      this.client.send(
        new CreateMultipartUploadCommand({
          Bucket: this.bucket,
          Key: input.key,
          ContentType: input.contentType,
          ServerSideEncryption: this.encryption,
          SSEKMSKeyId: this.kmsKeyId,
          Metadata: { sha256 },
        }),
        { abortSignal: input.signal },
      ),
    );
    if (!output.UploadId) throw new S3StoreError("INVALID_RESPONSE");
    return { uploadId: output.UploadId };
  }

  async uploadPart(
    input: UploadRequest & BodyRequest & { partNumber: number },
  ) {
    this.scopedKey(input.key);
    nonempty(input.uploadId);
    integer(input.partNumber, 1, 10000);
    const contentLength = bodyLength(input);
    const output = await this.run(() =>
      this.client.send(
        new UploadPartCommand({
          Bucket: this.bucket,
          Key: input.key,
          UploadId: input.uploadId,
          PartNumber: input.partNumber,
          Body: input.body,
          ContentLength: contentLength,
        }),
        { abortSignal: input.signal },
      ),
    );
    if (!output.ETag) throw new S3StoreError("INVALID_RESPONSE");
    return {
      partNumber: input.partNumber,
      etag: output.ETag,
      size: contentLength,
    };
  }

  async listParts(
    input: UploadRequest & { maxParts?: number; partNumberMarker?: string },
  ): Promise<S3PartPage> {
    this.scopedKey(input.key);
    nonempty(input.uploadId);
    if (input.maxParts !== undefined) integer(input.maxParts, 1, 1000);
    if (input.partNumberMarker !== undefined) nonempty(input.partNumberMarker);
    const output = await this.run(() =>
      this.client.send(
        new ListPartsCommand({
          Bucket: this.bucket,
          Key: input.key,
          UploadId: input.uploadId,
          MaxParts: input.maxParts,
          PartNumberMarker: input.partNumberMarker,
        }),
        { abortSignal: input.signal },
      ),
    );
    const parts = (output.Parts ?? []).map((part) => {
      if (
        !Number.isSafeInteger(part.PartNumber) ||
        !part.PartNumber ||
        part.PartNumber < 1 ||
        part.PartNumber > 10000 ||
        !part.ETag ||
        (part.Size !== undefined &&
          (!Number.isSafeInteger(part.Size) || part.Size < 0))
      ) {
        throw new S3StoreError("INVALID_RESPONSE");
      }
      return { partNumber: part.PartNumber, etag: part.ETag, size: part.Size };
    });
    return {
      parts,
      isTruncated: output.IsTruncated === true,
      nextPartNumberMarker: output.NextPartNumberMarker,
    };
  }

  async listAllParts(
    input: UploadRequest & { maxParts?: number },
  ): Promise<S3Part[]> {
    const parts: S3Part[] = [];
    const markers = new Set<string>();
    let marker: string | undefined;
    let lastPartNumber = 0;
    do {
      const page = await this.listParts({ ...input, partNumberMarker: marker });
      for (const part of page.parts) {
        if (part.partNumber <= lastPartNumber)
          throw new S3StoreError("INVALID_RESPONSE");
        lastPartNumber = part.partNumber;
        parts.push(part);
      }
      if (!page.isTruncated) return parts;
      marker = page.nextPartNumberMarker;
      if (!marker || markers.has(marker))
        throw new S3StoreError("INVALID_RESPONSE");
      markers.add(marker);
    } while (true);
  }

  async complete(
    input: UploadRequest & { parts: S3Part[]; ifAbsent?: boolean },
  ) {
    this.scopedKey(input.key);
    if (!this.supportsConditionalWrites && input.ifAbsent !== false)
      throw new S3StoreError("CONDITIONAL_WRITE_UNSUPPORTED");
    nonempty(input.uploadId);
    if (
      !Array.isArray(input.parts) ||
      input.parts.length < 1 ||
      input.parts.length > 10000
    )
      invalid();
    let last = 0;
    const parts = input.parts.map((part) => {
      integer(part?.partNumber, last + 1, 10000);
      nonempty(part.etag);
      last = part.partNumber;
      return { PartNumber: part.partNumber, ETag: part.etag };
    });
    const output = await this.run(() =>
      this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: input.key,
          UploadId: input.uploadId,
          MultipartUpload: { Parts: parts },
          IfNoneMatch: input.ifAbsent === false ? undefined : "*",
        }),
        { abortSignal: input.signal },
      ),
    );
    return { etag: output.ETag, versionId: output.VersionId };
  }

  async abort(input: UploadRequest): Promise<void> {
    this.scopedKey(input.key);
    nonempty(input.uploadId);
    await this.run(() =>
      this.client.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: input.key,
          UploadId: input.uploadId,
        }),
        { abortSignal: input.signal },
      ),
    );
  }

  close(): void {
    this.client.destroy();
  }
}
