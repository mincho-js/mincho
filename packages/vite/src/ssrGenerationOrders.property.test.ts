import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createServer,
  createServerModuleRunner,
  normalizePath,
  type ViteDevServer
} from "vite";
import { expect, vi } from "vitest";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { minchoVitePlugin } from "./index.js";

const orders = [
  "prewarm",
  "forward prewarm",
  "fetch",
  "runner first",
  "runner last",
  "unpublished",
  "unverified after sidecar"
] as const;

const unverified = (order: (typeof orders)[number]) =>
  order === "unpublished" || order === "unverified after sidecar";

oracleProperty({
  id: "ssr-sidecar-reader-order",
  owns: ["src/ssrRuntimeSource.ts", "src/index.ts"],
  law: {
    statement:
      "After one watched edit, each runner sees the value used by the first linked stylesheet. Unpublished source cannot supply CSS.",
    authority:
      "Vite SSR module evaluation and Mincho sidecar source verification.",
    limits:
      "A shared literal palette, one application runner and at most one additional Vite runner."
  },
  histories: orders,
  label: (order) => order,
  model: (order) => [
    { host: "red", linked: "red" },
    unverified(order) ? "unverified" : { host: "blue", linked: "blue" }
  ],
  driver: async (order, observe) => {
    const cache = join(process.cwd(), ".cache");
    await mkdir(cache, { recursive: true });
    const root = normalizePath(await mkdtemp(join(cache, "ssr-orders-")));
    const palette = join(root, "palette.js");
    const nextPalette = root + ".next";
    const forwarded = order === "forward prewarm";
    const source = (tone: string) => 'export const tone="' + tone + '";';
    const sheets = new Map<string, string>();
    const events: string[] = [];
    let loads = 0,
      transforms = 0,
      unchanged = 0;
    let server: ViteDevServer | undefined;
    let runner: ReturnType<typeof createServerModuleRunner> | undefined;
    let ready = false,
      updated = false,
      intervene = false;
    try {
      await Promise.all([
        writeFile(
          join(root, "package.json"),
          '{"name":"ssr-app","type":"module"}'
        ),
        writeFile(
          join(root, "entry.js"),
          `import {css} from "@mincho-js/css";
import {tone} from "./${forwarded ? "barrel" : "palette"}.js";
export {tone as host};
export const cls=css({color:tone});`
        ),
        writeFile(palette, source("red")),
        writeFile(
          join(root, "barrel.js"),
          'export {tone} from "./palette.js";'
        ),
        writeFile(join(root, "other.js"), "export const identity={};")
      ]);
      server = await createServer({
        root,
        configFile: false,
        logLevel: "silent",
        server: {
          middlewareMode: true,
          ws: false,
          preTransformRequests: false,
          watch: { usePolling: true, interval: 20, atomic: false },
          async hotUpdateEnvironments(host, hmr) {
            for (const env of Object.values(host.environments)) await hmr(env);
            if (events.length) updated = true;
          }
        },
        optimizeDeps: { noDiscovery: true },
        plugins: [
          minchoVitePlugin({ execution: { workers: 0 } }),
          {
            name: "observe-ssr-order",
            enforce: "pre",
            perEnvironmentWatchChangeDuringDev: true,
            configureServer(host) {
              host.watcher.once("ready", () => {
                ready = true;
              });
            },
            watchChange(id, change) {
              if (id === palette && this.environment.name === "ssr")
                events.push(change.event);
            },
            load(id) {
              if (id === palette) loads++;
              if (id === join(root, "other.js")) unchanged++;
            },
            transform(code, id) {
              if (id === palette) transforms++;
              if (id.endsWith(".vanilla.css")) sheets.set(id, code);
            }
          },
          {
            name: "read-after-sidecar",
            enforce: "post",
            async transform(_, id) {
              if (!intervene || !id.startsWith("\0mincho-extracted-css:"))
                return;
              intervene = false;
              const env = server!.environments.ssr!;
              expect(
                env.moduleGraph.getModuleById(palette)?.transformResult?.code
              ).toContain('"blue"');
              if (order === "fetch") await env.fetchModule("/palette.js");
              else if (order === "unverified after sidecar")
                await env.pluginContainer.transform(source("blue"), palette);
              else
                expect((await runner!.import("/palette.js")).tone).toBe("blue");
            }
          }
        ]
      });
      await vi.waitFor(() => expect(ready).toBe(true), { timeout: 5000 });
      const env = server.environments.ssr!;
      const graph = env.moduleGraph;
      const app = async () => {
        const { host, cls } = await server!.ssrLoadModule("/entry.js");
        const entry = await graph.getModuleByUrl("/entry.js");
        const sidecar = [...entry!.importedModules].find((m) =>
          m.id?.startsWith("\0mincho-extracted-css:")
        )!;
        const linked = [...sidecar.importedModules].filter(
          (m) => m.id && sheets.has(m.id)
        );
        expect(linked).toHaveLength(1);
        // Inspect the sheet loaded by this request. Re-requesting the owner
        // or sidecar could replace it. This fixture emits exactly one rule.
        const css = sheets.get(linked[0]!.id!)!.replace(/\s/g, "");
        const rule = /^\.([\w-]+)\{color:(red|blue);\}$/.exec(css);
        observe("application", {
          host,
          linked: rule && rule[1] === cls ? rule[2] : undefined
        });
      };
      const other = await server.ssrLoadModule("/other.js");
      await app();
      if (order === "runner first" || order === "runner last") {
        runner = createServerModuleRunner(env, { hmr: false });
        expect((await runner.import("/palette.js")).tone).toBe("red");
      }
      const node = graph.getModuleById(palette)!;
      // Polling can observe truncation and the subsequent write as separate
      // edits. Publish one complete edit from outside the watched root.
      await writeFile(nextPalette, source("blue"));
      await rename(nextPalette, palette);
      await vi.waitFor(() => expect(updated).toBe(true), { timeout: 5000 });
      expect(node.transformResult).toBeNull();
      if (order === "prewarm" || order === "unpublished")
        await env.transformRequest(node.url);
      if (forwarded) await env.transformRequest("/barrel.js");
      intervene =
        order === "fetch" ||
        order === "runner first" ||
        order === "unverified after sidecar";
      if (unverified(order)) {
        if (order === "unpublished")
          await env.pluginContainer.transform(source("blue"), palette);
        await expect(app()).rejects.toThrow(
          "Cannot verify published CSS dependency"
        );
        observe("application", "unverified");
      } else {
        await app();
        const result = node.transformResult;
        const evaluated = node.ssrModule;
        expect(evaluated?.tone).toBe("blue");
        if (runner) {
          const second = await runner.import(node.url);
          expect(second.tone).toBe("blue");
          expect(await runner.import(node.url)).toBe(second);
        }
        expect(await server.ssrLoadModule(node.url)).toBe(evaluated);
        expect(node.transformResult).toBe(result);
      }
      expect(await server.ssrLoadModule("/other.js")).toBe(other);
      expect(intervene).toBe(false);
      expect(events).toEqual(["update"]);
      expect({ loads, transforms, unchanged }).toEqual({
        loads: 2,
        transforms: unverified(order) ? 3 : 2,
        unchanged: 1
      });
    } finally {
      try {
        await runner?.close();
        await server?.close();
      } finally {
        await rm(nextPalette, { force: true });
        await rm(root, { recursive: true, force: true });
      }
    }
  },
  check: (_order, trace, expected) =>
    differs(
      "application",
      "linked SSR generation",
      trace.map((e) => e.value),
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "stale evaluation after prewarm",
      history: { enumerated: "prewarm" },
      law: "linked SSR generation",
      corrupt: (trace) =>
        trace.map((e, i) =>
          i === 1 ? { ...e, value: { host: "red", linked: "blue" } } : e
        )
    },
    {
      name: "wrong effective class after another reader",
      history: { enumerated: "fetch" },
      law: "linked SSR generation",
      corrupt: (trace) =>
        trace.map((e, i) =>
          i === 1 ? { ...e, value: { host: "blue", linked: "red" } } : e
        )
    }
  ]
});
