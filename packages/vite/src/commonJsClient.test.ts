import { afterEach, describe, expect, it } from "vitest";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  createServer,
  normalizePath,
  type UserConfig,
  type ViteDevServer
} from "vite";
import { minchoVitePlugin } from "./index.js";

const roots: string[] = [];
const servers: ViteDevServer[] = [];

function rootRelativeUrl(root: string, file: string) {
  const prefix = normalizePath(root) + "/";
  const path = normalizePath(file);
  expect(path.startsWith(prefix), `Expected ${path} inside ${prefix}`).toBe(
    true
  );
  return path.slice(prefix.length - 1);
}

async function startClient(
  root: string,
  optimizeDeps?: UserConfig["optimizeDeps"],
  resolve?: UserConfig["resolve"]
) {
  const server = await createServer({
    root,
    cacheDir: join(root, "node_modules/.vite"),
    configFile: false,
    logLevel: "silent",
    plugins: [minchoVitePlugin()],
    optimizeDeps,
    resolve,
    server: { middlewareMode: true }
  });
  servers.push(server);
  return server.environments.client;
}

afterEach(async () => {
  const errors: unknown[] = [];
  for (const server of servers.splice(0)) {
    try {
      await server.close();
    } catch (error) {
      errors.push(error);
    }
  }
  const removed = await Promise.allSettled(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
  for (const result of removed) {
    if (result.status === "rejected") errors.push(result.reason);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(errors, "Fixture cleanup failed");
});

describe("CommonJS dependencies in browser development", () => {
  it.each(["discover", "exclude", "noDiscovery"] as const)(
    "leaves the retained package namespace to Vite (%s)",
    async (policy) => {
      const fixtureRoot = resolve(process.cwd(), ".cache");
      await mkdir(fixtureRoot, { recursive: true });
      const root = await mkdtemp(
        join(await realpath(fixtureRoot), "mincho-namespace-")
      );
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
        expect(output?.code).toContain(rootRelativeUrl(root, entry!.file));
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
      const root = await mkdtemp(
        join(await realpath(tmpdir()), "mincho-namespace-")
      );
      roots.push(root);
      const name = "conditional-factory";
      // A real self-referencing package works under both PnP and node_modules.
      // Its consumer is the Vite root, and its entries are package sources.
      const app = join(root, "app");
      const required = normalizePath(join(root, "require.mjs"));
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
        exact ? rootRelativeUrl(app, exact.file) : required
      );
      expect(output?.code).toMatch(/const ns = _cjsImport;/);
    }
  );

  it("uses explicitly included require entries when dependency discovery is disabled", async () => {
    const fixtureRoot = resolve(process.cwd(), ".cache");
    await mkdir(fixtureRoot, { recursive: true });
    const root = await mkdtemp(
      join(await realpath(fixtureRoot), "mincho-commonjs-client-")
    );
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

  it.each(["conflicting copy", "distinct conditions", "path alias"] as const)(
    "shares Vite's selected file URL for %s",
    async (policy) => {
      const root = await mkdtemp(
        join(await realpath(tmpdir()), "mincho-cjs-copy-")
      );
      roots.push(root);
      const nested = join(root, "nested");
      const peerFile = join(nested, "peer.js");
      const [dependencies] =
        createRequire(peerFile).resolve.paths("palette") ?? [];
      if (!dependencies || dirname(dependencies) !== nested)
        throw new Error("Expected a dependency directory beside the peer");
      const local = join(dependencies, "palette");
      // Both package scopes self-resolve under PnP. The nested export's
      // real path is a dependency, so Vite assigns it a versioned URL.
      await mkdir(local, { recursive: true });
      await symlink(local, join(root, "nested/selected"), "junction");
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({ name: "palette", exports: "./root.mjs" })
      );
      await writeFile(join(root, "root.mjs"), 'export const token = "root";');
      await writeFile(
        join(root, "nested/package.json"),
        JSON.stringify({
          name: "palette",
          exports: {
            import:
              policy === "conflicting copy"
                ? "./selected/require.mjs"
                : "./selected/import.mjs",
            require: "./selected/require.mjs"
          }
        })
      );
      await writeFile(
        join(local, "import.mjs"),
        'export const token = "import";'
      );
      await writeFile(join(local, "require.mjs"), "export const token = {};");
      await writeFile(
        join(root, "nested/factory.cjs"),
        'const ns = require("palette"); exports.token = ns.token;'
      );
      const peerImport = relative(nested, join(local, "require.mjs"))
        .split(sep)
        .join("/");
      await writeFile(
        peerFile,
        `export {token} from ${JSON.stringify(`./${peerImport}`)};`
      );
      const selected = normalizePath(join(local, "require.mjs"));
      const client = await startClient(
        root,
        { noDiscovery: true, include: ["palette"] },
        policy === "path alias"
          ? { alias: { [selected]: normalizePath(join(local, "import.mjs")) } }
          : undefined
      );
      const factory = await client.transformRequest("/nested/factory.cjs");
      const peer = await client.transformRequest("/nested/peer.js");
      const entry = client.depsOptimizer?.metadata.depInfoList.find(
        (dep) => dep.id === "palette"
      );
      expect(entry?.src).toBe(normalizePath(join(root, "root.mjs")));
      expect(
        client.depsOptimizer?.metadata.depInfoList.some(
          (dep) => dep.src === selected
        )
      ).toBe(false);
      const url = peer?.code.match(/from "([^"]+)"/)?.[1];
      expect(url).toMatch(
        /^\/nested\/node_modules\/palette\/require\.mjs\?v=\w+$/
      );
      expect(factory?.code).toContain(`from "${url}"`);
      expect(factory?.code).toContain("const ns = _cjsImport;");
    }
  );
});
