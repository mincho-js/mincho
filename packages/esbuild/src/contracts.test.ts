import { promises as fs } from "node:fs";
import { parse } from "@babel/parser";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
  build,
  context,
  type BuildOptions,
  type BuildResult,
  type Plugin
} from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { buildWithMincho, minchoEsbuildPlugins } from "./index.js";
import { EsbuildAssets } from "./assets.js";

const roots: string[] = [];

async function fixture(files: Record<string, string>): Promise<string> {
  const cache = resolve(".cache");
  await fs.mkdir(cache, { recursive: true });

  const root = await fs.mkdtemp(join(cache, "esbuild-contract-"));
  roots.push(root);
  await Promise.all(
    Object.entries(files).map(async ([path, source]) => {
      await fs.mkdir(dirname(join(root, path)), { recursive: true });
      await fs.writeFile(join(root, path), source);
    })
  );

  return root;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))
  );
});

function buildOptions(root: string, options: BuildOptions = {}): BuildOptions {
  return {
    absWorkingDir: root,
    entryPoints: [join(root, "entry.tsx")],
    outdir: join(root, "out"),
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    logLevel: "silent",
    external: ["@mincho-js/css"],
    plugins: minchoEsbuildPlugins({ jsxCssProp: true }),
    ...options
  };
}

function outputText(result: BuildResult, extension: string): string {
  return (
    result.outputFiles
      ?.filter((file) => file.path.endsWith(extension))
      .map((file) => file.text)
      .join("\n") ?? ""
  );
}

function cssVariable(result: BuildResult, name: string): string {
  const value = new RegExp(`${name}:\\s*([^;]+);`).exec(
    outputText(result, ".css")
  )?.[1];
  if (!value) throw new Error(`Missing CSS variable ${name}`);

  return value;
}

it.each([false, true])(
  "does not extract through an alias that an earlier loader may redirect to the registered receiver (transaction: %s)",
  async (transaction) => {
    const root = await fixture({
      "entry.tsx": `
      import { system } from "./factory";
      import { alias } from "./helper";
      alias.css = () => "replacement";
      export const value = system.css();
    `,
      "factory.ts": 'export const system = { css: () => "original" };',
      "helper.ts": 'export const alias = { css: () => "independent" };'
    });
    const redirectAlias: Plugin = {
      name: "redirect-consumer-alias",
      setup(build) {
        build.onLoad({ filter: /helper\.ts$/ }, () => ({
          contents: 'export { system as alias } from "./factory";',
          loader: "js"
        }));
      }
    };

    const mincho = {
      cache: false as const,
      extractCalls: { "./factory.ts": ["system.css"] }
    };
    const result = transaction
      ? await buildWithMincho({
          absWorkingDir: root,
          entryPoints: ["entry.tsx"],
          outdir: "out",
          write: false,
          format: "cjs",
          logLevel: "silent",
          mincho,
          plugins: () => [redirectAlias]
        })
      : await build(
          buildOptions(root, {
            format: "cjs",
            plugins: [redirectAlias, ...minchoEsbuildPlugins(mincho)]
          })
        );
    const module = { exports: {} as { value: string } };
    new Function("module", "exports", outputText(result, ".js"))(
      module,
      module.exports
    );
    expect(module.exports.value).toBe("replacement");
    expect(outputText(result, ".css")).toBe("");
  }
);

it.each([
  [undefined, undefined, false, true],
  ["production", undefined, false, false],
  ["production", "debug", false, true],
  ["development", "short", false, false],
  [undefined, undefined, true, false]
] as const)(
  "uses coherent identifiers for profile %s override %s minify %s",
  async (mode, identifiers, minify, debug) => {
    const root = await fixture({
      "entry.tsx":
        'import { style } from "@vanilla-extract/css"; import { box } from "./box.css"; export const compiled = style({color:"red"}, "compiled"); console.log(compiled, box);',
      "box.css.ts":
        'import { style } from "@vanilla-extract/css"; export const box = style({color:"blue"}, "auditBox");'
    });
    const result = await build(
      buildOptions(root, {
        minify,
        plugins: minchoEsbuildPlugins({ optimizationMode: mode, identifiers })
      })
    );
    const css = outputText(result, ".css");
    expect(css.includes("auditBox")).toBe(debug);
    expect(css.includes("compiled")).toBe(debug);
  },
  20000
);

const holder = `function holder(rule) {
  return {get value() { trace.push("get"); rule.color = "blue"; return 7; }};
}`;

