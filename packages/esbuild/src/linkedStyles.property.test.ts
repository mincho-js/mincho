import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { build, context, type BuildOptions, type BuildResult } from "esbuild";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { minchoEsbuildPlugins } from "./index.js";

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

function render(result: BuildResult, root: string) {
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
    exports: {} as { host: string; cls: string; aliasClass: string }
  };
  new Function("module", "exports", "require", js)(
    mod,
    mod.exports,
    createRequire(join(root, "entry.cjs"))
  );
  const color = (cls: string) => {
    expect(cls).toMatch(/^[\w-]+$/);
    return new RegExp("\\." + cls + "\\s*\\{[^}]*?\\bcolor:\\s*([\\w-]+)").exec(
      css
    )?.[1];
  };
  return {
    host: mod.exports.host,
    linked: color(mod.exports.cls),
    alias: color(mod.exports.aliasClass)
  };
}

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
