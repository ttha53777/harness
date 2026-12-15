import { resolve } from "node:path";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

/** Workspace packages are TypeScript source: bundle them, and keep real npm dependencies external. */
const WORKSPACE = ["@harness/agent-host", "@harness/daemon", "@harness/protocol", "@harness/provider-acp", "@harness/provider-claude", "@harness/provider-codex"];

/** A strict content security policy, added to production builds (the dev server needs inline scripts for hot reload). */
const csp = {
  name: "harness-csp",
  apply: "build" as const,
  transformIndexHtml(html: string) {
    const policy = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join("; ");
    return html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`);
  },
};

export default defineConfig({
  main: {
    build: {
      externalizeDeps: { exclude: WORKSPACE },
      rollupOptions: {
        input: { main: resolve("src/main/main.ts"), daemon: resolve("src/daemon/daemon.ts") },
      },
    },
  },
  preload: {
    build: {
      rollupOptions: {
        input: { preload: resolve("src/preload/preload.ts") },
        // Sandboxed preloads must be CommonJS.
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: "src/renderer",
    plugins: [react(), tailwindcss(), csp],
    build: { rollupOptions: { input: resolve("src/renderer/index.html") } },
  },
});
