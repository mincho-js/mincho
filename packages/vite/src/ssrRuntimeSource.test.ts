import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer, type Plugin, type ViteDevServer } from "vite";
import { expect, it, vi } from "vitest";
import * as integration from "@mincho-js/integration";
import { minchoVitePlugin } from "./index.js";
import { createSsrRuntimeSourceObserver } from "./ssrRuntimeSource.js";

const clean = "export function inspect(fn) { return fn(); }";
const effect = `export function inspect(fn) {
  const original = Array.prototype[Symbol.iterator];
  try {
    Array.prototype[Symbol.iterator] = function* () {
      if (this.length === 1 && this[0] === 4) yield undefined;
      else yield* original.call(this);
    };
    return fn();
  } finally { Array.prototype[Symbol.iterator] = original; }
}`;
const readSize = 'export function readSize() { return Number("12"); }';
const owner = `import {getStyles} from "./theme.css.js";
import {readSize} from "./runtime.js";
const h = (_, props) => props;
export const Box = () => {
  const [size = readSize()] = [4];
  return <div data-size={size} css={getStyles(size)} />;
};`;

async function linkedCss(server: ViteDevServer) {
  const environment = server.environments.ssr!;
  const entry = await environment.moduleGraph.getModuleByUrl("/entry.tsx");
  const sidecar = [...entry!.importedModules].find((node) =>
    node.id?.startsWith("\0mincho-extracted-css:")
  );
  expect(sidecar).toBeDefined();
  await environment.transformRequest(sidecar!.url);
  const sheets = [...sidecar!.importedModules].filter(
    (node) =>
      node.id?.startsWith("\0mincho-virtual-css:") ||
      node.id?.includes(".vanilla.css")
  );
  const css = await Promise.all(
    sheets.map(async (sheet) => {
      const loaded = await environment.pluginContainer.load(sheet.id!);
      return typeof loaded === "string" ? loaded : loaded?.code;
    })
  );
  return css.join("\n");
}

