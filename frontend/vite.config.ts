import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:8765",
      "/ws": { target: "ws://127.0.0.1:8765", ws: true },
    },
  },
  build: {
    outDir: "dist",
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks: {
          "vendor-react": ["react", "react-dom", "zustand"],
          "vendor-graph": ["react-force-graph-2d"],
          "vendor-codemirror": [
            "@uiw/react-codemirror",
            "@codemirror/view",
            "@codemirror/state",
            "@codemirror/language",
            "@codemirror/lang-markdown",
            "@codemirror/autocomplete",
          ],
          "vendor-markdown": ["react-markdown", "remark-gfm", "remark-math", "rehype-katex", "rehype-highlight"],
          "vendor-mermaid": ["mermaid"],
        },
      },
    },
  },
});
