import { tsxView } from "./test/tsxView.js";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import esbuild, { type Plugin } from "esbuild";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, relative, join } from "node:path";
import { expect, it, vi } from "vitest";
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
const implicitSteps = [
  "initial",
  "create nearer config",
  "remove nearer config"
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
    limits:
      "One watcher with either an explicit inherited config or competing implicit projects."
  },
  histories: [
    steps,
    implicitSteps,
    ["sibling", ...implicitSteps.slice(1)],
    ["ancestor", ...implicitSteps.slice(1)],
    ["uncached ancestor", ...implicitSteps.slice(1)]
  ],
  model: (history) =>
    history[1] === "create nearer config"
      ? ["red", "blue", "red"].map((value, i) => ({
          warm: value,
          cold: value,
          files: [i === 1 ? join("views", "jsconfig.json") : "tsconfig.json"]
        }))
      : ["h/1", "paint/1", "paint/2", "paint/" + edited, "paint/1"].map(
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
    const implicit = history[1] === "create nearer config";
    const config = (factory: string, file = "base.json") =>
      writeFile(
        path(file),
        JSON.stringify({ compilerOptions: { jsxFactory: factory } })
      );
    const sibling = history[0] === "sibling";
    const ancestor = history[0].endsWith("ancestor");
    const cwd = ancestor ? path("views/app") : sibling ? path("app") : root;
    const entry = join(cwd, "owner.ts"),
      source = ancestor
        ? 'export {value} from "./view.tsx";'
        : implicit
          ? sibling
            ? 'export {value} from "../views/inner/view.tsx";'
            : 'export {value} from "./views/inner/view.tsx";'
          : 'export {value} from "./view.tsx";';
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
    const plugins = implicit ? [] : [caller];
    const cache = new InternalCompilationCache();
    const resolverCache = new Map<string, string>();
    let ctx: esbuild.BuildContext | undefined;
    try {
      await writeFile(path("package.json"), '{"name":"selected-child"}');
      if (sibling || ancestor) await mkdir(cwd, { recursive: true });
      await writeFile(entry, source);
      if (implicit) {
        await mkdir(path("views/inner"), { recursive: true });
        await config("h", "tsconfig.json");
        await writeFile(
          ancestor ? join(cwd, "view.tsx") : path("views/inner/view.tsx"),
          'function h(){return "red"} function paint(){return "blue"} export const value=<swatch/>;'
        );
      } else
        await Promise.all([
          config("h"),
          writeFile(path("selected.json"), '{"extends":"./base.json"}'),
          writeFile(path("first.js"), "export const n=1"),
          writeFile(path("second.js"), "export const n=2"),
          writeFile(path("selection.txt"), "first"),
          writeFile(
            path("view.tsx"),
            "export const value='unselected disk view'"
          )
        ]);
      const builds: { warm: string; files: string[] }[] = [];
      const errors: string[] = [];
      ctx = await esbuild.context({
        absWorkingDir: root,
        entryPoints: ["watch:entry"],
        tsconfigRaw: {},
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
                  cwd,
                  filePath: entry,
                  originalPath: entry,
                  contents: source,
                  plugins,
                  cache: history[0] === "uncached ancestor" ? undefined : cache,
                  resolverCache
                });
                await cache.end();
                files = result.watchFiles
                  .map((f) => relative(root, f))
                  .filter((f) =>
                    [
                      "tsconfig.json",
                      join("views", "jsconfig.json"),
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
        if (step === history[0]) await ctx.watch();
        if (step === "create nearer config")
          await config("paint", "views/jsconfig.json");
        if (step === "remove nearer config")
          await rm(path("views/jsconfig.json"));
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
          plugins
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

it(
  "watches creation and removal of a higher priority native winner",
  () => watchNativeWinner(false),
  30000
);
it(
  "watches a higher priority index selected only by the compiled child",
  () => watchNativeWinner(true),
  30000
);

async function watchNativeWinner(directory: boolean) {
  const root = await mkdtemp(join(tmpdir(), "child-winner-"));
  const entry = join(root, "owner.js");
  const base = directory
    ? join(root, "palette", "index")
    : join(root, "palette");
  const winner = base + ".ts";
  const contents = 'export { value } from "./palette";';
  const load = createRequire(join(process.cwd(), "package.json"));
  const values: string[] = [];
  const errors: string[] = [];
  const options: esbuild.BuildOptions = {
    absWorkingDir: root,
    entryPoints: [entry],
    outfile: "out.cjs",
    platform: "node",
    format: "cjs",
    bundle: true,
    write: false,
    logLevel: "silent",
    external: ["@vanilla-extract/css/fileScope"]
  };
  let ctx: esbuild.BuildContext | undefined;
  try {
    await writeFile(join(root, "package.json"), '{"name":"native-selection"}');
    await writeFile(join(root, "tsconfig.json"), "{}");
    if (directory) {
      await mkdir(dirname(base));
      // An existing config avoids incidental watches for missing configs.
      await writeFile(join(dirname(base), "tsconfig.json"), "{}");
    }
    await writeFile(base + ".js", 'export const value="red";');
    await writeFile(entry, contents);
    ctx = await esbuild.context({
      ...options,
      plugins: [
        {
          name: "watch-child-selection",
          setup(b) {
            b.onLoad({ filter: /owner[.]js$/ }, async () => {
              const result = await compile({
                cwd: root,
                filePath: entry,
                originalPath: entry,
                contents,
                resolverCache: new Map()
              });
              return {
                contents: result.source,
                resolveDir: root,
                watchFiles: result.watchFiles,
                watchDirs: result.watchDirs
              };
            });
            b.onEnd((r) => {
              errors.push(...r.errors.map((e) => e.text));
              if (r.outputFiles)
                values.push(exported(r.outputFiles[0]!.text, load));
            });
          }
        }
      ]
    });
    await ctx.watch();
    const check = async (expected: string) => {
      const stock = await esbuild.build(options);
      expect(exported(stock.outputFiles![0]!.text, load)).toBe(expected);
      await vi.waitFor(
        () =>
          expect({ last: values.at(-1), errors }).toEqual({
            last: expected,
            errors: []
          }),
        { timeout: 5000 }
      );
    };
    await check("red");
    await writeFile(winner, 'export const value="blue";');
    await check("blue");
    await rm(winner);
    await check("red");
  } finally {
    await ctx?.dispose();
    await rm(root, { recursive: true, force: true });
  }
}

it.each(["file", "directory", "declined"])(
  "publishes internal resolver watches for an automatic %s edit",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "internal-redirect-"));
    const entry = join(root, "owner.js");
    const selector = join(root, "selection.txt");
    const directory = join(root, "choices");
    const unused = join(root, "unused");
    const specifier = mode === "declined" ? "./red.js" : "theme-source";
    const source = `export {value} from ${JSON.stringify(specifier)};`;
    const load = createRequire(join(process.cwd(), "package.json"));
    const caller: Plugin = {
      name: "select-theme",
      setup(b) {
        b.onResolve(
          { filter: /^(?:theme-source|[.]\/red[.]js)$/ },
          async (args) => {
            const selected = (await readdir(directory)).includes("blue")
              ? "blue"
              : await readFile(selector, "utf8");
            if (!args.pluginData) {
              await b.resolve(args.path, {
                kind: args.kind,
                importer: args.importer,
                resolveDir: args.resolveDir,
                namespace: args.namespace,
                with: args.with,
                pluginData: "probe"
              });
            }
            return {
              ...(mode === "declined" && selected === "red"
                ? {}
                : { path: join(root, selected + ".js") }),
              watchFiles: [
                args.pluginData ? join(unused, "probe.txt") : selector
              ],
              watchDirs: [args.pluginData ? unused : directory]
            };
          }
        );
      }
    };
    let ctx: esbuild.BuildContext | undefined;
    try {
      await Promise.all([
        mkdir(directory),
        mkdir(unused),
        writeFile(selector, "red"),
        writeFile(entry, source),
        writeFile(join(root, "package.json"), '{"name":"theme-watch"}'),
        ...["red", "blue"].map((color) =>
          writeFile(
            join(root, color + ".js"),
            "export const value=" + JSON.stringify(color)
          )
        )
      ]);
      const values: string[] = [];
      let watches: { files: string[]; dirs: string[] } = {
        files: [],
        dirs: []
      };
      const errors: string[] = [];
      const options: esbuild.BuildOptions = {
        absWorkingDir: root,
        entryPoints: [entry],
        outfile: "out.cjs",
        platform: "node",
        format: "cjs",
        external: ["@vanilla-extract/css/fileScope"],
        bundle: true,
        write: false,
        logLevel: "silent"
      };
      const native = async () =>
        exported(
          (await esbuild.build({ ...options, plugins: [caller] }))
            .outputFiles![0].text,
          load
        );
      expect(await native()).toBe("red");
      ctx = await esbuild.context({
        ...options,
        plugins: [
          {
            name: "watch-compiled-theme",
            setup(b) {
              b.onLoad({ filter: /owner\.js$/ }, async () => {
                const result = await compile({
                  cwd: root,
                  filePath: entry,
                  originalPath: entry,
                  contents: source,
                  plugins: [caller],
                  resolverCache: new Map()
                });
                watches = {
                  files: result.watchFiles
                    .filter((f) =>
                      [
                        selector,
                        join(root, "red.js"),
                        join(root, "blue.js"),
                        join(unused, "probe.txt")
                      ].includes(f)
                    )
                    .sort(),
                  dirs: (result.watchDirs ?? []).filter((d) =>
                    [unused, directory].includes(d)
                  )
                };
                return {
                  contents: result.source,
                  resolveDir: root,
                  watchFiles: result.watchFiles,
                  watchDirs: result.watchDirs
                };
              });
              b.onEnd((r) => {
                errors.push(...r.errors.map((e) => e.text));
                if (r.outputFiles)
                  values.push(exported(r.outputFiles[0].text, load));
              });
            }
          }
        ]
      });
      await ctx.watch();
      await vi.waitFor(
        () => expect(values, errors.join("\n")).toEqual(["red"]),
        { timeout: 5000 }
      );
      expect(watches.files).toContain(selector);
      expect(watches.dirs).toEqual([directory]);
      if (mode === "file") await writeFile(selector, "blue");
      else await writeFile(join(directory, "blue"), "");
      expect(await native()).toBe("blue");
      await vi.waitFor(
        () =>
          expect({ last: values.at(-1), watches, errors }).toEqual({
            last: "blue",
            watches: {
              files: [selector, join(root, "blue.js")].sort(),
              dirs: [directory]
            },
            errors: []
          }),
        { timeout: 5000 }
      );
      if (mode === "declined") {
        await rm(join(directory, "blue"));
        expect(await native()).toBe("red");
        await vi.waitFor(() => expect(values.at(-1)).toBe("red"), {
          timeout: 5000
        });
      }
    } finally {
      await ctx?.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }
);

it("keeps standalone import and require package instances distinct", async () => {
  const root = await mkdtemp(join(tmpdir(), "mincho-package-roles-"));
  try {
    const pkg = join(root, "node_modules", "lexer");
    await mkdir(pkg, { recursive: true });
    const owner = join(root, "palette.cjs");
    const imported = join(pkg, "lexer.mjs");
    const required = join(pkg, "lexer.cjs");
    const manifest = join(pkg, "package.json");
    await Promise.all([
      writeFile(join(root, "package.json"), '{"name":"palette"}'),
      // es-module-lexer orders its package conditions this way.
      writeFile(
        manifest,
        JSON.stringify({
          name: "lexer",
          exports: {
            module: "./lexer.mjs",
            import: "./lexer.mjs",
            require: "./lexer.cjs"
          }
        })
      ),
      writeFile(imported, "export function parse() {}"),
      writeFile(required, "exports.parse = function parse() {}")
    ]);
    const compiled = await compile({
      cwd: root,
      filePath: owner,
      originalPath: owner,
      resolverCache: new Map(),
      contents:
        'import {parse} from "lexer"; const legacy=require("lexer"); export const value=parse===legacy.parse?"blue":"red"'
    });
    expect(
      exported(
        compiled.source,
        createRequire(join(process.cwd(), "package.json"))
      )
    ).toBe("red");
    expect(compiled.watchFiles).toEqual(
      expect.arrayContaining([manifest, imported, required])
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("resolves package descendants with the host and loads their selected source", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "mincho-package-source-"));
  try {
    const owner = join(cwd, "owner.js");
    const pkg = join(cwd, "node_modules", "palette");
    await mkdir(pkg, { recursive: true });
    const manifest = join(pkg, "package.json");
    const mapped = join(pkg, "browser.js");
    const override = join(pkg, "selected.txt");
    const contents = 'export {value} from "palette"';
    await Promise.all([
      writeFile(join(cwd, "package.json"), '{"name":"palette-app"}'),
      writeFile(owner, contents),
      writeFile(
        manifest,
        JSON.stringify({
          name: "palette",
          exports: "./index.js",
          imports: { "#tone": "./tone.js" },
          browser: { "./base.js": "./browser.js" }
        })
      ),
      writeFile(join(pkg, "index.js"), 'export {value} from "#tone"'),
      writeFile(join(pkg, "tone.js"), 'export {value} from "./base.js"'),
      writeFile(join(pkg, "base.js"), 'export const value="red"'),
      writeFile(mapped, 'export const value="unselected disk source"'),
      writeFile(override, 'export {value} from "app-tone"'),
      writeFile(join(cwd, "returned.js"), 'export {value} from "./local.js"'),
      writeFile(join(cwd, "local.js"), 'export const value="green"')
    ]);
    const loader: Plugin = {
      name: "palette-loader",
      setup(b) {
        b.onLoad({ filter: /browser\.js$/ }, async () => ({
          contents: await readFile(override, "utf8"),
          resolveDir: pkg,
          watchFiles: [override]
        }));
      }
    };
    const calls: string[] = [];
    let child: Awaited<ReturnType<typeof compile>> | undefined;
    const native = await esbuild.build({
      absWorkingDir: cwd,
      entryPoints: [owner],
      alias: { "app-tone": join(cwd, "returned.js") },
      platform: "browser",
      format: "cjs",
      bundle: true,
      write: false,
      plugins: [
        loader,
        {
          name: "compile-palette",
          setup(b) {
            b.onStart(async () => {
              child = await compile({
                cwd,
                filePath: owner,
                originalPath: owner,
                contents,
                plugins: [loader],
                resolverCache: new Map(),
                resolveHostPackage: async ({ path, ...request }) => {
                  calls.push(path);
                  const selected = await b.resolve(path, request);
                  expect(selected.errors).toEqual([]);
                  return { path: selected.path, suffix: selected.suffix };
                }
              });
            });
          }
        }
      ]
    });
    const load = createRequire(join(process.cwd(), "package.json"));
    expect(exported(native.outputFiles[0]!.text, load)).toBe("green");
    expect(exported(child!.source, load)).toBe("green");
    expect(calls).toEqual(["palette", "#tone", "./base.js", "app-tone"]);
    expect(child!.watchFiles).toEqual(
      expect.arrayContaining([manifest, mapped, override])
    );
    expect(child!.watchFiles).not.toContain(join(pkg, "base.js"));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "preserves application ownership across two host suffixes (reverse %s)",
  async (reverse) => {
    const root = await mkdtemp(join(tmpdir(), "suffix-app-"));
    try {
      const owner = join(root, "owner.mjs");
      const view = join(root, "view.mjs");
      const leaf = "./node_modules/palette/base.mjs";
      const pkg = dirname(join(root, leaf));
      await mkdir(pkg, { recursive: true });
      await Promise.all([
        writeFile(join(root, "package.json"), '{"name":"app"}'),
        writeFile(join(pkg, "package.json"), '{"name":"palette"}'),
        writeFile(join(root, leaf), 'export const color="red";'),
        writeFile(join(pkg, "other.mjs"), 'export const color="blue";'),
        writeFile(view, 'export const tag="disk";')
      ]);
      const outer = reverse ? "second" : "first";
      const inner = reverse ? "first" : "second";
      const calls: string[] = [];
      const contents = `export * from "alias-${outer}"`;
      const loadView: Plugin = {
        name: "selected-views",
        setup(b) {
          b.onLoad({ filter: /view[.]mjs$/ }, (args) => {
            calls.push("load " + args.suffix);
            return {
              resolveDir: root,
              loader: "js",
              contents:
                args.suffix === "?" + outer
                  ? `export {tag} from "alias-${inner}";export {color} from "${leaf}";export const self="${outer}";`
                  : `export const tag="${inner}";`
            };
          });
        }
      };
      const alias = (specifier: string) => {
        calls.push("resolve " + specifier);
        return { path: view, suffix: "?" + specifier.slice(6) };
      };
      const evaluate = (source: string) => {
        const mod = { exports: {} };
        new Function("module", "exports", "require", source)(
          mod,
          mod.exports,
          createRequire(join(process.cwd(), "package.json"))
        );
        return mod.exports;
      };
      const native = await esbuild.build({
        absWorkingDir: root,
        stdin: { contents, sourcefile: "owner.mjs", resolveDir: root },
        bundle: true,
        write: false,
        format: "cjs",
        plugins: [
          loadView,
          {
            name: "host-aliases",
            setup(b) {
              b.onResolve({ filter: /^alias-/ }, (args) => alias(args.path));
            }
          }
        ]
      });
      const nativeValue = evaluate(native.outputFiles[0].text);
      const nativeOrder = calls.splice(0);
      expect(nativeValue).toEqual({ tag: inner, self: outer, color: "red" });
      expect(nativeOrder).toEqual([
        "resolve alias-" + outer,
        "load ?" + outer,
        "resolve alias-" + inner,
        "load ?" + inner
      ]);
      const compiled = await compile({
        cwd: root,
        filePath: owner,
        originalPath: owner,
        contents,
        resolverCache: new Map(),
        plugins: [loadView],
        resolveHostPackage: async ({ path }) => {
          if (path.startsWith("alias-")) return alias(path);
          calls.push("resolve " + path);
          if (path === leaf) return { path: join(pkg, "other.mjs") };
        }
      });
      expect(evaluate(compiled.source)).toEqual(nativeValue);
      expect(calls).toEqual(nativeOrder);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
