import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solidPlugin from "vite-plugin-solid";

// SolidJS SPA build (docs/panel-spa-plan.md §1/§2): root is web/, the app is
// served under /panel/, and the production bundle must contain no source
// maps, no inline module-preload shim, and no inlined assets so the strict
// CSP (script-src/style-src 'self') holds. No env values are injected into
// the bundle: envPrefix is set to a name nothing in the app reads.
const webRoot = fileURLToPath(new URL(".", import.meta.url));
const outDir = fileURLToPath(new URL("./dist", import.meta.url));

export default defineConfig({
  root: webRoot,
  base: "/panel/",
  plugins: [solidPlugin()],
  envPrefix: "FORGE_PUBLIC_NONE_",
  server: {
    host: "127.0.0.1",
    proxy: {
      // `wrangler dev` on port 8787 (real setup/login flow applies).
      "/panel/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        // Keep framework/vendor code in its own chunk so the dist check can
        // scan authored app chunks separately from vendor code.
        manualChunks(id: string) {
          if (
            id.includes("node_modules/solid-js") ||
            id.includes("node_modules/@solidjs/router") ||
            id.includes("node_modules/lucide-solid") ||
            id.includes("node_modules/qrcode-generator")
          ) {
            return "vendor";
          }
          // Shiki (only reached via dynamic import from the lazy highlighter
          // loader) gets its own async chunk so config pages load it on
          // demand and the initial bundle stays small; check-dist treats
          // the "shiki" chunk like vendor code.
          if (
            id.includes("@shikijs") ||
            id.includes("node_modules/shiki") ||
            id.includes("oniguruma-to-es") ||
            id.includes("oniguruma-parser")
          ) {
            return "shiki";
          }
          return undefined;
        },
      },
    },
  },
});
