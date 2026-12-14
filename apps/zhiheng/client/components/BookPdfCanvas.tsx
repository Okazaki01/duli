import { useEffect, useRef, useState } from "react";
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
  type RenderTask,
} from "pdfjs-dist";
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
GlobalWorkerOptions.workerSrc = worker;
export default function BookPdfCanvas({url,page,label}: {url:string;page:number;label:string}) {
  const canvas = useRef<HTMLCanvasElement>(null),
    [doc, Doc] = useState<PDFDocumentProxy | null>(null),
    [message, M] = useState("正在准备原页…");
  useEffect(() => {
    let live = true;
    Doc(null);
    M("正在加载本地原文件…");
    const loader = getDocument({
      url,
      rangeChunkSize: 256 * 1024,
      disableAutoFetch: true,
      disableStream: true,
      enableXfa: false,
      useWasm: false,
      wasmUrl: new URL('/pdfjs/wasm/',location.href).href,
      useWorkerFetch: false,
      disableFontFace: true,
      maxImageSize: 30_000_000,
      canvasMaxAreaInBytes: 32 * 1024 ** 2,
    });
    void loader.promise
      .then((doc) => {
        if (live) Doc(doc);
      })
      .catch(() => {
        if (live) M("暂时无法打开本机原书，请检查资料位置和版本。");
      });
    return () => {
      live = false;
      void loader.destroy().catch(()=>{});
    };
  }, [url]);
  useEffect(() => {
    if (!doc) return;
    let live = true,
      render: RenderTask | undefined;
    M("正在绘制原页…");
    void (async () => {
      try {
        const p = await doc.getPage(page);
        if (!live || !canvas.current) return;
        const base = p.getViewport({ scale: 1 }),
          viewport = p.getViewport({ scale: Math.min(1.8, 1100 / base.width) }),
          c = canvas.current;
        c.width = viewport.width;
        c.height = viewport.height;
        render = p.render({ canvas: c, viewport });
        await render.promise;
        if (live) M("");
      } catch {
        if (live) M("这页暂时无法显示，请试试其他页。识别文字中的公式和数字请以教材原页为准。");
      }
    })();
    return () => {
      live = false;
      render?.cancel();
    };
  }, [doc, page]);
  return (
    <div className="lc-pdf">
      {message && <p role="status">{message}</p>}
      <canvas
        ref={canvas}
        aria-label={label}
        style={{ display: message ? "none" : "block" }}
      />
    </div>
  );
}