describe.each([
  [
    "method",
    `const input = rule => ({
        get label() { trace.push("get"); rule.color = "blue"; return 1; }
      });
      const reader = { read(first, {label} = first) { trace.push("body:" + label); } };
      reader.read(input({}));
      reader.read(input(style), {label: 2});`,
    ["get", "body:1", "body:2"]
  ],
  [
    "initialized arrow",
    `${holder} const use = ({value}) => trace.push(value); use(holder({color: "white"}));`,
    ["get", 7]
  ],
  [
    "initialized function expression",
    `${holder} const use = function ({value}) { trace.push(value); }; use(holder({color: "white"}));`,
    ["get", 7]
  ]
] as const)("%s", (_reader, initialize, trace) => {
  it.each(["esm", "cjs"])(
    "keeps parameter getter order and emits CSS for the rendered class (%s)",
    async (format) => {
      const source = `const style = {color: "red"}, trace = []; ${initialize}`;
      const native = new Function(source + "; return [trace, style.color]")();
      expect(native).toEqual([trace, "red"]);

      const root = await fixture({
        "entry.tsx":
          source +
          `
        function h(tag, props) { return props; }
        function view() { return <div css={style} />; }
        ${format === "esm" ? "export { trace, view };" : "module.exports = { trace, view };"}
      `
      });
      const result = await build(
        buildOptions(root, { format: "cjs", jsxFactory: "h" })
      );
      const module = {
        exports: {} as {
          trace: (string | number)[];
          view(): { className: string };
        }
      };
      new Function("module", "exports", outputText(result, ".js"))(
        module,
        module.exports
      );
      const className = module.exports.view().className;
      expect(module.exports.trace).toEqual(native[0]);
      expect(className).toEqual(expect.any(String));
      const css = outputText(result, ".css");
      expect(/\.([\w-]+)\s*\{\s*color:\s*red;/.exec(css)?.[1]).toBe(className);
    }
  );
});

it("preserves dynamic CSS and imported mutations across build profiles", async () => {
  const root = await fixture({
    "package.json": JSON.stringify({ sideEffects: true }),
    "entry.tsx": `
      import { token } from "./tokens";
      import "./initialize";
      function h(_tag, props) { return props; }
      const base = { padding: 4 };
      export function view(p) {
        return <div css={[base, {color: token.color}, p.on && {
          width: p.width,
          lineHeight: p.lineHeight,
          backgroundColor: p.color + " !important",
          margin: \`calc(\${p.margin}px + \${p.gap}rem)\`
        }]} />;
      }
    `,
    "tokens.ts": 'export const token = { color: "red" };',
    "initialize.ts": 'import { token } from "./tokens"; token.color = "blue";'
  });
  const outputs = [];
  for (const optimizationMode of ["development", "production"] as const) {
    const result = await build(
      buildOptions(root, {
        format: "cjs",
        jsxFactory: "h",
        // The fixture consumes the actual generated-code helper without relying
        // on a transitive dependency being visible through strict Yarn PnP.
        alias: {
          "@mincho-js/transform-runtime": resolve(
            "../transform-runtime/dist/esm/index.mjs"
          )
        },
        plugins: minchoEsbuildPlugins({
          optimizationMode,
          identifiers: "short",
          jsxCssProp: true
        })
      })
    );
    const module = {
      exports: {} as {
        view(props: Record<string, unknown>): {
          style: Record<string, unknown>;
        };
      }
    };
    new Function("module", "exports", outputText(result, ".js"))(
      module,
      module.exports
    );
    const props = {
      on: true,
      width: 10,
      lineHeight: 1.5,
      color: "green",
      margin: 3,
      gap: 2
    };
    const active = Object.values(module.exports.view(props).style);
    const inactive = Object.values(
      module.exports.view({ ...props, on: false }).style
    );
    const css = outputText(result, ".css");
    expect(active).toEqual(
      expect.arrayContaining(["blue", "10px", 1.5, "green", "calc(3px + 2rem)"])
    );
    expect(inactive).toEqual(["blue"]);
    expect(css).toContain(" !important");
    expect(css).not.toContain("color: red");
    outputs.push({ active, inactive, css });
  }
  expect(outputs[0]).toEqual(outputs[1]);
}, 20000);

function observeBuilds() {
  const pending: Array<(result: BuildResult) => void> = [];
  const plugin: Plugin = {
    name: "observe-builds",

    setup(build) {
      build.onEnd((result) => {
        pending.shift()?.(result);
      });
    }
  };

  return {
    plugin,

    next(): Promise<BuildResult> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Watch rebuild did not run")),
          10000
        );

        pending.push((result) => {
          clearTimeout(timer);
          resolve(result);
        });
      });
    }
  };
}

