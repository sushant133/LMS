/**
 * Service worker registration + deploy detection that works behind Cloudflare.
 *
 * Problem this solves: Cloudflare caches `/sw.js` and `/registerSW.js` at the edge
 * (cf-cache-status: HIT, up to 4 h). The browser's update check for a service worker
 * then keeps receiving the *previous* sw.js, whose precache still lists the previous
 * index.html + entry bundle. Installed Android apps (which rarely do a real reload)
 * kept running an old build long after a deploy — laptops looked fine because a hard
 * refresh skips the worker.
 *
 * Fix:
 * 1. Register `/sw.js?v=<entry bundle name>`. The query is part of Cloudflare's cache
 *    key, so every build's worker URL is a cache MISS and comes from the server.
 * 2. index.html is not edge-cached, so we fetch it with `no-store`, read the entry
 *    bundle name it references, and if it differs from the one this page runs, register
 *    the new worker URL. The new worker installs, takes control (skipWaiting +
 *    clientsClaim) and the `controllerchange` listener in staleChunkRecovery reloads
 *    the page once onto the new build.
 */

const ENTRY_PATTERN = /\/assets\/(index-[A-Za-z0-9_-]+\.js)/;

/** Entry bundle filename this page is running, e.g. `index-Ct8fBrb-.js`. */
const currentEntry = (): string | null => {
  const scripts = Array.from(document.querySelectorAll<HTMLScriptElement>("script[src]"));
  for (const script of scripts) {
    const match = script.getAttribute("src")?.match(ENTRY_PATTERN);
    if (match?.[1]) return match[1];
  }
  return null;
};

const workerUrlFor = (entry: string): string => `/sw.js?v=${encodeURIComponent(entry)}`;

const canUseServiceWorker = (): boolean =>
  import.meta.env.PROD && typeof navigator !== "undefined" && "serviceWorker" in navigator;

const register = (entry: string): Promise<ServiceWorkerRegistration | void> =>
  navigator.serviceWorker
    .register(workerUrlFor(entry), { scope: "/", updateViaCache: "none" })
    .catch(() => {
      // Offline / blocked — the next check tries again
    });

let checking = false;
let lastCheckAt = 0;
const MIN_CHECK_INTERVAL_MS = 60_000;
/** Background time after which coming back checks for a new deploy. */
const RESUME_CHECK_AFTER_MS = 5 * 60 * 1000;

/**
 * Look for a newer deploy and, if there is one, install its service worker
 * (which then reloads this page onto it). Safe to call often; it throttles itself.
 */
export const checkForNewDeploy = async (): Promise<void> => {
  if (!canUseServiceWorker() || checking) return;
  if (Date.now() - lastCheckAt < MIN_CHECK_INTERVAL_MS) return;
  checking = true;
  lastCheckAt = Date.now();
  try {
    const running = currentEntry();
    const response = await fetch(`/index.html?deploy-check=${Date.now()}`, {
      cache: "no-store",
      credentials: "same-origin",
    });
    if (!response.ok) return;
    const html = await response.text();
    const latest = html.match(ENTRY_PATTERN)?.[1];
    if (!latest) return;
    if (latest !== running) {
      await register(latest);
    } else {
      // Same build: still nudge the worker in case only it changed
      const registration = await navigator.serviceWorker.getRegistration("/");
      await registration?.update().catch(() => undefined);
    }
  } catch {
    // Offline — try again on the next resume
  } finally {
    checking = false;
  }
};

/** Register the worker for this build and start watching for new deploys. */
export const startServiceWorker = (): void => {
  if (!canUseServiceWorker()) return;

  const start = () => {
    const entry = currentEntry();
    if (entry) void register(entry);
    // Cold start of the Android app often boots the previous build from the
    // worker's cache — check right away so the user lands on the new one.
    window.setTimeout(() => void checkForNewDeploy(), 2_000);
  };

  if (document.readyState === "complete") start();
  else window.addEventListener("load", start, { once: true });

  // Back in the foreground after a while (app resume, tab switch). Short switches —
  // copying a roll number, answering a call — never trigger an update mid-form.
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      hiddenAt = Date.now();
      return;
    }
    if (hiddenAt && Date.now() - hiddenAt >= RESUME_CHECK_AFTER_MS) {
      void checkForNewDeploy();
    }
    hiddenAt = 0;
  });
};
