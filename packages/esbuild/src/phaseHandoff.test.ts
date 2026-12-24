import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  context,
  type BuildOptions,
  type BuildResult,
  type Loader,
  type OnLoadResult,
  type PluginBuild,
  type StdinOptions
} from "esbuild";
import { buildWithMincho, type BuildWithMinchoOptions } from "./build.js";
import type { BuildPhase } from "./buildInputSnapshot.js";
import { minchoEsbuildPlugins } from "./plugin.js";
import { WrapperInputs } from "./wrapperInputs.js";

// Observe the actual native link calls without adding a plugin to either build.
const links: { options: BuildOptions; result: BuildResult }[] = [];
vi.mock("esbuild", async (load) => {
  const native = await load<typeof import("esbuild")>();
  return {
    ...native,
    async build(options: BuildOptions) {
      const result = await native.build(options);
      if (options.plugins?.[0]?.name === "mincho:wrapper-link")
        links.push({ options, result });
      return result;
    }
  };
});

let root: string;
const mincho = { cache: false, execution: { workers: 0 } } as const;
const palette = 'export const swatch = { tone_: "green", generated_: 1 };';
beforeAll(async () => {
  root = await mkdtemp(join(process.cwd(), ".phase-"));
  const entry = 'export {color, className} from "./app.js";';
  const value = 'FLAG && swatch.ink || "blue"';
  const style = `import {css} from "@mincho-js/css";
    export const color = ${value};
    export const className = css({color: ${value}});`;
  for (const [name, source] of Object.entries({
    "a.js": entry,
    "b.js": entry,
    "app.js": 'import {swatch} from "./barrel.js";' + style,
    "barrel.js": 'export {swatch} from "./palette.js";',
    "palette.js": 'export const swatch = { tone_: "red" };',
    "local.js": palette,
    "inline.js": 'import {swatch} from "./local.js";' + style,
    "mapped.js": 'import {swatch} from "phase-data";' + style,
    "mapped.ink": 'export const swatch={ink:"green" as string};',
    "mode.js":
      'import {swatch} from "./local.js";' +
      style.replaceAll(
        "FLAG &&",
        'FLAG && process.env.NODE_ENV === "production" &&'
      ),
    "combined.js":
      'import {swatch} from "./factory.jsx"; import {swatch as data} from "./barrel.js";' +
      style.replaceAll("FLAG &&", "FLAG && data.ink &&"),
    "factory.js": 'import {swatch} from "./factory.jsx";' + style,
    "factory.jsx":
      'function ink(){return "green"} function blue(){return "blue"} export const swatch={ink:<div/>};',
    "simple.js": "export const value = 1;",
    "entry.tsx": "export const value = <div/>;",
    "utility.js": 'import "./utility.css";',
    "utility.css": ".utility { color: red }"
  }))
    await writeFile(join(root, name), source);
});
afterEach(() => {
  vi.restoreAllMocks();
  links.length = 0;
});
afterAll(() => rm(root, { recursive: true, force: true }));

function options(entry = "simple.js") {
  return {
    absWorkingDir: root,
    entryPoints: [entry],
    outdir: "out",
    format: "cjs",
    bundle: true,
    write: false,
    metafile: true,
    logLevel: "silent",
    mangleProps: /_$/,
    define: { FLAG: "true" }
  } as const satisfies BuildOptions;
}

// These fixtures emit simple, single-class rules. Only @layer blocks can
// enclose an unconditional rule.
function colors(css: string, className: string) {
  const blocks: string[] = [];
  const values: string[] = [];
  const tokens = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .matchAll(/([^{};]*)([{};])/g);
  for (const [, text, delimiter] of tokens) {
    if (delimiter === "{") {
      blocks.push(text.trim());
      continue;
    }
    if (
      blocks.at(-1) === "." + className &&
      blocks.slice(0, -1).every((parent) => /^@layer(?:\s|$)/i.test(parent))
    ) {
      const color = /^\s*color\s*:\s*(.*?)\s*$/s.exec(text);
      if (color) values.push(color[1]);
    }
    if (delimiter === "}") blocks.pop();
  }
  return values;
}