describe("esbuild build contracts", () => {
  it(
    "defaults minified builds to production optimizations and allows development overrides",
    { timeout: 30_000 },
    async () => {
      const root = await fixture({
        "entry.tsx":
          'import { button } from "./styles"; export const className = button();',
        "styles.ts":
          'import { rules } from "@mincho-js/css"; export const button = rules({ base: { color: "red" }, variants: { size: { large: { padding: 8 }, small: { padding: 4 } } }, defaultVariants: { size: "large" } });'
      });

      const cases = [
        { options: {}, folded: true },
        { options: { optimizationMode: "development" }, folded: false },
        {
          options: {
            optimizationMode: "development",
            optimize: { staticRecipes: true }
          },
          folded: true
        },
        {
          options: {
            optimizationMode: "production",
            optimize: { staticRecipes: false }
          },
          folded: false
        }
      ] as const;

      let css: string | undefined;

      for (const { options, folded } of cases) {
        const result = await build(
          buildOptions(root, {
            minify: true,
            plugins: minchoEsbuildPlugins({ ...options, identifiers: "short" })
          })
        );

        expect(outputText(result, ".js").includes("defaultVariants")).toBe(
          !folded
        );

        css ??= outputText(result, ".css");

        expect(outputText(result, ".css")).toBe(css);
      }

      expect(css).toContain("padding:8px");
    }
  );

  it("respects native and configured script loaders", async () => {
    const root = await fixture({
      "entry.jsx": "export const App = () => <div />;",
      "entry.js": "export const App = () => <div />;",
      "entry.component": "export const App = () => <div />;",
      "entry.tsx": "plain text that is not JavaScript"
    });

    for (const [extension, loader] of [
      ["jsx", undefined],
      ["js", "jsx"],
      ["component", "tsx"]
    ] as const) {
      const result = await build(
        buildOptions(root, {
          entryPoints: [join(root, `entry.${extension}`)],
          plugins: minchoEsbuildPlugins(),
          jsxFactory: "h",
          loader: loader ? { [`.${extension}`]: loader } : undefined
        })
      );

      expect(outputText(result, ".js")).toContain('h("div"');
    }

    const text = await build(
      buildOptions(root, { loader: { ".tsx": "text" } })
    );

    expect(outputText(text, ".js")).toContain(
      "plain text that is not JavaScript"
    );
  });

  it("leaves a later plugin's virtual JavaScript module to its namespace", async () => {
    const root = await fixture({
      "entry.tsx": 'export { value } from "virtual:module.js";'
    });

    const result = await build(
      buildOptions(root, {
        plugins: [
          ...minchoEsbuildPlugins(),
          {
            name: "virtual-provider",

            setup(build) {
              build.onResolve({ filter: /^virtual:/ }, (args) => ({
                path: args.path,
                namespace: "virtual-provider"
              }));

              build.onLoad(
                { filter: /.*/, namespace: "virtual-provider" },
                () => ({ contents: "export const value = 42;", loader: "js" })
              );
            }
          }
        ]
      })
    );

    expect(outputText(result, ".js")).toContain("42");
  });

  it.each(["jsx", "tsx"] as const)(
    "passes a .js %s loader to ordinary css() dependencies",
    async (loader) => {
      const root = await fixture({
        "entry.tsx":
          'import { css } from "@mincho-js/css"; import { color } from "./tokens.js"; export const className = css({ color });',
        "tokens.js": `export const color${loader === "tsx" ? ": string" : ""} = "red"; export const App = () => <div />;`
      });

      const result = await build(
        buildOptions(root, {
          plugins: minchoEsbuildPlugins(),
          loader: { ".js": loader }
        })
      );

      expect(outputText(result, ".css")).toContain("color: red");
    }
  );

  it("rebuilds CSS when a missing package tsconfig export appears", async () => {
    // Keep the npm config issuer outside the host's strict PnP workspace.
    const dir = await fs.mkdtemp(join(tmpdir(), "style-config-"));
    roots.push(dir);
    const selected = join(dir, "tsconfig.json");
    const packageName = "settings";
    const searchDir = createRequire(selected).resolve.paths(packageName)![0];
    expect(dirname(searchDir)).toBe(dir);
    const pkg = join(searchDir, packageName);
    await fs.mkdir(pkg, { recursive: true });
    await fs.writeFile(selected, JSON.stringify({ extends: packageName }));
    await fs.writeFile(
      join(pkg, "package.json"),
      JSON.stringify({
        name: packageName,
        exports: [null, "./preferred%20config.json"],
        tsconfig: "fallback.json"
      })
    );
    const factory = (jsxFactory: string) =>
      JSON.stringify({ compilerOptions: { jsxFactory } });
    await fs.writeFile(join(pkg, "fallback.json"), factory("red"));
    await fs.writeFile(join(dir, "next.json"), factory("blue"));
    const view = join(dir, "view.tsx");
    await fs.writeFile(
      view,
      'function red(){return "red"} function blue(){return "blue"} export const color=<paint/>;'
    );
    const root = await fixture({
      "babel.config.json": "{}",
      "tsconfig.json": "{}",
      "entry.tsx": `import { css } from "@mincho-js/css";
        import { color } from ${JSON.stringify(view)};
        export const className = css({ color });`
    });
    const observed = observeBuilds();
    const ctx = await context(
      buildOptions(root, {
        plugins: [...minchoEsbuildPlugins(), observed.plugin]
      })
    );
    try {
      const first = observed.next();
      await ctx.watch();
      expect(outputText(await first, ".css")).toContain("color: red");
      const next = observed.next();
      await fs.rename(
        join(dir, "next.json"),
        join(pkg, "preferred config.json")
      );
      const result = await next;
      expect(result.errors).toEqual([]);
      expect(outputText(result, ".css")).toContain("color: blue");
    } finally {
      await ctx.dispose();
    }
  }, 20000);

  it("automatically rebuilds ordinary css() when a compile-only dependency changes", async () => {
    const root = await fixture({
      "entry.tsx":
        'import { css } from "@mincho-js/css"; import { color } from "./tokens"; export const className = css({ color });',
      "tokens.ts": 'export const color = "red";'
    });

    const observed = observeBuilds();
    const buildContext = await context(
      buildOptions(root, {
        plugins: [...minchoEsbuildPlugins(), observed.plugin]
      })
    );

    try {
      const first = observed.next();
      await buildContext.watch();

      expect(outputText(await first, ".css")).toContain("color: red");

      const next = observed.next();
      await fs.writeFile(
        join(root, "tokens.ts"),
        'export const color = "blue";'
      );

      expect(outputText(await next, ".css")).toContain("color: blue");
    } finally {
      await buildContext.dispose();
    }
  }, 20000);
});

