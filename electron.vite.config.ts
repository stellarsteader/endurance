import { resolve } from "node:path";
import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import distribution from "./distribution.json";

// Read by electron/build-info.ts.
const buildInfo = {
  __ENDURANCE_REPOSITORY__: JSON.stringify(process.env.GITHUB_REPOSITORY || distribution.repository),
  __ENDURANCE_SIGNED__: JSON.stringify(process.env.ENDURANCE_SIGNED === "1"),
};
const title = { name: "distribution-title", transformIndexHtml: (html: string) => html.replace(/<title>.*<\/title>/, `<title>${distribution.name}</title>`) };

const alias = { "@": resolve("src") };
// The terminal's native PTY (terminal-host) is loaded from node_modules at run time; electron-builder.config.ts ships and unpacks it.
export default defineConfig(({ command }) => ({
  main: {
    resolve: { alias },
    define: buildInfo,
    build: { outDir: command === "serve" ? "out-dev/main" : "out/main", externalizeDeps: false, rollupOptions: { input: { index: resolve("electron/main.ts"), worker: resolve("electron/worker.ts"), "history-thread": resolve("electron/history-thread.ts"), "terminal-host": resolve("electron/terminal-host.ts") }, external: ["@lydell/node-pty"] } },
  },
  preload: { build: { outDir: command === "serve" ? "out-dev/preload" : "out/preload", rollupOptions: { input: resolve("electron/preload.ts"), output: { format: "cjs", entryFileNames: "index.cjs" } } } },
  renderer: {
    root: ".", resolve: { alias }, plugins: [react(), tailwindcss(), title],
    build: { rollupOptions: { input: resolve("index.html") } },
  },
}));
