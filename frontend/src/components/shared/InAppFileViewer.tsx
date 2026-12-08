import { useEffect, useState } from "react";
import { ExternalLink, FileText, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "components/ui/button";
import {
  canOpenWithDeviceApp,
  closeInAppFile,
  openWithDeviceApp,
  subscribeInAppFile,
  type InAppFile,
} from "lib/inAppFileViewer";
import { registerBackHandler } from "lib/nativeBackButton";
import { PdfCanvasViewer } from "./PdfCanvasViewer";

/**
 * Full-screen file viewer shown inside the page (mounted once in App).
 * Used on the Android app and phone browsers, where new tabs / PDF iframes fail.
 */
export const InAppFileViewer = () => {
  const [file, setFile] = useState<InAppFile | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => subscribeInAppFile(setFile), []);

  useEffect(() => {
    if (!file) return;
    const unregister = registerBackHandler(() => {
      closeInAppFile();
      return true;
    });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeInAppFile();
    };
    window.addEventListener("keydown", onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      unregister();
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = previousOverflow;
    };
  }, [file]);

  if (!file) return null;

  const deviceApp = canOpenWithDeviceApp();

  const openOnDevice = async () => {
    setBusy(true);
    try {
      const ok = await openWithDeviceApp(file.blob, file.name);
      if (!ok) toast.error("Update the app from the Play Store to open files in other apps.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not open file");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[1000] flex flex-col bg-slate-900/95"
      role="dialog"
      aria-modal="true"
      aria-label={file.name}
    >
      <div
        className="flex items-center gap-2 border-b border-white/10 bg-slate-900 px-3 py-2 text-white"
        style={{ paddingTop: "calc(8px + var(--app-safe-top, env(safe-area-inset-top, 0px)))" }}
      >
        <FileText className="h-4 w-4 shrink-0 text-slate-300" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{file.name}</span>
        {deviceApp ? (
          <Button
            size="sm"
            variant="outline"
            type="button"
            className="border-white/30 bg-transparent text-white hover:bg-white/10 hover:text-white"
            disabled={busy}
            onClick={() => void openOnDevice()}
          >
            {busy ? (
              <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
            ) : (
              <ExternalLink className="mr-1 h-3.5 w-3.5" />
            )}
            Open in app
          </Button>
        ) : null}
        <button
          type="button"
          className="rounded-full p-2 text-slate-200 hover:bg-white/10"
          onClick={closeInAppFile}
          aria-label="Close"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <div
        className="min-h-0 flex-1 overflow-auto p-2"
        style={{ paddingBottom: "calc(8px + env(safe-area-inset-bottom, 0px))" }}
      >
        {file.kind === "PDF" ? (
          <PdfCanvasViewer src={file.blobUrl} className="mx-auto w-full max-w-3xl text-slate-200" />
        ) : null}
        {file.kind === "IMAGE" ? (
          <img
            src={file.blobUrl}
            alt={file.name}
            className="mx-auto max-h-full w-auto max-w-full object-contain"
          />
        ) : null}
        {file.kind === "VIDEO" ? (
          <video controls autoPlay className="mx-auto max-h-full w-full" src={file.blobUrl}>
            <track kind="captions" />
          </video>
        ) : null}
        {file.kind === "FILE" ? (
          <div className="mx-auto mt-16 max-w-sm rounded-2xl bg-white p-6 text-center text-sm text-slate-700">
            <FileText className="mx-auto mb-3 h-10 w-10 text-slate-400" />
            <p className="font-medium text-slate-900">{file.name}</p>
            <p className="mt-2">
              {deviceApp
                ? "This file type can't be shown here. Tap “Open in app” to open it with Word, PowerPoint or another app on your phone."
                : "This file type can't be shown here. Update the app from the Play Store, or open the LMS in Chrome to download it."}
            </p>
            {deviceApp ? (
              <Button
                type="button"
                className="mt-4"
                disabled={busy}
                onClick={() => void openOnDevice()}
              >
                {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
                Open in app
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
};
