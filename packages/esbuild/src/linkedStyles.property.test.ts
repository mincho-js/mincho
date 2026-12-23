import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import {
  build,
  context,
  transformSync,
  type BuildOptions,
  type BuildResult
} from "esbuild";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect, it, vi } from "vitest";
import { vanillaExtractPlugin } from "@vanilla-extract/esbuild-plugin";
import {
  buildWithMincho,
  minchoEsbuildPlugin,
  minchoEsbuildPlugins
} from "./index.js";

const modes = [
  "watch",
  "extension watch",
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

function entryExports(js: string, root: string) {
  const mod = { exports: {} as Record<string, unknown> };
  new Function("module", "exports", "require", js)(
    mod,
    mod.exports,
    createRequire(join(root, "entry.cjs"))
  );
  return mod.exports;
}

function linkedEntry(result: BuildResult, root: string) {
  if (result.errors.length)
    throw new Error(result.errors.map((e) => e.text).join("\n"));
  const [entry, output] = Object.entries(result.metafile!.outputs).find(
    ([file, out]) => file.endsWith(".cjs") && out.entryPoint
  )!;
  expect(output.cssBundle).toBeTruthy();
  const read = (path: string) =>
    result.outputFiles!.find((file) => file.path === resolve(root, path))!.text;
  return { app: entryExports(read(entry), root), css: read(output.cssBundle!) };
}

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

function render(result: BuildResult, root: string) {
  const { app, css } = linkedEntry(result, root);
  const color = (cls: unknown) => {
    const colors = classColors(cls, css);
    return colors.length === 1 ? colors[0] : undefined;
  };
  return {
    host: app.host,
    linked: color(app.cls),
    alias: color(app.aliasClass)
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

async function checkComputedColors(
  root: string,
  css: string,
  classes: string[],
  expected: string[]
) {
  const binary = process.env.MINCHO_BROWSER_BINARY;
  if (!binary) return;
  const profile = await mkdtemp(join(tmpdir(), "mincho-colors-"));
  try {
    const page = join(root, "colors.html");
    await writeFile(join(root, "linked.css"), css);
    await writeFile(
      page,
      `<!doctype html><link rel="stylesheet" href="linked.css">
      <body style="color:rgb(1, 2, 3)"><p></p><script>
        const el = document.querySelector("p");
        document.body.dataset.colors = ${JSON.stringify(classes)}.map(cls => {
          el.className = cls;
          return getComputedStyle(el).color;
        }).join("|");
      </script>`
    );
    const dom = execFileSync(
      binary,
      [
        "--headless",
        "--disable-gpu",
        "--no-first-run",
        "--disable-background-networking",
        "--user-data-dir=" + profile,
        "--dump-dom",
        pathToFileURL(page).href
      ],
      { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] }
    );
    expect(/data-colors="([^"]+)"/.exec(dom)?.[1].split("|")).toEqual(
      expected.map((color) =>
        color === "red" ? "rgb(255, 0, 0)" : "rgb(0, 0, 255)"
      )
    );
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}

function buildCapturedEntry(
  api: string,
  root: string,
  mangling: Pick<BuildOptions, "mangleProps" | "mangleQuoted"> = {}
) {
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
    ...mangling
  } satisfies BuildOptions;
  const mincho = { optimizationMode: "development", cache: false } as const;
  return api === "direct"
    ? build({ ...options, plugins: minchoEsbuildPlugins(mincho) })
    : buildWithMincho({ ...options, mincho });
}

