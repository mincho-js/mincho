import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import { join } from "node:path";
import {
  createServer,
  normalizePath,
  type Plugin,
  type Rollup,
  type ViteDevServer
} from "vite";
import { expect, it, vi } from "vitest";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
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

oracleProperty({
  id: "ssr-superseded-load",
  owns: ["src/ssrRuntimeSource.ts"],
  law: {
    statement:
      "A replacement SSR publication keeps its source receipt and watch edges through completion or failure of the superseded load. The first owner links CSS for that publication.",
    authority: "Vite dev pending requests and the published SSR graph.",
    limits:
      "Two gated loads of one node, optionally followed by a watch-only edit."
  },
  histories: [
    "late",
    "failed",
    "early",
    "watched late",
    "watched owner"
  ] as const,
  label: (order) => order,
  model: () => [true, true],
  driver: async (order, observe) => {
    const cache = join(process.cwd(), ".cache");
    await mkdir(cache, { recursive: true });
    const root = normalizePath(await mkdtemp(join(cache, "ssr-pending-")));
    const id = join(root, "palette.js");
    const a = join(root, "a.txt");
    const b = join(root, "b.txt");
    const owner = join(root, "entry.js");
    const watched = order === "watched late" || order === "watched owner";
    const observer =
      order === "watched owner" ? undefined : createSsrRuntimeSourceObserver();
    const sheets = new Map<string, string>();
    // Publish a complete edit in a single watcher event.
    const replace = async (file: string, contents: string) => {
      await writeFile(root + ".next", contents);
      await rename(root + ".next", file);
    };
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
      if (watched) {
        await writeFile(a, "red");
        await writeFile(b, "blue");
      }
      if (!observer) {
        await writeFile(
          join(root, "package.json"),
          '{"name":"ssr-app","type":"module"}'
        );
        await writeFile(
          owner,
          `import {css} from "@mincho-js/css";
import {tone} from "./palette.js";
export {tone as host};
export const cls=css({color:tone});`
        );
      }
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
          !observer &&
            minchoVitePlugin({ cache: false, execution: { workers: 0 } }),
          {
            name: "pending-ssr-loader",
            enforce: "pre",
            configResolved(config) {
              if (!observer) return;
              (config.plugins as Plugin[]).unshift(observer.input);
              (config.plugins as Plugin[]).push(observer.terminal);
            },
            perEnvironmentWatchChangeDuringDev: true,
            watchChange(file, change) {
              if (file === id && this.environment.name === "ssr")
                events.push(change.event);
            },
            async load(file) {
              if (file !== id || this.environment.name !== "ssr") return;
              let bytes = await readFile(id, "utf8");
              if (watched) {
                const watch = bytes === red ? a : b;
                this.addWatchFile(watch);
                bytes = `export const tone="${await readFile(watch, "utf8")}";`;
              }
              loads.push(bytes);
              if (bytes === red) {
                await oldGate;
                if (order === "failed") throw new Error("old load failed");
              } else await newGate;
              return bytes;
            },
            transform(code, file) {
              if (file.endsWith(".vanilla.css")) sheets.set(file, code);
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
      const graph = env.moduleGraph;
      const node = graph.getModuleById(id)!;
      await replace(id, blue);
      await vi.waitFor(
        () => expect(node.lastInvalidationTimestamp).toBeGreaterThan(0),
        { timeout: 5000 }
      );
      const generation = node.lastInvalidationTimestamp;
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
      const edges = node.importedModules;
      const checkPublication = () => {
        expect(node.transformResult).toBe(published);
        expect(node.lastInvalidationTimestamp).toBe(generation);
        expect(node.importedModules).toBe(edges);
        if (watched) {
          expect([...edges].map((edge) => edge.file)).toEqual([b]);
          const linked = (file: string) =>
            [...(graph.getModulesByFile(file) ?? [])].some((edge) =>
              edge.importers.has(node)
            );
          expect([linked(a), linked(b)]).toEqual([false, true]);
        }
      };
      checkPublication();
      const receipt = await observer?.read(env, id, new Set());
      observe(
        "publication",
        observer
          ? receipt?.code === blue && receipt.current()
          : node.transformResult === published
      );
      releaseOld();
      expect(await old).toContain(
        order === "failed" ? "old load failed" : '"red"'
      );
      if (observer) {
        const reread = await observer.read(env, id, new Set());
        observe(
          "publication",
          receipt?.current() && reread?.code === blue && reread.current()
        );
      } else {
        // Inspect the first owner's own sheet without re-requesting any link.
        const app = await server.ssrLoadModule("/entry.js");
        const sidecar = [...graph.getModuleById(owner)!.importedModules].find(
          (edge) => edge.id?.startsWith("\0mincho-extracted-css:")
        )!;
        const linked = [...sidecar.importedModules].filter((edge) =>
          edge.id?.endsWith(".vanilla.css")
        );
        expect(linked).toHaveLength(1);
        const css = sheets.get(linked[0]!.id!);
        expect(css).toBeDefined();
        observe(
          "publication",
          app.host === "blue" &&
            css?.replace(/\s/g, "") === "." + app.cls + "{color:blue;}"
        );
      }
      checkPublication();
      expect(events).toEqual(["update"]);
      expect(loads).toEqual([red, blue]);
      if (observer && watched) {
        await replace(b, "green");
        await vi.waitFor(
          () =>
            expect(node.lastInvalidationTimestamp).toBeGreaterThan(generation),
          { timeout: 5000 }
        );
        expect(node.transformResult).toBeNull();
        expect(receipt?.current()).toBe(false);
        const refreshed = await observer.read(env, id, new Set());
        const green = 'export const tone="green";';
        expect(refreshed?.code).toBe(green);
        expect(refreshed?.current()).toBe(true);
        expect(loads).toEqual([red, blue, green]);
      }
    } finally {
      releaseOld();
      releaseNew();
      try {
        await server?.close();
      } finally {
        await rm(root + ".next", { force: true });
        await rm(root, { recursive: true, force: true });
      }
    }
  },
  check: (_order, trace, expected) =>
    differs(
      "publication",
      "published source",
      trace.map((e) => e.value),
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "replacement excluded while old load is pending",
      history: { enumerated: "failed" },
      law: "published source",
      corrupt: (trace) =>
        trace.map((e, i) => (i === 0 ? { ...e, value: false } : e))
    },
    {
      name: "late transform displaces current proof",
      history: { enumerated: "late" },
      law: "published source",
      corrupt: (trace) =>
        trace.map((e, i) => (i === 1 ? { ...e, value: false } : e))
    }
  ]
});

