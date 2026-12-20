import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      buffer: resolve("node_modules/buffer/index.js"),
      events: resolve("node_modules/events/events.js"),
      stream: resolve("node_modules/stream-browserify/index.js"),
    },
  },
  define: { global: "globalThis" },
  server: {
    // Same-origin route to public Koios: avoids the browser's CORS checks, which Koios fails on
    // some responses (tx_info). The app calls /koios/api/v1/... in dev.
    proxy: {
      "/koios": {
        target: "https://preview.koios.rest",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/koios/, ""),
        configure: (proxy) => proxy.on("proxyReq", (request) => request.removeHeader("origin")),
      },
      // Yaci DevKit (local devnet): Yaci Store indexer API and the DevKit admin API (faucet top-ups).
      // Override the targets with YACI_STORE_TARGET / YACI_ADMIN_TARGET if the ports differ.
      "/yaci-admin": {
        target: process.env.YACI_ADMIN_TARGET ?? "http://localhost:10000",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/yaci-admin/, ""),
      },
      "/yaci": {
        target: process.env.YACI_STORE_TARGET ?? "http://localhost:8080",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/yaci/, ""),
      },
    },
  },
  test: { environment: "node", include: ["src/**/*.test.ts", "evidence-server/**/*.test.mjs"] },
});
