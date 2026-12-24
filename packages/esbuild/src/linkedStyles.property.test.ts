import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { build, context, type BuildOptions, type BuildResult } from "esbuild";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { buildWithMincho, minchoEsbuildPlugins } from "./index.js";

const modes = ["watch", "mangle", "configured source"] as const;
const colors = fc.sample(fc.constantFrom("teal", "olive", "coral"), {
  seed: 478,
  numRuns: 1
});
const after = colors[0]!;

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
