import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { build, context, type BuildOptions, type BuildResult } from "esbuild";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { expect, vi } from "vitest";
import { minchoEsbuildPlugins } from "./index.js";

const modes = ["watch", "mangle", "configured source"] as const;
const colors = fc.sample(fc.constantFrom("teal", "olive", "coral"), {
  seed: 478,
  numRuns: 1
});
const after = colors[0]!;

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
      "Direct plugin on a file-backed application, private property reads and one automatic watch edit."
  },
  histories: modes,
  label: (mode) => mode,
  model: (mode) =>
    (mode === "watch"
      ? ["red", after]
      : mode === "mangle"
        ? ["red", "blue", "red", "red"]
        : ["red"]
    ).map((color) => ({ host: color, linked: color, alias: "green" })),
  driver: async (mode, observe) => {
    const root = await mkdtemp(join(process.cwd(), ".esbuild-oracle-"));
    const palette = join(root, "palette.js");
    const writeColor = (color: string) =>
      writeFile(
        palette,
        `const palette={ tone_: ${JSON.stringify(color)} };
      export const tone=palette["tone_"] ?? "blue";`
      );
    let ctx: Awaited<ReturnType<typeof context>> | undefined;
    try {
      await writeColor("red");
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
        platform: "node",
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
      if (mode !== "watch") {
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
        mangleProps: /_$/,
        mangleQuoted: true,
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
      for (const [i, color] of ["red", after].entries()) {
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
