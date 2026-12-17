import { tsxView } from "./test/tsxView.js";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import esbuild, { type Plugin } from "esbuild";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { relative, join } from "node:path";
import { expect, vi } from "vitest";
import { compile, InternalCompilationCache } from "./index.js";

const edited = fc.sample(fc.integer({ min: 10, max: 99 }), {
  seed: 478,
  numRuns: 1
})[0]!;
const steps = [
  "initial",
  "edit parent",
  "select second",
  "edit selected",
  "return to first"
] as const;
function exported(source: string, load: NodeJS.Require) {
  const mod = { exports: {} as { value: string } };
  new Function("module", "exports", "require", source)(mod, mod.exports, load);
  return mod.exports.value;
}

oracleProperty({
  id: "selected-child-watch",
  owns: ["src/compile.ts#compile", "src/compileCache.ts"],
  law: {
    statement:
      "A watch rebuild evaluates the same chosen module and JSX config as a clean build and publishes the inputs needed for the next edit.",
    authority:
      "Mincho compile watchFiles and esbuild onStart/onLoad and tsconfig contracts.",
    limits: "One watcher, two file modules and a local extended tsconfig."
  },
  histories: [steps],
  model: () =>
    ["h/1", "paint/1", "paint/2", "paint/" + edited, "paint/1"].map(
      (value, i) => ({
        warm: value,
        cold: value,
        files: [
          "base.json",
          i === 2 || i === 3 ? "second.js" : "first.js",
          "selected.json",
          "selection.txt"
        ]
      })
    ),
  driver: async (history, observe) => {
    const load = createRequire(join(process.cwd(), "package.json"));
    const root = await mkdtemp(join(tmpdir(), "mincho-selected-watch-"));
    const path = (file: string) => join(root, file);
    const config = (factory: string) =>
      writeFile(
        path("base.json"),
        JSON.stringify({ compilerOptions: { jsxFactory: factory } })
      );
    const entry = path("owner.ts"),
      source = 'export {value} from "./view.tsx";';
    const caller: Plugin = {
      name: "consumer-view",
      setup(b) {
        b.initialOptions.tsconfig = path("selected.json");
        let selected: string;
        b.onStart(async () => {
          selected = await readFile(path("selection.txt"), "utf8");
        });
        b.onLoad({ filter: /[/\\]view\.tsx$/ }, () => ({
          ...tsxView(
            'import {n} from "./' +
              selected +
              '.js"; function h(){return "h/"+n} function paint(){return "paint/"+n} export const value=<swatch/>;'
          ),
          resolveDir: root,
          watchFiles: [path("selection.txt")]
        }));
      }
    };
    const cache = new InternalCompilationCache();
    const resolverCache = new Map<string, string>();
    let ctx: esbuild.BuildContext | undefined;
    try {
      await Promise.all([
        config("h"),
        writeFile(path("selected.json"), '{"extends":"./base.json"}'),
        writeFile(path("package.json"), '{"name":"selected-child"}'),
        writeFile(path("first.js"), "export const n=1"),
        writeFile(path("second.js"), "export const n=2"),
        writeFile(path("selection.txt"), "first"),
        writeFile(entry, source),
        writeFile(path("view.tsx"), "export const value='unselected disk view'")
      ]);
      const builds: { warm: string; files: string[] }[] = [];
      const errors: string[] = [];
      ctx = await esbuild.context({
        absWorkingDir: root,
        entryPoints: ["watch:entry"],
        outfile: "out.cjs",
        format: "cjs",
        platform: "node",
        packages: "external",
        write: false,
        bundle: true,
        logLevel: "silent",
        plugins: [
          {
            name: "watch-compile",
            setup(b) {
              let files: string[] = [];
              b.onResolve({ filter: /^watch:entry$/ }, () => ({
                path: "entry",
                namespace: "watch"
              }));
              b.onLoad({ filter: /.*/, namespace: "watch" }, async () => {
                cache.begin();
                const result = await compile({
                  cwd: root,
                  filePath: entry,
                  originalPath: entry,
                  contents: source,
                  plugins: [caller],
                  cache,
                  resolverCache
                });
                await cache.end();
                files = result.watchFiles
                  .map((f) => relative(root, f))
                  .filter((f) =>
                    [
                      "selected.json",
                      "base.json",
                      "first.js",
                      "second.js",
                      "selection.txt"
                    ].includes(f)
                  )
                  .sort();
                return {
                  contents: result.source,
                  resolveDir: root,
                  watchFiles: result.watchFiles,
                  watchDirs: result.watchDirs
                };
              });
              b.onEnd((r) => {
                errors.push(...r.errors.map((e) => e.text));
                if (!r.errors.length)
                  builds.push({
                    warm: exported(r.outputFiles![0].text, load),
                    files
                  });
              });
            }
          }
        ]
      });
      for (const step of history) {
        const previous = builds.length;
        if (step === "initial") await ctx.watch();
        if (step === "edit parent") await config("paint");
        if (step === "select second" || step === "return to first")
          await writeFile(
            path("selection.txt"),
            step === "select second" ? "second" : "first"
          );
        if (step === "edit selected")
          await writeFile(path("second.js"), "export const n=" + edited);
        await vi.waitFor(
          () =>
            expect(
              builds.length + errors.length,
              step + ": " + JSON.stringify(builds)
            ).toBeGreaterThan(previous),
          { timeout: 8000 }
        );
        if (errors.length) throw new Error(errors.join("\n"));
        const cold = await esbuild.build({
          absWorkingDir: root,
          entryPoints: [entry],
          platform: "node",
          format: "cjs",
          bundle: true,
          write: false,
          plugins: [caller]
        });
        observe(step, {
          ...builds.at(-1),
          cold: exported(cold.outputFiles[0].text, load)
        });
      }
    } finally {
      try {
        await ctx?.dispose();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
  check: (_h, t, expected) =>
    differs(
      "watch build",
      "selected inputs and output",
      t.map((e) => e.value),
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "previous selection reused after onStart",
      history: { enumerated: 0 },
      law: "selected inputs and output",
      corrupt: (t) =>
        t.map((e, i) => (i === 2 ? { ...e, value: t[1]!.value } : e))
    }
  ]
});
