import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: "src",
  plugins: [react()],
  build: {
    // The CSP allows files from the extension only, so nothing may be inlined.
    assetsInlineLimit: 0,
    emptyOutDir: true,
    target: "es2023",
    modulePreload: false,
    rolldownOptions: {
      input: {
        background: "src/background.ts",
        popup: "src/popup.html",
        options: "src/options.html",
        vault: "src/vault.html",
      },
      output: { entryFileNames: "[name].js", chunkFileNames: "[name].js", assetFileNames: "[name][extname]" },
    },
  },
  // scripts/build.ts sets this for each browser.
  define: { __FIREFOX__: "false" },
  test: { root: ".", include: ["test/*.test.ts"], testTimeout: 30000 },
});
