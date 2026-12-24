import { resolve } from "node:path";
import type { ConfigEnv } from "vite";
import { NodeConfig } from "vite-config-custom";
import { layoutCss } from "./src/stylesheet.js";

export default (viteConfigEnv: ConfigEnv) => {
  const config = NodeConfig(viteConfigEnv, {
    plugins: [
      {
        name: "mincho-layout-stylesheet",
        generateBundle({ format }) {
          if (format === "es") {
            this.emitFile({
              type: "asset",
              fileName: "esm/layout.css",
              source: layoutCss
            });
          }
        }
      }
    ],
    build: {
      lib: {
        entry: {
          index: resolve(process.cwd(), "src/index.ts"),
          css: resolve(process.cwd(), "src/css.ts"),
          "react/index": resolve(process.cwd(), "src/react/index.ts")
        }
      }
    }
  });
  config.build!.rollupOptions!.output = ["es", "cjs"].map((format) => ({
    format: format as "es" | "cjs",
    ...(format === "cjs" ? { interop: "compat" as const } : {}),
    banner: (chunk: { name: string }) =>
      chunk.name === "react/index" ? '"use client";' : ""
  }));
  return config;
};