describe("static recipe bundles", () => {
  it("reuses one CSS evaluation and refreshes recipes between rebuilds", async () => {
    const producer = (size: string) =>
      `import { rules } from "@mincho-js/css"; export const button = rules({ variants: { size: { large: { padding: 8 }, small: { padding: 4 } } }, defaultVariants: { size: "${size}" } });`;

    const root = await fixture({
      "entry.tsx":
        'import { button } from "./styles"; export const className = button();',
      "styles.ts": producer("large")
    });

    const buildContext = await context(
      buildOptions(root, {
        plugins: minchoEsbuildPlugins({
          diagnostics: { json: "out/diagnostics.json" }
        })
      })
    );

    try {
      const first = await buildContext.rebuild();
      const repeated = await buildContext.rebuild();

      expect(outputText(repeated, ".js")).toBe(outputText(first, ".js"));

      const report = JSON.parse(
        await fs.readFile(join(root, "out/diagnostics.json"), "utf8")
      );

      const events = report.builds.flatMap(
        (build: { events: Array<{ phase: string }> }) => build.events
      );

      expect(
        events.filter(
          (event: { phase: string }) => event.phase === "css-evaluation"
        )
      ).toHaveLength(1);

      await fs.writeFile(join(root, "styles.ts"), producer("small"));

      const edited = await buildContext.rebuild();

      expect(outputText(edited, ".js")).not.toBe(outputText(first, ".js"));
      expect(outputText(edited, ".css")).toBe(outputText(first, ".css"));
    } finally {
      await buildContext.dispose();
    }
  });

  it.each(["esm", "commonjs"])(
    "folds %s reexports and preserves CSS",
    async (mode) => {
      const extension = mode === "esm" ? "ts" : "cjs";
      const root = await fixture({
        [`entry.${extension}`]:
          mode === "esm"
            ? 'import { button } from "./barrel.ts"; export const className = button({ size: "large" });'
            : 'const { button } = require("./barrel.cjs"); exports.className = button({ size: "large" });',
        [`barrel.${extension}`]:
          mode === "esm"
            ? 'export { button } from "./styles.ts";'
            : 'module.exports = require("./styles.cjs");',
        [`styles.${extension}`]: `${mode === "esm" ? 'import { rules } from "@mincho-js/css"; export const button' : 'const { rules } = require("@mincho-js/css"); exports.button'} = rules({ base: { color: "red" }, variants: { size: { large: { padding: 8 }, small: { padding: 4 } } } });`
      });

      const options = {
        entryPoints: [join(root, `entry.${extension}`)],
        minify: true
      };

      const baseline = await build(
        buildOptions(root, {
          ...options,
          plugins: minchoEsbuildPlugins({ optimize: { staticRecipes: false } })
        })
      );

      const optimized = await build(buildOptions(root, options));

      expect(outputText(optimized, ".css")).toBe(outputText(baseline, ".css"));
      expect(outputText(optimized, ".css")).toContain("padding:8px");
      expect(outputText(optimized, ".js")).not.toMatch(
        /\w+\(\{size:"large"\}\)/
      );

      // CommonJS exports remain observable and retain their runtime API.
      if (mode === "esm") {
        expect(outputText(optimized, ".js")).not.toMatch(
          /defaultVariants|compoundVariants/
        );
        expect(outputText(optimized, ".js").length).toBeLessThan(
          outputText(baseline, ".js").length
        );
      }
    }
  );
});

