import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createServer,
  normalizePath,
  type Plugin,
  type Rollup,
  type ViteDevServer
} from "vite";
import { expect, it, vi } from "vitest";
import * as integration from "@mincho-js/integration";
import { minchoVitePlugin } from "./index.js";
import { createSsrRuntimeSourceObserver } from "./ssrRuntimeSource.js";

async function waitForFixtureEvent(
  event: Promise<void>,
  name: string,
  timeout = 5000
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      event,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out waiting for ${name}`)),
          timeout
        );
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Wait for an actual event instead of depending on the initial scan's ready
// notification, which may precede configureServer.
async function waitForWatcherProbe(server: ViteDevServer, probe: string) {
  let observed = false;
  let generation = 0;
  const onChange = (path: string) => {
    if (normalizePath(path) === normalizePath(probe)) observed = true;
  };
  server.watcher.on("change", onChange);
  try {
    await vi.waitFor(
      async () => {
        if (!observed) await writeFile(probe, "x".repeat(++generation));
        expect(observed).toBe(true);
      },
      { timeout: 5000, interval: 50 }
    );
  } finally {
    server.watcher.off("change", onChange);
  }
}

it("fails a fixture wait when the event never arrives", async () => {
  await expect(
    waitForFixtureEvent(Promise.resolve(), "ready", 10)
  ).resolves.toBeUndefined();
  await expect(
    waitForFixtureEvent(new Promise<void>(() => {}), "drained", 1)
  ).rejects.toThrow("Timed out waiting for drained");
});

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

it("keeps SSR raw CSS watches independent of unrelated loads", async () => {
  const cache = join(process.cwd(), ".cache");
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(join(cache, "ssr-raw-"));
  const palette = join(root, "palette.css");
  const owner = join(root, "owner.js");
  const extra = join(root, "extra.txt");
  const own = join(root, "own.txt");
  const id = palette + "?raw";
  let server: ViteDevServer | undefined;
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
        receipt = await options.babel?.consumerRuntimeSource?.(id, {
          purpose: "intrinsic-effects",
          importerId: owner,
          specifier: "./palette.css?raw",
          resolutionMode: "import",
          attributes: "none"
        });
      return { code: options.source, result: ["", ""] };
    });
  try {
    await writeFile(owner, 'import "./palette.css?raw";');
    await writeFile(palette, ".chip{color:teal}");
    await writeFile(join(root, "other.js"), "export const ready = true;");
    await writeFile(extra, "");
    await writeFile(own, "");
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
        minchoVitePlugin({ cache: false, execution: { workers: 0 } }),
        {
          name: "independent-watches",
          load(file) {
            if (file === join(root, "other.js")) this.addWatchFile(extra);
          },
          transform(_code, file) {
            if (file === id) this.addWatchFile(own);
          }
        }
      ]
    });
    const env = server.environments.ssr!;
    const graph = env.moduleGraph;
    await env.transformRequest("/other.js");
    const node = await graph.ensureEntryFromUrl("/palette.css?raw");
    const result = await env.transformRequest(node.url);
    expect(node.transformResult).toBe(result);
    expect((await server.ssrLoadModule(node.url)).default).toBe(
      ".chip{color:teal}"
    );
    const read = async () => {
      const entry = graph.getModuleById(owner);
      if (entry) graph.invalidateModule(entry);
      await env.transformRequest("/owner.js");
      return receipt;
    };
    const current = await read();
    expect(current?.source).toContain("color:teal");
    expect(current?.watchFiles).toEqual(expect.arrayContaining([palette, own]));
    expect(current?.watchFiles).not.toContain(extra);
    await writeFile(palette, ".chip{color:purple}");
    graph.onFileChange(palette);
    expect(node.transformResult).toBeNull();
    expect((await read())?.source).toContain("color:purple");
  } finally {
    babel.mockRestore();
    skip.mockRestore();
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
});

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

it.each(["late", "failed", "early"] as const)(
  "keeps the replacement SSR receipt through a %s superseded load",
  async (order) => {
    const cache = join(process.cwd(), ".cache");
    await mkdir(cache, { recursive: true });
    const root = normalizePath(await mkdtemp(join(cache, "ssr-pending-")));
    const id = join(root, "palette.js");
    const observer = createSsrRuntimeSourceObserver();
    const loads: string[] = [];
    const events: string[] = [];
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const newGate = new Promise<void>((resolve) => {
      releaseNew = resolve;
    });
    let server: ViteDevServer | undefined;
    const probe = join(root, "watcher-ready.txt");
    const red = 'export const tone="red";';
    const blue = 'export const tone="blue";';
    try {
      await writeFile(id, red);
      await writeFile(probe, "");
      server = await createServer({
        root,
        configFile: false,
        logLevel: "silent",
        server: {
          middlewareMode: true,
          ws: false,
          hmr: false,
          preTransformRequests: false,
          watch: { usePolling: true, interval: 20, atomic: false }
        },
        optimizeDeps: { noDiscovery: true },
        plugins: [
          {
            name: "pending-ssr-loader",
            configResolved(config) {
              (config.plugins as Plugin[]).unshift(observer.input);
              (config.plugins as Plugin[]).push(observer.terminal);
            },
            perEnvironmentWatchChangeDuringDev: true,
            watchChange(file, change) {
              if (file === id && this.environment.name === "ssr")
                events.push(change.event);
            },
            async load(file) {
              if (file !== id) return;
              const bytes = await readFile(id, "utf8");
              loads.push(bytes);
              if (bytes === red) {
                await oldGate;
                if (order === "failed") throw new Error("old load failed");
              } else await newGate;
              return bytes;
            }
          }
        ]
      });
      const env = server.environments.ssr!;
      await waitForWatcherProbe(server, probe);
      // fetchModule creates the graph node before load. A bare transform
      // without a graph node can still join the original pending request.
      const old = env.fetchModule("/palette.js").then(
        (result) => ("code" in result ? result.code : undefined),
        (error: Error) => error.message
      );
      await vi.waitFor(() => expect(loads).toEqual([red]), { timeout: 5000 });
      const node = env.moduleGraph.getModuleById(id)!;
      await writeFile(id, blue);
      await vi.waitFor(
        () => expect(node.lastInvalidationTimestamp).toBeGreaterThan(0),
        { timeout: 5000 }
      );
      const fresh = env.transformRequest(node.url);
      await vi.waitFor(() => expect(loads).toEqual([red, blue]), {
        timeout: 5000
      });
      if (order === "early") {
        releaseOld();
        expect(await old).toContain('"red"');
        expect(node.transformResult).toBeNull();
      }
      releaseNew();
      const published = await fresh;
      expect(published?.code).toContain('"blue"');
      expect(node.transformResult).toBe(published);
      const receipt = await observer.read(env, id, new Set());
      expect(receipt?.code).toBe(blue);
      expect(receipt?.current()).toBe(true);
      releaseOld();
      expect(await old).toContain(
        order === "failed" ? "old load failed" : '"red"'
      );
      const reread = await observer.read(env, id, new Set());
      expect(receipt?.current()).toBe(true);
      expect(reread?.code).toBe(blue);
      expect(reread?.current()).toBe(true);
      expect(node.transformResult).toBe(published);
      expect(events).toEqual(["update"]);
      expect(loads).toEqual([red, blue]);
    } finally {
      releaseOld();
      releaseNew();
      try {
        await server?.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }
);

it.each([
  ["load", "update", "watched"],
  ["transform", "update", "watched"],
  ["load", "update", "unchanged"],
  ["transform", "update", "unrelated"],
  ["transform", "create", "watched"],
  ["load", "delete", "watched"],
  ["transform", "create", "unrelated"],
  ["load", "delete", "unrelated"],
  ["transform", "update", "static import"],
  ["load", "update", "static import"]
] as const)(
  "publishes fresh SSR classes for a %s watch on %s (%s)",
  async (hook, event, target) => {
    const cache = join(process.cwd(), ".cache");
    await mkdir(cache, { recursive: true });
    const root = normalizePath(await mkdtemp(join(cache, "ssr-watch-")));
    const runtime = `${root}/runtime.js`;
    const token = `${root}/token.js`;
    const other = `${root}/other.txt`;
    const id = runtime + "?selected";
    const dual = target === "static import";
    const initial = event === "delete" && target === "watched" ? "blue" : "red";
    const file = target === "unrelated" ? other : token;
    // Exercise the real watcher for creation, deletion and overlapping
    // inputs. Retain the direct graph notifications for update controls.
    const native = dual || event !== "update";
    let onReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      onReady = resolve;
    });
    const contents = (tone: string) => `export const live = "${tone}";`;
    const reads: string[] = [];
    const events: string[] = [];
    let complete!: () => void;
    const drained = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const compile = vi.spyOn(integration, "compile");
    let plainTransforms = 0;
    let server: ViteDevServer | undefined;
    try {
      await Promise.all([
        writeFile(runtime, 'export const tone = "disk";'),
        ...(file === token && event === "create"
          ? []
          : [writeFile(token, contents(initial))]),
        ...(file === other && event === "create" ? [] : [writeFile(other, "")]),
        writeFile(
          join(root, "package.json"),
          '{"name":"ssr-watch","version":"1.0.0"}'
        ),
        writeFile(
          join(root, "entry.js"),
          `import { css } from "@mincho-js/css";
import { tone } from "./runtime.js?selected";
export { tone };
${dual ? 'export {live} from "./runtime.js?plain";' : ""}
const red = css({ color: "red" });
const blue = css({ color: "blue" });
export const className = tone === "red" ? red : blue;`
        )
      ]);
      async function edit() {
        if (event === "delete") await rm(file);
        else
          await writeFile(file, contents("blue"), {
            flag: event === "create" ? "wx" : "w"
          });
        if (!native) {
          server!.environments.ssr!.moduleGraph.onFileChange(file);
          return;
        }
        // watchChange precedes unlink cleanup and module invalidation.
        // Keep the hook suspended until Vite has processed the event.
        await waitForFixtureEvent(drained, "watcher drained");
        expect(events).toEqual([event]);
      }
      async function color(context: Rollup.PluginContext) {
        const bytes = await readFile(token, "utf8").catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          }
        );
        if (bytes === undefined)
          expect(event).toBe(reads.length ? "delete" : "create");
        const tone = bytes === contents("blue") ? "blue" : "red";
        reads.push(tone);
        context.addWatchFile(token);
        if (reads.length === 1) {
          const graph = server!.environments.ssr!.moduleGraph;
          const node = graph.getModuleById(id)!;
          expect(tone).toBe(initial);
          expect(node.transformResult).toBeNull();
          expect([...node.importedModules].map((m) => m.file)).not.toContain(
            token
          );
          expect(graph.getModulesByFile(token)?.size ?? 0).toBe(0);
          if (!dual && target !== "unchanged") {
            await edit();
            expect(graph.getModulesByFile(token)?.size ?? 0).toBe(0);
          }
          expect(graph.getModuleById(id)).toBe(node);
          expect(node.lastInvalidationTimestamp).toBe(0);
          expect(node.lastHMRTimestamp).toBe(0);
        }
        return `${dual ? 'export {live} from "./token.js";' : ""}export const tone = ${JSON.stringify(tone)};`;
      }
      server = await createServer({
        root,
        configFile: false,
        logLevel: "silent",
        server: {
          middlewareMode: true,
          watch: native
            ? { usePolling: true, interval: 20, atomic: false }
            : null,
          ws: false,
          hmr: native,
          preTransformRequests: false,
          async hotUpdateEnvironments(host, hmr) {
            for (const env of Object.values(host.environments)) await hmr(env);
            if (events.length) complete();
          }
        },
        optimizeDeps: { noDiscovery: true },
        plugins: [
          minchoVitePlugin({ execution: { workers: 0 } }),
          {
            name: "ssr-token",
            perEnvironmentWatchChangeDuringDev: true,
            configureServer(host) {
              host.watcher.once("ready", onReady);
            },
            watchChange(path, change) {
              if (this.environment.name === "ssr" && path === file)
                events.push(change.event);
            },
            load(request) {
              if (hook === "load" && request === id) return color(this);
            },
            transform(_code, request) {
              if (hook === "transform" && request === id) return color(this);
              if (dual && request === runtime + "?plain") {
                plainTransforms++;
                return 'export {live} from "./token.js";';
              }
              if (dual && request === runtime + "?other")
                this.addWatchFile(other);
            }
          }
        ]
      });
      if (native) await waitForFixtureEvent(ready, "watcher ready");
      const env = server.environments.ssr!;
      const graph = env.moduleGraph;
      const sibling = await env.transformRequest("/runtime.js?other");
      const node = await graph.ensureEntryFromUrl("/runtime.js?selected");
      const result = await env.transformRequest(node.url);
      expect(node.transformResult).toBe(result);
      expect(
        [...node.importedModules].some(
          (edge) => edge.file === token && edge.importers.has(node)
        )
      ).toBe(true);
      const linked = async (tone: string) => {
        const app = await server!.ssrLoadModule("/entry.js");
        const owner = (await graph.getModuleByUrl("/entry.js"))!;
        const sidecar = [...owner.importedModules].find((m) =>
          m.id?.startsWith("\0mincho-extracted-css:")
        )!;
        const sheet = [...sidecar.importedModules].find((m) =>
          m.id?.endsWith(".vanilla.css")
        )!;
        const loaded = await env.pluginContainer.load(sheet.id!);
        const css = typeof loaded === "string" ? loaded : loaded?.code;
        if (dual) expect(app.live).toBe(tone);
        expect(css).toMatch(
          new RegExp(`\\.${app.className}\\s*\\{\\s*color: ${tone};\\s*\\}`)
        );
        expect(app.tone).toBe(tone);
        expect((await server!.ssrLoadModule(node.url)).tone).toBe(tone);
      };
      const expected =
        target === "watched" && event !== "delete" ? "blue" : "red";
      if (event === "delete" && file === token)
        await expect(readFile(token)).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await readFile(token, "utf8")).toBe(contents(expected));
      await linked(expected);
      expect(await env.transformRequest(node.url)).toBe(result);
      if (event === "update" && target !== "watched") {
        expect(reads).toEqual(["red"]);
        const plain = graph.getModuleById(runtime + "?plain")?.transformResult;
        if (dual) await edit();
        else {
          await writeFile(token, contents("blue"));
          graph.onFileChange(token);
        }
        expect(node.lastInvalidationTimestamp).toBeGreaterThan(0);
        expect(node.transformResult).toBeNull();
        await linked("blue");
        expect(node.transformResult).not.toBe(result);
        if (dual) {
          expect(plainTransforms).toBe(1);
          expect(graph.getModuleById(runtime + "?plain")!.transformResult).toBe(
            plain
          );
        }
      }
      expect(await env.transformRequest("/runtime.js?other")).toBe(sibling);
      expect(reads).toEqual(
        target === "unrelated" && native
          ? ["red"]
          : [initial, initial === "red" ? "blue" : "red"]
      );
      expect(compile).toHaveBeenCalledTimes(1);
    } finally {
      compile.mockRestore();
      try {
        await server?.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }
);
