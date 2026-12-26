import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "../backend/web/dist",
    emptyOutDir: true,
    // The server's CSP allows files from itself only, so nothing may be inlined.
    assetsInlineLimit: 0,
  },
  server: {
    proxy: {
      // Keep the Host header, or the server's origin check refuses logins.
      "/api": { target: `http://127.0.0.1:${process.env.KEEPWIRE_DEV_PORT ?? "8443"}`, changeOrigin: false },
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: "test/setup.ts",
    testTimeout: 30000,
  },
});
