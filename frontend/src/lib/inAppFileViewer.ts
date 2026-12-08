import { isNativeApp } from "./platform";

/**
 * In-app file viewer state.
 *
 * The Android app is a WebView: it cannot show PDFs inside an <iframe>, and it
 * ignores `window.open(blob:)` and `<a download href="blob:">`. So on the app (and
 * on phone browsers, where PDF iframes are blank too) protected files are opened in
 * an overlay inside the page instead — PDFs rendered with pdf.js, images and video
 * with plain tags.
 */
export type InAppFileKind = "PDF" | "IMAGE" | "VIDEO" | "FILE";

export type InAppFile = {
  blob: Blob;
  blobUrl: string;
  name: string;
  kind: InAppFileKind;
};

type Listener = (file: InAppFile | null) => void;

let current: InAppFile | null = null;
const listeners = new Set<Listener>();

export const showInAppFile = (file: InAppFile): void => {
  if (current && current.blobUrl !== file.blobUrl) {
    URL.revokeObjectURL(current.blobUrl);
  }
  current = file;
  listeners.forEach((l) => l(current));
};

export const closeInAppFile = (): void => {
  if (current) URL.revokeObjectURL(current.blobUrl);
  current = null;
  listeners.forEach((l) => l(null));
};

export const subscribeInAppFile = (listener: Listener): (() => void) => {
  listeners.add(listener);
  listener(current);
  return () => {
    listeners.delete(listener);
  };
};

/** Android/iOS app shell, or a phone/tablet browser. */
export const prefersInAppFileViewer = (): boolean => {
  if (isNativeApp()) return true;
  if (typeof navigator === "undefined") return false;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
};

export const detectInAppFileKind = (blob: Blob, name: string): InAppFileKind => {
  const type = (blob.type || "").toLowerCase();
  const lower = name.toLowerCase();
  if (type === "application/pdf" || /\.pdf$/.test(lower)) return "PDF";
  if (type.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp)$/.test(lower)) return "IMAGE";
  if (type.startsWith("video/") || /\.(mp4|webm|mov)$/.test(lower)) return "VIDEO";
  return "FILE";
};

type NativeBridge = {
  openFile?: (base64: string, fileName: string, mimeType: string) => string;
};

const getNativeBridge = (): NativeBridge | null => {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { PhitNativeApp?: NativeBridge }).PhitNativeApp;
  return bridge && typeof bridge.openFile === "function" ? bridge : null;
};

/** True when the installed app can hand files to the phone's own apps. */
export const canOpenWithDeviceApp = (): boolean => isNativeApp() && getNativeBridge() !== null;

const blobToBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read file"));
    reader.onload = () => {
      const result = String(reader.result || "");
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.readAsDataURL(blob);
  });

/**
 * Save the file in the app and open it with a phone app (PDF reader, Word,
 * PowerPoint, Gallery…). Needs app build 23+; older builds return false.
 */
export const openWithDeviceApp = async (blob: Blob, name: string): Promise<boolean> => {
  const bridge = getNativeBridge();
  if (!bridge?.openFile) return false;
  const base64 = await blobToBase64(blob);
  const result = bridge.openFile(base64, name, blob.type || "application/octet-stream");
  if (result === "ok") return true;
  if (result === "no-app") {
    throw new Error("No app on this phone can open this file type.");
  }
  throw new Error("Could not open this file on the phone.");
};
