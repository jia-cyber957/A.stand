import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildEsbuildDefines, formatBuildDisplay, resolveBuildInfo } from "./src/core/build-info.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

function resolveInfo() {
  const env = process.env;
  if (env.ASTAND_BUILD_VERSION !== undefined) {
    const info = {
      version: env.ASTAND_BUILD_VERSION || "",
      gitHash: env.ASTAND_BUILD_GIT_HASH || "",
      buildDate: env.ASTAND_BUILD_DATE || "",
      display: env.ASTAND_BUILD_DISPLAY || "",
    };
    if (!info.display) info.display = formatBuildDisplay(info);
    return info;
  }
  return resolveBuildInfo({ rootDir: ROOT });
}

const defines = buildEsbuildDefines(resolveInfo());

export default defineConfig({
  root: ROOT,
  appType: "custom",
  publicDir: false,
  logLevel: "warn",
  plugins: [react()],
  define: {
    ...defines,
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  esbuild: {
    legalComments: "none",
    charset: "utf8",
  },
  build: {
    target: "es2020",
    outDir: path.join(ROOT, "dist-react-build"),
    emptyOutDir: false,
    cssCodeSplit: false,
    assetsInlineLimit: 100_000_000,
    minify: "esbuild",
    sourcemap: false,
    rollupOptions: {
      input: path.join(ROOT, "src/desktop-ui/react/main.tsx"),
      output: {
        format: "iife",
        inlineDynamicImports: true,
        entryFileNames: "app.js",
        assetFileNames: "style.[ext]",
      },
    },
  },
});
