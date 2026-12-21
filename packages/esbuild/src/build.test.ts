import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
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
import { build as nativeBuild, transform, type Plugin } from "esbuild";
import MagicString from "magic-string";

interface FixtureCssNode {
  type: string;
  name?: string;
  selectors?: string[];
  nodes?: FixtureCssNode[];
  prop?: string;
  value?: string;
}

// Resolve through the workspace's declared Vite dependency.
const { parse: parseFixtureCss } = createRequire(
  createRequire(resolve("package.json")).resolve("vite/package.json")
)("postcss") as { parse: (css: string) => FixtureCssNode };

function classDeclarationValues(cls: string, css: string, property: string) {
  expect(cls).toMatch(/^[\w-]+$/);
  const values: string[] = [];
  let conditional = false;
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
          child.prop === property &&
          typeof child.value === "string"
        ) {
          if (unconditional) values.push(child.value);
          else conditional = true;
        }
        visit(child, false);
      }
    }
  }
  visit(parseFixtureCss(css), true);
  return conditional ? [] : values;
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

async function fixture(files: Record<string, string>) {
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

describe("buildWithMincho transaction", () => {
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

  it.each(["ts", "tsx"])(
    "preserves owner-configured decorator syntax in the sidecar dependency compile (%s)",
    async (extension) => {
      const root = await fixture({
        "app/.babelrc.json": JSON.stringify({
          parserOpts: {
            plugins: [["decorators", { decoratorsBeforeExport: false }]]
          }
        }),
        [`app/entry.${extension}`]:
          'import { make } from "../factory"; export const className = make();',
        "factory.ts": `import { style } from "@vanilla-extract/css";
        function sealed(value) { return value; }
        export @sealed class Factory {}
        const rule = <const>{ color: "tomato" };
        export const make = () => style(rule);`
      });
      const result = await buildWithMincho({
        absWorkingDir: root,
        entryPoints: [`app/entry.${extension}`],
        outdir: "out",
        write: false,
        mincho: {
          cache: false,
          execution: { workers: 0 },
          extractCalls: { "./factory.ts": ["make"] }
        }
      });
      expect(
        result
          .outputFiles!.filter((file) => file.path.endsWith(".css"))
          .map((file) => file.text)
          .join("\n")
      ).toContain("color: tomato");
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
      const pkg = join("node_modules", packageName);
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
