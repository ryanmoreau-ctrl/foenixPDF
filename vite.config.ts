import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Single source of truth for the version the About dialog shows.
const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],

  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },

  // Tauri expects a fixed port in dev
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    watch: {
      // Vite's defaults cover `**/node_modules/**`, which a sibling tree such as
      // `node_modules_win32` does not match — so its tesseract.js example pages
      // register as source edits and reload the app in a loop.
      ignored: ["**/src-tauri/**", "**/node_modules_*/**"],
    },
  },
  build: {
    // Tauri uses a modern webview (WebKitGTK 2.4x / WKWebView)
    target: "es2022",
    chunkSizeWarningLimit: 4000,
    rollupOptions: {
      output: {
        manualChunks: {
          pdfjs: ["pdfjs-dist"],
          tesseract: ["tesseract.js"],
        },
      },
    },
  },
  worker: {
    format: "es",
  },
  optimizeDeps: {
    include: ["pdfjs-dist"],
  },
}));
