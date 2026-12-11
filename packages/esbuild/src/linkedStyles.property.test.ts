import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { build, context, type BuildOptions, type BuildResult } from "esbuild";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, it, vi } from "vitest";
import { buildWithMincho, minchoEsbuildPlugins } from "./index.js";

const modes = [
  "watch",
  "package watch",
  "mangle",
  "configured source"
] as const;
const colors = fc.sample(fc.constantFrom("teal", "olive", "coral"), {
  seed: 478,
  numRuns: 1
});
const after = colors[0]!;
const browserHistory = ["blue", "green", "blue"];

interface FixtureCssNode {
  type: string;
  name?: string;
  selectors?: string[];
  nodes?: FixtureCssNode[];
  prop?: string;
  value?: string;
}

// Resolve the parser through the workspace's declared Vite dependency.
const { parse: parseFixtureCss } = createRequire(
  createRequire(resolve("package.json")).resolve("vite/package.json")
)("postcss") as { parse: (css: string) => FixtureCssNode };

function classColors(cls: unknown, css: string) {
  expect(cls).toMatch(/^[\w-]+$/);
  const colors: string[] = [];
  let conditionalColor = false;
  function visit(node: FixtureCssNode, unconditional: boolean) {
    if (node.type === "root") {
      node.nodes?.forEach((child) => visit(child, unconditional));
    } else if (node.type === "atrule") {
      node.nodes?.forEach((child) =>
        visit(child, unconditional && node.name?.toLowerCase() === "layer")
      );
    } else if (node.type === "rule") {
      const matches = node.selectors?.includes(`.${cls}`);
      for (const child of node.nodes ?? []) {
        if (
          matches &&
          child.type === "decl" &&
          child.prop === "color" &&
          typeof child.value === "string"
        ) {
          if (unconditional) colors.push(child.value);
          else conditionalColor = true;
        }
        visit(child, false);
      }
    }
  }
  visit(parseFixtureCss(css), true);
  return conditionalColor ? [] : colors;
}

it("collects only direct unconditional class colors", () => {
  expect(classColors("token", ".token { color: red; }")).toEqual(["red"]);
  expect(
    classColors("token", "@layer base { .peer,.token { color: red; } }")
  ).toEqual(["red"]);
  for (const css of [
    ".parent .token { color: red; }",
    ".parent { .token { color: red; } }",
    ".token { @supports (display: grid) { color: red; } }",
    ".token:hover { color: red; }",
    "@media not all { .token { color: red; } }",
    ".token { color: red; } @media not all { .token { color: blue; } }",
    ".token { background-color: red; }"
  ]) {
    expect(classColors("token", css)).toEqual([]);
  }
  expect(classColors("token", ".token { color: red; color: blue; }")).toEqual([
    "red",
    "blue"
  ]);
});

function render<Host = string>(result: BuildResult, root: string) {
  if (result.errors.length)
    throw new Error(result.errors.map((e) => e.text).join("\n"));
  const js = result.outputFiles!.find((f) => f.path.endsWith(".cjs"))!.text;
  const entry = Object.values(result.metafile!.outputs).find(
    (output) => output.entryPoint
  );
  expect(entry?.cssBundle).toBeTruthy();
  const css = result.outputFiles!.find(
    (file) => file.path === resolve(root, entry!.cssBundle!)
  )!.text;
  const mod = {
    exports: {} as { host: Host; cls: string; aliasClass: string }
  };
  new Function("module", "exports", "require", js)(
    mod,
    mod.exports,
    createRequire(join(root, "entry.cjs"))
  );
  const color = (cls: string) => {
    const colors = classColors(cls, css);
    return colors.length === 1 ? colors[0] : undefined;
  };
  return {
    host: mod.exports.host,
    linked: color(mod.exports.cls),
    alias: color(mod.exports.aliasClass)
  };
}

function watchColors(
  root: string,
  results: BuildResult[],
  file: string,
  source: (color: string) => string
) {
  let cursor = 0;
  let previous: ReturnType<typeof render> | undefined;
  return async (color: string) => {
    let start = 0;
    if (previous) {
      // Publish a complete file. Only events after this edit can confirm it.
      await writeFile(file + ".next", source(color));
      start = results.length;
      await rename(file + ".next", file);
    }
    const expected = { host: color, linked: color, alias: "green" };
    previous = await vi.waitUntil(
      () => {
        let match: ReturnType<typeof render> | undefined;
        while (cursor < results.length) {
          const index = cursor++;
          const actual = render(results[index]!, root);
          // Only a repeat of the last verified build can be skipped.
          if (!match && isDeepStrictEqual(actual, previous)) continue;
          expect(actual).toEqual(expected);
          if (index >= start) match = actual;
        }
        return match;
      },
      { timeout: 8000 }
    );
    return previous;
  };
}

