import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { classDeclarationValues } from "./fixtureCss.testUtils.js";
import { buildWithMincho } from "./build.js";
import { minchoEsbuildPlugins } from "./plugin.js";
import {
  BuildInputSnapshot,
  getBuildTransaction
} from "./buildInputSnapshot.js";
import { collectDefineRulesPackageGraph } from "@mincho-js/integration";
import { defineRules } from "@mincho-js/css";
import {
  beginDefineRulesRegistrySession,
  endDefineRulesRegistrySession
} from "@mincho-js/css/defineRules/registry";
import { setFileScope, endFileScope } from "@vanilla-extract/css/fileScope";
import {
  setAdapter,
  removeAdapter,
  mockAdapter
} from "@vanilla-extract/css/adapter";
import { runInNewContext } from "node:vm";
import { TraceMap, originalPositionFor } from "@jridgewell/trace-mapping";
import {
  build as nativeBuild,
  context,
  transform,
  type BuildOptions,
  type BuildResult,
  type OnLoadResult,
  type Plugin
} from "esbuild";
import MagicString from "magic-string";

async function replaceFixtureFile(path: string, value: string | Uint8Array) {
  const next = path + ".next";
  try {
    await fs.writeFile(next, value);
    await fs.rename(next, path);
  } finally {
    await fs.rm(next, { force: true });
  }
}

it("checks exact class declarations and values outside conditions", () => {
  expect(
    classDeclarationValues("chip", ".chip { color: blue; }", "color")
  ).toEqual(["blue"]);
  expect(
    classDeclarationValues(
      "chip",
      "@layer base { .peer,.chip { color: blue; } }",
      "color"
    )
  ).toEqual(["blue"]);
  for (const css of [
    ".scope .chip { color: blue; }",
    "@media print { .chip { color: blue; } }",
    ".chip { background-color: blue; }"
  ]) {
    expect(classDeclarationValues("chip", css, "color")).toEqual([]);
  }
  expect(
    classDeclarationValues("chip", ".chip { color: blue red; }", "color")
  ).toEqual(["blue red"]);
  expect(
    classDeclarationValues(
      "chip",
      ".chip { color: blue; color: red; }",
      "color"
    )
  ).toEqual(["blue", "red"]);
  expect(
    classDeclarationValues(
      "chip",
      ".chip { --background-color: teal; }",
      "background-color"
    )
  ).toEqual([]);
});

function actualPackageGraph() {
  beginDefineRulesRegistrySession();
  setAdapter(mockAdapter);

  try {
    setFileScope("a.css.ts", "@proof/a");

    const a = defineRules({ properties: { color: true } });
    a.css({ color: "red" });

    const aPreset = a.preset;
    endFileScope();
    setFileScope("b.css.ts", "@proof/b");

    const b = defineRules({ properties: { color: true }, presets: aPreset });
    b.css({ color: "blue" });

    const bPreset = b.preset;
    endFileScope();
    setFileScope("app.css.ts", "@proof/app");

    const app = defineRules({ properties: { color: true }, presets: bPreset });

    return collectDefineRulesPackageGraph([app.preset]);
  } finally {
    endFileScope();
    removeAdapter();
    endDefineRulesRegistrySession();
  }
}

const roots: string[] = [];

it("reuses native analysis when no CSS ordering or phase hooks require emission", async () => {
  const root = await fixture({ "entry.ts": "export const answer = 42;" });
  const calls = vi.spyOn(BuildInputSnapshot.prototype, "observe");
  try {
    const result = await buildWithMincho({
      absWorkingDir: root,
      entryPoints: ["entry.ts"],
      outdir: "out",
      write: false,
      mincho: { cache: false }
    });
    expect(result.outputFiles![0]!.text).toContain("42");
    expect(calls).toHaveBeenCalled();
    expect(calls.mock.calls.every(([phase]) => phase === "analyze")).toBe(true);
  } finally {
    calls.mockRestore();
  }
});

async function fixture(files: Record<string, string | Uint8Array>) {
  const parent = resolve(process.cwd(), ".test-build-api");
  await fs.mkdir(parent, { recursive: true });

  const root = await fs.mkdtemp(join(parent, "case-"));
  roots.push(root);
  await Promise.all(
    Object.entries(files).map(async ([name, contents]) => {
      await fs.mkdir(join(root, name, ".."), { recursive: true });
      await fs.writeFile(join(root, name), contents);
    })
  );

  return root;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))
  );
});

function fixturePackage(packageName: string) {
  return join("node_modules", packageName);
}

function loadedModule(
  contents: string,
  loader: OnLoadResult["loader"]
): OnLoadResult {
  return { contents, loader };
}

function typescriptModule(contents: string | Uint8Array): OnLoadResult {
  return { contents, loader: "ts" };
}

function javascriptModule(contents: string): OnLoadResult {
  return { contents, loader: "js" };
}