it("requires the exact color declaration of the exported class", () => {
  expect(colors(".x { background-color: green; color: blue; }", "x")).toEqual([
    "blue"
  ]);
  expect(colors(".x { background-color: blue; color: green }", "x")).toEqual([
    "green"
  ]);
  expect(
    colors(".y{color:green}.x{--color:green}.y .x{color:green}", "x")
  ).toEqual([]);
  expect(colors(".x{color:green;color:blue}", "x")).toEqual(["green", "blue"]);
});

it("counts only unconditional colors, including those in layers", () => {
  const print = "@media print{.x{color:red}}";
  expect(colors(print, "x")).toEqual([]);
  expect(
    colors(`.x{color:green}@layer base{${print}.x{color:blue}}`, "x")
  ).toEqual(["green", "blue"]);
});

function check(
  result: BuildResult,
  entry: string,
  expected: string,
  sheet?: string
) {
  const output = (path: string) =>
    result.outputFiles!.find((f) => f.path === join(root, path))!.text;
  const module = { exports: {} as { color: string; className: string } };
  runInNewContext(output(entry), { module, exports: module.exports });
  const { color, className } = module.exports;
  expect(color).toBe(expected);
  expect(className).toMatch(/^[\w-]+$/);
  const css = output(sheet ?? result.metafile!.outputs[entry]!.cssBundle!);
  expect(colors(css, className)).toEqual([expected]);
  return className;
}

function sameOutputs(result: BuildResult, linked: BuildResult) {
  expect(result.outputFiles).toBe(linked.outputFiles);
  expect(result.metafile).toBe(linked.metafile);
  expect(result.mangleCache).toBe(linked.mangleCache);
}

type Cache = NonNullable<BuildOptions["mangleCache"]>;

async function linked(
  setup: (build: PluginBuild, options: BuildOptions, cache: Cache) => void,
  input: BuildWithMinchoOptions = {},
  expected = "green"
) {
  const collections: BuildResult["mangleCache"][] = [];
  const finish = WrapperInputs.prototype.finish;
  vi.spyOn(WrapperInputs.prototype, "finish").mockImplementation(function (
    this: WrapperInputs,
    result,
    ...args
  ) {
    collections.push(result.mangleCache);
    return finish.call(this, result, ...args);
  });

  const ended: BuildPhase[] = [];
  const result = await run(
    (b, phase) => {
      const o = b.initialOptions;
      setup(b, o, o.mangleCache!);
      const contents = o.mangleQuoted
        ? palette.replace("tone_", '"tone_"')
        : palette;
      b.onLoad({ filter: /palette\.js$/ }, () => ({ contents }));
      b.onEnd((r) => {
        if (r.errors.length) return;
        sameOutputs(r, links[ended.length]!.result);
        ended.push(phase);
      });
    },
    {
      entryPoints: ["a.js", "b.js"],
      mincho: { ...mincho, experimental: { cssChunkSharing: { minBytes: 0 } } },
      mangleCache: { tone_: "ink" },
      ...input
    }
  );
  expect(ended).toEqual(["analyze", "emit"]);
  expect(links).toHaveLength(2);
  const classes = new Set<string>();
  for (const [i, link] of links.entries()) {
    expect(collections[i]?.generated_).toEqual(expect.any(String));
    expect(link.result.mangleCache).not.toBe(collections[i]);
    expect(link.options.mangleCache).not.toHaveProperty("generated_");
    expect(link.options.mangleCache).not.toHaveProperty("obsolete_");
    if (expected === "blue")
      expect(link.options.mangleCache).toEqual({ FLAG: "true" });
    else {
      expect(collections[i]?.tone_).toBe("ink");
      expect(link.options.mangleCache?.tone_).toBe("ink");
    }
    for (const entry of ["out/a.js", "out/b.js"])
      classes.add(check(link.result, entry, expected));
  }
  expect(classes.size).toBe(1);
  sameOutputs(result, links[1]!.result);
  const entries = result.minchoCssManifest!.entries;
  const shared = entries["a.js"]!.css[0]!;
  expect(shared).toContain("mincho-shared-");
  expect(entries["b.js"]!.css[0]).toBe(shared);
  for (const entry of ["a.js", "b.js"]) {
    expect(entries[entry]!.fallbackCssBundle).toBe(
      entry.replace(".js", ".css")
    );
    check(result, "out/" + entry, expected, "out/" + shared);
  }
}