const capturedRules = [
  {
    name: "links captured CSS keys and replayed writes",
    body: `const constant = { color: "red" };
      export const cls = css(constant);
      const rule = { color: "red" };
      rule.color = "blue";
      export const aliasClass = css(rule);
      export const host = constant["color"] ?? "renamed";`,
    expected: { host: "renamed", linked: "red", alias: "blue" }
  },
  {
    name: "preserves a const alias and mangles ordinary JS",
    body: `const rule = { color: "red" }, alias = rule;
      export const cls = css(rule);
      export const aliasClass = css(alias);
      export const host = [rule.color, rule["color"] ?? "missing"];`,
    expected: { host: ["red", "missing"], linked: "red", alias: "red" }
  },
  {
    name: "reads a const alias before and after a scalar write",
    body: `const rule = { color: "red" }, alias = rule;
      export const cls = css(alias);
      const before = rule.color, quoted = rule["color"];
      alias.color = "blue";
      export const aliasClass = css(alias);
      const after = alias.color;
      export const host = [before, quoted ?? "missing", after];`,
    expected: { host: ["red", "missing", "blue"], linked: "red", alias: "blue" }
  }
];

it.each(
  capturedRules.flatMap((fixture) =>
    ["direct", "wrapper"].map((api) => ({ ...fixture, api }))
  )
)(
  "$name through the $api API",
  async ({ api, body, expected }) => {
    const root = await mkdtemp(join(process.cwd(), ".mangle-"));
    try {
      await writeFile(
        join(root, "entry.js"),
        `import { css } from "@mincho-js/css";${body}`
      );
      const options = {
        absWorkingDir: root,
        entryPoints: ["entry.js"],
        bundle: true,
        platform: "node",
        format: "cjs",
        outfile: "out.cjs",
        write: false,
        metafile: true,
        logLevel: "silent",
        mangleProps: /^color$/,
        mangleCache: { color: "zzdecl" }
      } satisfies BuildOptions;
      const mincho = { optimizationMode: "development" } as const;
      const result =
        api === "direct"
          ? await build({ ...options, plugins: minchoEsbuildPlugins(mincho) })
          : await buildWithMincho({ ...options, mincho });
      expect(render<string | string[]>(result, root)).toEqual(expected);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000
);

it.each(["direct", "wrapper"])(
  "preserves CSS keys and mangles ordinary properties through the %s API",
  async (api) => {
    const root = await mkdtemp(join(process.cwd(), ".mangle-"));
    try {
      await writeFile(
        join(root, "palette.js"),
        `const palette = { color: "red", tone_: "blue" };
         export const tone = Object.hasOwn(palette, "zzdecl")
           ? palette["tone_"] ?? "purple"
           : palette.color;`
      );
      await writeFile(
        join(root, "entry.js"),
        `import { css as paint } from "@mincho-js/css";
         import { tone as color } from "./palette.js";
         export { color as host };
         export const cls = paint({ color });
         export const aliasClass = paint({ "color": "green" });`
      );
      // Reserving "color" globally would leave the selected value red.
      for (const mangleQuoted of [false, true]) {
        const options: Omit<BuildOptions, "plugins"> = {
          absWorkingDir: root,
          entryPoints: ["entry.js"],
          bundle: true,
          platform: "node",
          format: "cjs",
          outfile: "out.cjs",
          write: false,
          metafile: true,
          logLevel: "silent",
          mangleProps: /^(color|tone_)$/,
          mangleCache: { color: "zzdecl", tone_: "zzvalue" },
          mangleQuoted
        };
        const mincho = { optimizationMode: "development" } as const;
        const result =
          api === "direct"
            ? await build({ ...options, plugins: minchoEsbuildPlugins(mincho) })
            : await buildWithMincho({ ...options, mincho });
        const expected = mangleQuoted ? "blue" : "purple";
        expect(render(result, root)).toEqual({
          host: expected,
          linked: expected,
          alias: "green"
        });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000
);

oracleProperty({
  id: "esbuild-linked-style",
  owns: ["src/plugin.ts", "src/assets.ts"],
  law: {
    statement:
      "The exported class selects the color computed by the host's chosen script transform. An ordered write through an alias reaches its class on every build.",
    authority:
      "Native esbuild property mangling and watch semantics, and Mincho CSS extraction.",
    limits:
      "Direct plugin on a file-backed application, private property reads and automatic edits to a selected script."
  },
  histories: modes,
  label: (mode) => mode,
  model: (mode) =>
    (mode === "package watch"
      ? browserHistory
      : mode === "watch"
        ? ["red", after]
        : mode === "mangle"
          ? ["red", "blue", "red", "red"]
          : ["red"]
    ).map((color) => ({ host: color, linked: color, alias: "green" })),
  driver: async (mode, observe) => {
    const root = await mkdtemp(join(process.cwd(), ".esbuild-oracle-"));
    const palette = join(root, "palette.js");
    const pkg =
      mode === "package watch"
        ? await mkdtemp(join(tmpdir(), "watch-palette-"))
        : undefined;
    const writeColor = (color: string) =>
      writeFile(
        pkg ? join(pkg, "browser.js") : palette,
        `const palette={ tone_: ${JSON.stringify(color)} };
      export const tone=palette["tone_"] ?? "blue";`
      );
    let ctx: Awaited<ReturnType<typeof context>> | undefined;
    try {
      if (pkg) {
        await Promise.all([
          writeFile(
            join(pkg, "package.json"),
            JSON.stringify({
              name: "watch-palette",
              exports: "./index.js",
              browser: { "./base.js": "./browser.js" }
            })
          ),
          writeFile(
            join(pkg, "palette.js"),
            'export {tone} from "watch-palette"'
          ),
          writeFile(join(pkg, "index.js"), 'export {tone} from "./base.js"'),
          writeFile(join(pkg, "base.js"), 'export const tone="red"'),
          symlink(join(pkg, "palette.js"), palette)
        ]);
      }
      await writeColor(pkg ? "blue" : "red");
      const custom = mode === "configured source";
      await writeFile(
        join(root, "preset.js"),
        'export {css} from "@mincho-js/css";'
      );
      await writeFile(
        join(root, "entry.ts"),
        `import {css} from "${custom ? "test-preset" : "@mincho-js/css"}";
        import {tone} from "./palette.js";
        export {tone as host};
        export const cls=css({color:tone});
        ${mode === "watch" ? 'const rule={color:"red"}, alias=rule, changed=(alias.color="green");' : 'const rule={color:"green"};'}
        export const aliasClass=css(rule);`
      );
      const options: BuildOptions = {
        absWorkingDir: root,
        entryPoints: ["entry.ts"],
        alias: custom ? { "test-preset": join(root, "preset.js") } : undefined,
        bundle: true,
        outfile: "out.cjs",
        write: false,
        metafile: true,
        format: "cjs",
        platform: pkg ? "browser" : "node",
        logLevel: "silent",
        plugins: minchoEsbuildPlugins(
          custom
            ? {
                jsxCssProp: { importSource: "test-preset" },
                optimize: { staticRecipes: false, runtimeCodegen: false }
              }
            : {}
        )
      };
      if (!pkg && mode !== "watch") {
        // Keep the same entry and filesystem cache as the host options change.
        const transforms: BuildOptions[] =
          mode === "mangle"
            ? [
                {},
                { mangleProps: /_$/ },
                { mangleProps: /_$/, reserveProps: /^tone_$/ },
                { mangleProps: /_$/, mangleCache: { tone_: false } }
              ]
            : [{}];
        for (const transform of transforms)
          observe(
            "build",
            render(await build({ ...options, ...transform }), root)
          );
        return;
      }
      const results: BuildResult[] = [];
      ctx = await context({
        ...options,
        ...(!pkg && { mangleProps: /_$/, mangleQuoted: true }),
        plugins: [
          ...options.plugins!,
          {
            name: "observe-outputs",
            setup(b) {
              b.onEnd((result) => {
                results.push(result);
              });
            }
          }
        ]
      });
      await ctx.watch();
      for (const [i, color] of (pkg
        ? browserHistory
        : ["red", after]
      ).entries()) {
        if (i) await writeColor(color);
        await vi.waitFor(() => expect(results.length).toBeGreaterThan(i), {
          timeout: 8000
        });
        observe("build", render(results[i]!, root));
      }
    } finally {
      try {
        await ctx?.dispose();
      } finally {
        await rm(root, { recursive: true, force: true });
        if (pkg) await rm(pkg, { recursive: true, force: true });
      }
    }
  },
  check: (_mode, t, expected) =>
    differs(
      "build",
      "linked output",
      t.map((e) => e.value),
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "child ignores host property mangling",
      history: { enumerated: "mangle" },
      law: "linked output",
      corrupt: (t) =>
        t.map((e) => ({
          ...e,
          value: { ...(e.value as object), linked: "red" }
        }))
    }
  ]
});

it.each([
  "define",
  "package",
  "disabled",
  "bare disabled",
  "trace",
  "trace replaced"
] as const)(
  "links the exported class to the host %s selection",
  async (mode) => {
    const root = await mkdtemp(join(process.cwd(), ".linked-host-"));
    // A separate package scope lets stock esbuild resolve the self-reference
    // while the application keeps its workspace PnP dependencies.
    const packageRoot = await mkdtemp(join(tmpdir(), "linked-palette-"));
    const disabled = mode === "disabled" || mode === "bare disabled";
    const pkg = disabled
      ? join(packageRoot, "node_modules", "linked-host")
      : packageRoot;
    try {
      await mkdir(pkg, { recursive: true });
      if (mode === "bare disabled") {
        const dependency = join(packageRoot, "node_modules", "bare-tone");
        await mkdir(dependency, { recursive: true });
        await writeFile(
          join(dependency, "package.json"),
          '{"name":"bare-tone","main":"index.js"}'
        );
        await writeFile(join(dependency, "index.js"), 'exports.tone="red"');
      }
      await writeFile(join(root, "package.json"), '{"name":"linked-app"}');
      await symlink(join(pkg, "palette.js"), join(root, "palette.js"));
      await Promise.all(
        Object.entries({
          "package.json": JSON.stringify({
            name: "linked-host",
            ...(disabled && {
              browser: {
                [mode === "disabled" ? "./base.mjs" : "bare-tone"]: false
              }
            }),
            exports: {
              browser: "./browser.js",
              node: "./node.js",
              default: "./other.js"
            }
          }),
          "browser.js":
            mode === "bare disabled"
              ? 'import * as p from "bare-tone"; export const tone=p.tone ?? "purple"'
              : mode === "disabled"
                ? 'import * as p from "./base.mjs"; export const tone=p.tone ?? "purple"'
                : 'export const tone="blue"',
          "base.mjs": 'export const tone="red"',
          "node.js": 'export const tone="red"',
          "other.js": 'export const tone="gray"',
          "palette.js":
            mode === "define"
              ? 'export const tone=typeof APP_COLOR==="undefined" ? "red" : APP_COLOR'
              : 'export {tone} from "linked-host"',
          "entry.ts": `import {css} from "@mincho-js/css";
          import {tone} from "./palette.js";
          export {tone as host};
          export const cls=css({color:tone});
          export const aliasClass=css({color:"green"});`
        }).map(([file, contents]) =>
          writeFile(join(file === "entry.ts" ? root : pkg, file), contents)
        )
      );
      const histories: [BuildOptions, string][] =
        mode === "define"
          ? [
              [{}, "red"],
              [{ define: { APP_COLOR: '"blue"' } }, "blue"],
              [{}, "red"]
            ]
          : [
              [{}, disabled ? "purple" : "blue"],
              [{ platform: "node" }, "red"],
              [{}, disabled ? "purple" : "blue"]
            ];
      for (const [selection, expected] of histories) {
        const options: BuildOptions = {
          absWorkingDir: root,
          outfile: "out.cjs",
          bundle: true,
          format: "cjs",
          external: ["@mincho-js/css"],
          metafile: true,
          write: false,
          logLevel: "silent",
          ...selection
        };
        const calls: string[] = [];
        const trace: NonNullable<BuildOptions["plugins"]> = mode.startsWith(
          "trace"
        )
          ? [
              {
                name: "trace-palette",
                setup(build) {
                  if (mode === "trace replaced")
                    build.onLoad(
                      { filter: /(?:browser|node)[.]js$/ },
                      (args) => {
                        if (args.pluginData?.label !== "palette") return;
                        calls.push("replace");
                        return {
                          contents: 'export const tone="amber"',
                          loader: "js"
                        };
                      }
                    );
                  build.onResolve({ filter: /^linked-host$/ }, (args) => {
                    calls.push(args.kind);
                    return {
                      path: join(
                        pkg,
                        expected === "blue" ? "browser.js" : "node.js"
                      ),
                      pluginData: { label: "palette" }
                    };
                  });
                }
              }
            ]
          : [];
        const native = await build({
          ...options,
          entryPoints: ["palette.js"],
          plugins: trace
        });
        if (mode === "trace")
          expect(calls.splice(0)).toEqual(["import-statement"]);
        const mod = { exports: {} as { tone: string } };
        new Function("module", native.outputFiles![0].text)(mod);
        expect(mod.exports.tone).toBe(
          mode === "trace replaced" ? "amber" : expected
        );
        if (mode === "trace replaced")
          expect(calls.splice(0)).toEqual(["import-statement", "replace"]);
        const pending = build({
          ...options,
          entryPoints: ["entry.ts"],
          plugins: [...trace, ...minchoEsbuildPlugins()]
        });
        if (mode === "trace replaced") {
          await expect(pending).rejects.toThrow("using its host loader");
          expect(calls.filter((call) => call === "replace")).toHaveLength(1);
          expect(calls.indexOf("import-statement")).toBeLessThan(
            calls.indexOf("replace")
          );
          continue;
        }
        const result = await pending;
        if (mode === "trace") expect(calls.length).toBeGreaterThan(0);
        if (mode === "package") {
          const selectedFile = join(
            pkg,
            expected === "blue" ? "browser.js" : "node.js"
          );
          for (const output of [native, result]) {
            const inputs = Object.keys(output.metafile!.inputs).map((file) =>
              resolve(root, file)
            );
            expect(
              inputs.filter((file) =>
                ["browser.js", "node.js", "other.js"].some(
                  (name) => file === join(pkg, name)
                )
              )
            ).toEqual([selectedFile]);
          }
        }
        expect
          .soft(render(result, root))
          .toEqual({ host: expected, linked: expected, alias: "green" });
      }
    } finally {
      await Promise.all(
        [root, packageRoot].map((dir) =>
          rm(dir, { recursive: true, force: true })
        )
      );
    }
  },
  30_000
);

it.each(["browser", "node", "both browser first", "both node first"] as const)(
  "links application package imports with %s conditions",
  async (mode) => {
    const root = await mkdtemp(join(process.cwd(), ".esbuild-imports-"));
    try {
      const expected =
        mode === "node" || mode === "both node first" ? "red" : "blue";
      const branches =
        mode === "both node first"
          ? { node: "./red.js", browser: "./blue.js" }
          : { browser: "./blue.js", node: "./red.js" };
      await Promise.all(
        Object.entries({
          "package.json": JSON.stringify({
            name: "app",
            imports: { "#tone": branches }
          }),
          "palette.js": 'export {tone} from "#tone";',
          "blue.js": 'export const tone="blue";',
          "red.js": 'export const tone="red";',
          "entry.ts": `import {css} from "@mincho-js/css";
          import {tone} from "./palette.js";
          export {tone as host};
          export const cls=css({color:tone}), aliasClass=css({color:"green"});`
        }).map(([file, source]) => writeFile(join(root, file), source))
      );
      const options = {
        absWorkingDir: root,
        entryPoints: ["entry.ts"],
        outfile: "out.cjs",
        bundle: true,
        format: "cjs",
        platform: mode === "node" ? "node" : "browser",
        ...(mode.startsWith("both") && { conditions: ["node", "browser"] }),
        external: ["@mincho-js/css"],
        metafile: true,
        write: false
      } satisfies BuildOptions;
      const native = await build({ ...options, entryPoints: ["palette.js"] });
      const mod = { exports: {} as { tone: string } };
      new Function("module", native.outputFiles![0].text)(mod);
      expect(mod.exports.tone).toBe(expected);
      for (const result of [
        await build({ ...options, plugins: minchoEsbuildPlugins() }),
        await buildWithMincho(options)
      ]) {
        for (const output of [native, result]) {
          expect(
            Object.keys(output.metafile!.inputs).filter(
              (file) => file === "blue.js" || file === "red.js"
            )
          ).toEqual([expected + ".js"]);
        }
        expect
          .soft(render(result, root))
          .toEqual({ host: expected, linked: expected, alias: "green" });
      }
      if (mode === "browser") {
        const results: BuildResult[] = [];
        const direct = { ...options, plugins: minchoEsbuildPlugins() };
        const ctx = await context({
          ...direct,
          plugins: [
            ...direct.plugins,
            {
              name: "observe-watch",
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
          const next = watchColors(
            root,
            results,
            join(root, "blue.js"),
            (color) => `export const tone="${color}";`
          );
          for (const [i, color] of ["blue", "teal", "blue"].entries()) {
            const watched = await next(color);
            if (i) expect(render(await build(direct), root)).toEqual(watched);
          }
        } finally {
          await ctx.dispose();
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000
);