it("keeps the replacement SSR watches when a superseded load finishes late", async () => {
  const cache = join(process.cwd(), ".cache");
  await mkdir(cache, { recursive: true });
  const root = normalizePath(await mkdtemp(join(cache, "ssr-replacement-")));
  const palette = join(root, "palette.js");
  const owner = join(root, "entry.js");
  const other = join(root, "other.js");
  const a = join(root, "a.txt");
  const b = join(root, "b.txt");
  const source = (tone: string) => `export const tone=${JSON.stringify(tone)};`;
  const probe = join(root, "watcher-ready.txt");
  let releaseRed!: () => void;
  const redGate = new Promise<void>((resolve) => {
    releaseRed = resolve;
  });
  const loads: string[] = [];
  const sheets = new Map<string, string>();
  let server: ViteDevServer | undefined;
  try {
    await writeFile(
      join(root, "package.json"),
      '{"name":"ssr-replacement","type":"module"}'
    );
    await writeFile(a, "red");
    await writeFile(b, "blue");
    await writeFile(palette, source("red"));
    await writeFile(probe, "");
    await writeFile(other, "export const other = true;");
    await writeFile(
      owner,
      `import { css } from "@mincho-js/css";
import { tone } from "./palette.js";
export { tone };
export const cls = css({ color: tone });`
    );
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
        minchoVitePlugin({ cache: false, execution: { workers: 0 } }),
        {
          name: "ssr-replacement-watches",
          enforce: "pre",
          async load(id) {
            if (this.environment.name !== "ssr") return;
            if (id === other) this.addWatchFile(a);
            if (id !== palette) return;
            const selected = await readFile(id, "utf8");
            const input = selected === source("red") ? a : b;
            this.addWatchFile(input);
            const tone = await readFile(input, "utf8");
            loads.push(tone);
            if (tone === "red") await redGate;
            return source(tone);
          },
          transform(code, id) {
            if (id.endsWith(".vanilla.css")) sheets.set(id, code);
          }
        }
      ]
    });
    await waitForWatcherProbe(server, probe);
    const env = server.environments.ssr!;
    const graph = env.moduleGraph;
    const old = env.fetchModule("/palette.js");
    await vi.waitFor(() => expect(loads).toEqual(["red"]), { timeout: 5000 });
    const node = graph.getModuleById(palette)!;
    await writeFile(palette, source("blue"));
    await vi.waitFor(
      () => expect(node.lastInvalidationTimestamp).toBeGreaterThan(0),
      { timeout: 5000 }
    );
    const generation = node.lastInvalidationTimestamp;
    const blue = await env.transformRequest(node.url);
    expect(blue?.code).toContain('"blue"');
    const edges = node.importedModules;

    // A is still a live watch for a different importer.
    await env.fetchModule("/other.js");
    const sibling = graph.getModuleById(other)!;
    const unrelated = sibling.transformResult;
    const checkBlue = () => {
      expect(node.transformResult).toBe(blue);
      expect(node.lastInvalidationTimestamp).toBe(generation);
      expect([...node.importedModules].map((m) => m.file)).toEqual([b]);
      expect(graph.getModuleById(a)!.importers.has(node)).toBe(false);
      expect(graph.getModuleById(b)!.importers.has(node)).toBe(true);
      expect(graph.getModuleById(a)!.importers.has(sibling)).toBe(true);
      expect(node.importedModules).toBe(edges);
    };
    checkBlue();
    releaseRed();
    const red = await old;
    const code = "code" in red ? red.code : undefined;
    expect(code).toContain('"red"');
    expect(code).toContain("__vite_ssr_");
    checkBlue();

    // Inspect the sheet linked by the first owner load, without reloading it.
    const app = await server.ssrLoadModule("/entry.js");
    expect(app.tone).toBe("blue");
    const sidecar = [...graph.getModuleById(owner)!.importedModules].find((m) =>
      m.id?.startsWith("\0mincho-extracted-css:")
    )!;
    const linked = [...sidecar.importedModules].filter((m) =>
      m.id?.endsWith(".vanilla.css")
    );
    expect(linked).toHaveLength(1);
    expect(sheets.size).toBe(1);
    expect(sheets.get(linked[0]!.id!)?.replace(/\s/g, "")).toBe(
      `.${app.cls}{color:blue;}`
    );
    expect(loads).toEqual(["red", "blue"]);
    checkBlue();

    // Give the polling watcher one complete edit of B.
    await writeFile(root + ".next", "green");
    await rename(root + ".next", b);
    await vi.waitFor(() => expect(node.transformResult).toBeNull(), {
      timeout: 5000
    });
    expect((await server.ssrLoadModule(node.url)).tone).toBe("green");
    expect(loads).toEqual(["red", "blue", "green"]);
    expect(sibling.transformResult).toBe(unrelated);
    expect(graph.getModuleById(a)!.importers.has(sibling)).toBe(true);
  } finally {
    releaseRed();
    try {
      await server?.close();
    } finally {
      await rm(root + ".next", { force: true });
      await rm(root, { recursive: true, force: true });
    }
  }
});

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