it("keeps native ownership through both links, fallbacks and shared CSS", () =>
  linked(() => {}));

it.each(["reset", "replace"])(
  "retains a setup edit across a caller %s",
  (mode) =>
    linked(
      (b, o, cache) => {
        cache.tone_ = "ink";
        b.onStart(() => {
          if (mode === "reset") cache.tone_ = "blue";
          else o.mangleCache = { tone_: "blue" };
        });
      },
      { mangleCache: { tone_: "blue" } }
    )
);

it("observes a late async edit after the last setup", () =>
  linked(
    (_, o, cache) => {
      const last = o.plugins!.at(-1)!;
      const setup = last.setup;
      last.setup = async (build) => {
        await setup(build);
        cache.tone_ = "ink";
      };
    },
    { mangleCache: { tone_: "blue" } }
  ));

it("reads inherited entries with the actual phase receiver", () =>
  linked((_, o) => {
    const inherited = {
      get tone_() {
        expect(this).toBe(o.mangleCache);
        return "ink";
      }
    };
    o.mangleCache = Object.freeze(Object.create(inherited));
  }));

it("reads hidden setup options", () =>
  linked((_, o) => {
    for (const key of ["mangleCache", "mangleProps", "define"])
      Object.defineProperty(o, key, { enumerable: false });
  }));

it("preserves live-sibling writes and deletions by a setup getter", () => {
  const seed = Object.assign(Object.create(null), {
    first_: "",
    tone_: "blue",
    obsolete_: "old"
  });
  return linked(
    (_, _o, cache) => {
      Object.defineProperty(cache, "first_", {
        get() {
          expect(this).toBe(cache);
          this.tone_ = "ink";
          delete this.obsolete_;
          return false;
        }
      });
    },
    { mangleCache: seed }
  );
});

it.each(["mangleProps", "reserveProps", "mangleQuoted"])(
  "retains %s through onStart",
  (flag) =>
    linked((b, o, cache) => {
      if (flag === "mangleProps") {
        o.mangleProps = /^(color|tone_|generated_)$/;
        cache.color = "zzdecl";
      }
      if (flag === "mangleQuoted") o.mangleQuoted = true;
      b.onStart(() => {
        if (flag === "mangleProps") o.mangleProps = /^never$/;
        if (flag === "reserveProps") o.reserveProps = /^tone_$/;
        if (flag === "mangleQuoted") o.mangleQuoted = false;
      });
    })
);

it("keeps a shared define value when onStart mutates the cache", () => {
  const seed = { tone_: "ink", FLAG: "true" };
  return linked(
    (b, o, cache) => {
      expect(o.define).toBe(cache);
      b.onStart(() => {
        cache.FLAG = "false";
      });
    },
    { mangleCache: seed, define: seed }
  );
});

it("maintains prototype-isolation for a caller alias", () => {
  const seed = Object.assign(
    Object.create({
      get tone_() {
        throw new Error("caller prototype read");
      }
    }),
    { FLAG: "true" }
  );
  return linked(
    (_, o, cache) => {
      expect(o.define).toBe(cache);
      expect("tone_" in cache).toBe(false);
    },
    { mangleCache: seed, define: seed },
    "blue"
  );
});

function run(
  setup: (b: PluginBuild, phase: BuildPhase) => void | Promise<void>,
  input: BuildWithMinchoOptions = {}
) {
  return buildWithMincho({
    ...options(),
    mincho,
    ...input,
    plugins: (phase) => [{ name: "setup", setup: (b) => setup(b, phase) }]
  });
}

it("preserves graph-alias-order and lets setup repair an aliased object", async () => {
  const reads: string[] = [];
  const shared = {
    get jsxImportSource() {
      reads.push("nested");
      return "ink";
    }
  };
  const result = await run(
    ({ initialOptions: o }) => {
      const cache = o.mangleCache!;
      const config = o.tsconfigRaw as {
        compilerOptions: { jsxImportSource: string };
      };
      expect(cache.bad).toBe(config.compilerOptions);
      config.compilerOptions.jsxImportSource = "blue";
      cache.bad = "fixed";
    },
    {
      entryPoints: ["entry.tsx"],
      jsx: "automatic",
      external: ["*/jsx-runtime"],
      mangleCache: {
        get bad() {
          reads.push("cache");
          return shared;
        }
      } as unknown as BuildOptions["mangleCache"],
      tsconfigRaw: {
        get compilerOptions() {
          reads.push("config");
          return shared;
        }
      }
    }
  );
  expect(reads).toEqual([
    "cache",
    "nested",
    "config",
    "cache",
    "nested",
    "config"
  ]);
  expect(result.outputFiles![0]!.text).toContain("blue/jsx-runtime");
});

