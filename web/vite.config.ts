import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/v1": "http://127.0.0.1:4530",
      "/healthz": "http://127.0.0.1:4530",
      "/.well-known": "http://127.0.0.1:4530",
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
  },
});