it.each(["direct", "wrapper"])(
  "links captured CSS keys and replayed writes through the %s API",
  async (api) => {
    const root = await mkdtemp(join(process.cwd(), ".mangle-"));
    try {
      const body = `
        const rule = { color: "red" }, alias = rule;
        export const direct = css(rule);
        export const throughAlias = css(alias);
        const list = { color: "red" }, spreadRule = { color: "red" }, inner = { color: "red" };
        export const array = css([list]);
        export const spread = css({ ...spreadRule });
        export const combo = css([{ ...inner }]);
        export const host = [rule.color, rule["color"] ?? "missing", alias.color];
        alias.color = "blue";
        export const after = css(rule);
        export const afterAlias = css([alias]);
        export const final = [rule.color, alias["color"] ?? "missing"];
        const rules = [{ "color": "red" }];
        export const beforePlain = css(rules);
        rules[0] = { color: "blue" };
        export const afterPlain = css(rules);
        export const plainHost = [rules[0].color, rules[0]["color"] ?? "missing"];
        export const plainKeys = Object.keys(rules[0]);
        const styles = [{ color: "red" }], selected = styles;
        export const before = css(styles);
        selected[0] = { color: "blue" };
        export const current = css(styles);
        export const member = css(selected[0]);
        export const quoted = css(selected["0"]);
        export const literal = css({ color: "blue" });
        export const memberHost = selected[0].color;
        export const memberKeys = Object.keys(selected[0]);
        const entries = [{ color: "red" }];
        const len = entries.length;
        export const beforeQuoted = css(entries);
        entries[0] = { "color": "blue" };
        export const afterQuoted = css(entries);
        export const replaced = css(entries[0]);
        export const size = css({ zIndex: len });
        const nested = [{ "_hover": { color: "red" } }];
        export const observed = css([nested[0], { color: nested[0]._hover ? "red" : "blue" }]);
        export const observedHost = !!nested[0]._hover;`;
      await writeFile(
        join(root, "entry.js"),
        'import { css } from "@mincho-js/css";' + body
      );
      const mangleProps = /^(color|_hover)$/;
      const native = entryExports(
        transformSync("const css = x => x;" + body, {
          format: "cjs",
          mangleProps
        }).code,
        root
      );
      const { app, css } = linkedEntry(
        await buildCapturedEntry(api, root, { mangleProps }),
        root
      );
      const control =
        api === "direct" &&
        linkedEntry(await buildCapturedEntry(api, root), root);
      expect(native.host).toEqual(["red", "missing", "red"]);
      expect(app.host).toEqual(native.host);
      expect(app.final).toEqual(native.final);
      expect(native.plainHost).toEqual(["blue", "missing"]);
      expect(app.plainHost).toEqual(native.plainHost);
      expect(app.plainKeys).toEqual([expect.stringMatching(/^.{1,4}$/)]);
      expect(app.memberHost).toBe("blue");
      expect(app.memberKeys).toEqual([expect.stringMatching(/^.{1,4}$/)]);
      expect(native.observedHost).toBe(false);
      expect(app.observedHost).toBe(native.observedHost);
      expect(css).toContain(`.${app.size} {\n  z-index: 1;\n}`);
      expect(css).toContain(`.${app.observed} {\n  color: blue;\n}`);
      expect(css).toContain(`.${app.observed}:hover {\n  color: red;\n}`);
      if (control) {
        expect(control.app.memberHost).toBe("blue");
        expect(control.app.memberKeys).toEqual(["color"]);
        expect(control.app.observedHost).toBe(true);
        expect(control.css).toContain(
          `.${control.app.observed} {\n  color: red;\n}`
        );
      }
      const colors = {
        direct: "red",
        throughAlias: "red",
        array: "red",
        spread: "red",
        combo: "red",
        after: "blue",
        afterAlias: "blue",
        beforePlain: "red",
        afterPlain: "blue",
        before: "red",
        current: "blue",
        beforeQuoted: "red",
        afterQuoted: "blue",
        member: "blue",
        quoted: "blue",
        replaced: "blue",
        literal: "blue"
      };
      const classes: string[] = [];
      for (const [name, color] of Object.entries(colors)) {
        const cls = app[name];
        if (typeof cls !== "string") throw new Error("Missing class " + name);
        expect(cls).toMatch(/^[\w-]+$/);
        classes.push(cls);
        if (control) expect(control.app[name]).toBe(cls);
        for (const sheet of control ? [control.css, css] : [css]) {
          const declarations = [
            ...sheet.matchAll(
              new RegExp("\\." + cls + "\\s*\\{([^}]+)\\}", "g")
            )
          ].map((match) => match[1]!.trim());
          expect(declarations, name).toEqual(["color: " + color + ";"]);
          expect(classColors(cls, sheet), name).toEqual([color]);
        }
      }
      await checkComputedColors(root, css, classes, Object.values(colors));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  45_000
);

for (const api of ["direct", "wrapper"]) {
  it.each([
    [
      "saved quoted rule",
      `const rules = [{ "color": "red" }];
       const prior = rules[0];
       const list = [prior, { padding: 4 }];`,
      " {\n  color: red;\n  padding: 4px;\n}"
    ],
    [
      "nested quoted spread",
      `const base = { "color": "red" };
       const list = [{ _hover: { ...base } }];`,
      ":hover {\n  color: red;\n}"
    ],
    [
      "nested literal replacement",
      `const list = [{ _hover: { color: "red" } }];
       list[0] = { _hover: { "color": "blue" } };
       list[0]._hover = { color: "green" };`,
      ":hover {\n  color: green;\n}"
    ],
    [
      "displaced computed publication",
      `const list = [{ color: "red" }];
       const i = 0;
       export const first = css(list[i]);
       list[0] = { "color": "blue" };`,
      undefined
    ],
    [
      "retained assignment",
      `const list = [{ _hover: { color: "red" } }];
       const saved = list[0] = { _hover: { "color": "blue" } };
       saved._hover = { color: "green" };`,
      undefined
    ],
    [
      "computed observation",
      `const list = [{ _hover: { color: "red" } }];
       list[0] = { _hover: { "color": "blue" } };
       list[0]._hover = { color: "green" };
       const i = 0;
       export const observed = css({ color: list[i]._hover.color });`,
      undefined
    ]
  ] as const)(
    `links captured CSS keys through the ${api} API for %s`,
    async (_, setup, expected) => {
      const root = await mkdtemp(join(process.cwd(), ".mangle-"));
      try {
        await writeFile(
          join(root, "entry.js"),
          `import { css } from "@mincho-js/css";${setup} export const cls = css(list);`
        );
        const result = buildCapturedEntry(api, root, {
          mangleProps: /^color$/,
          mangleQuoted: false
        });
        if (expected === undefined) {
          await expect(result).rejects.toThrow(
            /Cannot preserve CSS key "color" on list/
          );
          return;
        }
        const { app, css } = linkedEntry(await result, root);
        expect(app.cls).toMatch(/^[\w-]+$/);
        expect(css).toContain(`.${app.cls}${expected}`);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );
}

it.each(["direct", "wrapper"])(
  "preserves native quoted index selection and CSS declaration order through the %s API",
  async (api) => {
    const root = await mkdtemp(join(process.cwd(), ".mangle-"));
    try {
      const body = `
        const list = [{ margin: "1px", marginLeft: "2px" }];
        export const spread = css({ ...list["0"], color: "blue" });
        list["0"] = { marginLeft: "3px", margin: "4px" };
        export const numeric = css(list[0]);
        export const quoted = css(list["0"]);
        export const whole = css(list);
        export const host = [list[0].margin, list["0"].margin];
        export const keys = Object.keys(list[0]);`;
      await writeFile(
        join(root, "entry.js"),
        'import { css } from "@mincho-js/css";' + body
      );
      const mangling = {
        mangleProps: /^(0|margin|marginLeft|color)$/,
        mangleQuoted: true
      };
      const native = entryExports(
        transformSync("const css = x => x;" + body, {
          format: "cjs",
          ...mangling
        }).code,
        root
      );
      const { app, css } = linkedEntry(
        await buildCapturedEntry(api, root, mangling),
        root
      );
      expect(native.host).toEqual(["1px", "4px"]);
      expect(app.host).toEqual(native.host);
      expect(app.keys).toEqual([
        expect.stringMatching(/^.{1,4}$/),
        expect.stringMatching(/^.{1,4}$/)
      ]);
      expect(css).toContain(`.${app.spread} {\n  color: blue;\n}`);
      expect(css).toContain(
        `.${app.numeric} {\n  margin: 1px;\n  margin-left: 2px;\n}`
      );
      expect(css).toContain(
        `.${app.whole} {\n  margin: 1px;\n  margin-left: 2px;\n}`
      );
      expect(css).toContain(
        `.${app.quoted} {\n  margin-left: 3px;\n  margin: 4px;\n}`
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.each(["direct", "wrapper"])(
  "preserves CSS keys and mangles ordinary properties through the %s API",
  async (api) => {
    const root = await mkdtemp(join(process.cwd(), ".mangle-"));
    try {
      const palette = `const palette = { color: "red", tone_: "blue" };
         export const tone = Object.hasOwn(palette, "zzdecl")
           ? palette["tone_"] ?? "purple"
           : palette.color;`;
      await writeFile(join(root, "palette.js"), palette);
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
        const expected = entryExports(
          transformSync(palette, {
            format: "cjs",
            mangleProps: options.mangleProps,
            mangleQuoted,
            mangleCache: { ...options.mangleCache }
          }).code,
          root
        ).tone;
        expect(expected).toBe(mangleQuoted ? "blue" : "purple");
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

const paletteDefine =
  'exports.tone=typeof __PALETTE_TONE__==="undefined"?"red":__PALETTE_TONE__;';

function installedPackage(root: string, name: string) {
  return join(root, "node_modules", name);
}

async function externalFixture(base = process.cwd()) {
  const root = await mkdtemp(join(base, ".external-palette-"));
  try {
    await writeFile(
      join(root, "entry.ts"),
      `import {css} from "@mincho-js/css";
     import {tone} from "./palette.cjs";
     export {tone as host};
     export const cls=css({color:tone});
     export const aliasClass=css({color:"green"});`
    );
  } catch (error) {
    try {
      await rm(root, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Fixture setup failed", {
        cause: cleanupError
      });
    }
    throw error;
  }
  return {
    absWorkingDir: root,
    entryPoints: ["entry.ts"],
    outfile: "out.cjs",
    bundle: true,
    write: true,
    metafile: true,
    format: "cjs",
    platform: "node",
    logLevel: "silent",
    define: { __PALETTE_TONE__: '"blue"' },
    external: ["@mincho-js/css", "./palette.cjs"]
  } satisfies BuildOptions;
}

async function checkExternal(
  result: BuildResult,
  root: string,
  expected: string,
  external = true,
  request = "./palette.cjs",
  expectedTarget?: string
) {
  expect(result.errors).toEqual([]);
  const [file, trace] = Object.entries(result.metafile!.outputs).find(
    ([, out]) => out.entryPoint === "entry.ts"
  )!;
  const output = resolve(root, file);
  const edges = trace.imports.filter(
    (edge) =>
      edge.external &&
      edge.kind === "require-call" &&
      (edge.path.endsWith(".cjs") || edge.path === request)
  );
  const targets = edges.map((edge) => createRequire(output).resolve(edge.path));
  expect(targets).toEqual(
    external ? [expectedTarget ?? join(dirname(output), "palette.cjs")] : []
  );
  expect("palette.cjs" in trace.inputs).toBe(!external);
  const css = await readFile(resolve(root, trace.cssBundle!), "utf8");
  // Loading the output here would share the compiler’s require cache.
  const app = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "-e",
        "const app=require(process.argv[1]); process.stdout.write(JSON.stringify({host:app.host,cls:app.cls,aliasClass:app.aliasClass,loaded:require.cache[process.argv[1]].children.map(m=>m.filename)}))",
        output
      ],
      { cwd: root, encoding: "utf8" }
    )
  ) as { host: string; cls: string; aliasClass: string; loaded: string[] };
  const colors = (cls: string) => classColors(cls, css);
  const actual = {
    host: app.host,
    linked: colors(app.cls),
    alias: colors(app.aliasClass)
  };
  expect(
    app.loaded.includes(targets[0] ?? join(dirname(output), "palette.cjs"))
  ).toBe(external);
  expect.soft(actual).toEqual({
    host: expected,
    linked: [expected],
    alias: ["green"]
  });
}

it.each(["direct", "wrapper", "switch"])(
  "keeps the external graph across fresh %s setups",
  async (mode) => {
    const options = await externalFixture();
    const root = options.absWorkingDir;
    const parent = join(root, "palette.cjs");
    const child = join(root, "colors.cjs");
    const foreign = join(root, "foreign.cjs");
    const log = join(root, "calls");
    const load = createRequire(parent);
    const record = (name: string) =>
      `require("node:fs").appendFileSync(${JSON.stringify(log)},process.pid+":${name}\\n");`;
    try {
      await writeFile(foreign, "module.exports={};");
      load(foreign);
      const warm = load.cache[foreign];
      expect(warm).toBeDefined();
      await writeFile(
        parent,
        record("parent") +
          'require("./foreign.cjs");exports.tone=require("./colors.cjs").tone;'
      );
      const switchRoot = mode === "switch";
      const colors = switchRoot
        ? ["red", "blue", "blue"]
        : ["red", "red", "blue"];
      const other = join(root, "other.cjs");
      if (switchRoot) {
        await writeFile(
          other,
          record("other") +
            'require("./foreign.cjs");exports.tone=require("./colors.cjs").tone;'
        );
        options.external.push("./other.cjs");
      }
      for (const [index, color] of colors.entries()) {
        const selected = switchRoot && index > 0;
        if (selected && index === 1) {
          const entry = join(root, "entry.ts");
          await writeFile(
            entry,
            (await readFile(entry, "utf8")).replace(
              "./palette.cjs",
              "./other.cjs"
            )
          );
        }
        if (index !== (switchRoot ? 2 : 1))
          await writeFile(child, record("child") + `exports.tone="${color}";`);
        const result =
          mode !== "wrapper"
            ? await build({ ...options, plugins: minchoEsbuildPlugins() })
            : await buildWithMincho({ ...options, plugins: () => [] });
        await checkExternal(
          result,
          root,
          color,
          true,
          undefined,
          selected ? other : parent
        );
        expect(load.cache[foreign]).toBe(warm);
        const calls = (await readFile(log, "utf8"))
          .split("\n")
          .filter((line) => line.startsWith(process.pid + ":"))
          .map((line) => line.split(":")[1]);
        expect
          .soft(calls)
          .toEqual(
            selected
              ? ["parent", "child", "other", "child"]
              : index === 2
                ? ["parent", "child", "parent", "child"]
                : ["parent", "child"]
          );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  20000
);

for (const host of ["direct", "wrapper"]) {
  it.each(["bundled", "exact", "outdir", "wildcard", "extension wildcard"])(
    "keeps relative Node CJS palette semantics through " + host + " (%s)",
    async (mode) => {
      const options: Omit<BuildOptions, "plugins"> = await externalFixture();
      const root = options.absWorkingDir!;
      try {
        await writeFile(join(root, "palette.cjs"), paletteDefine);
        if (mode === "outdir") {
          delete options.outfile;
          // Native esbuild preserves ./palette.cjs. Deploy the actual external
          // beside the entry and leave a different implementation by the source.
          await mkdir(join(root, "dist"));
          await writeFile(join(root, "palette.cjs"), 'exports.tone="orange";');
          await writeFile(join(root, "dist/palette.cjs"), paletteDefine);
          options.outdir = "dist";
          options.outExtension = { ".js": ".cjs" };
        }
        if (mode === "wildcard")
          options.external = ["@mincho-js/css", "./*.cjs"];
        if (mode === "extension wildcard")
          options.external = ["@mincho-js/css", "./palette.*"];
        if (mode === "bundled") options.external = ["@mincho-js/css"];
        const result =
          host === "direct"
            ? await build({ ...options, plugins: minchoEsbuildPlugins() })
            : await buildWithMincho(options);
        await checkExternal(
          result,
          root,
          mode === "bundled" ? "blue" : "red",
          mode !== "bundled"
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );
}

it.each([
  "resolver",
  "redirect",
  "multi",
  "package",
  "packages external",
  "wrapper packages external"
])("links the Node-selected external (%s)", async (mode) => {
  const options: Omit<BuildOptions, "plugins"> = await externalFixture();
  const root = options.absWorkingDir!;
  const calls: string[] = [];
  let deployment: string | undefined;
  try {
    deployment = await mkdtemp(join(tmpdir(), "external-package-"));
    const pkg = mode.includes("package");
    const redirect =
      mode === "redirect" || mode === "multi"
        ? join(root, "selected.cjs")
        : undefined;
    if (mode === "multi") {
      delete options.outfile;
      options.entryPoints = ["entry.ts", "peer.ts"];
      await writeFile(join(root, "peer.ts"), "export const value=42;");
      options.outdir = "dist";
      options.outExtension = { ".js": ".cjs" };
    }
    let target = redirect;
    if (pkg) {
      const folder = installedPackage(deployment, "palette");
      await mkdir(folder, { recursive: true });
      await writeFile(
        join(folder, "package.json"),
        JSON.stringify({
          name: "palette",
          exports: { import: "./import.cjs", require: "./node.cjs" }
        })
      );
      await writeFile(join(folder, "import.cjs"), 'exports.tone="orange"');
      await writeFile(join(folder, "node.cjs"), paletteDefine);
      const entry = join(root, "entry.ts");
      await writeFile(
        join(deployment, "tokens.js"),
        'export {tone} from "palette";'
      );
      await symlink(join(deployment, "tokens.js"), join(root, "tokens.js"));
      await writeFile(
        entry,
        (await readFile(entry, "utf8")).replace("./palette.cjs", "./tokens.js")
      );
      options.outfile = join(deployment, "out.cjs");
      target = join(folder, "node.cjs");
      if (mode === "package") options.external = ["palette"];
      else {
        delete options.external;
        options.packages = "external";
        // Node also owns the preserved CSS package import at the output.
        const css = installedPackage(deployment, "@mincho-js/css");
        await mkdir(css, { recursive: true });
        await symlink(
          createRequire(resolve("package.json")).resolve("@mincho-js/css"),
          join(css, "index.js")
        );
      }
    } else {
      delete options.external;
      if (redirect) await writeFile(redirect, 'exports.tone="blue";');
      await writeFile(
        join(root, "palette.cjs"),
        redirect ? 'exports.tone="red";' : paletteDefine
      );
    }
    const result =
      mode === "wrapper packages external"
        ? await buildWithMincho(options)
        : await build({
            ...options,
            plugins: [
              ...minchoEsbuildPlugins(),
              ...(pkg
                ? []
                : [
                    {
                      name: "select-runtime",
                      setup(b: import("esbuild").PluginBuild) {
                        b.onResolve(
                          { filter: /^\.\/palette\.cjs$/ },
                          (args) => {
                            calls.push(args.importer);
                            return {
                              path: redirect ?? args.path,
                              external: true
                            };
                          }
                        );
                      }
                    }
                  ])
            ]
          });
    expect(calls).toEqual(pkg ? [] : [join(root, "entry.ts")]);
    // The direct plugin preserves the import. The production wrapper may
    // remove the unused authoring binding during runtime optimization.
    if (mode === "packages external") {
      const entry = Object.values(result.metafile!.outputs).find(
        (output) => output.entryPoint === "entry.ts"
      );
      expect(entry?.imports).toContainEqual(
        expect.objectContaining({
          path: "@mincho-js/css",
          kind: "require-call",
          external: true
        })
      );
    }
    await checkExternal(
      result,
      root,
      redirect ? "blue" : "red",
      true,
      pkg ? "palette" : "./palette.cjs",
      target
    );
  } finally {
    try {
      await rm(root, { recursive: true, force: true });
    } finally {
      if (deployment) await rm(deployment, { recursive: true, force: true });
    }
  }
});

it("watches a lazy child acquired through a warm external parent", async () => {
  const options = await externalFixture();
  const root = options.absWorkingDir;
  const entry = join(root, "entry.ts"),
    parent = join(root, "palette.cjs"),
    child = join(root, "blue.cjs"),
    foreign = join(root, "foreign.cjs");
  const load = createRequire(parent);
  const results: BuildResult[] = [];
  let ctx: Awaited<ReturnType<typeof context>> | undefined;
  try {
    const select = (key: string) =>
      writeFile(
        entry,
        `import {css} from "@mincho-js/css";
      import {choose} from "./palette.cjs";
      export const host=choose("${key}");
      export const cls=css({color:choose("${key}")});
      export const aliasClass=css({color:"green"});`
      );
    await writeFile(foreign, "module.exports={}");
    const warm = load(foreign);
    await writeFile(
      parent,
      'exports.choose=key=>require("./"+key+".cjs").tone;'
    );
    await writeFile(join(root, "red.cjs"), 'exports.tone="red";');
    await writeFile(child, 'exports.tone="blue";');
    await select("red");
    ctx = await context({
      ...options,
      plugins: [
        {
          name: "observe",
          setup(b) {
            b.onEnd((result) => {
              results.push(result);
            });
          }
        },
        ...minchoEsbuildPlugins()
      ]
    });
    await ctx.watch();
    const next = async (expected: string) => {
      await vi.waitFor(() => expect(results.length).toBeGreaterThan(0), {
        timeout: 6000
      });
      await checkExternal(results.shift()!, root, expected);
      expect(load(foreign)).toBe(warm);
    };
    await next("red");
    const first = load.cache[parent];
    expect(first).toBeDefined();
    await select("blue");
    await next("blue");
    expect(load.cache[parent]).toBe(first);
    await writeFile(child, 'exports.tone="green";');
    await next("green");
  } finally {
    try {
      await ctx?.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 30000);

it.each([
  "failed",
  "detached",
  "failed watch",
  "detached watch",
  "failed child watch",
  "failed object watch"
])(
  "refreshes the first reattached CJS child (%s)",
  async (mode) => {
    const options = await externalFixture();
    const root = options.absWorkingDir;
    const watch = mode.endsWith("watch");
    const failed = mode.startsWith("failed");
    const palette = join(root, "palette.cjs"),
      child = join(root, "tokens.cjs"),
      foreign = join(root, "foreign.cjs"),
      log = join(root, "calls");
    const load = createRequire(palette);
    const record = (id: string) =>
      'require("node:fs").appendFileSync(' +
      JSON.stringify(log) +
      ',process.pid+":' +
      id +
      '\\n");';
    const parent =
      record("parent") +
      (mode === "failed object watch"
        ? 'module.exports={tone:require("./tokens.cjs").tone};'
        : 'exports.tone=require("./tokens.cjs").tone;') +
      (mode === "failed" || mode === "failed watch"
        ? 'if(exports.tone==="red")throw Error("bad palette");'
        : "");
    const results: BuildResult[] = [];
    let ctx: Awaited<ReturnType<typeof context>> | undefined;
    try {
      await writeFile(foreign, "module.exports={}");
      const warm = load(foreign);
      await writeFile(
        child,
        record("child") +
          (mode === "failed child watch" || mode === "failed object watch"
            ? 'throw Error("bad palette")'
            : 'exports.tone="red"')
      );
      await writeFile(palette, parent);
      ctx = await context({
        ...options,
        plugins: [
          {
            name: "observe",
            setup(b) {
              b.onEnd((result) => {
                results.push(result);
              });
            }
          },
          ...minchoEsbuildPlugins()
        ]
      });
      if (watch) await ctx.watch();
      const next = async (expected: string) => {
        if (!watch) {
          if (expected === "failure")
            await expect(ctx!.rebuild()).rejects.toThrow("bad palette");
          else await ctx!.rebuild();
        }
        await vi.waitFor(() => expect(results.length).toBeGreaterThan(0), {
          timeout: 6000
        });
        const result = results.shift()!;
        if (expected === "failure")
          expect(result.errors[0]?.text).toContain("bad palette");
        else await checkExternal(result, root, expected);
        expect(load(foreign)).toBe(warm);
      };
      await next(failed ? "failure" : "red");
      if (!failed) {
        await writeFile(palette, record("parent") + 'exports.tone="green";');
        await next("green");
      }
      await writeFile(child, record("child") + 'exports.tone="blue"');
      if (!failed) await writeFile(palette, parent);
      await next("blue");
      if (!watch) await next("blue");
      const calls = (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .filter((s) => s.startsWith(process.pid + ":"))
        .map((s) => s.split(":")[1]);
      expect(calls).toEqual([
        "parent",
        "child",
        ...(failed ? [] : ["parent"]),
        "parent",
        "child"
      ]);
    } finally {
      try {
        await ctx?.dispose();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
  30000
);

async function installExternalRuntime(root: string) {
  // The temporary deployment is outside the workspace's PnP scope.
  for (const name of [
    "@mincho-js/css",
    "@vanilla-extract/css",
    "@vanilla-extract/css/adapter",
    "@vanilla-extract/css/fileScope"
  ]) {
    const dir = installedPackage(root, name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "index.js"),
      `module.exports=require("node:module").createRequire(${JSON.stringify(resolve("package.json"))})("${name}")`
    );
  }
}

it("guards a typeless .js ESM module.exports and recovers with CommonJS", async () => {
  const options = await externalFixture(tmpdir());
  const root = options.absWorkingDir;
  const parent = join(root, "palette.cjs");
  const leaf = join(root, "tone.js");
  const custom = (tone: string) =>
    `const palette={tone:${JSON.stringify(tone)}}; export {palette as "module.exports"};`;
  const commonjs = (tone: string) =>
    `// export {palette as "module.exports"}
     module.exports={tone:${JSON.stringify(tone)}};
     Object.defineProperty(module.exports,"__esModule",{value:true});`;
  let ctx: Awaited<ReturnType<typeof context>> | undefined;
  try {
    await installExternalRuntime(root);
    await writeFile(join(root, "package.json"), '{"name":"test-application"}');
    await writeFile(parent, 'exports.tone=require("./tone.js").tone');
    await writeFile(leaf, custom("red"));
    ctx = await context({ ...options, plugins: minchoEsbuildPlugins() });
    const diagnostic = "external ESM dependency " + leaf;
    await expect(ctx.rebuild()).rejects.toThrow(diagnostic);
    await writeFile(leaf, custom("blue"));
    await expect(ctx.rebuild()).rejects.toThrow(diagnostic);
    await writeFile(leaf, commonjs("blue"));
    await expect(ctx.rebuild()).rejects.toThrow(diagnostic);

    const supported = join(root, "supported.js");
    await writeFile(supported, commonjs("red"));
    await writeFile(parent, 'exports.tone=require("./supported.js").tone');
    await checkExternal(await ctx.rebuild(), root, "red");
    await writeFile(supported, commonjs("blue"));
    await checkExternal(await ctx.rebuild(), root, "blue");
  } finally {
    try {
      await ctx?.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 30000);

it.each(["preloaded", "re-exported"])(
  "rejects an unverified %s external ESM dependency",
  async (kind) => {
    const options = await externalFixture(tmpdir());
    const root = options.absWorkingDir;
    const parent = join(root, "palette.cjs");
    try {
      await installExternalRuntime(root);
      await writeFile(
        join(root, "package.json"),
        '{"name":"test-application"}'
      );
      await writeFile(join(root, "tone.mjs"), 'export const tone="red"');
      await writeFile(
        join(root, "colors.mjs"),
        'export {tone} from "./tone.mjs"'
      );
      const leaf = kind === "preloaded" ? "tone.mjs" : "colors.mjs";
      await writeFile(parent, `exports.tone=require("./${leaf}").tone`);
      const load = createRequire(parent);
      if (kind === "preloaded") load(parent);
      const warm = load.cache[parent];
      await expect(
        build({ ...options, plugins: minchoEsbuildPlugins() })
      ).rejects.toThrow("external ESM dependency " + join(root, leaf));
      if (warm) expect(load.cache[parent]).toBe(warm);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30000
);

for (const mode of ["manual", "watch"]) {
  it.each(["cjs", "json", "commonjs", "mjs", "js"])(
    "checks Node external leaf on " + mode + " rebuild (%s)",
    async (kind) => {
      const options = await externalFixture(tmpdir());
      const root = options.absWorkingDir;
      const parent = join(root, "palette.cjs");
      const leaf = "tone." + (kind === "commonjs" ? "js" : kind);
      const esm = kind === "mjs" || kind === "js";
      const write = (tone: string) =>
        writeFile(
          join(root, leaf),
          kind === "json"
            ? JSON.stringify({ tone })
            : (esm ? "export const tone=" : "exports.tone=") +
                JSON.stringify(tone)
        );
      const results: BuildResult[] = [];
      let ctx: Awaited<ReturnType<typeof context>> | undefined;
      try {
        await installExternalRuntime(root);
        await writeFile(
          join(root, "package.json"),
          JSON.stringify({
            name: "test-application",
            type: kind === "commonjs" ? "commonjs" : "module"
          })
        );
        await writeFile(parent, `exports.tone=require("./${leaf}").tone`);
        await write("red");
        ctx = await context({
          ...options,
          plugins: [
            {
              name: "observe-generation",
              setup(b) {
                b.onEnd((result) => {
                  results.push(result);
                });
              }
            },
            ...minchoEsbuildPlugins({ optimizationMode: "development" })
          ]
        });
        if (mode === "watch") await ctx.watch();
        const next = async (color: string) => {
          if (mode === "manual") {
            const rebuild = ctx!.rebuild();
            if (color === "unsupported")
              await expect(rebuild).rejects.toThrow("external ESM");
            else await rebuild;
          }
          await vi.waitFor(() => expect(results.length).toBeGreaterThan(0), {
            timeout: 8000
          });
          const result = results.shift()!;
          if (color !== "unsupported")
            return checkExternal(result, root, color);
          const message = result.errors.map((error) => error.text).join("\n");
          expect(message).toContain(
            "external ESM dependency " + join(root, leaf)
          );
          expect(message).toContain(parent);
          expect(message).toContain("Restart the Node process");
          expect(result.metafile).toBeUndefined();
        };
        await next("red");
        if (mode === "manual") {
          const load = createRequire(parent);
          const first = load.cache[parent];
          expect(first).toBeDefined();
          await next("red");
          await write("red");
          await next("red");
          expect(load.cache[parent]).toBe(first);
        }
        await write("blue");
        if (!esm) {
          await next("blue");
          return;
        }
        await next("unsupported");
        if (mode === "manual") {
          await next("unsupported");
          await expect(
            build({ ...options, plugins: minchoEsbuildPlugins() })
          ).rejects.toThrow("external ESM");
        }
        await write("red");
        await next("red");
        await rm(join(root, leaf));
        await next("unsupported");
        await write("red");
        await next("red");
        await write("blue");
        await next("unsupported");
        await writeFile(join(root, "supported.json"), '{"tone":"blue"}');
        await writeFile(
          parent,
          'exports.tone=require("./supported.json").tone'
        );
        await next("blue");
        if (mode === "manual") {
          await writeFile(parent, `exports.tone=require("./${leaf}").tone`);
          await next("unsupported");
        }
      } finally {
        try {
          await ctx?.dispose();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    },
    60000
  );
}

for (const mode of ["manual", "watch"]) {
  it.each(["root", "child"])(
    "refreshes a relative Node CJS external on " + mode + " rebuild (%s)",
    async (edit) => {
      const options = await externalFixture();
      const root = options.absWorkingDir;
      const palette = join(root, "palette.cjs");
      const child = join(root, "tokens.cjs");
      const unrelated = join(root, "other.cjs");
      const log = join(root, "calls");
      const record = (name: string) =>
        'require("node:fs").appendFileSync(' +
        JSON.stringify(log) +
        ',process.pid+":' +
        name +
        '\\n");';
      const writeTone = (tone: string) =>
        writeFile(
          edit === "root" ? palette : child,
          record(edit) + paletteDefine.replace('"red"', JSON.stringify(tone))
        );
      let ctx: Awaited<ReturnType<typeof context>> | undefined;
      try {
        await writeFile(unrelated, "module.exports={};");
        const load = createRequire(palette);
        const state = load(unrelated);
        if (edit === "child")
          await writeFile(
            palette,
            record("root") + 'exports.tone=require("./tokens.cjs").tone;'
          );
        await writeTone("red");
        const results: BuildResult[] = [];
        ctx = await context({
          ...options,
          plugins: [
            {
              name: "observe-generation",
              setup(b) {
                b.onEnd((result) => {
                  results.push(result);
                });
              }
            },
            ...minchoEsbuildPlugins()
          ]
        });
        if (mode === "watch") await ctx.watch();
        const history =
          mode === "manual" ? ["red", "red", "green"] : ["red", "green"];
        for (const [i, tone] of history.entries()) {
          if (tone === "green") await writeTone(tone);
          if (mode === "manual") await ctx.rebuild();
          else
            await vi.waitFor(() => expect(results.length).toBeGreaterThan(i), {
              timeout: 8000
            });
          await checkExternal(results[i]!, root, tone);
          const calls = (await readFile(log, "utf8"))
            .trim()
            .split("\n")
            .filter((line) => line.startsWith(process.pid + ":"))
            .map((line) => line.split(":")[1]);
          expect(calls).toEqual(
            Array.from({ length: tone === "green" ? 2 : 1 }, () =>
              edit === "root" ? ["root"] : ["root", "child"]
            ).flat()
          );
          expect(load(unrelated)).toBe(state);
        }
      } finally {
        try {
          await ctx?.dispose();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    },
    30000
  );
}

it.each(["lazy", "forwarded", "missing"])(
  "recovers a failed %s descendant of an external on a leaf-only watch edit",
  async (mode) => {
    const options = await externalFixture();
    const root = options.absWorkingDir;
    const parent = join(root, "palette.cjs");
    const child = join(root, "tokens.cjs");
    const warm = join(root, "warm.cjs");
    const load = createRequire(parent);
    const results: BuildResult[] = [];
    let ctx: Awaited<ReturnType<typeof context>> | undefined;
    try {
      await writeFile(warm, "module.exports={};");
      const unrelated = load(warm);
      const lazy = mode !== "forwarded";
      await writeFile(
        parent,
        lazy
          ? 'Object.defineProperty(exports,"tone",{get(){return require("./tokens.cjs").tone;}});'
          : 'module.exports=require("./forward.cjs");'
      );
      if (!lazy)
        await writeFile(
          join(root, "forward.cjs"),
          'module.exports=require("./tokens.cjs");'
        );
      if (mode !== "missing")
        await writeFile(child, 'throw Error("bad child");');
      const stock = () =>
        execFileSync(
          process.execPath,
          ["-e", 'process.stdout.write(require("./palette.cjs").tone)'],
          { cwd: root, encoding: "utf8", stdio: "pipe" }
        );
      expect(stock).toThrow(mode === "missing" ? /tokens/ : /bad child/);
      ctx = await context({
        ...options,
        plugins: [
          {
            name: "watch-results",
            setup(b) {
              b.onEnd((r) => {
                results.push(r);
              });
            }
          },
          ...minchoEsbuildPlugins()
        ]
      });
      await ctx.watch();
      await vi.waitFor(() => expect(results.length).toBeGreaterThan(0), {
        timeout: 8000
      });
      expect(results[0]!.errors.map((e) => e.text).join("\n")).toMatch(
        mode === "missing" ? /tokens/ : /bad child/
      );
      if (lazy) expect(load.cache[parent]).toBeDefined();
      await writeFile(child, 'exports.tone="blue";');
      expect(stock()).toBe("blue");
      await vi.waitFor(() => expect(results.at(-1)?.errors).toEqual([]), {
        timeout: 7000
      });
      await checkExternal(results.at(-1)!, root, "blue");
      expect(load(warm)).toBe(unrelated);
    } finally {
      try {
        await ctx?.dispose();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
  30000
);

it("retries a relative Node CJS external after a failed evaluation", async () => {
  const options = await externalFixture();
  const root = options.absWorkingDir;
  const palette = join(root, "palette.cjs");
  let ctx: Awaited<ReturnType<typeof context>> | undefined;
  try {
    ctx = await context({ ...options, plugins: minchoEsbuildPlugins() });
    await writeFile(
      palette,
      'Object.defineProperty(exports,"tone",{get(){throw new Error("missing tone")}});'
    );
    await expect(ctx.rebuild()).rejects.toThrow("missing tone");
    await writeFile(palette, paletteDefine);
    await checkExternal(await ctx.rebuild(), root, "red");
  } finally {
    try {
      await ctx?.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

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
    (mode === "package watch" || mode === "extension watch"
      ? browserHistory
      : mode === "watch"
        ? ["red", after]
        : mode === "mangle"
          ? ["red", "blue", "red", "red"]
          : ["red"]
    ).map((color) => ({ host: color, linked: color, alias: "green" })),
  driver: async (mode, observe) => {
    const root = await mkdtemp(join(process.cwd(), ".esbuild-oracle-"));
    const extensions = mode === "extension watch";
    const palette = join(root, extensions ? "palette.mjs" : "palette.js");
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
      if (extensions)
        await writeFile(join(root, "palette.js"), 'export const tone="red"');
      await writeColor(pkg || extensions ? "blue" : "red");
      const custom = mode === "configured source";
      await writeFile(
        join(root, "preset.js"),
        'export {css} from "@mincho-js/css";'
      );
      await writeFile(
        join(root, "entry.ts"),
        `import {css} from "${custom ? "test-preset" : "@mincho-js/css"}";
        import {tone} from "${extensions ? "./palette" : "./palette.js"}";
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
        ...(extensions && { resolveExtensions: [".mjs", ".js"] }),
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
      if (!pkg && !extensions && mode !== "watch") {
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
        ...(mode === "watch" && { mangleProps: /_$/, mangleQuoted: true }),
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
      for (const [i, color] of (pkg || extensions
        ? browserHistory
        : ["red", after]
      ).entries()) {
        if (i) await writeColor(color);
        await vi.waitFor(() => expect(results.length).toBeGreaterThan(i), {
          timeout: 8000
        });
        const actual = render(results[i]!, root);
        observe("build", actual);
        if (extensions) {
          expect(
            render(
              await build({
                ...options,
                plugins: [minchoEsbuildPlugin(), vanillaExtractPlugin()]
              }),
              root
            )
          ).toEqual(actual);
          expect(
            render(
              await buildWithMincho({ ...options, plugins: undefined }),
              root
            )
          ).toEqual(actual);
        }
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
      name: "child reselects the red .js on edit",
      history: { enumerated: "extension watch" },
      law: "linked output",
      corrupt: (t) =>
        t.map((e, i) =>
          i === 1
            ? {
                ...e,
                value: { ...(e.value as object), linked: "red" }
              }
            : e
        )
    },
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
      ? installedPackage(packageRoot, "linked-host")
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