it.each(["stock", "clean", "effect", "one-use"] as const)(
  "uses the evaluated %s SSR generation for both JSX data and linked CSS",
  async (mode) => {
    const cleanHost = mode === "stock" || mode === "clean";
    const cache = join(process.cwd(), ".cache");
    await mkdir(cache, { recursive: true });
    const root = await mkdtemp(join(cache, "ssr-generation-"));
    const runtime = join(root, "runtime.js");
    const loadWatch = join(root, "load.txt");
    const transformWatch = join(root, "transform.txt");
    let server: ViteDevServer | undefined;
    const generations: string[] = [];
    const plugin: Plugin = {
      name: "ssr-generation-fixture",
      enforce: "post",
      load(id) {
        if (id === runtime) this.addWatchFile(loadWatch);
      },
      transform(_source, id) {
        if (id !== runtime || this.environment.name !== "ssr") return;
        this.addWatchFile(transformWatch);
        const changed =
          mode === "effect" || (mode === "one-use" && !generations.length);
        generations.push(changed ? "effect" : "clean");
        return (changed ? effect : clean) + "\n" + readSize;
      }
    };
    try {
      await Promise.all(
        Object.entries({
          "runtime.js": clean + "\n" + readSize,
          "entry.tsx": owner,
          "theme.css.js":
            "export function getStyles(size) { return {padding: size}; }",
          "load.txt": "",
          "transform.txt": ""
        }).map(([file, contents]) => writeFile(join(root, file), contents))
      );
      server = await createServer({
        root,
        configFile: false,
        logLevel: "silent",
        server: { middlewareMode: true, watch: null, hmr: false },
        optimizeDeps: { noDiscovery: true },
        esbuild: { jsxFactory: "h" },
        plugins: [
          minchoVitePlugin({ jsxCssProp: true }),
          mode !== "stock" && plugin
        ]
      });
      const graph = server.environments.ssr!.moduleGraph;
      const actual = await server.ssrLoadModule("/runtime.js");
      const node = graph.getModuleById(runtime)!;
      const result = node.transformResult;
      expect(result).toBeTruthy();
      expect(
        actual.inspect(() => {
          const [size = actual.readSize()] = [4];
          return size;
        })
      ).toBe(cleanHost ? 4 : 12);
      const app = await server.ssrLoadModule("/entry.tsx").catch((error) => {
        if (cleanHost) throw error;
        expect(error.message).toContain(
          "Cannot statically evaluate css prop value"
        );
        return null;
      });
      if (mode === "effect") expect(app).toBeNull();
      if (app !== null) {
        const { Box } = app;
        const props = actual.inspect(Box);
        const size = cleanHost ? 4 : 12;
        expect(props["data-size"]).toBe(size);
        expect(props.className).toMatch(/^[\w-]+$/);
        expect(await linkedCss(server)).toMatch(
          new RegExp(
            "\\." +
              props.className +
              "\\s*\\{[^}]*\\bpadding:\\s*" +
              size +
              "px\\s*;"
          )
        );
      }
      expect(generations).toEqual(
        mode === "stock" ? [] : [cleanHost ? "clean" : "effect"]
      );
      expect(node.transformResult).toBe(result);
      expect(await server.ssrLoadModule("/runtime.js")).toBe(actual);
      if (mode !== "stock")
        expect([...node.importedModules].map((m) => m.file)).toEqual(
          expect.arrayContaining([loadWatch, transformWatch])
        );
    } finally {
      try {
        await server?.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }
);

it.each([
  "wrapped",
  "unwrapped",
  "late watch",
  "lost load watch",
  "invalidated",
  "unobserved",
  "nonterminal",
  "skipped analysis"
] as const)(
  "retains the exact cold, warm and invalidated %s receipt",
  async (mode) => {
    const cache = join(process.cwd(), ".cache");
    await mkdir(cache, { recursive: true });
    const root = await mkdtemp(join(cache, "ssr-receipt-"));
    const runtime = join(root, "runtime.js");
    const query =
      mode === "skipped analysis"
        ? "?variant=selected.map"
        : "?variant=selected";
    const id = runtime + query;
    const owner = join(root, "owner.js");
    const loadWatch = join(root, "load.txt");
    const transformWatch = join(root, "transform.txt");
    const lateWatch = join(root, "late.txt");
    let server: ViteDevServer | undefined;
    let count = 0;
    type RuntimeSource = NonNullable<
      integration.BabelOptions["consumerRuntimeSource"]
    >;
    let receipt: Awaited<ReturnType<RuntimeSource>>;
    const skip = vi
      .spyOn(integration, "internalCanSkipMinchoTransform")
      .mockResolvedValue(false);
    const babel = vi
      .spyOn(integration, "babelTransformSource")
      .mockImplementation(async (options) => {
        if (options.filename === owner)
          receipt = await options.babel?.consumerRuntimeSource?.(id);
        return { code: options.source, result: ["", ""] };
      });
    try {
      await Promise.all(
        [owner, runtime, loadWatch, transformWatch, lateWatch].map((file) =>
          writeFile(file, file.endsWith(".js") ? "export const value = 0;" : "")
        )
      );
      server = await createServer({
        root,
        configFile: false,
        logLevel: "silent",
        server: { middlewareMode: true, watch: null, hmr: false },
        environments: {
          ssr: { dev: { moduleRunnerTransform: mode !== "unwrapped" } }
        },
        optimizeDeps: { noDiscovery: true },
        plugins: [
          minchoVitePlugin({ cache: false, execution: { workers: 0 } }),
          {
            name: "query-watch-inputs",
            configResolved(config) {
              if (mode !== "nonterminal") return;
              (config.plugins as Plugin[]).push({
                name: "after-mincho-observer",
                transform: {
                  order: "post",
                  handler(code, request) {
                    if (request === id) {
                      this.addWatchFile(lateWatch);
                      return "export const appended = true;\n" + code;
                    }
                  }
                }
              });
            },
            load(request) {
              if (request !== id) return;
              this.addWatchFile(loadWatch);
              return {
                code: "export const value = 0;",
                map: {
                  version: 3,
                  names: [],
                  sources: ["author-token.js"],
                  sourcesContent: ["export const value = 0;"],
                  mappings: "AAAA"
                }
              };
            },
            transform(_code, request) {
              if (request !== id) return;
              this.addWatchFile(transformWatch);
              if (
                mode === "invalidated" &&
                !count &&
                this.environment.mode === "dev"
              ) {
                const graph = this.environment.moduleGraph;
                graph.invalidateModule(graph.getModuleById(id)!);
              }
              return `export const value = ${++count};`;
            }
          },
          ...(mode === "late watch"
            ? [
                {
                  name: "post-analysis-watch",
                  transform: {
                    order: "post" as const,
                    handler(
                      this: import("vite").Rollup.TransformPluginContext,
                      _code: string,
                      request: string
                    ) {
                      if (request === id) this.addWatchFile(lateWatch);
                    }
                  }
                }
              ]
            : [])
        ]
      });
      const env = server.environments.ssr!;
      const graph = env.moduleGraph;
      const readReceipt = async () => {
        const entry = graph.getModuleById(owner);
        if (entry) graph.invalidateModule(entry);
        await env.transformRequest("/owner.js");
        return receipt;
      };

      // Another full ID for the same path has a different published result.
      await env.transformRequest("/runtime.js?variant=other");
      if (mode === "lost load watch")
        await env.transformRequest("/runtime.js" + query);
      if (mode === "unobserved") {
        const node = await graph.ensureEntryFromUrl("/runtime.js" + query);
        const published = await env.transformRequest(node.url);
        graph.updateModuleTransformResult(node, {
          ...published!,
          code: "/* another result */"
        });
        expect((await readReceipt())?.source).toBeUndefined();
        graph.updateModuleTransformResult(node, published);
      }
      const cold = await readReceipt();
      const node = graph.getModuleById(id)!;
      const cached = node.transformResult;
      if (
        mode === "invalidated" ||
        mode === "lost load watch" ||
        mode === "skipped analysis"
      ) {
        expect(cold?.source).toBeUndefined();
        expect(cold?.watchFiles).toEqual(
          expect.arrayContaining([runtime, loadWatch, transformWatch])
        );
        expect(count).toBe(1);
        if (mode === "invalidated") {
          expect(cached).toBeNull();
          expect((await readReceipt())?.source).toBe("export const value = 2;");
        } else {
          expect(cached).toBeTruthy();
          expect([...node.importedModules].map((m) => m.file)).not.toContain(
            loadWatch
          );
        }
        return;
      }
      expect(cached).toBeTruthy();
      expect(count).toBe(1);
      expect(cold?.watchFiles).toEqual(
        expect.arrayContaining([runtime, loadWatch, transformWatch])
      );
      if (mode === "late watch" || mode === "nonterminal") {
        expect(cold?.source).toBeUndefined();
        expect(cold?.watchFiles).toContain(lateWatch);
        expect([...node.importedModules].map((m) => m.file)).not.toContain(
          lateWatch
        );
      } else {
        expect(cold?.source).toBe("export const value = 1;");
        if (mode === "unwrapped") expect(cached?.code).toBe(cold?.source);
      }
      expect(
        cached?.map &&
          "sources" in cached.map &&
          cached.map.sources.some((file) => file.endsWith("author-token.js"))
      ).toBe(true);
      const warm = await readReceipt();
      expect(warm).toEqual(cold);
      expect(count).toBe(1);
      expect(node.transformResult).toBe(cached);

      for (const file of [loadWatch, transformWatch]) {
        graph.onFileChange(file);
        expect(node.transformResult).toBeNull();
        const refreshed = await readReceipt();
        expect(refreshed?.source).toBe(
          mode === "late watch" || mode === "nonterminal"
            ? undefined
            : `export const value = ${count};`
        );
        expect(refreshed?.watchFiles).toEqual(
          expect.arrayContaining([loadWatch, transformWatch])
        );
      }
      expect(count).toBe(3);

      // A transform outside transformRequest reaches the observer and changes
      // its graph edges but cannot publish a replacement for the cached view.
      const published = node.transformResult;
      await env.pluginContainer.transform("export const value = 100;", id);
      expect(node.transformResult).toBe(published);
      const unknown = await readReceipt();
      expect(unknown?.source).toBeUndefined();
      expect(unknown?.watchFiles).toEqual(
        expect.arrayContaining([runtime, loadWatch, transformWatch])
      );
      expect(count).toBe(4);
    } finally {
      babel.mockRestore();
      skip.mockRestore();
      try {
        await server?.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }
);

it("authenticates a recovered disk load and a softly republished parent", async () => {
  const cache = join(process.cwd(), ".cache");
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(join(cache, "ssr-recovery-"));
  const owner = join(root, "owner.js");
  const leaf = join(root, "leaf.js");
  const retry = join(root, "retry.js");
  const unrelated = join(root, "unrelated.js");
  const watched = join(root, "extra.txt");
  const observer = createSsrRuntimeSourceObserver();
  let loads = 0;
  let server: ViteDevServer | undefined;
  try {
    await Promise.all([
      writeFile(owner, 'export {tone} from "./leaf.js";'),
      writeFile(leaf, 'export const tone="red";'),
      writeFile(retry, 'export const tone="purple";'),
      writeFile(unrelated, "export const ready=true;"),
      writeFile(watched, "")
    ]);
    server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      server: {
        middlewareMode: true,
        watch: null,
        hmr: false,
        preTransformRequests: false
      },
      optimizeDeps: { noDiscovery: true },
      plugins: [
        {
          name: "ordinary-ssr-loader",
          configResolved(config) {
            (config.plugins as Plugin[]).unshift(observer.input);
            (config.plugins as Plugin[]).push(observer.terminal);
          },
          load(id) {
            if (id === unrelated) this.addWatchFile(watched);
            if (id === retry && ++loads === 1)
              throw Error("palette temporarily unavailable");
          }
        }
      ]
    });
    const env = server.environments.ssr!;
    await env.transformRequest("/unrelated.js");
    await expect(env.transformRequest("/retry.js")).rejects.toThrow(
      "palette temporarily unavailable"
    );
    await env.transformRequest("/retry.js");
    const recovered = await observer.read(env, retry, new Set());
    expect(recovered?.code).toContain('tone="purple"');
    expect(recovered?.current()).toBe(true);
    expect(loads).toBe(2);
    // A cold disk load has no node when the load hooks run.
    await env.transformRequest("/owner.js");
    expect((await server.ssrLoadModule("/owner.js")).tone).toBe("red");
    const watches = new Set<string>();
    const old = await observer.read(env, owner, watches);
    expect(old?.current()).toBe(true);
    expect(watches).toContain(leaf);
    expect(watches).not.toContain(watched);
    const result = env.moduleGraph.getModuleById(owner)!.transformResult;
    await writeFile(leaf, 'export const tone="green";');
    env.moduleGraph.onFileChange(leaf);
    expect(old?.current()).toBe(false);
    await env.transformRequest("/leaf.js");
    await env.transformRequest("/owner.js");
    expect(env.moduleGraph.getModuleById(owner)!.transformResult).toBe(result);
    expect((await observer.read(env, owner, new Set()))?.current()).toBe(true);
    expect((await observer.read(env, leaf, new Set()))?.code).toContain(
      'tone="green"'
    );
    // Unpaired direct loads leave the following transform's watch ownership ambiguous.
    env.moduleGraph.onFileChange(retry);
    await Promise.all([
      env.pluginContainer.load(retry),
      env.pluginContainer.load(retry)
    ]);
    expect((await env.transformRequest("/retry.js"))?.code).toContain("purple");
    expect(await observer.read(env, retry, new Set())).toBeUndefined();
  } finally {
    try {
      await server?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