it.each(["freeze", "seal", "nonconfigurable"])(
  "allows sealed-repair with %s",
  async (mode) => {
    const result = await run(
      ({ initialOptions: o }) => {
        const cache = o.mangleCache!;
        cache.tone_ = "ink";
        if (mode === "freeze") Object.freeze(cache);
        else if (mode === "seal") Object.seal(cache);
        else Object.defineProperty(cache, "tone_", { configurable: false });
      },
      { mangleCache: { tone_: 1 } as unknown as BuildOptions["mangleCache"] }
    );
    expect(result.mangleCache?.tone_).toBe("ink");
  }
);

it.each([false, true])(
  "keeps native deleted-key diagnostics (numeric %s)",
  async (numeric) => {
    const invalid = {
      obsolete_: 1,
      bad: true,
      ...(numeric && { "9": null, "2": {} })
    };
    await expect(
      run(
        ({ initialOptions: o }) => {
          delete o.mangleCache!.obsolete_;
          Object.freeze(o.mangleCache);
        },
        { mangleCache: invalid as unknown as BuildOptions["mangleCache"] }
      )
    ).rejects.toThrow(`Expected "${numeric ? "2" : "bad"}" in mangle cache`);
  }
);

it.each(["equal", "unused", "aliased", "empty", "pattern", "flags"])(
  "compares phase inputs for %s",
  async (mode) => {
    const build = run(({ initialOptions: o }, phase) => {
      const cache =
        phase === "analyze"
          ? { A: "true", B: "false" }
          : { B: "false", A: "true" };
      if (mode === "aliased") o.define = cache;
      if (mode === "unused" && phase === "emit") cache.B = "true";
      o.mangleCache =
        mode === "empty" ? (phase === "analyze" ? undefined : {}) : cache;
      if (mode === "pattern" && phase === "emit") o.mangleProps = /a$/;
      if (mode === "flags") o.reserveProps = phase === "analyze" ? /a/ : /a/i;
    });
    if (mode === "equal") await build;
    else
      await expect(build).rejects.toThrow(
        /changed between passes: build-options/
      );
  }
);

it.each(["inline.js", "factory.js"])(
  "uses the captured inputs during immediate extraction for %s",
  async (entry) => {
    const cache = {
      tone_: "ink",
      jsxFactory: "ink",
      reserved_: false as const,
      unused_: "unused_"
    };
    const result = await run(
      (b) => {
        const accepted = b.initialOptions.mangleCache!;
        b.onStart(() => {
          accepted.tone_ = accepted.jsxFactory = "blue";
        });
      },
      {
        entryPoints: [entry],
        mangleCache: cache,
        tsconfigRaw: { compilerOptions: cache }
      }
    );
    expect(links).toHaveLength(0);
    expect(result.mangleCache).toMatchObject(cache);
    check(result, "out/" + entry, "green");
  }
);

it.each(["app.js", "inline.js"])(
  "rejects a native cache conflict before publishing %s",
  async (entry) => {
    const observed = vi.fn();
    const build = run(
      (b) => {
        let reads = 0;
        b.initialOptions.mangleCache = {
          get tone_() {
            return ++reads === 1 ? "ink" : "blue";
          }
        };
        b.onLoad({ filter: /palette\.js$/ }, () => ({ contents: palette }));
        b.onEnd((result) => {
          observed(result.outputFiles, result.metafile);
        });
      },
      { entryPoints: [entry] }
    );
    await expect(build).rejects.toThrow(/analyze mangleCache.*"tone_"/);
    expect(observed).toHaveBeenCalledWith(undefined, undefined);
    expect(links).toHaveLength(0);
  }
);

