import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");

let pdfJsPromise: Promise<PdfJs> | null = null;

/**
 * Load pdf.js on demand (legacy build — polyfilled for older Android WebViews).
 * Kept out of the main bundle; only fetched the first time a PDF is shown.
 */
const loadPdfJs = (): Promise<PdfJs> => {
  if (!pdfJsPromise) {
    pdfJsPromise = Promise.all([
      import("pdfjs-dist/legacy/build/pdf.mjs"),
      // ?worker bundles it as a .js file (some Nginx setups serve .mjs with the
      // wrong MIME type, which silently breaks module workers)
      import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker"),
    ]).then(([pdfjs, worker]) => {
      if (!pdfjs.GlobalWorkerOptions.workerPort) {
        pdfjs.GlobalWorkerOptions.workerPort = new worker.default();
      }
      return pdfjs;
    });
    pdfJsPromise.catch(() => {
      pdfJsPromise = null;
    });
  }
  return pdfJsPromise;
};

interface PdfCanvasViewerProps {
  /** blob: or same-origin URL of the PDF */
  src: string;
  /** Render only the first N pages (inline previews). Omit for all pages. */
  maxPages?: number;
  className?: string;
}

/**
 * Renders a PDF as canvases with pdf.js. Works where <iframe src="x.pdf"> does
 * not: the Android app WebView and phone browsers.
 */
export const PdfCanvasViewer = ({ src, maxPages, className }: PdfCanvasViewerProps) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [pageInfo, setPageInfo] = useState<{ shown: number; total: number } | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let cancelled = false;
    let destroy: (() => void) | null = null;

    const render = async () => {
      setStatus("loading");
      container.replaceChildren();
      try {
        const pdfjs = await loadPdfJs();
        const task = pdfjs.getDocument({ url: src, isEvalSupported: false });
        destroy = () => void task.destroy();
        const pdf = await task.promise;
        if (cancelled) return;

        const total = pdf.numPages;
        const count = maxPages ? Math.min(maxPages, total) : total;
        setPageInfo({ shown: count, total });

        const cssWidth = Math.max(container.clientWidth, 280);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        for (let n = 1; n <= count; n += 1) {
          if (cancelled) return;
          const page = await pdf.getPage(n);
          const base = page.getViewport({ scale: 1 });
          const scale = cssWidth / base.width;
          const viewport = page.getViewport({ scale: scale * dpr });

          const canvas = document.createElement("canvas");
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          canvas.style.width = "100%";
          canvas.style.height = "auto";
          canvas.style.display = "block";
          canvas.style.background = "#fff";
          canvas.style.boxShadow = "0 1px 3px rgba(15,23,42,0.15)";
          canvas.style.marginBottom = "8px";
          canvas.setAttribute("aria-label", `Page ${n}`);
          container.appendChild(canvas);

          const ctx = canvas.getContext("2d");
          if (!ctx) continue;
          await page.render({ canvasContext: ctx, viewport }).promise;
          if (n === 1 && !cancelled) setStatus("ready");
        }
        if (!cancelled) setStatus("ready");
      } catch {
        if (!cancelled) setStatus("error");
      }
    };

    void render();
    return () => {
      cancelled = true;
      destroy?.();
    };
  }, [src, maxPages]);

  return (
    <div className={className}>
      {status === "loading" ? (
        <div className="flex h-40 items-center justify-center gap-2 text-sm text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading PDF…
        </div>
      ) : null}
      {status === "error" ? (
        <div className="px-3 py-4 text-center text-xs text-slate-500">
          Could not display this PDF. Use Download to save it.
        </div>
      ) : null}
      <div ref={containerRef} />
      {status === "ready" && pageInfo && pageInfo.shown < pageInfo.total ? (
        <p className="pt-1 text-center text-xs text-slate-500">
          Showing {pageInfo.shown} of {pageInfo.total} pages — tap Open to read all.
        </p>
      ) : null}
    </div>
  );
};
