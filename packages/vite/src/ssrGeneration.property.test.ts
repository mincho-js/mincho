import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer, type Plugin, type ViteDevServer } from "vite";
import { expect, vi } from "vitest";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { minchoVitePlugin } from "./index.js";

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

const modes = ["stock", "clean", "effect", "one-use"] as const;
const sizes = [
  4,
  ...fc.sample(fc.integer({ min: 5, max: 10 }), { seed: 478, numRuns: 1 })
];

oracleProperty({
  id: "published-ssr-generation",
  owns: ["src/ssrRuntimeSource.ts", "src/index.ts"],
  law: {
    statement:
      "Each owner uses the published SSR dependency generation, including after the owner is edited. A rendered class selects the declaration for the runtime size.",
    authority:
      "Vite SSR transformRequest and Mincho static JSX evaluation contract.",
    limits:
      "One runtime dependency and one owner on one dev server. The one-use host changes output if replayed."
  },
  histories: modes,
  label: (mode) => mode,
  model: (mode) => {
    const safe = mode === "clean" || mode === "stock";
    return (safe ? sizes : [12]).map((size) => ({
      runtimeSize: size,
      publication: safe
        ? { data: size, padding: size + "px" }
        : "dynamic fallback rejected",
      transforms: mode === "stock" ? 0 : 1,
      sameGeneration: true
    }));
  },
  driver: async (mode, observe) => {
    const cleanHost = mode === "stock" || mode === "clean";
    const cache = join(process.cwd(), ".cache");
    await mkdir(cache, { recursive: true });
    const root = await mkdtemp(join(cache, "ssr-generation-"));
    const nextOwner = root + ".next";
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
        server: {
          middlewareMode: true,
          watch: cleanHost ? { usePolling: true, interval: 20 } : null,
          hmr: false
        },
        optimizeDeps: { noDiscovery: true },
        esbuild: { jsxFactory: "h" },
        plugins: [
          minchoVitePlugin({ jsxCssProp: true }),
          mode !== "stock" && plugin
        ]
      });

      const env = server.environments.ssr!;
      const actual = await server.ssrLoadModule("/runtime.js");
      const published = await env.transformRequest("/runtime.js");
      const node = env.moduleGraph.getModuleById(runtime)!;
      for (const size of cleanHost ? sizes : [4]) {
        if (size !== 4) {
          const ownerNode = await env.moduleGraph.getModuleByUrl("/entry.tsx");
          const before = ownerNode!.lastInvalidationTimestamp;
          // Publish one complete edit so polling cannot invalidate the owner
          // for truncation and again while SSR transforms the new source.
          await writeFile(
            nextOwner,
            owner.replace("= [4]", "= [" + size + "]")
          );
          await rename(nextOwner, join(root, "entry.tsx"));
          await vi.waitFor(
            () =>
              expect(ownerNode!.lastInvalidationTimestamp).toBeGreaterThan(
                before
              ),
            { timeout: 5000 }
          );
        }
        const runtimeSize = actual.inspect(() => {
          const [value = actual.readSize()] = [size];
          return value;
        });
        let publication;
        try {
          const app = await server.ssrLoadModule("/entry.tsx");
          const props = actual.inspect(app.Box);
          expect(props.className).toMatch(/^[\w-]+$/);
          const css = await linkedCss(server);
          const padding = new RegExp(
            "\\." + props.className + "\\s*\\{[^}]*?\\bpadding:\\s*([^;}\\s]+)"
          ).exec(css)?.[1];
          publication = { data: props["data-size"], padding };
        } catch (error) {
          if (
            cleanHost ||
            !(error instanceof Error) ||
            !error.message.includes("Cannot statically evaluate css prop value")
          )
            throw error;
          publication = "dynamic fallback rejected";
        }
        // Determinism compares two traces without checking the model.
        if (cleanHost)
          expect(publication).toEqual({ data: size, padding: size + "px" });
        observe("SSR owner", {
          runtimeSize,
          publication,
          transforms: generations.length,
          sameGeneration:
            node.transformResult === published &&
            actual === (await server.ssrLoadModule("/runtime.js"))
        });
      }
      if (mode !== "stock")
        expect([...node.importedModules].map((m) => m.file)).toEqual(
          expect.arrayContaining([loadWatch, transformWatch])
        );
    } finally {
      try {
        await server?.close();
      } finally {
        await rm(nextOwner, { force: true });
        await rm(root, { recursive: true, force: true });
      }
    }
  },
  check: (_mode, trace, expected) =>
    differs(
      "SSR owner",
      "published generation",
      trace.map((e) => e.value),
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "one-use transform replayed",
      history: { enumerated: "one-use" },
      law: "published generation",
      corrupt: (trace) =>
        trace.map((e) => ({
          ...e,
          value: { ...(e.value as object), transforms: 2 }
        }))
    }
  ]
});