function asyncOnLoad(loader: Loader, contents: string) {
  return async (): Promise<OnLoadResult> => ({ loader, contents });
}

it("keeps async utility CSS and a frozen getter-backed alias", async () => {
  let reads = 0;
  const alias = Object.freeze({
    get FLAG() {
      reads++;
      return "true";
    }
  });
  const result = await run(
    async (b) => {
      await Promise.resolve();
      expect(b.initialOptions.mangleCache).toBe(b.initialOptions.define);
      b.onLoad(
        { filter: /utility\.css$/ },
        asyncOnLoad("css", ".utility { color: green }")
      );
    },
    { entryPoints: ["utility.js"], mangleCache: alias, define: alias }
  );
  expect(reads).toBe(2);
  expect(
    result.outputFiles!.find((f) => f.path.endsWith(".css"))!.text
  ).toContain("color: green");
});

it.each(["ink", false] as const)(
  "keeps native direct rebuilds with %s",
  async (mapping) => {
    const ctx = await context({
      ...options("inline.js"),
      mangleCache: { tone_: mapping },
      plugins: minchoEsbuildPlugins(mincho)
    });
    try {
      for (let i = 0; i < 2; i++)
        check(await ctx.rebuild(), "out/inline.js", mapping ? "green" : "blue");
    } finally {
      await ctx.dispose();
    }
  }
);

for (const deferred of [false, true]) {
  it.each([
    "ordinary factory",
    "hidden factory",
    "raw JSON",
    "prototype JSON",
    "own define",
    "inherited define"
  ])(
    (deferred ? "deferred" : "immediate") + " setup semantics for %s",
    async (mode) => {
      const defines = mode.endsWith("define");
      const entry = defines
        ? deferred
          ? "app.js"
          : "inline.js"
        : deferred
          ? "combined.js"
          : "factory.js";
      const result = await verifyPhases(deferred, entry, (build) => {
        const o = build.initialOptions;
        switch (mode) {
          case "ordinary factory":
          case "hidden factory":
            Object.defineProperty(o, "jsxFactory", {
              value: "ink",
              enumerable: mode === "ordinary factory"
            });
            break;
          case "raw JSON":
            o.tsconfigRaw = '{"compilerOptions":{"jsxFactory":"ink"}}';
            break;
          case "prototype JSON":
            o.tsconfigRaw = new (class {
              compilerOptions = { jsxFactory: "blue" };
              toJSON() {
                return { compilerOptions: { jsxFactory: "ink" } };
              }
            })();
            break;
          default:
            o.platform = "node";
            o.define = o.mangleCache =
              mode === "own define"
                ? { FLAG: "true", tone_: "ink" }
                : Object.assign(Object.create({ FLAG: "true" }), {
                    tone_: "ink"
                  });
        }
      });
      check(result, "out/" + entry, "green");
    }
  );
}

async function verifyPhases(
  deferred: boolean,
  entry: string,
  setup: (build: PluginBuild) => void,
  input: BuildWithMinchoOptions = {}
) {
  const ended: { phase: BuildPhase; result: BuildResult }[] = [];
  const result = await run(
    (build, phase) => {
      setup(build);
      if (deferred)
        build.onLoad({ filter: /palette\.js$/ }, () => ({ contents: palette }));
      build.onEnd((r) => {
        if (!r.errors.length) ended.push({ phase, result: { ...r } });
      });
    },
    {
      entryPoints: [entry],
      ...(deferred && { mangleCache: { tone_: "ink" } }),
      ...input
    }
  );
  expect(ended.map(({ phase }) => phase)).toEqual(["analyze", "emit"]);
  expect(links).toHaveLength(deferred ? 2 : 0);
  for (const [i, observed] of ended.entries()) {
    if (deferred) sameOutputs(observed.result, links[i]!.result);
    check(observed.result, "out/" + entry, "green");
  }
  sameOutputs(result, ended[1]!.result);
  return result;
}

it("keeps the setup loader and alias during native selection and extraction", async () => {
  await verifyPhases(false, "mapped.js", (build) => {
    const o = build.initialOptions;
    const alias = { "phase-data": "./mapped.ink" };
    const loader = { ".ink": "ts" };
    o.alias = Object.create(alias);
    o.loader = Object.create(loader);
    build.onStart(() => {
      alias["phase-data"] = "./palette.js";
      loader[".ink"] = "text";
    });
  });
});

