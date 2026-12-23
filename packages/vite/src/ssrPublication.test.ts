import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createServer,
  createServerModuleRunner,
  normalizePath,
  type Plugin,
  type ViteDevServer
} from "vite";
import { expect, it } from "vitest";
import { createSsrRuntimeSourceObserver } from "./ssrRuntimeSource.js";
import { minchoVitePlugin } from "./index.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

it.each([
  "unchanged",
  "unrelated watch",
  "different bytes",
  "added watch",
  "watch revision",
  "replaced result",
  "edited before probe",
  "edited result",
  "replaced edges",
  "changed edges",
  "overlapping success",
  "real edit"
] as const)(
  "checks a failed direct transform against its SSR receipt (%s)",
  async (scenario) => {
    const cache = join(process.cwd(), ".cache");
    await mkdir(cache, { recursive: true });
    const root = normalizePath(await mkdtemp(join(cache, "ssr-receipt-")));
    const id = join(root, "palette.js");
    const watched = join(root, "watched.txt");
    const other = join(root, "other.js");
    const input = 'export const tone="input";';
    const output = 'export const tone="red";';
    const blue = 'export const tone="blue";';
    const observer = createSsrRuntimeSourceObserver();
    let server: ViteDevServer | undefined;
    let probe = false;
    const release = gate();
    const entered = gate();
    try {
      await Promise.all([
        writeFile(id, input),
        writeFile(watched, ""),
        writeFile(other, "")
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
            name: "direct-ssr-probe",
            configResolved(config) {
              (config.plugins as Plugin[]).unshift(observer.input);
              (config.plugins as Plugin[]).push(observer.terminal);
            },
            load(file) {
              if (file === id) this.addWatchFile(watched);
            },
            async transform(code, file) {
              if (file !== id) return;
              if (!probe) return code === input ? output : code;
              probe = false;
              if (scenario === "added watch") this.addWatchFile(other);
              entered.resolve();
              await release.promise;
              throw new Error("direct transform failed");
            }
          }
        ]
      });
      const env = server.environments.ssr!;
      const graph = env.moduleGraph;
      const watches = new Set<string>();
      const read = () => observer.read(env, id, watches, "sidecar");
      const before = await read();
      expect(before?.code).toBe(output);
      expect(before?.current()).toBe(true);
      expect(watches).toContain(watched);
      const node = graph.getModuleById(id)!;
      const published = node.transformResult!;
      // The marker alone cannot authenticate an edit to the same object.
      if (scenario === "edited before probe")
        published.code = "/* changed */" + published.code;
      probe = true;
      // Matching the terminal code does not establish matching input bytes.
      const direct = env.pluginContainer.transform(
        scenario === "different bytes" ? output : input,
        id
      );
      const failed = expect(direct).rejects.toThrow("direct transform failed");
      await entered.promise;
      expect(before?.current()).toBe(false);
      expect(await read()).toBeUndefined();
      if (scenario === "unrelated watch" || scenario === "watch revision")
        await env.pluginContainer.watchChange(
          scenario === "watch revision" ? watched : other,
          { event: "delete" }
        );
      if (scenario === "replaced result")
        graph.updateModuleTransformResult(node, { ...published });
      if (scenario === "edited result")
        published.code = "/* changed */" + published.code;
      if (scenario === "replaced edges")
        node.importedModules = new Set(node.importedModules);
      if (scenario === "changed edges")
        node.importedModules.add(await graph.ensureEntryFromUrl("/other.js"));
      if (scenario === "overlapping success")
        await env.pluginContainer.transform(input, id);
      if (scenario === "real edit") {
        await writeFile(id, blue);
        graph.onFileChange(id);
      }
      release.resolve();
      await failed;
      const valid = scenario === "unchanged" || scenario === "unrelated watch";
      expect(before?.current()).toBe(valid);
      const after = await read();
      if (valid || scenario === "real edit") {
        expect(after?.code).toBe(valid ? output : blue);
        expect(after?.current()).toBe(true);
        expect(node.transformResult === published).toBe(valid);
      } else expect(after).toBeUndefined();
    } finally {
      release.resolve();
      await server?.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.each([
  "no probe",
  "failed before new runner",
  "failed before direct sidecar",
  "successful without publication",
  "failed with different input",
  "failed after blue publication"
] as const)("uses only the published SSR palette (%s)", async (scenario) => {
  const cache = join(process.cwd(), ".cache");
  await mkdir(cache, { recursive: true });
  const root = normalizePath(await mkdtemp(join(cache, "ssr-publication-")));
  const palette = join(root, "palette.js");
  const owner = join(root, "entry.js");
  const red = 'export const tone="red";';
  const blue = 'export const tone="blue";';
  const sheets = new Map<string, string>();
  const inputs: string[] = [];
  const entered = gate();
  const release = gate();
  let loads = 0;
  let fail = false;
  let server: ViteDevServer | undefined;
  let runner: ReturnType<typeof createServerModuleRunner> | undefined;
  try {
    await Promise.all([
      writeFile(
        join(root, "package.json"),
        '{"name":"ssr-app","type":"module"}'
      ),
      writeFile(palette, red),
      writeFile(
        owner,
        'import {css} from "@mincho-js/css"; import {tone} from "./palette.js"; export {tone as host}; export const cls=css({color:tone});'
      )
    ]);
    server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      server: {
        middlewareMode: true,
        ws: false,
        hmr: false,
        watch: null,
        preTransformRequests: false
      },
      optimizeDeps: { noDiscovery: true },
      plugins: [
        minchoVitePlugin({ cache: false, execution: { workers: 0 } }),
        {
          name: "probe-published-palette",
          enforce: "pre",
          load(id) {
            if (id === palette) loads++;
          },
          async transform(code, id) {
            if (id.endsWith(".vanilla.css")) sheets.set(id, code);
            if (id !== palette) return;
            inputs.push(code);
            if (fail) {
              fail = false;
              entered.resolve();
              await release.promise;
              throw new Error("transient palette probe");
            }
          }
        }
      ]
    });
    const env = server.environments.ssr!;
    const graph = env.moduleGraph;
    const sidecar = () =>
      [...graph.getModuleById(owner)!.importedModules].find((m) =>
        m.id?.startsWith("\0mincho-extracted-css:")
      )!;
    const sheet = () => {
      const linked = [...sidecar().importedModules].filter((m) =>
        m.id?.endsWith(".vanilla.css")
      );
      expect(linked).toHaveLength(1);
      return linked[0]!;
    };
    const assertCss = (cls: string, color: string) => {
      const css = sheets.get(sheet().id!);
      expect(css?.replace(/\s/g, "")).toBe(
        "." + cls + "{color:" + color + ";}"
      );
    };
    const notify = async (file: string) => {
      await env.pluginContainer.watchChange(file, { event: "update" });
      graph.onFileChange(file);
    };

    const app = await server.ssrLoadModule("/entry.js");
    expect(app.host).toBe("red");
    assertCss(app.cls, "red");
    const node = graph.getModuleById(palette)!;
    const published = node.transformResult!;
    expect(published).toBeTruthy();
    const { importedModules, lastInvalidationTimestamp, lastHMRTimestamp } =
      node;
    const unchanged = async () => {
      expect(graph.getModuleById(palette) === node).toBe(true);
      expect(node.transformResult === published).toBe(true);
      expect(node.importedModules === importedModules).toBe(true);
      expect(node.lastInvalidationTimestamp).toBe(lastInvalidationTimestamp);
      expect(node.lastHMRTimestamp).toBe(lastHMRTimestamp);
      expect(await readFile(palette, "utf8")).toBe(red);
      expect(loads).toBe(1);
      expect(inputs).toEqual(
        scenario === "no probe" ? [red] : [red, different ? blue : red]
      );
    };
    const different = scenario === "failed with different input";
    const success = scenario === "successful without publication";
    const concurrent = scenario === "failed after blue publication";
    let rejected: Promise<void> | undefined;
    if (success) await env.pluginContainer.transform(red, palette);
    else if (scenario !== "no probe") {
      fail = true;
      rejected = expect(
        env.pluginContainer.transform(different ? blue : red, palette)
      ).rejects.toThrow("transient palette probe");
      await entered.promise;
      if (!concurrent) {
        release.resolve();
        await rejected;
      }
    }
    await unchanged();

    // Force a fresh observation down the owner -> sidecar -> stylesheet
    // chain without notifying, invalidating or reloading the palette.
    graph.invalidateModule(sheet());
    graph.invalidateModule(sidecar());
    graph.invalidateModule(graph.getModuleById(owner)!);
    sheets.clear();
    if (!concurrent) {
      if (scenario === "failed before direct sidecar") {
        await env.transformRequest("/entry.js");
        await env.transformRequest(sidecar().url);
        await env.transformRequest(sheet().url);
        assertCss(app.cls, "red");
      } else {
        runner = createServerModuleRunner(env, { hmr: false });
        const fresh = runner.import("/entry.js");
        if (different || success) {
          await expect(fresh).rejects.toThrow(
            "Cannot verify published CSS dependency " + palette
          );
          expect(sheets.size).toBe(0);
        } else {
          const next = await fresh;
          expect(next.host).toBe("red");
          expect(next.cls).toBe(app.cls);
          assertCss(next.cls, "red");
        }
      }
      await unchanged();
    }

    await writeFile(palette, blue);
    await notify(palette);
    await notify(owner);
    sheets.clear();
    const replacement = await env.transformRequest(node.url);
    expect(replacement).toBeTruthy();
    expect(replacement === published).toBe(false);
    expect(node.lastInvalidationTimestamp).toBeGreaterThan(
      lastInvalidationTimestamp
    );
    if (concurrent) {
      release.resolve();
      await rejected;
    }
    const updated = await server.ssrLoadModule("/entry.js");
    expect(updated.host).toBe("blue");
    assertCss(updated.cls, "blue");
    expect(graph.getModuleById(palette) === node).toBe(true);
    expect(node.transformResult === replacement).toBe(true);
    expect(loads).toBe(2);
  } finally {
    release.resolve();
    await runner?.close();
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
});