describe("native esbuild assets", () => {
  it.each(["plain", "with space"])(
    "resolves a literal sibling SVG from %s on cold evaluation and replay",
    async (folder) => {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
      const nativeSvg =
        '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h4"/></svg>';
      const root = await fixture({
        "package.json": '{"name":"css-origin-fixture"}',
        "entry.tsx": `import "./native%20styles/theme.css"; export { button } from "./${folder}/button";`,
        "native%20styles/theme.css.ts": `import { globalStyle } from "@vanilla-extract/css"; globalStyle("body", { backgroundImage: 'url("./icon.svg")' });`,
        "native%20styles/icon.svg": nativeSvg,
        [`${folder}/button.ts`]: `import { css } from "@mincho-js/css"; export const button = css({ backgroundImage: 'url("./icon.svg")' });`,
        [`${folder}/icon.svg`]: svg
      });
      const loader: NonNullable<BuildOptions["loader"]> = {
        ".svg": "file"
      };
      const buildContext = await context(
        buildOptions(root, {
          loader,
          plugins: minchoEsbuildPlugins({
            cache: { type: "memory" },
            diagnostics: { json: "diagnostics.json" }
          })
        })
      );

      try {
        for (const replay of [false, true]) {
          const result = await buildContext.rebuild();
          const images = result.outputFiles!.filter((file) =>
            file.path.endsWith(".svg")
          );
          expect(images.map((file) => file.text).sort()).toEqual(
            [svg, nativeSvg].sort()
          );
          const url = (bytes: string) => {
            const file = images.find((image) => image.text === bytes)!;
            return `url("./${relative(join(root, "out"), file.path)}")`;
          };
          const css = outputText(result, ".css");
          const rule = /\.([\w-]+) \{\s*background-image: ([^;]+);\s*\}/.exec(
            css
          );
          expect(rule?.[2]).toBe(url(svg));
          expect(outputText(result, ".js")).toContain(JSON.stringify(rule![1]));
          expect(css).toContain(
            `body {\n  background-image: ${url(nativeSvg)};\n}`
          );
          expect(
            Object.keys(result.metafile!.inputs).some((id) =>
              id.startsWith(
                `vanilla-extract-css-ns:${encodeURIComponent(folder)}/button.ts.vanilla.css?source=`
              )
            )
          ).toBe(true);
          const report = JSON.parse(
            await fs.readFile(join(root, "diagnostics.json"), "utf8")
          );
          const events: { phase: string }[] = report.builds.at(-1).events;
          expect(
            events.some((event) => event.phase === "evaluation-result-hit")
          ).toBe(replay);
        }
      } finally {
        await buildContext.dispose();
      }
    }
  );

  it("replays CSS-only assets on unchanged cached builds", async () => {
    const root = await fixture({
      "entry.tsx":
        'import { css } from "@mincho-js/css"; import image from "./icon.png?url"; export const className = css({ backgroundImage: `url("${image}")` });',
      "icon.png": "asset bytes"
    });

    const buildContext = await context(
      buildOptions(root, { loader: { ".png": "file" } })
    );

    try {
      const first = await buildContext.rebuild();
      const second = await buildContext.rebuild();

      expect(second.outputFiles?.map((file) => [file.path, file.text])).toEqual(
        first.outputFiles?.map((file) => [file.path, file.text])
      );
      expect(
        second.outputFiles?.some((file) => file.path.endsWith(".png"))
      ).toBe(true);
      expect(outputText(second, ".css")).toContain("background-image");
    } finally {
      await buildContext.dispose();
    }
  });

  it("diagnoses output-dependent file strings and accepts publicPath or dataurl", async () => {
    const source =
      'import image from "./icon.png?url"; export const App = () => <div css={{vars:{"--asset-url":image}}} />;';

    const root = await fixture({
      "entry.tsx": source,
      "other.tsx": source,
      "icon.png": "asset-bytes"
    });

    const options = buildOptions(root, {
      entryPoints: { one: "./entry.tsx", "nested/deeper/two": "./other.tsx" },
      loader: { ".png": "file" }
    });

    await expect(build(options)).rejects.toThrow(
      "Set esbuild publicPath or use a dataurl loader"
    );

    const withPublicPath = await build({
      ...options,
      publicPath: "/static",
      plugins: minchoEsbuildPlugins({ jsxCssProp: true })
    });

    expect(cssVariable(withPublicPath, "--asset-url")).toMatch(/^\/static\//);
    expect(
      withPublicPath.outputFiles?.filter((file) => file.path.endsWith(".png"))
    ).toHaveLength(1);

    const withDataUrl = await build({
      ...options,
      loader: { ".png": "dataurl" },
      plugins: minchoEsbuildPlugins({ jsxCssProp: true })
    });

    expect(outputText(withDataUrl, ".css")).toContain("data:image/png");
    expect(
      withDataUrl.outputFiles?.some((file) => file.path.endsWith(".png"))
    ).toBe(false);
  });

  it("allows splitting in one output folder and diagnoses a different chunk folder", async () => {
    const root = await fixture({
      "entry.tsx": 'export const load = () => import("./lazy");',
      "lazy.tsx":
        'import image from "./icon.png?url"; export { image }; export const App = () => <div css={{vars:{"--asset-url":image}}} />;',
      "icon.png": "asset-bytes"
    });

    const options = buildOptions(root, {
      splitting: true,
      loader: { ".png": "file" }
    });

    const sameFolder = await build(options);

    expect(outputText(sameFolder, ".js")).toContain(
      JSON.stringify(cssVariable(sameFolder, "--asset-url"))
    );
    await expect(
      build({
        ...options,
        chunkNames: "chunks/deep/[name]-[hash]",
        plugins: minchoEsbuildPlugins({ jsxCssProp: true })
      })
    ).rejects.toThrow("Set esbuild publicPath or use a dataurl loader");

    const withPublicPath = await build({
      ...options,
      publicPath: "/static",
      chunkNames: "chunks/deep/[name]-[hash]",
      plugins: minchoEsbuildPlugins({ jsxCssProp: true })
    });

    expect(outputText(withPublicPath, ".js")).toContain(
      JSON.stringify(cssVariable(withPublicPath, "--asset-url"))
    );
  });

  it("matches native asset values for a single nested JS output directory", async () => {
    const root = await fixture({
      "entry.tsx":
        'import image from "./icon.png?url"; export { image }; export const App = () => <div css={{vars:{"--asset-url":image}}} />;',
      "icon.png": "asset-bytes"
    });

    const result = await build(
      buildOptions(root, {
        loader: { ".png": "file" },
        entryNames: "nested/deeper/[name]",
        assetNames: "assets/[name]-[hash]"
      })
    );

    const value = cssVariable(result, "--asset-url");

    expect(value).toMatch(/^\.\.\/\.\.\/assets\//);
    expect(outputText(result, ".js")).toContain(JSON.stringify(value));
  });

  it("uses native entry glob expansion when determining default outbase", async () => {
    const source =
      'import image from "../../shared/icon.png?url"; export { image }; export const App = () => <div css={{vars:{"--asset-url":image}}} />;';

    const root = await fixture({
      "src/pages/a/entry.tsx": source,
      "src/pages/b/entry.tsx": source,
      "src/shared/icon.png": "asset-bytes"
    });

    const result = await build(
      buildOptions(root, {
        entryPoints: ["./src/pages/**/*.tsx"],
        loader: { ".png": "file" },
        assetNames: "assets/[dir]/[name]-[hash]",
        publicPath: "/static"
      })
    );

    expect(
      result.outputFiles?.filter((file) => file.path.endsWith(".js"))
    ).toHaveLength(2);
    expect(
      result.outputFiles?.filter((file) => file.path.endsWith(".png"))
    ).toHaveLength(1);
    expect(outputText(result, ".js")).toContain(
      JSON.stringify(cssVariable(result, "--asset-url"))
    );
  });

  it.each(["file", "dataurl"] as const)(
    "supports %s assets, raw strings and CSS url tokens in ordinary css()",
    async (loader) => {
      const root = await fixture({
        "entry.tsx":
          'import { css } from "@mincho-js/css"; import image from "./icon.png?url"; import raw from "./icon.png?raw"; export const className = css({ vars: { "--raw": raw, "--asset-url": image }, backgroundImage: `url("${image}")` });',
        "icon.png": "asset-bytes"
      });

      const result = await build(
        buildOptions(root, {
          loader: { ".png": loader },
          entryNames: "nested/[name]",
          plugins: minchoEsbuildPlugins()
        })
      );

      expect(cssVariable(result, "--raw")).toBe("asset-bytes");

      if (loader === "file") {
        const asset = result.outputFiles?.find((file) =>
          file.path.endsWith(".png")
        );

        expect(asset?.text).toBe("asset-bytes");
        expect(outputText(result, ".css")).toContain(
          `../${asset!.path.split("/").at(-1)}?url`
        );
        expect(
          result.outputFiles?.filter((file) => file.path.endsWith(".png"))
        ).toHaveLength(1);
      } else {
        expect(outputText(result, ".css")).toContain("data:image/png");
        expect(
          result.outputFiles?.some((file) => file.path.endsWith(".png"))
        ).toBe(false);
      }
    }
  );

  it.each(["?url&v=1#fragment", "?url#fragment"])(
    "keeps raw/query identity %s distinct and emits CSS-only assets",
    async (suffix) => {
      const root = await fixture({
        "entry.tsx": `import raw from "./icon.svg?raw"; import url from "./icon.svg${suffix}"; export const App = () => <div css={{vars:{"--raw":raw,"--asset-url":url}}} />;`,
        "icon.svg": "asset-content"
      });

      const result = await build(
        buildOptions(root, {
          publicPath: "/static",
          assetNames: "assets/[name]-[hash]",
          loader: { ".svg": "file" }
        })
      );

      expect(cssVariable(result, "--raw")).toBe("asset-content");

      const asset = result.outputFiles?.find((file) =>
        file.path.endsWith(".svg")
      );

      expect(asset?.text).toBe("asset-content");
      expect(cssVariable(result, "--asset-url")).toBe(
        `/static/${relative(join(root, "out"), asset!.path)}${suffix}`
      );
      expect(
        Object.keys(result.metafile?.inputs ?? {}).some((path) =>
          path.includes("icon.svg")
        )
      ).toBe(true);
      expect(Object.keys(result.metafile?.inputs ?? {})).not.toContain(
        "<stdin>"
      );
      expect(
        Object.keys(result.metafile?.inputs ?? {}).some((path) =>
          path.includes("mincho-asset-helper")
        )
      ).toBe(false);
      expect(
        result.outputFiles?.filter((file) => file.path.endsWith(".js"))
      ).toHaveLength(1);
      await expect(fs.stat(join(root, "out"))).rejects.toMatchObject({
        code: "ENOENT"
      });
    }
  );

  it("matches the runtime URL for implicit outbase, multiple entries and configured paths", async () => {
    const source =
      'import image from "../../shared/icon.png?url"; export { image }; export const App = () => <div css={{vars:{"--asset-url":image}}} />;';

    const root = await fixture({
      "src/one/a/entry.tsx": source,
      "src/two/b/entry.tsx": source,
      "src/shared/icon.png": "asset-bytes"
    });

    for (const outbase of [undefined, root]) {
      const result = await build(
        buildOptions(root, {
          entryPoints: [
            join(root, "src/one/a/entry.tsx"),
            join(root, "src/two/b/entry.tsx")
          ],
          entryNames: "entries/[dir]/[name]",
          assetNames: "assets/[dir]/[name]-[hash]",
          loader: { ".png": "file" },
          publicPath: "https://cdn.example/assets",
          outbase
        })
      );

      expect(outputText(result, ".js")).toContain(
        JSON.stringify(cssVariable(result, "--asset-url"))
      );
      expect(
        result.outputFiles?.filter((file) => file.path.endsWith(".png"))
      ).toHaveLength(1);
    }
  });

  it("supports outfile and writes CSS-only assets without publishing the helper module", async () => {
    const root = await fixture({
      "entry.tsx":
        'import image from "./icon.png?url"; export const App = () => <div css={{vars:{"--asset-url":image}}} />;',
      "icon.png": "asset-bytes"
    });

    const outfile = join(root, "out/nested/bundle.js");
    const result = await build(
      buildOptions(root, {
        outdir: undefined,
        outfile,
        write: true,
        loader: { ".png": "file" }
      })
    );

    expect(result.outputFiles).toBeUndefined();

    const css = await fs.readFile(join(root, "out/nested/bundle.css"), "utf8");
    const assetName = /--asset-url:\s*\.\/([^;?]+)\?url;/.exec(css)?.[1];

    expect(
      await fs.readFile(join(root, "out/nested", assetName!), "utf8")
    ).toBe("asset-bytes");
    expect(
      (await fs.readdir(join(root, "out/nested"))).filter((name) =>
        name.endsWith(".js")
      )
    ).toEqual(["bundle.js"]);
  });

  it("uses native dataurl strings without emitting an asset file", async () => {
    const root = await fixture({
      "entry.tsx":
        'import image from "./icon.svg?url"; export { image }; export const App = () => <div css={{vars:{"--asset-url":image}}} />;',
      "icon.svg":
        '<svg xmlns="http://www.w3.org/2000/svg"><text>hello</text></svg>'
    });

    const result = await build(
      buildOptions(root, { loader: { ".svg": "dataurl" } })
    );

    expect(outputText(result, ".css")).toContain("data:image/svg+xml,");
    expect(result.outputFiles?.some((file) => file.path.endsWith(".svg"))).toBe(
      false
    );

    // The native JS export and static evaluation use the same encoded string.
    const css = outputText(result, ".css");
    const url = /--asset-url:\s*(.*);/.exec(css)?.[1];

    const constants = parse(outputText(result, ".js"), { sourceType: "module" })
      .program.body.filter((node) => node.type === "VariableDeclaration")
      .flatMap((node) => node.declarations)
      .flatMap((node) =>
        node.init?.type === "StringLiteral" ? [node.init.value] : []
      );

    expect(constants).toContain(url);
  });

  it.each([false, true])(
    "watches asset contents with jsxCssProp=%s and updates emitted bytes",
    async (jsxCssProp) => {
      const root = await fixture({
        "entry.tsx": jsxCssProp
          ? 'import image from "./icon.png?url"; export const App = () => <div css={{vars:{"--asset-url":image}}} />;'
          : 'import { css } from "@mincho-js/css"; import image from "./icon.png?url"; export const className = css({ vars: { "--asset-url": image } });',
        "icon.png": "first"
      });

      const observed = observeBuilds();
      const buildContext = await context(
        buildOptions(root, {
          loader: { ".png": "file" },
          plugins: [...minchoEsbuildPlugins({ jsxCssProp }), observed.plugin]
        })
      );

      try {
        const first = observed.next();
        await buildContext.watch();

        const oldUrl = cssVariable(await first, "--asset-url");
        const next = observed.next();
        await fs.writeFile(join(root, "icon.png"), "second");

        const result = await next;

        expect(result.errors).toEqual([]);
        expect(cssVariable(result, "--asset-url")).not.toBe(oldUrl);
        expect(
          result.outputFiles?.find((file) => file.path.endsWith(".png"))?.text
        ).toBe("second");
      } finally {
        await buildContext.dispose();
      }
    },
    20000
  );

  it("rejects conflicting asset output names before writing extra files", async () => {
    const root = await fixture({
      "entry.tsx":
        'import a from "./a/icon.png?url"; import b from "./b/icon.png?url"; export const App = () => <div css={{vars:{"--a":a,"--b":b}}} />;',
      "a/icon.png": "first",
      "b/icon.png": "second"
    });

    await expect(
      build(
        buildOptions(root, {
          assetNames: "assets/[name]",
          loader: { ".png": "file" },
          write: true
        })
      )
    ).rejects.toThrow("Conflicting esbuild asset output");
    await expect(
      fs.stat(join(root, "out/assets/icon.png"))
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("resolves CSS url tokens through the original native asset", async () => {
    const root = await fixture({
      "styles/main.css": "",
      "icon.png": "asset-bytes"
    });

    const result = await build(
      buildOptions(root, {
        entryPoints: [join(root, "styles/main.css")],
        entryNames: "nested/[name]",
        assetNames: "assets/[name]-[hash]",
        loader: { ".png": "file" },
        plugins: [
          {
            name: "asset-css-fixture",

            setup(build) {
              const assets = new EsbuildAssets(build);
              build.onStart(() => assets.beginBuild());
              build.onResolve({ filter: /.*/ }, (args) =>
                args.kind === "url-token"
                  ? assets.resolveCssUrl(args.path)
                  : undefined
              );

              build.onLoad(
                { filter: /\.css$/, namespace: "file" },
                async () => ({
                  contents: `.icon { background-image: url(${JSON.stringify(await assets.load(join(root, "icon.png"), "?url"))}); }`,
                  loader: "css"
                })
              );

              build.onEnd((result) => assets.finishBuild(result));
            }
          }
        ]
      })
    );

    const asset = result.outputFiles?.find((file) =>
      file.path.endsWith(".png")
    );

    expect(outputText(result, ".css")).toContain(
      `../assets/${asset!.path.split("/").at(-1)}?url`
    );
    expect(
      result.outputFiles?.filter((file) => file.path.endsWith(".png"))
    ).toHaveLength(1);
  });
});
