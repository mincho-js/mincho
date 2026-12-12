import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer, type UserConfig, type ViteDevServer } from "vite";
import { minchoVitePlugin } from "./index.js";

const roots: string[] = [];
const servers: ViteDevServer[] = [];

async function startClient(
  root: string,
  optimizeDeps?: UserConfig["optimizeDeps"]
) {
  const server = await createServer({
    root,
    cacheDir: join(root, "node_modules/.vite"),
    configFile: false,
    logLevel: "silent",
    plugins: [minchoVitePlugin()],
    optimizeDeps,
    server: { middlewareMode: true }
  });
  servers.push(server);
  return server.environments.client;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

describe("CommonJS dependencies in browser development", () => {
  it.each(["discover", "exclude", "noDiscovery"] as const)(
    "leaves the retained package namespace to Vite (%s)",
    async (policy) => {
      const fixtureRoot = resolve(process.cwd(), ".cache");
      await mkdir(fixtureRoot, { recursive: true });
      const root = await mkdtemp(join(fixtureRoot, "mincho-namespace-"));
      roots.push(root);
      const specifier = "@vanilla-extract/css";
      await writeFile(
        join(root, "factory.cjs"),
        `const { style } = require("${specifier}"); exports.make = style;`
      );
      const client = await startClient(
        root,
        policy === "exclude"
          ? { exclude: [specifier] }
          : policy === "noDiscovery"
            ? { noDiscovery: true }
            : undefined
      );
      const output = await client.transformRequest("/factory.cjs");
      const optimizer = client.depsOptimizer;
      const entry = optimizer?.metadata.depInfoList.find(
        (dep) => dep.id === specifier
      );
      if (policy === "discover") {
        expect(entry?.src).toMatch(/vanilla-extract-css\.browser\.esm\.js$/);
        expect(output?.code).toContain(entry!.file.slice(root.length));
        await entry!.processing;
        expect(Object.keys(optimizer!.metadata.optimized)).toEqual([specifier]);
      } else {
        expect(entry).toBeUndefined();
        expect(output?.code).toContain("vanilla-extract-css.browser.esm.js");
      }
    }
  );

  it.each([
    "bare include",
    "exact require include",
    "exact shared include"
  ] as const)(
    "uses only the require-condition namespace with %s",
    async (policy) => {
      const root = await mkdtemp(join(tmpdir(), "mincho-namespace-"));
      roots.push(root);
      const name = "conditional-factory";
      // A real self-referencing package works under both PnP and node_modules.
      // Its consumer is the Vite root, and its entries are package sources.
      const app = join(root, "app");
      const required = join(root, "require.mjs");
      const shared = policy === "exact shared include";
      await mkdir(app);
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({
          name,
          exports: {
            import: shared ? "./require.mjs" : "./import.mjs",
            require: "./require.mjs"
          }
        })
      );
      await writeFile(
        join(root, "import.mjs"),
        'export const named = "import";'
      );
      await writeFile(
        required,
        'export const named = "require"; export default "default";'
      );
      await writeFile(
        join(app, "entry.cjs"),
        `const ns = require("${name}"); exports.value = ns.named;`
      );
      const include = [
        ...(shared ? [] : [name]),
        ...(policy === "bare include" ? [] : [required])
      ];
      const client = await startClient(app, {
        noDiscovery: true,
        include
      });
      const output = await client.transformRequest("/entry.cjs");
      const optimizer = client.depsOptimizer!;
      const entries = optimizer.metadata.depInfoList.filter(
        (entry) => entry.src
      );
      expect(entries.map((entry) => entry.id).sort()).toEqual(
        [...include].sort()
      );
      const exact = entries.find((entry) => entry.src === required);
      expect(output?.code).toContain(
        exact ? exact.file.slice(app.length) : required
      );
      expect(output?.code).toMatch(/const ns = _cjsImport;/);
    }
  );

  it("uses explicitly included require entries when dependency discovery is disabled", async () => {
    const fixtureRoot = resolve(process.cwd(), ".cache");
    await mkdir(fixtureRoot, { recursive: true });
    const root = await mkdtemp(join(fixtureRoot, "mincho-commonjs-client-"));
    roots.push(root);
    const requireEntry = createRequire(
      join(process.cwd(), "package.json")
    ).resolve("@mincho-js/css");
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src/entry.js"),
      'const dependency = require("@mincho-js/css"); export const values = typeof dependency.style;'
    );
    const client = await startClient(root, {
      noDiscovery: true,
      include: [requireEntry]
    });
    const transformed = await client.transformRequest("/src/entry.js");

    expect(transformed?.code).toContain("/node_modules/.vite/deps/");
    expect(transformed?.code).not.toContain("mincho-commonjs-runtime:");
  });
});
