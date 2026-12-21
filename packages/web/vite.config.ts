import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@nudge/shared": resolve(import.meta.dirname, "../shared/src/index.ts"),
    },
  },
  server: {
    port: 4173,
    proxy: {
      "/api": "http://127.0.0.1:4174",
      "/ws": {
        target: "ws://127.0.0.1:4174",
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    rollupOptions: {
      output: {
        manualChunks: (id) => {
          if (id.includes("@xterm")) return "xterm";
          if (id.includes("streamdown")) return "markdown";
          return undefined;
        },
      },
    },
  },
});