it("uses inherited browser defines and hidden full minification for NODE_ENV", async () => {
  await verifyPhases(
    false,
    "mode.js",
    (build) => {
      const o = build.initialOptions;
      o.define = Object.create({ FLAG: "true" });
      for (const key of [
        "minifySyntax",
        "minifyWhitespace",
        "minifyIdentifiers"
      ])
        Object.defineProperty(o, key, { value: true, writable: true });
      build.onStart(() => {
        o.minifySyntax = false;
        o.platform = "node";
      });
    },
    { mangleCache: { tone_: "ink" } }
  );
});

function inheritedStdin(
  loader: Loader,
  resolveDir: string,
  contents: StdinOptions["contents"]
): StdinOptions {
  return Object.create(
    { loader, resolveDir },
    { contents: { value: contents, writable: true } }
  );
}

it.each(["string", "bytes"])(
  "relinks %s stdin and setup-installed entry points",
  async (mode) => {
    await verifyPhases(true, "app.js", (build) => {
      const o = build.initialOptions;
      const code = 'export const value: string = "green";';
      const bytes = Buffer.from("!" + code + "!").subarray(1, -1);
      const stdin = inheritedStdin(
        "ts",
        root,
        mode === "string" ? code : bytes
      );
      o.stdin = stdin;
      const item = Object.create({ out: "extra" });
      Object.defineProperty(item, "in", { value: "simple.js" });
      o.entryPoints =
        mode === "string"
          ? ["app.js", item]
          : Object.assign(Object.create({ extra: "simple.js" }), {
              app: "app.js"
            });
      build.onStart(() => {
        bytes.fill(0);
        stdin.contents = "invalid#";
        item.out = "wrong";
        o.entryPoints = [];
      });
    });
    for (const { result } of links) {
      for (const [file, expected] of [
        ["stdin", "green"],
        ["extra", 1]
      ] as const) {
        const output = result.outputFiles!.find(
          (f) => f.path === join(root, "out", file + ".js")
        )!;
        const module = { exports: {} };
        runInNewContext(output.text, { module, exports: module.exports });
        expect(module.exports).toEqual({ value: expected });
      }
    }
  }
);

it("replays inherited scalar settings, ordered lists and dictionary options before resets", async () => {
  await verifyPhases(true, "combined.js", (build) => {
    const o = build.initialOptions;
    const inherited = { jsxFactory: "ink" };
    Object.setPrototypeOf(o, inherited);
    const fields = ["module", "main"];
    Object.defineProperty(fields, "0", { enumerable: false });
    o.mainFields = fields;
    o.conditions = fields;
    const js = { js: "/* effective */" };
    o.banner = o.footer = Object.create(js);
    const supported = { "optional-chain": false };
    o.supported = Object.create(supported);
    build.onStart(() => {
      inherited.jsxFactory = "blue";
      fields.reverse();
      js.js = "/* wrong */";
      supported["optional-chain"] = true;
    });
  });
  for (const { options, result } of links) {
    expect(options.mainFields).toEqual(["module", "main"]);
    expect(options.conditions).toEqual(["module", "main"]);
    expect(options.supported).toEqual({ "optional-chain": false });
    const js = result.outputFiles!.find((f) => f.path.endsWith("combined.js"))!;
    expect(js.text.match(/\/\* effective \*\//g)).toHaveLength(2);
  }
});

it.each(["hidden", "inherited", "serialized"])(
  "rejects changes to %s compiler inputs before linking emit",
  async (mode) => {
    await expect(
      run(({ initialOptions: o }, phase) => {
        const value = phase === "analyze" ? "ink" : "blue";
        if (mode === "hidden")
          Object.defineProperty(o, "jsxFactory", { value });
        if (mode === "inherited")
          o.define = Object.create({ UNUSED: JSON.stringify(value) });
        if (mode === "serialized")
          o.tsconfigRaw = Object.create({
            toJSON() {
              return { compilerOptions: { jsxFactory: value } };
            }
          });
      })
    ).rejects.toThrow(/changed between passes: build-options/);
    expect(links).toHaveLength(0);
  }
);
