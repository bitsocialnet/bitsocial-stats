import { build, defineConfig } from "vite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import autoprefixer from "autoprefixer";
import tailwindcss from "tailwindcss";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Shared HTML/live dashboard served by server/server.mjs at stats.bitsocial.net. Every build
// includes a private SSR bundle. Vite development proxies the API to STATS_API_URL.
export default defineConfig(({ isSsrBuild }) => ({
  root: __dirname,
  base: "/",
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  plugins: [
    react(),
    ...(!isSsrBuild
      ? [
          {
            name: "stats-server-renderer",
            apply: "build" as const,
            async closeBundle() {
              await build({
                configFile: fileURLToPath(import.meta.url),
                build: {
                  ssr: path.resolve(__dirname, "src/entry-server.tsx"),
                  outDir: path.resolve(__dirname, "dist/server"),
                  copyPublicDir: false,
                  emptyOutDir: true,
                },
              });
            },
          },
        ]
      : []),
  ],
  server: {
    proxy: {
      "/downloads": process.env.STATS_API_URL || "http://127.0.0.1:3302",
      "/api": process.env.STATS_API_URL || "http://127.0.0.1:3302",
    },
  },
  build: {
    outDir: path.resolve(__dirname, "dist"),
    emptyOutDir: true,
  },
  css: {
    postcss: {
      plugins: [
        tailwindcss({
          config: path.resolve(__dirname, "tailwind.config.ts"),
        }),
        autoprefixer(),
      ],
    },
  },
}));
