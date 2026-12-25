import type { ConfigEnv } from "vite";
import { NodeConfig } from "vite-config-custom";

export default (viteConfigEnv: ConfigEnv) => {
  const config = NodeConfig(viteConfigEnv);
  config.build!.rollupOptions!.output = ["es", "cjs"].map((format) => ({
    format: format as "es" | "cjs",
    ...(format === "cjs" ? { interop: "compat" as const } : {}),
    banner: (chunk: { name: string }) =>
      chunk.name === "index" ? '"use client";' : ""
  }));
  return config;
};