function expectLinkedColor(js: string, css: string, color: string) {
  const module = { exports: {} as { color: string; className: string } };
  runInNewContext(js, { module, exports: module.exports });
  expect(module.exports.color).toBe(color);
  expect(module.exports.className).toMatch(/^[\w-]+$/);
  expect(
    [...css.matchAll(/\.([^\s{]+)\s*\{[^}]*?\bcolor:\s*([^;]+);/g)]
      .filter(([, name]) => name === module.exports.className)
      .map(([, , value]) => value)
  ).toEqual([color]);
  expect(
    classDeclarationValues(module.exports.className, css, "color")
  ).toEqual([color]);
}

describe("buildWithMincho transaction", () => {
  it.each(["bare", "relative"] as const)(
    "tracks a winning physical %s loader without pluginData",
    async (mode) => {
      const spec = mode === "bare" ? "named-palette-proof" : "./palette.js";
      const root = await fixture({
        "palette.js": 'export const color="red";',
        "native.js": `export {color} from "${spec}";`,
        "app.ts": `import {css} from "@mincho-js/css";
          import {color} from "${spec}";
          export {color}; export const className=css({color});`
      });
      const options = {
        absWorkingDir: root,
        outfile: "app.cjs",
        entryPoints: ["app.ts"],
        bundle: true,
        write: false,
        format: "cjs" as const,
        platform: "browser" as const,
        logLevel: "silent" as const,
        metafile: true
      };
      const target = join(root, "palette.js");
      const linked = (result: BuildResult, expected: string) => {
        const css = result.metafile!.outputs["app.cjs"]!.cssBundle!;
        expectLinkedColor(
          result.outputFiles!.find((f) => f.path === join(root, "app.cjs"))!
            .text,
          result.outputFiles!.find((f) => f.path === resolve(root, css))!.text,
          expected
        );
      };
      for (const color of ["blue", "green"]) {
        const calls: string[] = [];
        const filter = { filter: /[/\\]palette\.js$/ };
        const caller = (phase: string): Plugin => ({
          name: "physical-palette",
          setup(b) {
            b.onResolve({ filter: /^named-palette-proof$/ }, (args) => {
              if (phase === "decline") return;
              expect(args.kind).toBe("import-statement");
              return { path: target };
            });
            b.onLoad(filter, (args) => {
              expect(args.path).toBe(target);
              calls.push(phase);
              if (phase === "decline") return;
              return javascriptModule(`export const color="${color}";`);
            });
            b.onLoad(filter, () => {
              calls.push("later loader");
              return undefined;
            });
          }
        });
        const native = await nativeBuild({
          ...options,
          entryPoints: ["native.js"],
          plugins: [caller("native")]
        });
        const module = { exports: {} as { color: string } };
        runInNewContext(native.outputFiles![0]!.text, {
          module,
          exports: module.exports
        });
        expect(module.exports.color).toBe(color);
        expect(calls.splice(0)).toEqual(["native"]);
        const result = await buildWithMincho({
          ...options,
          plugins: (phase) => [caller(phase)]
        });
        linked(result, module.exports.color);
        expect(calls.splice(0)).toEqual(["analyze", "emit"]);
        await expect(
          nativeBuild({
            ...options,
            plugins: [caller("direct"), ...minchoEsbuildPlugins()]
          })
        ).rejects.toThrow(
          mode === "bare"
            ? /Cannot verify the host resolution .*named-palette-proof.*app\.ts.*buildWithMincho/
            : /CSS dependency .*palette.*app\.ts.*using its host loader.*buildWithMincho/
        );
        expect(calls).toEqual(["direct"]);
        if (color === "blue") {
          calls.length = 0;
          // With a preceding resolver winner Mincho cannot observe the
          // selected file even when the subsequent loader declines. Prove
          // the same bare selection using the host alias as a control.
          const direct = await nativeBuild({
            ...options,
            ...(mode === "bare" && { alias: { [spec]: target } }),
            plugins: [caller("decline"), ...minchoEsbuildPlugins()]
          });
          linked(direct, "red");
          expect(calls).toEqual(["decline", "later loader"]);
        }
      }
    },
    20000
  );

  it.each(["decline", "red", "blue", "delayed blue"] as const)(
    "links the retained relative import to the winning physical load (%s)",
    async (mode) => {
      const disk = 'export const color="red";';
      const root = await fixture({
        "palette.js": disk,
        "probe/palette.js": 'export const color="orange";',
        "native.ts": 'export {color} from "./palette.js";',
        "app.ts":
          'import {css} from "@mincho-js/css"; import {color} from "./palette.js"; export {color}; export const className=css({color});'
      });
      const calls: string[] = [];
      const plugin = (phase: string): Plugin => ({
        name: "physical-palette",
        setup(build) {
          const filter = { filter: /[/\\]palette\.js$/ };
          let sidecar: Promise<void> | undefined;
          if (mode === "delayed blue") {
            // This lookup uses the owner's data but never schedules a load.
            build.onResolve(
              { filter: /^\.\/palette\.js$/ },
              async ({ path, ...request }) => {
                if (request.resolveDir !== root) return;
                const probe = await build.resolve(path, {
                  ...request,
                  resolveDir: join(root, "probe") + "/."
                });
                expect(probe.path).toBe(join(root, "probe/palette.js"));
                return undefined;
              }
            );
            build.onLoad(filter, () => {
              calls.push(phase + "-decline");
              return undefined;
            });
            if (phase !== "native")
              sidecar = new Promise<void>((resolve) => {
                build.onLoad(
                  { filter: /.*/, namespace: "extracted-css" },
                  () => {
                    resolve();
                    return undefined;
                  }
                );
              });
          }
          build.onLoad(filter, async (args) => {
            expect(args.path).toBe(join(root, "palette.js"));
            calls.push(phase);
            if (mode === "decline") return;
            await sidecar;
            return {
              ...javascriptModule(
                disk.replace("red", mode === "red" ? "red" : "blue")
              ),
              resolveDir: root
            };
          });
        }
      });
      const options = {
        absWorkingDir: root,
        outfile: "app.cjs",
        bundle: true,
        format: "cjs" as const,
        platform: "browser" as const,
        write: false,
        metafile: true
      };
      const native = await nativeBuild({
        ...options,
        entryPoints: ["native.ts"],
        plugins: [plugin("native")]
      });
      const app = { exports: {} as { color: string } };
      runInNewContext(native.outputFiles![0]!.text, {
        module: app,
        exports: app.exports
      });
      expect(app.exports.color).toBe(mode.includes("blue") ? "blue" : "red");
      const result = await buildWithMincho({
        ...options,
        entryPoints: ["app.ts"],
        plugins: (phase) => [plugin(phase)]
      });
      const cssBundle = result.metafile!.outputs["app.cjs"]!.cssBundle!;
      expectLinkedColor(
        result.outputFiles!.find((f) => f.path === join(root, "app.cjs"))!.text,
        result.outputFiles!.find((f) => f.path === resolve(root, cssBundle))!
          .text,
        app.exports.color
      );
      expect(calls).toEqual(
        ["native", "analyze", "emit"].flatMap((phase) =>
          mode === "delayed blue" ? [phase + "-decline", phase] : [phase]
        )
      );
    }
  );

  it("links the actual child selected with loader data and resolveDir, and writes the final files", async () => {
    const root = await fixture({
      "app.ts":
        'import {css} from "@mincho-js/css"; import {color} from "named-palette-proof"; export {color}; export {label} from "./label"; export const className=css({color});',
      "label.ts": 'export const label="owned";',
      "palette.ts": 'export const color="disk";',
      "other/data.ts": 'export const color="disk-child";'
    });
    const dir = join(root, "other");
    const calls: string[] = [];
    const declines: string[] = [];
    await buildWithMincho({
      absWorkingDir: root,
      entryPoints: ["app.ts"],
      format: "cjs",
      outdir: "out",
      logLevel: "silent",
      plugins: (phase) => [
        {
          name: "caller",
          setup(b) {
            const token = {},
              next = {};
            b.onResolve({ filter: /^\.\/label$/ }, () => {
              declines.push(phase);
              return undefined;
            });
            b.onResolve({ filter: /^named-palette-proof$/ }, () => ({
              path: join(root, "palette.ts"),
              pluginData: token
            }));
            b.onLoad({ filter: /palette\.ts$/ }, (a) => {
              expect(a.pluginData).toBe(token);
              return {
                ...typescriptModule(
                  'export {color} from "./data" with { flavor: "warm" };'
                ),
                resolveDir: dir,
                pluginData: next
              };
            });
            b.onResolve({ filter: /^\.\/data$/ }, (a) => {
              expect(a.pluginData).toBe(next);
              expect(a.resolveDir).toBe(dir);
              expect(a.with).toEqual({ flavor: "warm" });
              calls.push(phase + "-resolve");
              return {
                path: join(dir, "data.ts"),
                suffix: "?warm",
                pluginData: next
              };
            });
            b.onLoad({ filter: /data\.ts$/ }, (a) => {
              expect(a.pluginData).toBe(next);
              expect(a.with).toEqual({ flavor: "warm" });
              expect(a.suffix).toBe("?warm");
              calls.push(phase + "-load");
              return typescriptModule('export const color="tomato";');
            });
          }
        }
      ]
    });
    expect(declines).toEqual(["analyze", "emit"]);
    expect(calls).toEqual([
      "analyze-resolve",
      "analyze-load",
      "emit-resolve",
      "emit-load"
    ]);
    expectLinkedColor(
      await fs.readFile(join(root, "out/app.js"), "utf8"),
      await fs.readFile(join(root, "out/app.css"), "utf8"),
      "tomato"
    );
  });

  it("preserves caller errors and retries with fresh accepted bytes", async () => {
    const root = await fixture({
      "app.ts":
        'import {css} from "@mincho-js/css";import {color} from "named-palette-proof";export {color};export const className=css({color});',
      "palette.ts": 'export const color="disk";',
      "palette.txt": "teal"
    });
    const watched = join(root, "palette.txt");
    let mode = "throw";
    let unexpectedResolves = 0;
    const run = () =>
      buildWithMincho({
        absWorkingDir: root,
        entryPoints: ["app.ts"],
        format: "cjs",
        outdir: "out",
        write: false,
        logLevel: "silent",
        mincho: { cache: false, execution: { workers: 0 } },
        plugins: () => [
          {
            name: "palette",
            setup(b) {
              if (mode === "opaque")
                b.onResolve(
                  { filter: /.*/, namespace: "extracted-css" },
                  () => {
                    unexpectedResolves++;
                    return undefined;
                  }
                );
              b.onResolve({ filter: /^named-palette-proof$/ }, () => ({
                path: join(root, "palette.ts"),
                pluginData: {}
              }));
              b.onLoad({ filter: /palette\.ts$/ }, async () => {
                if (mode === "throw") throw new Error("caller threw");
                if (mode === "report")
                  return { errors: [{ text: "caller reported" }] };
                if (mode === "syntax")
                  return javascriptModule("export const color =");
                if (mode === "effect")
                  return javascriptModule(
                    'throw new Error("executed caller module"); export const color="red";'
                  );
                if (mode === "cycle")
                  return {
                    ...javascriptModule('export {color} from "./app.ts";'),
                    resolveDir: root
                  };
                return {
                  ...javascriptModule(
                    "export const color=" +
                      JSON.stringify(await fs.readFile(watched, "utf8"))
                  ),
                  watchFiles: [watched]
                };
              });
            }
          }
        ]
      });
    for (const [failure, error] of [
      ["throw", /caller threw/],
      ["report", /caller reported/],
      ["syntax", /Unexpected end/],
      ["effect", /executable wrapper dependency/],
      ["opaque", /unobserved wrapper input/],
      ["cycle", /cycle|circular/i]
    ] as const) {
      mode = failure;
      await expect(run()).rejects.toThrow(error);
    }
    expect(unexpectedResolves).toBe(0);
    mode = "watched";
    for (const next of ["teal", "tomato"]) {
      await fs.writeFile(watched, next);
      const r = await run();
      expectLinkedColor(
        r.outputFiles!.find((f) => f.path.endsWith(".js"))!.text,
        r.outputFiles!.find((f) => f.path.endsWith(".css"))!.text,
        next
      );
    }
  });

  it.each([
    [false, "rebeccapurple"],
    [true, "rebeccapurple"],
    [false, "tomato"],
    [true, "tomato"]
  ] as const)(
    "links the caller's palette (delayed=%s, color=%s)",
    async (delayed, color) => {
      const root = await fixture({
        "app.ts":
          'import {css} from "@mincho-js/css"; import {color} from "named-palette-proof"; export {color}; export const className = css({color});',
        "palette.ts": 'export const color="rebeccapurple";'
      });
      const palette = join(root, "palette.ts");
      const phases: string[][] = [];
      const result = await buildWithMincho({
        absWorkingDir: root,
        entryPoints: ["app.ts"],
        outdir: "out",
        write: false,
        format: "cjs",
        logLevel: "silent",
        mincho: { cache: false, execution: { workers: 0 } },
        plugins: (phase) => [
          {
            name: "caller",
            setup(b) {
              const events = [phase as string];
              phases.push(events);
              const token = Object.freeze({ phase });
              let release!: () => void;
              const discovery = new Promise<void>((done) => {
                release = done;
              });
              b.onResolve({ filter: /^named-palette-proof$/ }, (args) => {
                events.push("resolve");
                expect(args.importer).toBe(join(root, "app.ts"));
                return { path: palette, suffix: "?palette", pluginData: token };
              });
              b.onLoad({ filter: /./, namespace: "extracted-css" }, () => {
                release();
                return undefined;
              });
              b.onLoad(
                { filter: /palette\.ts$/, namespace: "file" },
                (args) => {
                  events.push("load");
                  expect(args.pluginData).toBe(token);
                  expect(args.suffix).toBe("?palette");
                  const loaded = {
                    ...typescriptModule(
                      Buffer.from(
                        "export const color=" + JSON.stringify(color) + ";"
                      )
                    ),
                    resolveDir: root,
                    watchFiles: [palette],
                    watchDirs: [root]
                  };
                  return delayed ? discovery.then(() => loaded) : loaded;
                }
              );
              b.onEnd((r) => {
                events.push("end");
                if (!r.errors.length)
                  expectLinkedColor(
                    r.outputFiles!.find((f) => f.path.endsWith(".js"))!.text,
                    r.outputFiles!.find((f) => f.path.endsWith(".css"))!.text,
                    color
                  );
              });
            }
          }
        ]
      });
      expect(phases).toEqual([
        ["analyze", "resolve", "load", "end"],
        ["emit", "resolve", "load", "end"]
      ]);
      expectLinkedColor(
        result.outputFiles!.find((f) => f.path.endsWith(".js"))!.text,
        result.outputFiles!.find((f) => f.path.endsWith(".css"))!.text,
        color
      );
    }
  );

  it.each(["raw-plugin", "raw-transaction", "later-loader"])(
    "preserves the actual host source for a declined script (%s)",
    async (mode) => {
      const root = await fixture({
        "entry.ts": `import { system } from "./factory";
          import { alias } from "./node_modules/owned-helper/index.js";
          alias.css = () => "blue";
          export const color = system.css();`,
        "factory.ts": 'export const system = { css: () => "red" };',
        "node_modules/owned-helper/index.js":
          'export const alias = { css: () => "independent" };'
      });
      const mincho = {
        cache: false as const,
        execution: { workers: 0 as const },
        extractCalls: { "./factory.ts": ["system.css"] }
      };
      const options = {
        absWorkingDir: root,
        entryPoints: ["entry.ts"],
        outdir: "out",
        bundle: true,
        write: false,
        format: "cjs" as const,
        logLevel: "silent" as const
      };
      const result =
        mode === "raw-transaction"
          ? await buildWithMincho({ ...options, mincho })
          : await nativeBuild({
              ...options,
              plugins: [
                ...minchoEsbuildPlugins(mincho),
                ...(mode === "later-loader"
                  ? [
                      {
                        name: "later-script-loader",
                        setup(build) {
                          build.onLoad(
                            { filter: /owned-helper\/index\.js$/ },
                            () => ({
                              contents:
                                'export { system as alias } from "../../factory.ts";',
                              loader: "js"
                            })
                          );
                        }
                      } satisfies Plugin
                    ]
                  : [])
              ]
            });
      const code = result.outputFiles!.find((file) =>
        file.path.endsWith(".js")
      )!.text;
      const module = { exports: {} as { color: string } };
      runInNewContext(code, { module, exports: module.exports });
      expect(module.exports.color).toBe(
        mode === "later-loader" ? "blue" : "red"
      );
      if (mode !== "later-loader") expect(code).not.toContain(".css()");
    }
  );

  it.each([
    ["ts", "direct"],
    ["tsx", "direct"],
    ["ts", "wrapper"],
    ["tsx", "wrapper"]
  ])(
    "preserves owner-configured decorator syntax in the sidecar dependency compile (%s, %s)",
    async (extension, host) => {
      const root = await fixture({
        "app/.babelrc.json": JSON.stringify({
          parserOpts: {
            plugins: [["decorators", { decoratorsBeforeExport: false }]]
          }
        }),
        [`app/entry.${extension}`]:
          'import { make } from "../factory"; export const className = make(); globalThis.observe("entry");',
        "factory.ts": `import { style } from "@vanilla-extract/css";
        function sealed(value) { globalThis.observe?.("decorator"); return value; }
        export @sealed class Factory {}
        const rule = <const>{ color: "tomato" };
        export const make = () => style(rule);`
      });
      const options = {
        absWorkingDir: root,
        entryPoints: [`app/entry.${extension}`],
        outdir: "out",
        bundle: true,
        format: "cjs" as const,
        write: false
      };
      const mincho = {
        cache: false as const,
        execution: { workers: 0 as const },
        extractCalls: { "./factory.ts": ["make"] }
      };
      const result =
        host === "wrapper"
          ? await buildWithMincho({ ...options, mincho })
          : await nativeBuild({
              ...options,
              plugins: minchoEsbuildPlugins(mincho)
            });
      const css = result.outputFiles!.find((file) =>
        file.path.endsWith(".css")
      )!.text;
      const js = result.outputFiles!.find((file) =>
        file.path.endsWith(".js")
      )!.text;
      const module = { exports: {} as { className: string } };
      const observe = vi.fn();
      runInNewContext(js, { module, exports: module.exports, observe });
      expect(observe.mock.calls).toEqual([["entry"]]);
      const classes = [
        ...css.matchAll(/\.([^\s{]+)\s*\{\s*color:\s*tomato;\s*\}/g)
      ];
      expect(classes.map((match) => match[1])).toEqual([
        module.exports.className
      ]);
      expect(
        classDeclarationValues(module.exports.className, css, "color")
      ).toEqual(["tomato"]);
    }
  );

  it.each([
    ["text", 'import value from "./value.txt";', "value.txt", "native text"],
    [
      "CSS module",
      'import value from "./value.module.css";',
      "value.module.css",
      ".local { color: red }"
    ],
    [
      "JSON attribute",
      'import value from "./value.js" with { type: "json" };',
      "value.js",
      '{"value":42}'
    ],
    [
      "bytes attribute",
      'import value from "./value.js" with { type: "bytes" };',
      "value.js",
      "native bytes"
    ]
  ] as const)(
    "matches the native %s loader",
    async (_name, imported, name, value) => {
      const root = await fixture({
        "entry.js": `${imported}\nexport default value;`,
        [name]: value
      });
      const options = {
        entryPoints: [join(root, "entry.js")],
        outdir: join(root, "out"),
        format: "esm" as const,
        bundle: true,
        write: false,
        logLevel: "silent" as const
      };
      const expected = await nativeBuild(options);
      const result = await buildWithMincho(options);

      expect(result.outputFiles?.map((file) => file.text)).toEqual(
        expected.outputFiles?.map((file) => file.text)
      );
    }
  );

  it.each(["require", "require.resolve"])(
    "preserves native optional %s resolution inside try/catch",
    async (requireCall) => {
      const root = await fixture({
        "entry.cjs": `try { ${requireCall}("missing-optional") } catch { console.log("optional") }`
      });
      const options = {
        entryPoints: [join(root, "entry.cjs")],
        outdir: join(root, "out"),
        bundle: true,
        write: false,
        logLevel: "silent" as const
      };
      const expected = await nativeBuild(options);
      const result = await buildWithMincho(options);

      expect(result.outputFiles?.[0]?.text).toBe(
        expected.outputFiles?.[0]?.text
      );
      expect(result.warnings).toEqual(expected.warnings);
    }
  );

  it.each(["direct", "wrapper"])(
    "preserves native guarded require selection in an extracted package (%s)",
    async (host) => {
      const packageName = "optional-palette-proof";
      const pkg = fixturePackage(packageName);
      const source = (
        load: string
      ) => `const { style } = require("@vanilla-extract/css");
        let color = "red"; ${load}
        exports.make = () => style({color}); exports.marker = color;`;
      const load = 'color = require("./optional.cjs").color;';
      const root = await fixture({
        [join(pkg, "package.json")]: JSON.stringify({
          name: packageName,
          main: "index.cjs"
        }),
        [join(pkg, "index.cjs")]: source(`try { ${load} } catch {}`),
        "plain.ts": `export {marker} from "${packageName}";`,
        "app.ts": `import {make, marker} from "${packageName}";
          export const className = make(); export {marker};`
      });
      const options = {
        absWorkingDir: root,
        alias: { [packageName]: join(root, pkg, "index.cjs") },
        entryPoints: ["app.ts"],
        outdir: "out",
        write: false,
        bundle: true,
        platform: "browser" as const,
        format: "cjs" as const,
        logLevel: "silent" as const
      };
      const mincho = { extractCalls: { [packageName]: ["make"] } };
      const build = (plugins: Plugin[] = []) =>
        host === "wrapper"
          ? buildWithMincho({ ...options, mincho, plugins: () => plugins })
          : nativeBuild({
              ...options,
              plugins: [...plugins, ...minchoEsbuildPlugins(mincho)]
            });
      const evaluate = (js: string) => {
        const module = { exports: {} as { marker: string; className: string } };
        runInNewContext(js, { module, exports: module.exports });
        return module.exports;
      };
      const optional = join(root, pkg, "optional.cjs");
      for (const expected of ["red", "blue"]) {
        if (expected === "blue")
          await fs.writeFile(optional, 'exports.color="blue"');
        const stock = await nativeBuild({
          ...options,
          entryPoints: ["plain.ts"]
        });
        expect(evaluate(stock.outputFiles![0]!.text).marker).toBe(expected);
        const result = await build();
        const { marker, className } = evaluate(
          result.outputFiles!.find((f) => f.path.endsWith(".js"))!.text
        );
        const css = result.outputFiles!.find((f) =>
          f.path.endsWith(".css")
        )!.text;
        expect(marker).toBe(expected);
        expect(
          [...css.matchAll(/\.([^\s{]+)\s*\{\s*color:\s*([^;]+);\s*\}/g)].map(
            (m) => [m[1], m[2]]
          )
        ).toContainEqual([className, expected]);
        expect(classDeclarationValues(className, css, "color")).toEqual([
          expected
        ]);
      }
      await fs.unlink(optional);
      await expect(
        build([
          {
            name: "caller-resolver",
            setup(b) {
              b.onResolve({ filter: /^\.\/optional\.cjs$/ }, () => {
                throw new Error("caller rejected the palette");
              });
            }
          }
        ])
      ).rejects.toThrow("caller rejected the palette");
      await fs.writeFile(join(root, pkg, "index.cjs"), source(load));
      await expect(build()).rejects.toThrow(
        /Could not resolve .*optional\.cjs/
      );
    },
    30_000
  );

  it("leaves map parsing to esbuild when no prelude is required", async () => {
    const root = await fixture({
      "entry.js": "export default 42;\n//# sourceMappingURL=entry.js.map",
      "entry.js.map": "invalid JSON"
    });
    const options = {
      entryPoints: [join(root, "entry.js")],
      outdir: join(root, "out"),
      bundle: true,
      write: false,
      sourcemap: true,
      logLevel: "silent" as const
    };
    const expected = await nativeBuild(options).catch((error) => error);
    const result = await buildWithMincho({
      ...options,
      plugins: () => [
        {
          name: "raw-source-map",
          setup(build) {
            build.onLoad({ filter: /entry\.js$/ }, async (args) => ({
              contents: await fs.readFile(args.path, "utf8"),
              loader: "js",
              resolveDir: root
            }));
          }
        }
      ]
    }).catch((error) => error);

    expect(expected.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: 'Unexpected "invalid" in source map' })
      ])
    );
    expect(result.errors).toEqual(expected.errors);
  });

  it("does not parse map comments when source maps are disabled", async () => {
    const root = await fixture({
      "entry.js": "export default 42;\n//# sourceMappingURL=data:invalid"
    });

    await expect(
      buildWithMincho({
        entryPoints: [join(root, "entry.js")],
        outdir: join(root, "out"),
        write: false
      })
    ).resolves.toBeDefined();
  });

  it.each([
    ["CommonJS return", "cjs", "module.exports = 42; return;"],
    ["top-level await", "js", "export default await Promise.resolve(42);"],
    [
      "legacy import attributes",
      "js",
      'import value from "./value.json" assert { type: "json" }; export default value;'
    ]
  ] as const)(
    "preserves native %s and its source map without a prelude",
    async (_name, extension, source) => {
      const root = await fixture({
        [`entry.${extension}`]: `${source}\n//# sourceMappingURL=entry.map`,
        "value.json": "42",
        "entry.map": new MagicString(source)
          .generateMap({
            hires: true,
            includeContent: true,
            source: "original.js"
          })
          .toString()
      });
      const options = {
        entryPoints: [join(root, `entry.${extension}`)],
        outdir: join(root, "out"),
        bundle: true,
        write: false,
        sourcemap: true,
        format: "esm" as const,
        logLevel: "silent" as const
      };
      const expected = await nativeBuild(options);
      const result = await buildWithMincho({
        ...options,
        plugins: () => [
          {
            name: "native-source",
            setup(build) {
              build.onLoad({ filter: /entry\.(cjs|js)$/ }, async (args) => ({
                contents: await fs.readFile(args.path, "utf8"),
                loader: "js",
                resolveDir: root
              }));
            }
          }
        ]
      });

      expect(result.outputFiles?.map((file) => file.text)).toEqual(
        expected.outputFiles?.map((file) => file.text)
      );
    }
  );

  it("retains parse errors when a CSS prelude is required", async () => {
    const root = await fixture({
      "entry.js":
        'import value from "./value.json" assert { type: "json" };\nimport "@proof/b/style.css"; import "@proof/a/style.css"; export default value;\n//# sourceMappingURL=missing.map',
      "value.json": "42",
      "a.css": ".same{color:red}",
      "b.css": ".same{color:blue}"
    });
    const graph = actualPackageGraph();
    const phases: string[] = [];

    await expect(
      buildWithMincho({
        entryPoints: [join(root, "entry.js")],
        outdir: join(root, "out"),
        write: false,
        sourcemap: true,
        logLevel: "silent",
        plugins: (phase) => [
          {
            name: "unsupported-prelude-syntax",
            setup(build) {
              build.onResolve(
                { filter: /^@proof\/(a|b)\/style.css$/ },
                (args) => ({
                  path: join(
                    root,
                    args.path.includes("/a/") ? "a.css" : "b.css"
                  )
                })
              );
              build.onLoad({ filter: /entry\.js$/ }, async (args) => {
                phases.push(phase);
                getBuildTransaction(build.initialOptions)!.graphs.set(
                  args.path,
                  graph
                );

                return {
                  contents: await fs.readFile(args.path, "utf8"),
                  loader: "js",
                  resolveDir: root
                };
              });
            }
          }
        ]
      })
    ).rejects.toThrow("deprecatedImportAssert");

    expect(phases).toEqual(["analyze", "emit"]);
  });

  it.each([
    ["js", "export default 42;"],
    ["cjs", "module.exports = 42; return;"]
  ] as const)(
    "rejects an external map created between passes for %s without a prelude",
    async (extension, source) => {
      const root = await fixture({
        [`entry.${extension}`]: `${source}\n//# sourceMappingURL=entry.js.map`
      });

      await expect(
        buildWithMincho({
          entryPoints: [join(root, `entry.${extension}`)],
          outdir: join(root, "out"),
          sourcemap: true,
          write: false,
          logLevel: "silent",
          plugins: (phase) => [
            {
              name: "create-map",
              setup(build) {
                build.onLoad({ filter: /entry\.(cjs|js)$/ }, async (args) => ({
                  contents: await fs.readFile(args.path, "utf8"),
                  loader: "js",
                  resolveDir: root
                }));
                build.onEnd(async () => {
                  if (phase === "analyze")
                    await fs.writeFile(
                      join(root, "entry.js.map"),
                      JSON.stringify({
                        version: 3,
                        sources: [],
                        names: [],
                        mappings: ""
                      })
                    );
                });
              }
            }
          ]
        })
      ).rejects.toThrow("configuration changed");
    }
  );

  it.each(["build API", "direct CJS plugin"])(
    "keeps import and require package conditions distinct (%s)",
    async (host) => {
      const directory = join(
        process.cwd(),
        "../integration/src/__fixtures__/commonjs-conditions"
      );

      const root = await fixture({});
      await fs.cp(directory, root, { recursive: true });
      const options = {
        absWorkingDir: root,
        entryPoints: ["entry.js"],
        outdir: "out",
        format: "cjs" as const,
        write: false as const
      };
      const mincho = {
        extractCalls: { "./import.cjs": ["make"], "./require.cjs": ["make"] }
      };
      const result =
        host === "build API"
          ? await buildWithMincho({ ...options, mincho })
          : await nativeBuild({
              ...options,
              bundle: true,
              format: "cjs",
              plugins: minchoEsbuildPlugins(mincho)
            });

      const css = result.outputFiles!.find((file) =>
        file.path.endsWith(".css")
      )!.text;

      const code = result.outputFiles!.find((file) =>
        file.path.endsWith(".js")
      )!.text;
      const module = {
        exports: {} as { imported: string; required: string }
      };
      runInNewContext(code, {
        module,
        exports: module.exports,
        process: { env: { NODE_ENV: "production" } }
      });
      const { imported, required } = module.exports;
      expect(imported).not.toBe(required);
      const colors = [
        ...css.matchAll(/\.([^\s{]+)\s*\{\s*color:\s*(red|blue);\s*\}/g)
      ].map(([, token, color]) => [token, color]);
      expect(colors).toHaveLength(2);
      expect(colors).toContainEqual([imported, "red"]);
      expect(colors).toContainEqual([required, "blue"]);
    },
    30_000
  );

  it("reports unserializable custom call results without falling back to runtime", async () => {
    const root = await fixture({
      "factory.ts": "export const make = () => () => 1;",
      "entry.ts":
        'import { make } from "./factory"; export const value = make();'
    });

    await expect(
      buildWithMincho({
        absWorkingDir: root,
        entryPoints: ["entry.ts"],
        outdir: "out",
        write: false,
        logLevel: "silent",
        mincho: { extractCalls: { "./factory.ts": ["make"] } }
      })
    ).rejects.toThrow(/Invalid exports/);
  }, 30_000);

  it.each(["ts", "cjs"])(
    "extracts custom calls across multiple entries (%s)",
    async (extension) => {
      const sourceRoot = join(
        process.cwd(),
        `../integration/src/__fixtures__/extract-calls${extension === "cjs" ? "-commonjs" : ""}/`
      );

      const files = Object.fromEntries(
        await Promise.all(
          ["entry", "factory", "implementation", "helper"]
            .map((name) => `${name}.${extension}`)
            .map(async (name) => [
              name,
              await fs.readFile(join(sourceRoot, name), "utf8")
            ])
        )
      );

      const root = await fixture(files);
      const result = await buildWithMincho({
        absWorkingDir: root,
        entryPoints: [`helper.${extension}`, `entry.${extension}`],
        outdir: "out",
        write: false,
        format: "cjs",
        mincho: {
          extractCalls: {
            [`./factory.${extension}`]: ["defineStyle", "makeRecipe"]
          }
        }
      });

      const css = result
        .outputFiles!.filter((file) => file.path.endsWith(".css"))
        .map((file) => file.text)
        .join("\n");

      const code = result.outputFiles!.find((file) =>
        file.path.endsWith("/entry.js")
      )!.text;

      const module = {
        exports: {} as {
          className: string;
          localClassName: string;
          render: (tone: string) => string;
        }
      };

      runInNewContext(code, {
        module,
        exports: module.exports,
        process: { env: { NODE_ENV: "production" } }
      });

      const quiet = module.exports.render("quiet");
      const loud = module.exports.render("loud");

      expect(quiet).not.toBe(loud);
      expect(css).toContain(`.${module.exports.className}`);
      expect(css).toContain(`.${module.exports.localClassName}`);
      expect(css).toContain("color: orchid");

      for (const name of quiet
        .split(" ")
        .filter((name) => !loud.split(" ").includes(name)))
        expect(css).toContain(`.${name}`);

      for (const name of loud
        .split(" ")
        .filter((name) => !quiet.split(" ").includes(name)))
        expect(css).toContain(`.${name}`);

      expect(css).toContain("color: tomato");
      expect(css).toContain("border-width: 3px");
      expect(css).toContain("outline-style: dotted");
    },
    30_000
  );

  it.each(["ts", "cjs"])(
    "extracts vanilla-extract packages and preserves runtime APIs (%s)",
    async (extension) => {
      const source = await fs.readFile(
        join(
          process.cwd(),
          "../integration/src/__fixtures__/vanilla-extract/entry.ts"
        ),
        "utf8"
      );

      const root = await fixture({
        [`entry.${extension}`]:
          extension === "cjs"
            ? (await transform(source, { loader: "ts", format: "cjs" })).code
            : source
      });

      const result = await buildWithMincho({
        entryPoints: [join(root, `entry.${extension}`)],
        outdir: join(root, "out"),
        write: false,
        format: "cjs"
      });

      const css = result.outputFiles!.find((file) =>
        file.path.endsWith(".css")
      )!.text;

      const code = result.outputFiles!.find((file) =>
        file.path.endsWith(".js")
      )!.text;

      const module = {
        exports: {} as {
          render: (
            tone: string,
            display: string,
            color: string
          ) => {
            className: string;
            inline: Record<string, string>;
            normalized: Record<string, string>;
            mapped: Record<string, number>;
            assigned: Record<string, string>;
            fallback: string;
          };
          update: (element: unknown, color: string) => void;
        }
      };

      runInNewContext(code, { module, exports: module.exports });

      const quiet = module.exports.render("quiet", "flex", "red");
      const loud = module.exports.render("loud", "grid", "blue");

      expect(quiet.className).not.toBe(loud.className);

      for (const className of `${quiet.className} ${loud.className}`.split(" "))
        expect(css).toContain(`.${className}`);

      expect(quiet.inline).toEqual({ [Object.keys(quiet.inline)[0]!]: "red" });
      expect(loud.inline).toEqual({ [Object.keys(quiet.inline)[0]!]: "blue" });
      expect(quiet.normalized).toEqual({ mobile: "flex", desktop: "grid" });
      expect(loud.normalized).toEqual({ mobile: "grid", desktop: "grid" });
      expect(quiet.mapped).toEqual({ mobile: 4, desktop: 8 });
      expect(Object.values(loud.assigned)).toEqual(["blue"]);
      expect(loud.fallback).toMatch(/^var\(--.+, blue\)$/);

      const assigned: Record<string, string> = {};
      module.exports.update(
        {
          style: {
            setProperty: (name: string, value: string) => {
              assigned[name] = value;
            }
          }
        },
        "green"
      );

      expect(assigned).toEqual({ [Object.keys(quiet.inline)[0]!]: "green" });

      expect(css).toContain("padding: 13px");
      expect(css).toContain("padding: 7px");
      expect(css).toContain("@layer reset");
      expect(css).toContain("@keyframes");
      expect(css).toContain("view-transition-name:");

      const bodyColors = [
        ...css.matchAll(/body\s*\{\s*color:\s*([^;]+);/g)
      ].map(([, value]) => value);

      expect(bodyColors).toHaveLength(2);
      expect(bodyColors[0]).toBe(Object.keys(quiet.assigned)[0]);
      expect(bodyColors[1]).not.toBe(bodyColors[0]);
    },
    30_000
  );

  it.each(["", "?variant"])(
    "orders CSS for virtual entries with suffix %s",
    async (suffix) => {
      const root = await fixture({
        "body.js": 'import "@proof/b/style.css"; import "@proof/a/style.css";',
        "a.css": ".same{color:red}",
        "b.css": ".same{color:blue}"
      });

      const graph = actualPackageGraph();
      const result = await buildWithMincho({
        entryPoints: ["virtual-entry"],
        outdir: join(root, "out"),
        write: false,

        plugins: () => [
          {
            name: "virtual-entry",

            setup(build) {
              build.onResolve({ filter: /^virtual-entry$/ }, () => ({
                path: "entry.js",
                namespace: "virtual",
                suffix
              }));

              build.onLoad({ filter: /.*/, namespace: "virtual" }, () => ({
                contents: `import ${JSON.stringify(join(root, "body.js"))};`,
                loader: "js",
                resolveDir: root
              }));

              build.onResolve(
                { filter: /^@proof\/(a|b)\/style.css$/ },
                (args) => ({
                  path: join(
                    root,
                    args.path.includes("/a/") ? "a.css" : "b.css"
                  )
                })
              );

              build.onLoad(
                { filter: /body\.js$/, namespace: "file" },
                (args) => {
                  getBuildTransaction(build.initialOptions)!.graphs.set(
                    args.path,
                    graph
                  );

                  return undefined;
                }
              );
            }
          }
        ]
      });

      const css = result.outputFiles!.find((file) =>
        file.path.endsWith(".css")
      )!.text;

      expect(css.indexOf("red")).toBeLessThan(css.indexOf("blue"));
    }
  );

  it("uses native loaders configured during plugin setup", async () => {
    const root = await fixture({
      "entry.js": 'export { default } from "./value.snippet";',
      "value.snippet": "hello from a native text loader"
    });

    const result = await buildWithMincho({
      entryPoints: [join(root, "entry.js")],
      outdir: join(root, "out"),
      write: false,

      plugins: () => [
        {
          name: "configure-loader",

          setup(build) {
            build.initialOptions.loader = { ".snippet": "text" };
          }
        }
      ]
    });

    expect(result.outputFiles![0]!.text).toContain(
      "hello from a native text loader"
    );
  });

  it.each([false, true])(
    "rolls back I/O failures (existing output: %s)",
    async (existing) => {
      const root = await fixture({
        "one.js": "export const one = 1;",
        "two.js": "export const two = 2;"
      });

      const output = join(root, "out");
      await fs.mkdir(join(output, "two.js"), { recursive: true });

      if (existing)
        await fs.writeFile(join(output, "one.js"), "previous output");

      await expect(
        buildWithMincho({
          entryPoints: [join(root, "one.js"), join(root, "two.js")],
          outdir: output
        })
      ).rejects.toThrow("Published paths:");

      if (existing)
        expect(await fs.readFile(join(output, "one.js"), "utf8")).toBe(
          "previous output"
        );
      else await expect(fs.stat(join(output, "one.js"))).rejects.toThrow();

      expect((await fs.stat(join(output, "two.js"))).isDirectory()).toBe(true);
    }
  );

  it.each([false, true])(
    "retains native TypeScript field and decorator semantics (legacy: %s)",
    async (legacy) => {
      const graph = actualPackageGraph();
      const root = await fixture({
        "entry.ts": `
      import "@proof/b/style.css";import "@proof/a/style.css";
      let calls = 0; let kind = "";
      function decorator(...args: any[]) { kind = typeof args[1] === "string" ? "legacy" : "standard"; }
      class Base { set value(v: number) { calls += v; } }
      class Child extends Base { value = 1; @decorator method() {} }
      new Child(); export { calls, kind };
    `,
        "a.css": ".same{color:red}",
        "b.css": ".same{color:blue}"
      });

      const plugin = (): Plugin => ({
        name: "raw-typescript",

        setup(build) {
          build.onResolve({ filter: /^@proof\/(a|b)\/style.css$/ }, (args) => ({
            path: join(root, args.path.includes("/a/") ? "a.css" : "b.css")
          }));

          build.onLoad({ filter: /entry\.ts$/ }, async (args) => {
            getBuildTransaction(build.initialOptions)?.graphs.set(
              args.path,
              graph
            );

            return {
              contents: await fs.readFile(args.path, "utf8"),
              loader: "ts",
              resolveDir: root
            };
          });
        }
      });

      const options = {
        entryPoints: [join(root, "entry.ts")],
        outdir: join(root, "out"),
        format: "cjs" as const,
        write: false as const,
        bundle: true,
        target: "es2022",
        tsconfigRaw: {
          compilerOptions: {
            experimentalDecorators: legacy,
            useDefineForClassFields: !legacy
          }
        }
      };

      const baseline = await nativeBuild({ ...options, plugins: [plugin()] });
      const actual = await buildWithMincho({
        ...options,

        plugins: () => [plugin()]
      });

      const execute = (code: string) => {
        const module = { exports: {} };
        runInNewContext(code, { module, exports: module.exports });

        return { ...module.exports };
      };

      const expected = execute(
        baseline.outputFiles.find((output) => output.path.endsWith(".js"))!.text
      );

      expect(
        execute(
          actual.outputFiles!.find((output) => output.path.endsWith(".js"))!
            .text
        )
      ).toEqual(expected);
      expect(expected).toEqual({
        calls: legacy ? 1 : 0,
        kind: legacy ? "legacy" : "standard"
      });
    }
  );

  it("snapshots JSON consumed by isolated CSS compilation", async () => {
    const root = await fixture({
      "entry.ts":
        'import { css } from "@mincho-js/css";import data from "./data.json";export const color = css({ color: data.color });',
      "data.json": '{"color":"red"}'
    });

    await expect(
      buildWithMincho({
        entryPoints: [join(root, "entry.ts")],
        outdir: join(root, "out"),
        external: ["@mincho-js/css"],

        plugins: (phase) => [
          {
            name: "change-json",

            setup(build) {
              if (phase === "analyze")
                build.onEnd(async () => {
                  await fs.writeFile(
                    join(root, "data.json"),
                    '{"color":"blue"}'
                  );
                });
            }
          }
        ]
      })
    ).rejects.toThrow(/inputs? changed (?:during compilation|between passes)/);
    await expect(fs.stat(join(root, "out"))).rejects.toThrow();
  });

  it.each(["direct", "indirect", "local"])(
    "validates package-local CSS ownership: %s",
    async (kind) => {
      const graph = actualPackageGraph();
      const root = await fixture({
        "entry.js": 'import "@proof/b/style.css";import "@proof/a/style.css";',
        "a.css": ".a{color:red}",
        "b.css":
          kind === "direct"
            ? '@import "./a.css";.b{color:blue}'
            : '@import "./fragment.css";.b{color:blue}',
        "fragment.css":
          kind === "indirect"
            ? '@import "./a.css";.fragment{padding:1px}'
            : ".fragment{padding:1px}"
      });

      const output = join(root, "out");

      const build = () =>
        buildWithMincho({
          entryPoints: [join(root, "entry.js")],
          outdir: output,

          plugins: () => [
            {
              name: "package-css-imports",

              setup(build) {
                build.onResolve(
                  { filter: /^@proof\/(a|b)\/style.css$/ },
                  (args) => ({
                    path: join(
                      root,
                      args.path.includes("/a/") ? "a.css" : "b.css"
                    )
                  })
                );

                build.onLoad({ filter: /entry\.js$/ }, (args) => {
                  getBuildTransaction(build.initialOptions)!.graphs.set(
                    args.path,
                    graph
                  );

                  return undefined;
                });
              }
            }
          ]
        });

      if (kind === "local") {
        await build();

        const css = await fs.readFile(join(output, "entry.css"), "utf8");

        expect(css.indexOf("red")).toBeLessThan(css.indexOf("blue"));
        expect(css).toContain("padding: 1px");
      } else {
        await expect(build()).rejects.toThrow(
          "@proof/b/style.css imports @proof/a/style.css through CSS @import"
        );
        await expect(fs.stat(output)).rejects.toThrow();
      }
    }
  );

  it("rejects two installed identities for one package CSS in the same output", async () => {
    const graph = actualPackageGraph();
    const root = await fixture({
      "entry.js":
        'import "./first.js";import "./second.js";import "@proof/b/style.css";',
      "first.js": 'import "@proof/a/style.css";',
      "second.js": 'import "@proof/a/style.css";',
      "a1.css": ".one{color:red}",
      "a2.css": ".two{color:green}",
      "b.css": ".same{color:blue}"
    });

    await expect(
      buildWithMincho({
        entryPoints: [join(root, "entry.js")],
        outdir: join(root, "out"),

        plugins: () => [
          {
            name: "duplicate-package",

            setup(build) {
              build.onResolve(
                { filter: /^@proof\/(a|b)\/style.css$/ },
                (args) => ({
                  path: join(
                    root,
                    args.path.includes("/b/")
                      ? "b.css"
                      : args.importer.endsWith("first.js")
                        ? "a1.css"
                        : "a2.css"
                  )
                })
              );

              build.onLoad({ filter: /entry\.js$/ }, (args) => {
                getBuildTransaction(build.initialOptions)!.graphs.set(
                  args.path,
                  graph
                );

                return undefined;
              });
            }
          }
        ]
      })
    ).rejects.toThrow("cannot establish CSS ownership");
    await expect(fs.stat(join(root, "out"))).rejects.toThrow();
  });

  it.each(["esm", "cjs"] as const)(
    "preserves CommonJS input interop with a CSS prelude in %s",
    async (format) => {
      const graph = actualPackageGraph();
      const root = await fixture({
        "entry.cjs":
          'require("@proof/b/style.css");require("@proof/a/style.css");module.exports={ named:42, default:7 };',
        "a.css": ".same{color:red}",
        "b.css": ".same{color:blue}"
      });

      const result = await buildWithMincho({
        entryPoints: [join(root, "entry.cjs")],
        outfile: join(root, "out", "entry.js"),
        write: false,
        format,

        plugins: () => [
          {
            name: "package-graph",

            setup(build) {
              build.onResolve(
                { filter: /^@proof\/(a|b)\/style.css$/ },
                (args) => ({
                  path: join(
                    root,
                    args.path.includes("/a/") ? "a.css" : "b.css"
                  )
                })
              );

              build.onLoad({ filter: /entry\.cjs$/ }, (args) => {
                getBuildTransaction(build.initialOptions)!.graphs.set(
                  args.path,
                  graph
                );

                return undefined;
              });
            }
          }
        ]
      });

      const code = result.outputFiles!.find((output) =>
        output.path.endsWith(".js")
      )!.text;

      if (format === "cjs") {
        const module = { exports: {} };
        runInNewContext(code, { module, exports: module.exports });

        expect(module.exports).toEqual({ named: 42, default: 7 });
      } else {
        const namespace = await import(
          `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
        );

        expect(namespace.default).toEqual({ named: 42, default: 7 });
      }

      const css = result.outputFiles!.find((output) =>
        output.path.endsWith(".css")
      )!.text;

      expect(css.indexOf("red")).toBeLessThan(css.indexOf("blue"));
    }
  );

  it.each([
    "none",
    "inline",
    "external",
    "missing",
    "https",
    "custom-scheme"
  ] as const)(
    "composes the prelude map with an %s input map",
    async (inputMap) => {
      const graph = actualPackageGraph();
      const root = await fixture({
        "entry.js":
          '"use strict";\nimport "@proof/b/style.css";\nimport "@proof/a/style.css";\nexport const marker = "original-marker";\n',
        "a.css": ".same{color:red}",
        "b.css": ".same{color:blue}"
      });

      let transformedSource: string | undefined;

      if (inputMap === "inline" || inputMap === "external") {
        const edited = new MagicString(
          await fs.readFile(join(root, "entry.js"), "utf8")
        );

        edited.prepend("// upstream transform\n\n");

        const map = edited.generateMap({
          hires: true,
          includeContent: true,
          source:
            inputMap === "external"
              ? "../original.ts"
              : join(root, "original.ts")
        });

        if (inputMap === "external") {
          await fs.mkdir(join(root, "maps"));
          await fs.writeFile(
            join(root, "maps", "entry.js.map"),
            map.toString()
          );
        }

        transformedSource = `${edited.toString()}\n//# sourceMappingURL=${inputMap === "inline" ? map.toUrl() : "maps/entry.js.map"}\n`;
      } else if (inputMap !== "none") {
        const url =
          inputMap === "missing"
            ? "missing.js.map"
            : inputMap === "https"
              ? "https://example.invalid/entry.js.map"
              : "custom+map:entry.js.map";
        transformedSource = `${await fs.readFile(join(root, "entry.js"), "utf8")}\n//# sourceMappingURL=${url}\n`;
      }

      const result = await buildWithMincho({
        entryPoints: [join(root, "entry.js")],
        outdir: join(root, "out"),
        write: false,
        format: "esm",
        sourcemap: "external",

        plugins: () => [
          {
            name: "map-package-graph",

            setup(build) {
              build.onResolve(
                { filter: /^@proof\/(a|b)\/style.css$/ },
                (args) => ({
                  path: join(
                    root,
                    args.path.includes("/a/") ? "a.css" : "b.css"
                  )
                })
              );

              build.onLoad({ filter: /entry\.js$/ }, (args) => {
                getBuildTransaction(build.initialOptions)!.graphs.set(
                  args.path,
                  graph
                );

                return transformedSource
                  ? {
                      contents: transformedSource,
                      loader: "js",
                      resolveDir: root
                    }
                  : undefined;
              });
            }
          }
        ]
      });

      const code = result.outputFiles!.find((output) =>
        output.path.endsWith(".js")
      )!.text;

      const marker = code.indexOf('"original-marker"');
      const prefix = code.slice(0, marker).split("\n");
      const map = new TraceMap(
        JSON.parse(
          result.outputFiles!.find((output) => output.path.endsWith(".js.map"))!
            .text
        )
      );

      const original = originalPositionFor(map, {
        line: prefix.length,
        column: prefix.at(-1)!.length
      });

      expect(original.line).toBe(4);
      expect(original.column).toBe(22);
      expect(original.source).toMatch(
        inputMap === "inline" || inputMap === "external"
          ? /original\.ts$/
          : /entry\.js$/
      );
    }
  );

  it("runs actual defineRules extraction and retains generated CSS in both passes", async () => {
    const root = await fixture({
      "entry.ts": `
      import { css as vanillaCss, defineRules } from "@mincho-js/css";
      export const { css: ruleCss, preset } = defineRules({ properties: { background: true } });
      export const blue = vanillaCss([ruleCss({ background: "blue" })]);
    `
    });

    const result = await buildWithMincho({
      entryPoints: [join(root, "entry.ts")],
      outdir: join(root, "out"),
      external: ["@mincho-js/css"],
      format: "esm",
      write: false
    });

    expect(
      result.outputFiles!.find((output) => output.path.endsWith(".css"))?.text
    ).toContain("background: blue");
  });

  it.each([false, true])(
    "orders actual package graphs across native lazy CSS (multiple entries: %s)",
    async (multipleEntries) => {
      const graph = actualPackageGraph();
      const root = await fixture({
        "entry.js":
          'import "@proof/b/style.css";export const load = () => import("./lazy.js");',
        "lazy.js":
          'import "@proof/a/style.css";import "@proof/b/style.css";export default 42;',
        "second.js": 'export { default } from "./lazy.js";',
        "a.css": ".same { color: red }",
        "b.css": ".same { color: blue }"
      });

      const result = await buildWithMincho({
        entryPoints: [
          join(root, "entry.js"),
          ...(multipleEntries ? [join(root, "second.js")] : [])
        ],
        outdir: join(root, "out"),
        splitting: true,
        format: "esm",
        write: false,
        metafile: true,
        sourcemap: "external",
        entryNames: "[name]-[hash]",

        plugins: () => [
          {
            name: "package-graph-fixture",

            setup(build) {
              build.onResolve(
                { filter: /^@proof\/(a|b)\/style.css$/ },
                (args) => ({
                  path: join(
                    root,
                    `${args.path.includes("/a/") ? "a" : "b"}.css`
                  )
                })
              );

              build.onLoad({ filter: /lazy\.js$/ }, (args) => {
                getBuildTransaction(build.initialOptions)!.graphs.set(
                  args.path,
                  graph
                );

                return undefined;
              });
            }
          }
        ]
      });

      const css = result.outputFiles!.filter((output) =>
        output.path.endsWith(".css")
      );

      expect(css.length).toBeGreaterThanOrEqual(2);

      for (const output of css)
        expect(output.text.indexOf("red")).toBeLessThan(
          output.text.indexOf("blue")
        );

      expect(
        result.outputFiles!.some((output) => /entry-.*\.js$/.test(output.path))
      ).toBe(true);
    }
  );

  it.each(["esm", "cjs"] as const)(
    "preserves %s exports, configured names and native source maps",
    async (format) => {
      const root = await fixture({
        "entry.ts": "export const marker = 42; export default marker;"
      });

      const result = await buildWithMincho({
        entryPoints: { custom: join(root, "entry.ts") },
        outdir: join(root, "out"),
        write: false,
        format,
        sourcemap: "external",
        entryNames: "[name]-[hash]",
        metafile: true
      });

      expect(
        result.outputFiles?.some((output) => /custom-.*\.js$/.test(output.path))
      ).toBe(true);
      expect(
        result.outputFiles?.find((output) => output.path.endsWith(".map"))?.text
      ).toContain("entry.ts");
      expect(
        result.outputFiles?.find((output) => output.path.endsWith(".js"))?.text
      ).toContain("marker");
      await expect(fs.stat(join(root, "out"))).rejects.toThrow();
    }
  );

  it("rejects changed virtual plugin inputs before publishing", async () => {
    const root = await fixture({
      "entry.js": 'export { value } from "virtual";'
    });

    await expect(
      buildWithMincho({
        entryPoints: [join(root, "entry.js")],
        outdir: join(root, "out"),

        plugins: (phase) => [
          {
            name: "virtual",

            setup(build) {
              build.onResolve({ filter: /^virtual$/ }, () => ({
                path: "value",
                namespace: "virtual"
              }));

              build.onLoad({ filter: /.*/, namespace: "virtual" }, () => ({
                contents: `export const value = ${phase === "analyze" ? 1 : 2}`
              }));
            }
          }
        ]
      })
    ).rejects.toThrow("changed between passes");
    await expect(fs.stat(join(root, "out"))).rejects.toThrow();
  });

  it("rejects filesystem changes even when both passes use cached input bytes", async () => {
    const root = await fixture({ "entry.js": "export const value = 1" });

    await expect(
      buildWithMincho({
        entryPoints: [join(root, "entry.js")],
        outdir: join(root, "out"),

        plugins: (phase) => [
          {
            name: "mutate-after-analysis",

            setup(build) {
              if (phase === "analyze")
                build.onEnd(async () => {
                  await fs.writeFile(
                    join(root, "entry.js"),
                    "export const value = 2"
                  );
                });
            }
          }
        ]
      })
    ).rejects.toThrow(/inputs? changed (?:during compilation|between passes)/);
    await expect(fs.stat(join(root, "out"))).rejects.toThrow();

    const rebuilt = await buildWithMincho({
      entryPoints: [join(root, "entry.js")],
      outdir: join(root, "out"),
      write: false
    });

    expect(rebuilt.outputFiles?.[0]?.text).toContain("2");
  });

  it("supports stdin and native file assets", async () => {
    const root = await fixture({ "image.svg": "<svg/>" });
    const result = await buildWithMincho({
      stdin: {
        contents: 'import image from "./image.svg";export default image;',
        resolveDir: root,
        sourcefile: "input.js"
      },
      loader: { ".svg": "file" },
      outdir: join(root, "out"),
      assetNames: "assets/[name]-[hash]",
      write: false,
      format: "esm"
    });

    expect(
      result.outputFiles?.some((output) =>
        /assets\/image-.*\.svg$/.test(output.path)
      )
    ).toBe(true);
  });
});

describe("native import attributes", () => {
  const binary = Uint8Array.of(0, 127, 128, 255);
  const json = '{"color":"blue"}';

  async function assetBuild(type: string) {
    const attribute = type === "plain" ? "" : ` with { type: "${type}" }`;
    const bytes = type === "bytes" ? binary : new TextEncoder().encode(json);
    const root = await fixture({
      "entry.js": `import value from "./asset.data"${attribute}; export default value;`,
      "asset.data": bytes
    });
    const loader: NonNullable<BuildOptions["loader"]> = { ".data": "copy" };
    const options = {
      absWorkingDir: root,
      entryPoints: ["entry.js"],
      loader,
      bundle: true,
      format: "esm" as const,
      outdir: "out",
      metafile: true,
      write: false
    };

    function checkCopy(result: BuildResult, expected = bytes) {
      expect(result.errors).toEqual([]);
      const files = result.outputFiles!;
      const asset = files.find((file) => file.path.endsWith(".data"));
      expect(asset?.contents).toEqual(expected);
      const name = basename(asset!.path);
      expect(asset!.path).toBe(join(root, "out", name));
      const js = files.find((file) => file.path === join(root, "out/entry.js"));
      expect(js?.text).toContain(`import value from "./${name}"${attribute};`);
      expect(result.metafile!.outputs["out/entry.js"]!.imports).toEqual([
        { path: `out/${name}`, kind: "import-statement" }
      ]);
      return name;
    }

    return { options, checkCopy };
  }

  it.each(["text", "json", "bytes", "plain"])(
    "preserves the native copy import, edge and bytes (%s)",
    async (type) => {
      const { options, checkCopy } = await assetBuild(type);
      const stock = checkCopy(await nativeBuild(options));
      const direct = await nativeBuild({
        ...options,
        plugins: minchoEsbuildPlugins()
      });
      expect(checkCopy(direct)).toBe(stock);
      expect(checkCopy(await buildWithMincho(options))).toBe(stock);
    }
  );

  it.each(["text", "json", "bytes", "caller"])(
    "preserves non-copy attributes and explicit onLoad precedence (%s)",
    async (type) => {
      const caller = type === "caller";
      const { options } = await assetBuild(caller ? "bytes" : type);
      const loader: NonNullable<BuildOptions["loader"]> = {
        ".data": caller ? "copy" : "file"
      };
      const build = {
        ...options,
        loader,
        format: "cjs",
        platform: "node",
        target: "node22"
      } satisfies BuildOptions;
      const plugin = (): Plugin => ({
        name: "explicit-text",
        setup(b) {
          b.onLoad({ filter: /\.data$/ }, (args) => {
            expect(args.with.type).toBe("bytes");
            return loadedModule("from caller", "text");
          });
        }
      });
      const stock = await nativeBuild({
        ...build,
        plugins: caller ? [plugin()] : []
      });
      const wrapped = await buildWithMincho({
        ...build,
        ...(caller && { plugins: () => [plugin()] })
      });
      for (const result of [stock, wrapped]) {
        expect(result.outputFiles).toHaveLength(1);
        const module = { exports: {} as { default: unknown } };
        runInNewContext(result.outputFiles![0]!.text, {
          module,
          Buffer,
          Uint8Array
        });
        const value = module.exports.default;
        if (type === "bytes") expect(value).toEqual(binary);
        else if (type === "json") expect(value).toEqual({ color: "blue" });
        else expect(value).toBe(caller ? "from caller" : json);
      }
    }
  );

  it("updates the copied URL and bytes under direct plugin watch", async () => {
    const { options, checkCopy } = await assetBuild("bytes");
    const results: BuildResult[] = [];
    const ctx = await context({
      ...options,
      plugins: [
        ...minchoEsbuildPlugins(),
        {
          name: "observe-asset",
          setup(b) {
            b.onEnd((result) => {
              results.push(result);
            });
          }
        }
      ]
    });
    try {
      await ctx.watch();
      await vi.waitFor(() => expect(results.length).toBeGreaterThan(0), {
        timeout: 8000
      });
      const first = checkCopy(results[0]!);
      const updated = Uint8Array.of(255, 0, 1, 2, 128);
      await replaceFixtureFile(
        join(options.absWorkingDir, "asset.data"),
        updated
      );
      await vi.waitFor(() => expect(results.length).toBeGreaterThan(1), {
        timeout: 8000
      });
      expect(checkCopy(results.at(-1)!, updated)).not.toBe(first);
    } finally {
      await ctx.dispose();
    }
  }, 30000);
});

describe("bundled stylesheet input", () => {
  function cssBundleOutput(result: BuildResult) {
    const sheet = result.metafile!.outputs["app.cjs"]!.cssBundle!;
    const entries = result.outputFiles!.filter(
      (file) => basename(file.path) === "app.cjs"
    );
    expect(entries).toHaveLength(1);
    const path = resolve(dirname(entries[0]!.path), sheet);
    const outputs = result.outputFiles!.filter((file) => file.path === path);
    expect(outputs).toHaveLength(1);
    return outputs[0]!;
  }

  function exportsOf(result: BuildResult, node = false, record?: () => void) {
    const module = {
      exports: {} as { color: string; className: string; independent?: string }
    };
    const js = result.outputFiles!.find((f) =>
      f.path.endsWith("app.cjs")
    )!.text;
    runInNewContext(js, {
      module,
      exports: module.exports,
      __minchoRecordEffect: record,
      ...(node && { process })
    });
    return module.exports;
  }

  function check(
    result: BuildResult,
    expected: string,
    node = false,
    record?: () => void
  ) {
    const { color, className, independent } = exportsOf(result, node, record);
    const css = cssBundleOutput(result).text;
    expect(className).toMatch(/^[\w-]+$/);
    const declarations = classDeclarationValues(className, css, "color").map(
      (value) => (value === "#00f" ? "blue" : value)
    );
    expect({ color, declarations }).toEqual({
      color: expected,
      declarations: [expected]
    });
    return { css, independent };
  }

  async function project(
    files: Record<string, string>,
    spec: string,
    json = false
  ) {
    const root = await fixture(files);
    const request = JSON.stringify(spec.replace("<root>", root));
    const use = json
      ? "import data from " + request + "; export const color=data.color;"
      : "import {color} from " + request + "; export {color};";
    await fs.writeFile(join(root, "native.js"), use);
    await fs.writeFile(
      join(root, "app.ts"),
      'import {css} from "@mincho-js/css";' +
        use +
        "export const className=css({color:" +
        (json ? "data.color" : "color") +
        "});"
    );
    return {
      absWorkingDir: root,
      entryPoints: ["app.ts"],
      outfile: "app.cjs",
      bundle: true,
      format: "cjs" as const,
      platform: "browser" as const,
      write: false,
      metafile: true,
      logLevel: "silent" as const
    };
  }

  const red = 'export const color="red";';
  const blue = 'export const color="blue";';
  const installedPalette = join(
    fixturePackage("palette"),
    "index.js"
  ).replaceAll("\\", "/");
  const requests = {
    absolute: "<root>/palette.js",
    qualified: "./palette.js?variant",
    json: "./palette.json",
    late: "./" + installedPalette
  };
  it.each([
    "named",
    "scalar",
    "spread",
    "combined",
    "redirect",
    "getter",
    "initializer",
    "independent"
  ] as const)("checks selected import (%s)", async (mode) => {
    const redirected = mode === "redirect" || mode === "getter";
    const init = mode === "initializer" || mode === "independent";
    const selected = redirected || init ? "./palette.js" : "./palette";
    const options = await project(
      {
        // Keep the initializer in stock esbuild's graph. Otherwise the
        // enclosing plugin package's sideEffects: false drops this import.
        "package.json": '{"name":"application","sideEffects":true}',
        [redirected || init ? "palette.js" : "palette.ts"]:
          'export const palette={colors:{ink:"red"}}; export const base={color:"red"};',
        "other.js": 'export const palette={colors:{ink:"red"}};',
        "blue.js":
          mode === "getter"
            ? 'export const palette={colors:{get ink(){globalThis.__minchoRecordEffect?.();return "blue"}}};'
            : 'export const palette={colors:{ink:"blue"}};',
        "initialize.js":
          'import {palette} from "./' +
          (mode === "independent" ? "other" : "palette") +
          '.js";palette.colors.ink="blue";globalThis.__minchoRecordEffect?.();'
      },
      selected
    );
    const source =
      (init ? 'import "./initialize.js";' : "") +
      "import {" +
      (mode === "spread"
        ? "base"
        : mode === "combined"
          ? "base,palette"
          : "palette") +
      '} from "' +
      selected +
      '";' +
      (mode === "scalar"
        ? "const tone=palette.colors.ink;export const color=tone;"
        : (mode === "combined"
            ? "const tone=palette.colors.ink;const rule={...base,color:tone};"
            : mode === "spread"
              ? "const rule={...base};"
              : "const rule={color:palette.colors.ink};") +
          "export const color=rule.color;");
    await fs.writeFile(join(options.absWorkingDir, "native.js"), source);
    await fs.writeFile(
      join(options.absWorkingDir, "app.ts"),
      'import {css} from "@mincho-js/css";' +
        source +
        "export const className=css(" +
        (mode === "scalar" ? "{color:tone}" : "rule") +
        ");"
    );
    const calls: string[] = [];
    const plugins: Plugin[] = redirected
      ? [
          {
            name: "select-palette",
            setup(b) {
              b.onResolve({ filter: /^\.\/palette[.]js$/ }, (args) => {
                calls.push(args.path);
                return { path: join(options.absWorkingDir, "blue.js") };
              });
            }
          }
        ]
      : [];
    const expected = redirected || mode === "initializer" ? "blue" : "red";
    const native = await nativeBuild({
      ...options,
      entryPoints: ["native.js"],
      plugins
    });
    const record = vi.fn();
    expect(exportsOf(native, false, record).color).toBe(expected);
    expect(record).toHaveBeenCalledTimes(init || mode === "getter" ? 1 : 0);
    expect(calls.splice(0)).toEqual(redirected ? [selected] : []);
    const result = nativeBuild({
      ...options,
      plugins: [...minchoEsbuildPlugins(), ...plugins]
    });
    if (mode === "getter")
      await result.then(
        () => {
          throw new Error("accepted an unproven getter replay");
        },
        (error: unknown) =>
          expect(String(error)).toMatch(
            /initializer cannot be safely repeated|Cannot verify.*palette/
          )
      );
    else if (init)
      await result.then(
        (output) => {
          record.mockClear();
          check(output, expected, false, record);
          expect(record).toHaveBeenCalledOnce();
        },
        (error: unknown) =>
          expect(String(error)).toMatch(
            /unproven initialization order.*initialize[.]js/
          )
      );
    else check(await result, expected);
    expect(calls).toEqual(redirected ? [selected] : []);
  });

  it.each([true, false])(
    "matches stock Node symlink winner (%s)",
    async (preserveSymlinks) => {
      const options = {
        ...(await project(
          {
            "shared/palette.js": 'export {color} from "./leaf.js";',
            "shared/leaf.js": red,
            "leaf.js": blue
          },
          "./palette.js"
        )),
        platform: "node" as const,
        preserveSymlinks
      };
      await fs.symlink(
        join(options.absWorkingDir, "shared/palette.js"),
        join(options.absWorkingDir, "palette.js")
      );
      const native = await nativeBuild({
        ...options,
        entryPoints: ["native.js"]
      });
      const expected = preserveSymlinks ? "blue" : "red";
      expect(exportsOf(native).color).toBe(expected);
      check(
        await nativeBuild({ ...options, plugins: minchoEsbuildPlugins() }),
        expected,
        true
      );
    }
  );

  it.each(["project", "cwd"])(
    "resolves a relative resolver-only watch file from absWorkingDir (%s edit)",
    async (edit) => {
      const namesake = join(
        await fixture({ "choice.txt": "first" }),
        "choice.txt"
      );
      const watch = relative(process.cwd(), namesake);
      const root = await fixture({
        [watch]: "first",
        "entry.js": 'export { color } from "./palette.js";',
        "selected.js": blue
      });
      const changed = edit === "project" ? join(root, watch) : namesake;
      const output = join(root, "out.js");
      const pending = buildWithMincho({
        absWorkingDir: root,
        entryPoints: ["entry.js"],
        outfile: "out.js",
        format: "esm",
        plugins: (phase) => [
          {
            name: "select-color",
            setup(b) {
              b.onResolve({ filter: /^\.\/palette\.js$/ }, () => ({
                path: join(root, "selected.js"),
                watchFiles: [watch]
              }));
              if (phase === "analyze")
                b.onEnd(() => fs.writeFile(changed, "second"));
            }
          }
        ]
      });
      if (edit === "project") {
        await expect(pending).rejects.toThrow(
          /changed between passes.*choice\.txt/
        );
        await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        await pending;
        expect(await fs.readFile(output, "utf8")).toContain("blue");
      }
    }
  );

  it.each([false, true])(
    "validates a resolver-only watch file before publication (sharing %s)",
    async (cssChunkSharing) => {
      const options = await project(
        { "palette.js": red, "selected.js": blue, "choice.txt": "first" },
        "./palette.js"
      );
      const root = options.absWorkingDir;
      const choice = join(root, "choice.txt");
      const calls: string[] = [];
      const run = (change: boolean) =>
        buildWithMincho({
          ...options,
          mincho: { experimental: { cssChunkSharing } },
          plugins: (phase) => [
            {
              name: "select-color",
              setup(b) {
                b.onResolve({ filter: /^\.\/palette\.js$/ }, () => {
                  calls.push(phase);
                  return {
                    path: join(root, "selected.js"),
                    watchFiles: [choice]
                  };
                });
                if (change && phase === "analyze")
                  b.onEnd(() => fs.writeFile(choice, "second"));
              }
            }
          ]
        });
      await expect(run(true)).rejects.toThrow(
        /changed between passes.*choice\.txt/
      );
      expect(calls.splice(0)).toEqual(["analyze", "emit"]);
      check(await run(false), "blue");
      expect(calls).toEqual(["analyze", "emit"]);
    }
  );

  it.each([true, false])(
    "links the accepted text leaf (forwarded %s)",
    async (forwarded) => {
      const options = await project(
        {
          "palette.txt": "red",
          "barrel.js": 'export {default as color} from "./palette.txt";'
        },
        "./barrel.js"
      );
      if (!forwarded) {
        const code = 'import color from "./palette.txt";export {color};';
        await fs.writeFile(join(options.absWorkingDir, "native.js"), code);
        await fs.writeFile(
          join(options.absWorkingDir, "app.ts"),
          'import {css} from "@mincho-js/css";' +
            code +
            "export const className=css({color});"
        );
      }
      const calls: string[] = [];
      const plugins = (phase: string): Plugin[] => [
        {
          name: "text",
          setup(b) {
            b.onLoad({ filter: /palette[.]txt$/ }, () => {
              calls.push(phase);
              return loadedModule("blue", "text");
            });
          }
        }
      ];
      const native = await nativeBuild({
        ...options,
        entryPoints: ["native.js"],
        plugins: plugins("native")
      });
      expect(exportsOf(native).color).toBe("blue");
      const result = await buildWithMincho({ ...options, plugins });
      expect(calls).toEqual(["native", "analyze", "emit"]);
      check(result, "blue");
      calls.length = 0;
      const shared = await buildWithMincho({
        ...options,
        plugins,
        mincho: { experimental: { cssChunkSharing: true } }
      });
      check(shared, "blue");
      expect(calls.splice(0)).toEqual(["analyze", "emit"]);
      await expect(
        nativeBuild({
          ...options,
          plugins: [...plugins("direct"), ...minchoEsbuildPlugins()]
        })
      ).rejects.toThrow(
        /CSS dependency .*palette\.txt.*(?:app\.ts|barrel\.js).*using its host loader.*buildWithMincho/
      );
      expect(calls).toEqual(["direct"]);
    }
  );

  it.each(["before", "after"])(
    "rechecks the text loader %s Mincho on every rebuild",
    async (order) => {
      const file = order === "before" ? "palette.txt" : "palette.swatch";
      const loader: NonNullable<BuildOptions["loader"]> = { ".swatch": "text" };
      const options = {
        ...(await project(
          { [file]: "red", "choice.txt": "blue" },
          "./" + file
        )),
        loader
      };
      const root = options.absWorkingDir;
      const use = 'import color from "./' + file + '";export {color};';
      await fs.writeFile(join(root, "native.js"), use);
      await fs.writeFile(
        join(root, "app.ts"),
        'import {css} from "@mincho-js/css";' +
          use +
          "export const className=css({color});"
      );
      const choice = join(root, "choice.txt");
      const calls: string[] = [];
      const caller = (phase: string): Plugin => ({
        name: "text",
        setup(b) {
          b.onLoad({ filter: /palette\.(txt|swatch)$/ }, async () => {
            calls.push(phase);
            const color = await fs.readFile(choice, "utf8");
            if (color === "decline") return;
            return {
              ...loadedModule(color, "text"),
              watchFiles: [choice],
              watchDirs: [root]
            };
          });
        }
      });
      const stock = { ...options, entryPoints: ["native.js"] };
      expect(exportsOf(await nativeBuild(stock)).color).toBe("red");
      check(
        await nativeBuild({ ...options, plugins: minchoEsbuildPlugins() }),
        "red"
      );
      const mincho = minchoEsbuildPlugins();
      const ctx = await context({
        ...options,
        plugins:
          order === "before"
            ? [caller("direct"), ...mincho]
            : [...mincho, caller("direct")]
      });
      try {
        for (const value of ["blue", "green", "decline", "blue"]) {
          await fs.writeFile(choice, value);
          const native = await nativeBuild({
            ...stock,
            plugins: [caller("native")]
          });
          const expected = exportsOf(native).color;
          expect(expected).toBe(value === "decline" ? "red" : value);
          if (value === "decline") check(await ctx.rebuild(), expected);
          else
            await expect(ctx.rebuild()).rejects.toThrow(
              /CSS dependency .*palette.*app\.ts.*using its host loader.*buildWithMincho/
            );
          expect(calls.splice(0)).toEqual(["native", "direct"]);
        }
      } finally {
        await ctx.dispose();
      }
    },
    20_000
  );

  it.each(["direct", "barrel"])(
    "links the winning %s load into shared and fallback CSS",
    async (mode) => {
      const options = await project(
        {
          "a.js": 'export {color,className} from "./app.ts";',
          "b.js": 'export {color,className} from "./app.ts";',
          "barrel.js": 'export {color} from "./palette.js";',
          "palette.js": red
        },
        mode === "direct" ? "./palette.js" : "./barrel.js"
      );
      const calls: string[] = [];
      const plugins = (phase: string): Plugin[] => [
        {
          name: "palette",
          setup(b) {
            b.onLoad({ filter: /palette\.js$/ }, () => {
              calls.push(phase);
              return javascriptModule(blue);
            });
          }
        }
      ];
      const native = await nativeBuild({
        ...options,
        entryPoints: ["native.js"],
        plugins: plugins("native")
      });
      const expected = exportsOf(native).color;
      expect(expected).toBe("blue");
      expect(calls.splice(0)).toEqual(["native"]);
      if (mode === "direct") {
        const enabled = await buildWithMincho({
          ...options,
          plugins,
          mincho: { experimental: { cssChunkSharing: true } }
        });
        check(enabled, expected);
        expect(enabled.minchoCssManifest!.entries["app.cjs"]!.css).toEqual([
          "app.css"
        ]);
        expect(calls.splice(0)).toEqual(["analyze", "emit"]);
      }
      const result = await buildWithMincho({
        ...options,
        plugins,
        outfile: undefined,
        outdir: "out",
        entryPoints: ["a.js", "b.js"],
        mincho: { experimental: { cssChunkSharing: { minBytes: 0 } } }
      });
      expect(calls).toEqual(["analyze", "emit"]);
      const entries = result.minchoCssManifest!.entries;
      const output = (name: string) =>
        result.outputFiles!.find(
          (f) => f.path === join(options.absWorkingDir, "out", name)
        )!.text;
      expect(entries["a.js"]!.css[0]).toContain("mincho-shared-");
      expect(entries["a.js"]!.css[0]).toBe(entries["b.js"]!.css[0]);
      for (const name of ["a.js", "b.js"]) {
        const entry = entries[name]!;
        expectLinkedColor(
          output(name),
          entry.css.map(output).join("\n"),
          expected
        );
        expectLinkedColor(
          output(name),
          output(entry.fallbackCssBundle),
          expected
        );
      }
    }
  );

  it.each(["bare", "registered", "observer", "style only"])(
    "matches native resolver dispatch for %s",
    async (mode) => {
      const spec =
        mode === "registered" || mode === "observer"
          ? "./palette.js"
          : "palette";
      const options = await project(
        { "palette.js": red, "blue.js": blue },
        spec
      );
      if (mode === "style only")
        await fs.writeFile(
          join(options.absWorkingDir, "app.ts"),
          'import {css} from "@mincho-js/css";import {color} from "palette";export const className=css({color});'
        );
      const calls: string[] = [];
      const resolver: Plugin = {
        name: "stable-palette",
        setup(b) {
          b.onResolve({ filter: /palette(?:[.]js)?$/ }, (args) => {
            calls.push(args.path);
            return { path: join(options.absWorkingDir, "blue.js") };
          });
        }
      };
      const native = await nativeBuild({
        ...options,
        entryPoints: ["native.js"],
        plugins: [resolver]
      });
      expect(exportsOf(native).color).toBe("blue");
      expect(calls.splice(0)).toEqual([spec]);
      const result = await nativeBuild({
        ...options,
        plugins: [
          ...(mode === "observer"
            ? [
                {
                  name: "passive",
                  setup(b: import("esbuild").PluginBuild) {
                    b.onEnd(() => {});
                  }
                }
              ]
            : []),
          ...minchoEsbuildPlugins(
            mode === "registered"
              ? { extractCalls: { "other-preset": ["chip"] } }
              : {}
          ),
          resolver
        ]
      });
      if (mode === "style only") {
        const { className } = exportsOf(result);
        const css = result.outputFiles!.find((f) =>
          f.path.endsWith(".css")
        )!.text;
        expect(css).toContain("." + className + " {\n  color: blue;");
        expect(classDeclarationValues(className, css, "color")).toEqual([
          "blue"
        ]);
      } else check(result, "blue");
      expect(calls).toEqual([spec]);
    }
  );

  const env = { NODE_ENV: "production", MARKER: "teal" };
  const aggregate = { "process.env": JSON.stringify(env) };
  const markerOnly = { "process.env": JSON.stringify({ MARKER: "teal" }) };
  const browser = { platform: "browser", define: aggregate } as const;
  it.each([
    ["browser", browser, "development"],
    ["default platform", { define: aggregate }, "development"],
    ["minified", { ...browser, minify: true }, "production"],
    ["partial", { ...browser, minifySyntax: true }, "development"],
    [
      "individual flags",
      {
        ...browser,
        minifySyntax: true,
        minifyWhitespace: true,
        minifyIdentifiers: true
      },
      "production"
    ],
    [
      "global minify with a false subflag",
      { define: markerOnly, minify: true, minifySyntax: false },
      "production"
    ],
    [
      "exact leaf",
      {
        minify: true,
        define: { ...aggregate, "process.env.NODE_ENV": '"development"' }
      },
      "development"
    ],
    [
      "whole process",
      { define: { process: JSON.stringify({ env }) } },
      "production"
    ],
    ["node", { platform: "node", define: aggregate }, "production"]
  ] as const)(
    "matches native environment selection for %s",
    async (_, host, mode) => {
      const root = await fixture({
        "palette.js": `
        const alias = process.env;
        export const direct = process.env.NODE_ENV;
        export const aliased = alias.NODE_ENV;
        export const marker = alias.MARKER;
        export const same = alias === process.env;
        export const color = direct === "production" ? "blue" : "red";`,
        "app.ts": `
        import {css} from "@mincho-js/css";
        import {color, marker} from "./palette.js";
        export * from "./palette.js";
        export const className = css({color, backgroundColor: marker});`
      });
      const options = {
        absWorkingDir: root,
        outfile: "app.cjs",
        bundle: true,
        format: "cjs" as const,
        write: false as const,
        metafile: true,
        logLevel: "silent" as const,
        ...host
      };
      const original = structuredClone(options);
      const stock = exportsOf(
        await nativeBuild({ ...options, entryPoints: ["palette.js"] })
      );
      expect(stock).toMatchObject({
        direct: mode,
        aliased: host.define === markerOnly ? undefined : "production",
        marker: "teal",
        same: true,
        color: mode === "production" ? "blue" : "red"
      });
      const result = await nativeBuild({
        ...options,
        entryPoints: ["app.ts"],
        plugins: minchoEsbuildPlugins()
      });
      expect(options).toEqual(original);
      const app = exportsOf(result);
      expect(app).toMatchObject({ ...stock });
      check(result, stock.color);
      const css = result.outputFiles.find((f) => f.path.endsWith(".css"))!.text;
      expect(
        classDeclarationValues(app.className, css, "background-color")
      ).toEqual([expect.stringMatching(/^(?:teal|#008080)$/)]);
    }
  );

  it.each(["jsx", "nodePaths", "browser"])(
    "matches the native %s winner",
    async (mode) => {
      const options = {
        ...(await project(
          {
            "dep/palette.ts": red,
            "dep/palette.jsx":
              'const React={createElement:()=>"red"};function paint(){return "blue"}export const color=<swatch/>;',
            "dep/tsconfig.json": '{"compilerOptions":{"jsxFactory":"paint"}}',
            "vendor/palette/index.js": blue,
            "env.js":
              'export const color=process.env.NODE_ENV==="production"?"blue":"red";'
          },
          mode === "jsx"
            ? "./dep/palette"
            : mode === "nodePaths"
              ? "./forward.js"
              : "./env.js"
        )),
        ...(mode === "jsx" && { resolveExtensions: [".jsx", ".ts", ".js"] }),
        ...(mode === "nodePaths" && {
          platform: "node" as const,
          nodePaths: ["vendor"]
        }),
        ...(mode === "browser" && { minify: true })
      };
      if (options.nodePaths) {
        // Give native nodePaths a real Node project independent of workspace PnP.
        const root = await fs.mkdtemp(join(tmpdir(), "external-package-"));
        roots.push(root);
        await fs.writeFile(join(root, "package.json"), '{"name":"vendor-app"}');
        await fs.writeFile(
          join(root, "forward.js"),
          'export {color} from "palette";'
        );
        await fs.symlink(
          join(root, "forward.js"),
          join(options.absWorkingDir, "forward.js")
        );
        options.nodePaths = [join(options.absWorkingDir, "vendor")];
      }
      const native = await nativeBuild({
        ...options,
        entryPoints: ["native.js"]
      });
      expect(exportsOf(native).color).toBe("blue");
      check(
        await nativeBuild({ ...options, plugins: minchoEsbuildPlugins() }),
        "blue",
        mode === "nodePaths"
      );
      if (mode === "jsx") check(await buildWithMincho(options), "blue");
    }
  );

  it.each([requests.absolute, "palette"])(
    "does not probe a preceding resolver that bypasses Mincho (%s)",
    async (specifier) => {
      const options = await project(
        { "palette.js": red, "blue.js": blue },
        specifier
      );
      let calls = 0;
      const redirect: Plugin = {
        name: "redirect",
        setup(b) {
          b.onResolve({ filter: /palette(?:\.js)?$/ }, () => {
            calls++;
            return { path: join(options.absWorkingDir, "blue.js") };
          });
        }
      };
      await expect(
        nativeBuild({
          ...options,
          plugins: [redirect, ...minchoEsbuildPlugins()]
        })
      ).rejects.toThrow(
        /Cannot verify the host resolution .*palette.*app\.ts.*buildWithMincho/
      );
      expect(calls).toBe(1);
    }
  );

  it.each(["json", "late", "implicit", "extensionless"] as const)(
    "preserves native %s after an unrelated observer",
    async (mode) => {
      const options = await project(
        {
          [installedPalette]: red,
          "palette.json": '{"color":"red"}',
          "dep/tsconfig.json": '{"compilerOptions":{"jsxFactory":"paint"}}',
          "dep/palette.tsx":
            'const React={createElement:()=>"red"};function paint(){return "blue"}export const color=<swatch/>;'
        },
        mode === "extensionless"
          ? "./dep/palette"
          : mode === "implicit"
            ? "./dep/palette.tsx"
            : requests[mode],
        mode === "json"
      );
      const observer: Plugin = {
        name: "observer",
        setup(b) {
          b.onEnd(() => {});
        }
      };
      if (mode === "extensionless") {
        const calls: string[] = [];
        const decline: Plugin = {
          name: "observe-resolution",
          setup(b) {
            b.onResolve({ filter: /palette$/ }, (args) => {
              calls.push(args.importer);
              return undefined;
            });
          }
        };
        expect(
          exportsOf(
            await nativeBuild({ ...options, entryPoints: ["native.js"] })
          ).color
        ).toBe("blue");
        const result = await nativeBuild({
          ...options,
          plugins: [decline, ...minchoEsbuildPlugins()]
        });
        expect.soft(calls).toEqual([join(options.absWorkingDir, "app.ts")]);
        check(result, "blue");
      }
      check(
        await nativeBuild({
          ...options,
          plugins: [observer, ...minchoEsbuildPlugins()]
        }),
        mode === "implicit" || mode === "extensionless" ? "blue" : "red"
      );
    }
  );
  it.each([
    [false, false],
    [true, false],
    [false, true]
  ] as const)(
    "checks late extensionless JSX selection (redirect %s, directory %s)",
    async (redirect, directory) => {
      const options = await project(
        {
          "dep/tsconfig.json": '{"compilerOptions":{"jsxFactory":"paint"}}',
          [directory ? "dep/index.tsx" : "dep/palette.tsx"]:
            'const React={createElement:()=>"red"};function paint(){return "blue"}export const color=<swatch/>;',
          "other.tsx": 'export const color="green";'
        },
        directory ? "./dep" : "./dep/palette"
      );
      const later: Plugin = {
        name: "later",
        setup(build) {
          build.onResolve({ filter: /(?:palette|dep)$/ }, () =>
            redirect
              ? { path: join(options.absWorkingDir, "other.tsx") }
              : undefined
          );
        }
      };
      const native = await nativeBuild({
        ...options,
        entryPoints: ["native.js"],
        plugins: [later]
      });
      expect(exportsOf(native).color).toBe(redirect ? "green" : "blue");
      const result = nativeBuild({
        ...options,
        plugins: [...minchoEsbuildPlugins(), later]
      });
      if (redirect) check(await result, "green");
      else
        await result.then(
          (output) => check(output, "blue"),
          (error: unknown) =>
            expect(String(error)).toMatch(
              /Cannot verify implicit JSX settings.*dep.*app[.]ts/
            )
        );
    }
  );

  it.each(["", "export const offset=-4;"])(
    "dispatches the forwarded redirect once per importer (%s)",
    async (extra) => {
      const options = await project(
        {
          "palette.js": red,
          "blue.js": blue,
          "barrel.js": 'export {color} from "./palette.js";' + extra
        },
        "./barrel.js"
      );
      const calls: string[] = [];
      const result = await nativeBuild({
        ...options,
        plugins: [
          ...minchoEsbuildPlugins(),
          {
            name: "later",
            setup(b) {
              b.onResolve({ filter: /palette[.]js$/ }, (args) => {
                calls.push(args.importer);
                return { path: join(options.absWorkingDir, "blue.js") };
              });
            }
          }
        ]
      });
      check(result, "blue");
      expect(Object.keys(result.metafile!.inputs)).toContain("blue.js");
      expect(calls).toEqual([join(options.absWorkingDir, "barrel.js")]);
    }
  );

  it.each([false, true])(
    "checks a declined data URL on relink (also intercepts new CSS: %s)",
    async (all) => {
      const options = await project(
        {
          "palette.js": red,
          "barrel.js": 'export {color} from "./palette.js";'
        },
        "./barrel.js"
      );
      const url =
        "data:text/javascript;base64," +
        Buffer.from('export default "ok"').toString("base64");
      await fs.appendFile(
        join(options.absWorkingDir, "app.ts"),
        'export {default as marker} from "' + url + '";'
      );
      const loads: string[] = [];
      const pending = buildWithMincho({
        ...options,
        plugins: (phase) => [
          {
            name: "declining-observer",
            setup(b) {
              b.onLoad(
                { filter: /.*/, ...(!all && { namespace: "dataurl" }) },
                (args) => {
                  if (args.path === url) loads.push(phase);
                  return undefined;
                }
              );
            }
          }
        ]
      });
      if (all) {
        // The late generated stylesheet has no observed caller dispatch.
        await expect(pending).rejects.toThrow(
          /Cannot link an unobserved wrapper input: .*vanilla[.]css/
        );
        return;
      }
      const result = await pending;
      expect(loads).toEqual(["analyze", "emit"]);
      expect(exportsOf(result)).toMatchObject({ marker: "ok" });
      check(result, "red");
    }
  );

  it(
    "tracks native extension priority through a passive plugin on watch",
    () => watchExtensionPriority(false),
    30000
  );
  it(
    "tracks native index priority through a passive plugin on watch",
    () => watchExtensionPriority(true),
    30000
  );

  async function watchExtensionPriority(directory: boolean) {
    const base = directory ? "palette/index" : "palette";
    const options = await project(
      {
        [base + ".js"]: red,
        ...(directory && { "palette/tsconfig.json": "{}" })
      },
      "./palette"
    );
    const results: BuildResult[] = [];
    const ctx = await context({
      ...options,
      plugins: [
        ...minchoEsbuildPlugins(),
        {
          name: "observer",
          setup(b) {
            b.onEnd((result) => {
              results.push(result);
            });
          }
        }
      ]
    });
    const compare = async (expected: string) => {
      const stock = await nativeBuild({
        ...options,
        entryPoints: ["native.js"]
      });
      expect(exportsOf(stock).color).toBe(expected);
      await vi.waitFor(
        () => {
          const latest = results.at(-1)!;
          expect(latest?.errors).toEqual([]);
          check(latest, expected);
        },
        { timeout: 8000 }
      );
    };
    try {
      await ctx.watch();
      await compare("red");
      const winner = join(options.absWorkingDir, base + ".ts");
      await fs.writeFile(winner, blue);
      await compare("blue");
      await fs.rm(winner);
      await compare("red");
    } finally {
      await ctx.dispose();
    }
  }

  it.each([false, true])(
    "preserves JSX selection for a CSS-only import (explicit %s)",
    async (explicit) => {
      const options = await project(
        {
          "dep/tsconfig.json": '{"compilerOptions":{"jsxFactory":"paint"}}',
          "dep/palette.tsx":
            'const React={createElement:()=>"red"};function paint(){return "blue"}export const color=<swatch/>;'
        },
        "./dep/palette.tsx"
      );
      await fs.writeFile(
        join(options.absWorkingDir, "app.ts"),
        'import {css} from "@mincho-js/css";import {color} from "./dep/palette.tsx";export const className=css({color});'
      );
      const calls: unknown[] = [];
      const resolver: Plugin = {
        name: "select-palette",
        setup(b) {
          b.onResolve({ filter: /palette[.]tsx$/ }, (args) => {
            calls.push(args.pluginData);
            if (explicit)
              return { path: join(options.absWorkingDir, "dep/palette.tsx") };
          });
        }
      };
      const result = await nativeBuild({
        ...options,
        plugins: [...minchoEsbuildPlugins(), resolver]
      });
      expect(calls).toEqual([undefined]);
      const { className } = exportsOf(result);
      const css = cssBundleOutput(result);
      expect(css.text).toContain(
        "." + className + " {\n  color: " + (explicit ? "red" : "blue") + ";"
      );
      expect(classDeclarationValues(className, css.text, "color")).toEqual([
        explicit ? "red" : "blue"
      ]);
    }
  );

  it.each(["jsx", "tsx"])(
    "retains native .%s JSX metadata through a passive plugin",
    async (ext) => {
      const options = await project(
        {
          ["dep/palette." + ext]:
            'const React={createElement:()=>"red"};function paint(){return "blue"}export const color=<swatch/>;',
          "dep/tsconfig.json": '{"compilerOptions":{"jsxFactory":"paint"}}'
        },
        "./dep/palette." + ext
      );
      const observer: Plugin = {
        name: "observer",
        setup(b) {
          b.onEnd(() => {});
        }
      };
      const plugins = [...minchoEsbuildPlugins(), observer];
      expect(
        exportsOf(
          await nativeBuild({
            ...options,
            entryPoints: ["native.js"],
            plugins: [observer]
          })
        ).color
      ).toBe("blue");
      check(await nativeBuild({ ...options, plugins }), "blue");
      check(
        await nativeBuild({
          ...options,
          plugins: [observer, ...minchoEsbuildPlugins()]
        }),
        "blue"
      );
      check(
        await nativeBuild({ ...options, plugins, jsxFactory: "paint" }),
        "blue"
      );
      await fs.rm(join(options.absWorkingDir, "dep/tsconfig.json"));
      check(await nativeBuild({ ...options, plugins }), "red");
    },
    20000
  );

  for (const mode of Object.keys(requests) as (keyof typeof requests)[]) {
    it.each(["stock", "direct", "wrapper"])(
      "links " + mode + " input through %s",
      async (host) => {
        const json = mode === "json";
        const options = await project(
          {
            "palette.js": red,
            "blue.js": blue,
            [installedPalette]: red,
            "palette.json": '{"color":"red"}'
          },
          requests[mode],
          json
        );
        const root = options.absWorkingDir;
        const calls: string[] = [];
        const plugins = (phase: string): Plugin[] =>
          host === "stock"
            ? []
            : [
                {
                  name: "palette",
                  setup(b) {
                    if (mode === "absolute") {
                      b.onResolve({ filter: /palette\.js$/ }, (args) => {
                        if (args.path !== join(root, "palette.js")) return;
                        calls.push(phase);
                        return { path: join(root, "blue.js") };
                      });
                    } else {
                      b.onLoad(
                        { filter: /[/\\]palette(?:[/\\]index)?\.(?:js|json)$/ },
                        (args) => {
                          if (
                            mode === "qualified" &&
                            args.suffix !== "?variant"
                          )
                            return;
                          expect(args.pluginData).toBeUndefined();
                          calls.push(phase);
                          return json
                            ? loadedModule('{"color":"blue"}', "json")
                            : javascriptModule(blue);
                        }
                      );
                    }
                  }
                }
              ];
        const native = await nativeBuild({
          ...options,
          entryPoints: ["native.js"],
          plugins: plugins("native")
        });
        const expected = exportsOf(native).color;
        expect(expected).toBe(host === "stock" ? "red" : "blue");
        expect(calls.splice(0)).toEqual(host === "stock" ? [] : ["native"]);
        const mincho = minchoEsbuildPlugins();
        const caller = plugins("direct");
        const pending =
          host === "wrapper"
            ? buildWithMincho({ ...options, plugins })
            : nativeBuild({
                ...options,
                plugins:
                  mode === "late" || mode === "absolute"
                    ? [...mincho, ...caller]
                    : [...caller, ...mincho]
              });
        if (host === "direct" && mode !== "absolute") {
          const outcome = await pending.catch((error: Error) => error);
          if (outcome instanceof Error)
            expect(outcome.message).toMatch(
              /CSS dependency .*palette.*app\.ts.*using its host loader.*buildWithMincho/
            );
          else check(outcome, expected);
        } else {
          const result = await pending;
          if (mode === "absolute")
            expect(Object.keys(result.metafile!.inputs)).toContain(
              host === "stock" ? "palette.js" : "blue.js"
            );
          check(result, expected);
        }
        expect(calls).toEqual(
          host === "wrapper"
            ? ["analyze", "emit"]
            : host === "stock"
              ? []
              : ["direct"]
        );
      }
    );
  }

  it("keeps native evaluation through a barrel with an unrelated loader", async () => {
    const options = await project(
      {
        "palette.js": 'export const color=["red"][0];',
        "barrel.js": 'export {color} from "./palette.js";'
      },
      "./barrel.js"
    );
    const result = await buildWithMincho({
      ...options,
      plugins: () => [
        {
          name: "unrelated",
          setup(build) {
            build.onLoad({ filter: /\.other$/ }, () => undefined);
          }
        }
      ]
    });
    check(result, "red");
  });

  it.each([
    "js",
    "default",
    "omitted",
    "barrel",
    "signed",
    "array",
    "forward",
    "star",
    "extension"
  ] as const)("links the accepted literal leaf (%s)", async (mode) => {
    const loader = mode === "extension" ? { ".js": "ts" as const } : undefined;
    const options = {
      ...(await project(
        {
          "palette.js": red,
          "barrel.js":
            mode === "forward"
              ? 'import {color} from "./palette.js"; export {color};'
              : mode === "star"
                ? 'export * from "./palette.js";'
                : 'export {color} from "./palette.js";' +
                  (mode === "signed"
                    ? "export const offset=-4;"
                    : mode === "array"
                      ? 'export const list=["red"];'
                      : "")
        },
        mode === "signed" ||
          mode === "array" ||
          mode === "barrel" ||
          mode === "star" ||
          mode === "forward"
          ? "./barrel.js"
          : "./palette.js"
      )),
      loader
    };
    const calls: string[] = [];
    const plugins = (phase: string): Plugin[] => [
      {
        name: "leaf",
        setup(b) {
          b.onLoad({ filter: /[/\\]palette\.js$/ }, () => {
            calls.push(phase);
            if (mode === "extension")
              return loadedModule(
                'export const color: string = "blue";',
                "default"
              );
            if (mode === "omitted") return { contents: blue };
            return loadedModule(blue, mode === "default" ? "default" : "js");
          });
        }
      }
    ];
    const native = await nativeBuild({
      ...options,
      entryPoints: ["native.js"],
      plugins: plugins("native")
    });
    expect(exportsOf(native).color).toBe("blue");
    const result = await buildWithMincho({ ...options, plugins });
    if (
      mode === "signed" ||
      mode === "array" ||
      mode === "barrel" ||
      mode === "star" ||
      mode === "forward"
    )
      for (const output of [native, result])
        expect(
          output.metafile!.inputs["barrel.js"]!.imports.map((i) => i.path)
        ).toContain("palette.js");
    expect(calls).toEqual(["native", "analyze", "emit"]);
    check(result, "blue");
  });

  for (const mode of ["stock", "Mincho", "Mincho between resolvers"] as const) {
    it.each(["watchFiles", "watchDirs"] as const)(
      mode + " follows a retained resolver's %s after a true decline",
      async (watch) => {
        const options = await project(
          { "red.js": red, "blue.js": blue },
          "palette"
        );
        const root = options.absWorkingDir;
        const mincho = mode !== "stock";
        const entry = mincho ? "app.ts" : "native.js";
        if (mincho)
          await fs.appendFile(
            join(root, entry),
            'export const independent=css({color:"green"});'
          );
        // Keep the only trigger outside every source and resolution directory.
        const selector = await fs.mkdtemp(join(tmpdir(), "palette-"));
        roots.push(selector);
        const marker = join(selector, "blue");
        const file = watch === "watchFiles";
        if (file) await fs.writeFile(marker, "red");
        const calls: string[] = [];
        const filter = { filter: /^palette$/ };
        let complete: ((result: BuildResult) => void) | undefined;
        const decline: Plugin = {
          name: "decline",
          async setup(b) {
            expect(decline.setup).toBe(setups[0]);
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(winner.setup).toBe(setups[1]);
            b.onResolve(filter, () => {
              calls.push("decline");
              return undefined;
            });
          }
        };
        const winner: Plugin = {
          name: "winner",
          setup(b) {
            expect(winner.setup).toBe(setups[1]);
            b.onResolve(filter, async (args) => {
              calls.push("winner");
              expect(args.importer).toBe(join(root, entry));
              const color = file
                ? await fs.readFile(marker, "utf8")
                : (await fs.readdir(selector)).includes("blue")
                  ? "blue"
                  : "red";
              return {
                path: join(root, color + ".js"),
                ...(file ? { watchFiles: [marker] } : { watchDirs: [selector] })
              };
            });
            b.onEnd((result) => complete?.(result));
          }
        };
        const setups = [decline.setup, winner.setup];
        const ctx = await context({
          ...options,
          entryPoints: [entry],
          plugins:
            mode === "Mincho between resolvers"
              ? [decline, ...minchoEsbuildPlugins(), winner]
              : [...(mincho ? minchoEsbuildPlugins() : []), decline, winner]
        });
        try {
          expect([decline.setup, winner.setup]).toEqual(setups);
          for (const [i, expected] of ["red", "blue", "red"].entries()) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const next = new Promise<BuildResult>((resolve, reject) => {
              complete = resolve;
              timer = setTimeout(
                () =>
                  reject(
                    new Error(
                      `Missing automatic generation ${i + 1} (${expected}), calls: ${calls.join(", ")}`
                    )
                  ),
                8000
              );
            });
            const trigger = async () => {
              if (!i) await ctx.watch();
              else if (file) await replaceFixtureFile(marker, expected);
              else if (i === 1) await fs.writeFile(marker, "");
              else await fs.unlink(marker);
            };
            const [result] = await Promise.all([next, trigger()]).finally(
              () => {
                clearTimeout(timer);
                complete = undefined;
              }
            );
            expect(result.errors).toEqual([]);
            expect(calls).toEqual(
              Array(i + 1)
                .fill(["decline", "winner"])
                .flat()
            );
            expect(
              Object.keys(result.metafile!.inputs).filter((name) =>
                /^(red|blue)\.js$/.test(name)
              )
            ).toEqual([expected + ".js"]);
            if (mincho) {
              const { independent, css } = check(result, expected);
              expect(independent).toMatch(/^[\w-]+$/);
              expect(css).toContain("." + independent + " {\n  color: green;");
            } else expect(exportsOf(result).color).toBe(expected);
          }
        } finally {
          await ctx.dispose();
        }
      },
      30000
    );
  }

  it.each(["first", "both decline", "pathless", "nested", "opaque"] as const)(
    "keeps native resolver dispatch and verifies only shared edges (%s)",
    async (mode) => {
      const options = await project(
        { "palette.js": red, "blue.js": blue },
        "./palette.js"
      );
      const root = options.absWorkingDir;
      const calls: string[] = [];
      const redirect = { path: join(root, "blue.js"), sideEffects: false };
      const resolver = (name: string): Plugin => ({
        name,
        setup(b) {
          b.onResolve(
            { filter: /^\.\/palette\.js$/ },
            async ({ path, ...args }) => {
              calls.push(name);
              if (mode === "nested") {
                // The caller's data and path match, but this query has a
                // different resolveDir. It cannot certify the outer selection.
                if (args.resolveDir !== root) return redirect;
                const probe = await b.resolve(path, {
                  ...args,
                  resolveDir: join(root, "probe")
                });
                expect(probe.path).toBe(redirect.path);
                return { watchFiles: [join(root, "marker")] };
              }
              if (mode === "both decline") return;
              if (name === "first" && mode === "pathless")
                return { watchFiles: [join(root, "marker")] };
              if (name === "first" && mode === "opaque") return;
              return redirect;
            }
          );
        }
      });
      const first = resolver("first");
      const second = resolver("second");
      if (mode === "opaque") Object.freeze(second);
      const plugins = [...minchoEsbuildPlugins(), first, second];
      const expected = mode === "first" || mode === "opaque" ? "blue" : "red";
      const order =
        mode === "nested"
          ? ["first", "first"]
          : mode === "both decline" || mode === "opaque"
            ? ["first", "second"]
            : ["first"];
      // An opaque chain or a non-null pathless result cannot prove the
      // shared selection. Both still have ordinary native import semantics.
      for (const chain of [[first, second], plugins]) {
        const result = await nativeBuild({
          ...options,
          entryPoints: ["native.js"],
          plugins: chain
        });
        expect(exportsOf(result).color).toBe(expected);
        expect(calls.splice(0)).toEqual(order);
      }
      if (mode === "opaque" || mode === "pathless" || mode === "nested") {
        await expect(
          nativeBuild({ ...options, plugins, write: true })
        ).rejects.toThrow(
          /Cannot verify the host resolution .*palette.*app\.ts.*buildWithMincho/
        );
        expect(await fs.readdir(root)).not.toContain("app.cjs");
        expect(await fs.readdir(root)).not.toContain("app.css");
      } else check(await nativeBuild({ ...options, plugins }), expected);
      expect(calls).toEqual(order);
    },
    20000
  );

  it("watches a retained absolute redirect with one resolution per generation", async () => {
    const options = await project(
      { "palette.js": red, "blue.js": blue },
      "<root>/palette.js"
    );
    const selected = join(options.absWorkingDir, "blue.js");
    const results: BuildResult[] = [];
    const calls: string[] = [];
    const ctx = await context({
      ...options,
      plugins: [
        ...minchoEsbuildPlugins(),
        {
          name: "redirect",
          setup(b) {
            b.onResolve({ filter: /palette\.js$/ }, (args) => {
              calls.push(args.importer);
              return { path: selected };
            });
            b.onEnd((result) => {
              results.push(result);
            });
          }
        }
      ]
    });
    try {
      await ctx.watch();
      for (const [i, expected] of ["blue", "red"].entries()) {
        if (i) await replaceFixtureFile(selected, red);
        await vi.waitFor(() => expect(results.length).toBeGreaterThan(i), {
          timeout: 8000
        });
        check(results[i]!, expected);
        expect(calls.splice(0)).toEqual([
          join(options.absWorkingDir, "app.ts")
        ]);
      }
    } finally {
      await ctx.dispose();
    }
  }, 30000);

  for (const mode of [
    "stock",
    "jsxFactory",
    "tsconfigRaw",
    "implicit",
    "resolver"
  ]) {
    it.each(["direct", "wrapper"])(
      "uses " + mode + " JSX semantics through %s",
      async (host) => {
        const config = { compilerOptions: { jsxFactory: "paint" } };
        const options = {
          ...(await project(
            {
              "dep/palette.tsx":
                'const React={createElement:()=>"red"};function paint(){return "blue"}export const color=<swatch/>;',
              ...((mode === "implicit" || mode === "resolver") && {
                "dep/tsconfig.json": JSON.stringify(config)
              })
            },
            "./dep/palette.tsx"
          )),
          ...(mode === "jsxFactory" && { jsxFactory: "paint" }),
          ...(mode === "tsconfigRaw" && { tsconfigRaw: config })
        };
        let resolves = 0;
        const plugins = (): Plugin[] =>
          mode === "resolver"
            ? [
                {
                  name: "select-view",
                  setup(b) {
                    b.onResolve({ filter: /palette\.tsx$/ }, () => {
                      resolves++;
                      return {
                        path: join(options.absWorkingDir, "dep/palette.tsx")
                      };
                    });
                  }
                }
              ]
            : [];
        const expected = exportsOf(
          await nativeBuild({
            ...options,
            entryPoints: ["native.js"],
            plugins: plugins()
          })
        ).color;
        expect(expected).toBe(
          mode === "stock" || mode === "resolver" ? "red" : "blue"
        );
        const tail = host === "direct" ? plugins() : [];
        const original = tail[0]?.setup;
        const result =
          host === "direct"
            ? await nativeBuild({
                ...options,
                plugins: [...minchoEsbuildPlugins(), ...tail]
              })
            : await buildWithMincho({
                ...options,
                ...(mode === "resolver" && { plugins })
              });
        if (original) expect(tail[0]?.setup).toBe(original);
        check(result, expected);
        if (mode === "resolver")
          expect(resolves).toBe(host === "direct" ? 2 : 3);
      }
    );
  }
});
