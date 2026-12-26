import { resolve } from "node:path";
import type { ConfigEnv } from "vite";
import { NodeConfig } from "vite-config-custom";

export default (env: ConfigEnv) => {
  const config = NodeConfig(env, {
    build: {
      lib: {
        entry: resolve(import.meta.dirname, "src/index.ts")
      }
    }
  });
  config.build!.rollupOptions!.output = ["es", "cjs"].map((format) => ({
    format: format as "es" | "cjs",
    ...(format === "cjs" ? { interop: "compat" as const } : {}),
    banner: '"use client";'
  }));
  return config;
};
