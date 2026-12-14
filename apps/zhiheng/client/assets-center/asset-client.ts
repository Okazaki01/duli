export const assetApiPath = "/api/v2/hub";
export class AssetRequestError extends Error {
  constructor(readonly status:number, readonly code:string, message:string){super(message);}
}

export async function requestAssetApi<T>(
  uri: string,
  method = "GET",
  data?: unknown,
  signal?: AbortSignal,
  expected?: string,
): Promise<T> {
  const binary = data instanceof Blob;
  const r = await fetch(assetApiPath + uri, {
    method,
    signal,
    headers: {
      ...(expected ? { "X-Duli-Account": expected } : {}),
      ...(data === undefined
        ? {}
        : {
            "Content-Type": binary
              ? "application/octet-stream"
              : "application/json",
          }),
    },
    body: binary ? data : data === undefined ? undefined : JSON.stringify(data),
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new AssetRequestError(r.status,typeof e.code==="string"?e.code:"ASSET_REQUEST_FAILED",e.message ?? "资产服务暂不可用。");
  }
  return r.json();
}

export function digestAssetFile(file: File, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const w = new Worker(new URL("./hash.worker.ts", import.meta.url), {
      type: "module",
    });
    const end = () => {
      signal.removeEventListener("abort", cancel);
      w.terminate();
    };
    const cancel = () => {
      end();
      reject(Error("上传已暂停"));
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) return cancel();
    w.onmessage = (e) => {
      end();
      typeof e.data === "string"
        ? resolve(e.data)
        : reject(Error("文件校验失败"));
    };
    w.onerror = () => {
      end();
      reject(Error("文件校验失败"));
    };
    w.postMessage(file);
  });
}