it("refreshes evaluated SSR exports after a sidecar preparation is superseded", async () => {
  const cache = join(process.cwd(), ".cache");
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(join(cache, "ssr-prepared-"));
  const palette = normalizePath(join(root, "palette.js"));
  const observer = createSsrRuntimeSourceObserver();
  let server: ViteDevServer | undefined;
  try {
    await writeFile(palette, 'export const tone = "red";');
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
          name: "ssr-prepared",
          configResolved(config) {
            (config.plugins as Plugin[]).unshift(observer.input);
            (config.plugins as Plugin[]).push(observer.terminal);
          }
        }
      ]
    });
    const env = server.environments.ssr!;
    const graph = env.moduleGraph;
    expect((await server.ssrLoadModule("/palette.js")).tone).toBe("red");
    const node = graph.getModuleById(palette)!;
    graph.invalidateModule(node);
    const prepared = await observer.read(env, palette, new Set(), "sidecar");
    expect(prepared?.current()).toBe(true);

    // Another request warms the replacement before the runner fetches it.
    await writeFile(palette, 'export const tone = "blue";');
    graph.onFileChange(palette);
    expect(prepared?.current()).toBe(false);
    const replacement = await env.transformRequest(node.url);
    expect(replacement?.code).toContain('"blue"');
    expect((await server.ssrLoadModule(node.url)).tone).toBe("blue");
    expect(node.transformResult).toBe(replacement);
  } finally {
    try {
      await server?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
