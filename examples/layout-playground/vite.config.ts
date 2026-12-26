import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  resolve: {
    alias: [
      {
        find: "@mincho-js/squircle/core",
        replacement: fileURLToPath(
          new URL("../../packages/squircle/src/index.ts", import.meta.url)
        )
      },
      {
        find: "@mincho-js/squircle-react",
        replacement: fileURLToPath(
          new URL("../../packages/squircle-react/src/index.ts", import.meta.url)
        )
      },
      {
        find: "@mincho-js/css/squircle/core",
        replacement: fileURLToPath(
          new URL("../../packages/css/src/squircle/core.ts", import.meta.url)
        )
      },
      {
        find: "@mincho-js/layout-react",
        replacement: fileURLToPath(
          new URL("../../packages/layout-react/src/index.ts", import.meta.url)
        )
      },
      {
        find: "@mincho-js/css/layout/core",
        replacement: fileURLToPath(
          new URL("../../packages/layout/src/core.ts", import.meta.url)
        )
      },
      {
        find: "@mincho-js/layout/core",
        replacement: fileURLToPath(
          new URL("../../packages/layout/src/core.ts", import.meta.url)
        )
      }
    ]
  },
  esbuild: { jsx: "automatic" },
  server: { host: "127.0.0.1", port: 5173, strictPort: true }
});
