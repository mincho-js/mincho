import type { ConfigEnv } from "vite";
import { NodeConfig } from "vite-config-custom";
import { resolve } from "node:path";

// == Vite Config =============================================================
// https://vitejs.dev/config/#build-lib
export default (viteConfigEnv: ConfigEnv) => {
  const config = NodeConfig(viteConfigEnv, {
    plugins: [
      {
        name: "mincho-native-jsx-peers",
        generateBundle({ format }) {
          if (format !== "es") return;
          for (const [runtime, bindings] of [
            ["jsx-runtime", ["Fragment", "jsx", "jsxs"]],
            ["jsx-dev-runtime", ["Fragment", "jsxDEV"]]
          ] as const) {
            // A bundled peer must remain a static import so the host can
            // either link it or leave it external with the ESM import kind.
            this.emitFile({
              type: "asset",
              fileName: `native/${runtime}.mjs`,
              source: [
                `import peer from "react/${runtime}";`,
                "export default peer;",
                `export const { ${bindings.join(", ")} } = peer;`,
                ""
              ].join("\n")
            });
            // Native CommonJS has the issuer's loader, including under PnP.
            // It also resolves React 16/17's extensionless JSX paths. A
            // bundled CommonJS module instead links the local ESM relay.
            this.emitFile({
              type: "asset",
              fileName: `native/${runtime}.cjs`,
              source: [
                "const load = module.require;",
                `const peer = load ? load.call(module, "react/${runtime}") : require("./${runtime}.mjs").default;`,
                ...bindings.map((name) => `exports.${name} = peer.${name};`),
                ""
              ].join("\n")
            });
          }
        }
      }
    ],
    build: {
      lib: {
        entry: {
          stylesheets: resolve(process.cwd(), "src/stylesheets.ts"),
          "layout/index": resolve(process.cwd(), "src/layout/index.ts"),
          "squircle/index": resolve(process.cwd(), "src/squircle/index.ts"),
          // Keep authoring-only CSS dependencies outside the JSX fallback root.
          defineRules: resolve(process.cwd(), "src/defineRules.ts"),
          index: resolve(process.cwd(), "src/index.ts"),
          config: resolve(process.cwd(), "src/config.ts"),
          runtime: resolve(process.cwd(), "src/runtime.ts"),
          "jsx-runtime": resolve(process.cwd(), "src/jsx-runtime.ts"),
          "jsx-dev-runtime": resolve(process.cwd(), "src/jsx-dev-runtime.ts"),
          "compiled-jsx-runtime": resolve(
            process.cwd(),
            "src/compiled-jsx-runtime.ts"
          ),
          "compiled-jsx-dev-runtime": resolve(
            process.cwd(),
            "src/compiled-jsx-dev-runtime.ts"
          )
        }
      }
    }
  });
  // Replace, rather than concatenate, NodeConfig's output array.
  config.build!.rollupOptions!.output = ["es", "cjs"].map((format) => ({
    format: format as "es" | "cjs",
    ...(format === "cjs"
      ? { interop: "compat" as const }
      : {
          // Node ESM cannot address the extensionless React 16/17 subpaths.
          // Keep native peer selection local to this package.
          paths: {
            "react/jsx-runtime": "#native-jsx-runtime",
            "react/jsx-dev-runtime": "#native-jsx-dev-runtime"
          }
        }),
    banner: (chunk: { name: string }) =>
      ["layout/index", "squircle/index"].includes(chunk.name)
        ? '"use client";'
        : ""
  }));
  return config;
};
