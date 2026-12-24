import { resolve } from "node:path";
import type { ConfigEnv } from "vite";
import { NodeConfig } from "vite-config-custom";

export default (env: ConfigEnv) => {
  const config = NodeConfig(env, {
    build: {
      lib: {
        entry: {
          index: resolve(import.meta.dirname, "src/index.ts"),
          css: resolve(import.meta.dirname, "src/css.ts"),
          "react/index": resolve(import.meta.dirname, "src/react/index.ts")
        }
      }
    }
  });
  // The React entry is client-side in RSC; pure geometry must stay server-safe.
  config.build!.rollupOptions!.output = ["es", "cjs"].map((format) => ({
    format: format as "es" | "cjs",
    ...(format === "cjs" ? { interop: "compat" as const } : {}),
    banner: (chunk: { name: string }) =>
      chunk.name === "react/index" ? '"use client";' : ""
  }));
  return config;
};
