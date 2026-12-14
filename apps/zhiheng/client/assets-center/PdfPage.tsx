import { useEffect, useRef, useState } from "react";
import {
  getDocument,
  GlobalWorkerOptions,
  type RenderTask,
  type PDFDocumentProxy,
} from "pdfjs-dist";
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
GlobalWorkerOptions.workerSrc = worker;
/** Page pixels only. Do not enable PDF actions, annotations, attachments, external links or forms. */
export default function PdfPage({ url }: { url: string }) {
  const canvas = useRef<HTMLCanvasElement>(null),
    [page, P] = useState(1),
    [count, N] = useState(0),
    [message, M] = useState("正在准备预览…");
  useEffect(() => {
    let live = true,
      render: RenderTask | undefined,
      doc: PDFDocumentProxy | undefined;
    const loader = getDocument({
      url,
      rangeChunkSize: 65536,
      disableAutoFetch: true,
      disableStream: true,
      enableXfa: false,
      useWasm: false,
      wasmUrl: new URL('/pdfjs/wasm/',location.href).href,
      useWorkerFetch: false,
      disableFontFace: true,
      maxImageSize: 4_000_000,
      canvasMaxAreaInBytes: 16 * 1024 ** 2,
      stopAtErrors: true,
    });
    const stop = setTimeout(() => {
      if (live) {
        M("预览超时，可下载原件查看。");
        void loader.destroy();
      }
    }, 20000);
    void (async () => {
      try {
        doc = await loader.promise;
        if (!live) return;
        N(doc.numPages);
        const p = await doc.getPage(page);
        if (!live || !canvas.current) return;
        const base = p.getViewport({ scale: 1 }),
          vp = p.getViewport({
            scale: Math.min(1.6, 900 / base.width, 1400 / base.height),
          });
        const c = canvas.current;
        c.width = Math.ceil(vp.width);
        c.height = Math.ceil(vp.height);
        render = p.render({ canvas: c, viewport: vp, annotationMode: 0 });
        await render.promise;
        if (live) M("");
      } catch {
        if (live) M("无法安全预览此页，可下载原件查看。");
      } finally {
        clearTimeout(stop);
      }
    })();
    return () => {
      live = false;
      clearTimeout(stop);
      render?.cancel();
      void loader.destroy().catch(() => {});
    };
  }, [url, page]);
  return (
    <section aria-label="PDF 页面预览">
      <p role="status">{message}</p>
      <canvas ref={canvas} style={{ maxWidth: "100%", height: "auto" }} />
      <footer>
        <button disabled={page <= 1} onClick={() => P((p) => p - 1)}>
          上一页
        </button>{" "}
        {page} / {count || "…"}{" "}
        <button
          disabled={!count || page >= count}
          onClick={() => P((p) => p + 1)}
        >
          下一页
        </button>
      </footer>
    </section>
  );
}
