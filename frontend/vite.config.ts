import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { defineConfig, loadEnv } from "vite";
import { VitePWA } from "vite-plugin-pwa";

const resolveDevProxyTarget = (env: Record<string, string>): string => {
  const fromEnv =
    env.VITE_DEV_PROXY_TARGET?.trim() ||
    env.BACKEND_URL?.trim() ||
    process.env.VITE_DEV_PROXY_TARGET?.trim() ||
    process.env.BACKEND_URL?.trim();
  return (fromEnv || "http://127.0.0.1:5000").replace(/\/$/, "");
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const proxyTarget = resolveDevProxyTarget(env);

  return {
    plugins: [
      react(),
      tailwindcss(),
      VitePWA({
        registerType: "autoUpdate",
        /**
         * Keep the service worker OFF during `vite` dev.
         * Dev SW + Vite HMR both use dynamic evaluation; together they produce
         * Chrome "CSP blocks eval" Issues noise and stale-cache confusion.
         * Production builds still register the PWA normally.
         */
        devOptions: {
          enabled: false,
        },
        // Registered by src/lib/serviceWorkerUpdate.ts as /sw.js?v=<build>. The
        // plugin's /registerSW.js + plain /sw.js get edge-cached by Cloudflare, which
        // kept installed Android apps on an old build after deploys.
        injectRegister: null,
        includeAssets: ["favicon.ico", "logo.png"],
        manifest: {
          name: "LMS - PHIT",
          short_name: "LMS",
          description: "Learning Management System - PHIT",
          theme_color: "#1976d2",
          background_color: "#ffffff",
          display: "standalone",
          start_url: "/",
          scope: "/",
          icons: [
            {
              src: "/pwa-192x192.png",
              sizes: "192x192",
              type: "image/png",
            },
            {
              src: "/pwa-512x512.png",
              sizes: "512x512",
              type: "image/png",
              purpose: "any maskable",
            },
          ],
        },
        workbox: {
          navigateFallback: "/index.html",
          // Never answer API/upload navigations from the app shell — without this the
          // service worker returns index.html for links like
          // /api/exams/results/:examId/:studentId/marksheet/pdf and the tab renders the
          // SPA "Page not found" screen instead of the file.
          navigateFallbackDenylist: [/^\/api\//, /^\/uploads\//, /^\/android-app-version\.json/],
          // Precache only the app shell (entry JS/CSS + icons). Precaching every
          // chunk made each visitor download ~5.5 MB (html2pdf, xlsx, jspdf, charts…)
          // in the background on first visit and again after every deploy, competing
          // with the page they were actually loading.
          globPatterns: ["index.html", "assets/index-*.{js,css}", "*.{ico,png,svg}"],
          globIgnores: ["**/android-app-version.json"],
          runtimeCaching: [
            {
              urlPattern: /\/android-app-version\.json/i,
              handler: "NetworkOnly",
            },
            {
              // Lazy page chunks: content-hashed, so cache on first use forever.
              urlPattern: ({ url }) =>
                url.origin === self.location.origin && url.pathname.startsWith("/assets/"),
              handler: "CacheFirst",
              options: {
                cacheName: "app-chunks",
                expiration: { maxEntries: 250, maxAgeSeconds: 60 * 60 * 24 * 60 },
              },
            },
            {
              urlPattern: /^https?:\/\/.*\.(?:png|jpg|jpeg|svg|gif|ico)$/i,
              handler: "CacheFirst",
              options: {
                cacheName: "images-cache",
              },
            },
          ],
        },
      }),
    ],
    resolve: {
      alias: {
        "@phit-erp/shared": path.resolve(__dirname, "../backend/shared/src"),
        components: path.resolve(__dirname, "./src/components"),
        features: path.resolve(__dirname, "./src/features"),
        hooks: path.resolve(__dirname, "./src/hooks"),
        i18n: path.resolve(__dirname, "./src/i18n"),
        lib: path.resolve(__dirname, "./src/lib"),
        pages: path.resolve(__dirname, "./src/pages"),
      },
      extensions: [".tsx", ".ts", ".jsx", ".js", ".json"],
    },
    // Pre-bundle Capacitor packages so HMR does not fail if the dep graph is cold
    optimizeDeps: {
      include: ["@capacitor/core", "@capacitor/push-notifications", "@capacitor/app"],
    },
    build: {
      // External .map files — never inline eval-style sourcemaps in production
      sourcemap: mode !== "production",
      minify: "esbuild",
      target: "es2020",
      chunkSizeWarningLimit: 1200,
      emptyOutDir: true,
    },
    esbuild: mode === "production" ? { drop: ["console", "debugger"] } : undefined,
    server: {
      port: 5173,
      strictPort: true,
      host: true,
      // No Content-Security-Policy in Vite dev. Vite HMR / React Refresh use
      // dynamic evaluation; a strict CSP causes Chrome "script-src blocked eval"
      // Issues. Production CSP belongs on nginx (scripts/nginx-frontend.conf.example).
      proxy: {
        "/api": {
          target: proxyTarget,
          changeOrigin: true,
          secure: false,
          configure: (proxy) => {
            proxy.on("error", (_error, _request, response) => {
              if (
                response &&
                "writeHead" in response &&
                typeof response.writeHead === "function" &&
                !response.headersSent
              ) {
                response.writeHead(503, { "Content-Type": "application/json" });
                response.end(
                  JSON.stringify({
                    success: false,
                    message:
                      "Backend API is not running. Start it with: npm run dev --prefix ../backend",
                  }),
                );
              }
            });
          },
        },
        "/uploads": {
          target: proxyTarget,
          changeOrigin: true,
          secure: false,
        },
      },
    },
    preview: {
      port: 4173,
      strictPort: true,
    },
  };
});