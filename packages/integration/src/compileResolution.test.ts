import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import esbuild, { type Plugin, type ResolveResult } from "esbuild";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { compile, type CompileOptions } from "./compile.js";
import {
  compilationResolutionOptions,
  createCompileResolutionObserver,
  deferHostRoleLoads,
  resolvedImportPlugin,
  validateCompileResolutions
} from "./compileResolution.js";

async function fixture(contents: string): Promise<CompileOptions> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "compile-resolution-"))
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "app"));
  await writeFile(
    join(root, "package.json"),
    '{"name":"resolution-fixture","type":"module"}'
  );
  return {
    contents,
    cwd: root,
    originalPath: join(root, "app", "owner.ts"),
    filePath: join(root, "app", "owner.css.ts"),
    resolverCache: new Map()
  };
}

it.each(["child", "parent"] as const)(
  "notifies the %s watch for the selected native external",
  async (mode) => {
    const api = "@vanilla-extract/css/fileScope";
    const options = await fixture(`export {color} from "${api}";`);
    const root = options.cwd!;
    const pkg = join(root, "node_modules", "@vanilla-extract", "css");
    await mkdir(pkg, { recursive: true });
    const target = join(pkg, "public.mjs"),
      sibling = join(pkg, "unused.mjs");
    const manifest = join(pkg, "package.json");
    const select = (entry: string) =>
      writeFile(
        manifest,
        JSON.stringify({
          name: "@vanilla-extract/css",
          type: "module",
          exports: {
            "./fileScope": { import: entry, require: "./scaffold.cjs" }
          }
        })
      );
    await select("./public.mjs");
    await writeFile(
      join(pkg, "alternate.mjs"),
      'export const color="unexpected-alternate";'
    );
    await writeFile(target, 'export const color="pink";');
    await writeFile(
      join(pkg, "scaffold.cjs"),
      "exports.hasFileScope=()=>false;exports.setFileScope=exports.endFileScope=()=>{};"
    );
    await writeFile(sibling, "export {};");
    await writeFile(options.filePath, options.contents);
    const mapped = {
      ...options,
      resolvedImports: { [api]: target },
      format: "esm" as const
    };
    const finished: string[][] = [];
    const outputs: string[] = [];
    const plugins: Plugin[] =
      mode === "child"
        ? resolvedImportPlugin(mapped)
        : [
            {
              name: "compile-parent",
              setup(build) {
                build.onLoad({ filter: /owner[.]css[.]ts$/ }, async () => {
                  const result = await compile(mapped);
                  expect(result.watchFiles).toContain(manifest);
                  expect(result.watchFiles).toContain(target);
                  expect(result.watchFiles).not.toContain(sibling);
                  return {
                    contents: result.source,
                    watchFiles: result.watchFiles
                  };
                });
              }
            }
          ];
    const context = await esbuild.context({
      absWorkingDir: root,
      entryPoints: [options.filePath],
      outfile: join(root, "consumer.mjs"),
      format: "esm",
      platform: "node",
      bundle: mode === "child",
      write: false,
      plugins: [
        ...plugins,
        {
          name: "observe-end",
          setup(b) {
            b.onEnd((r) => {
              finished.push(r.errors.map((error) => error.text));
              outputs.push(r.outputFiles?.[0]?.text ?? "");
            });
          }
        }
      ]
    });
    try {
      await context.watch();
      await vi.waitFor(() => expect(finished).toEqual([[]]), { timeout: 5000 });
      const url = pathToFileURL(target).href;
      expect(outputs[0]).toContain(JSON.stringify(url));
      await writeFile(sibling, "export const unrelated=true;");
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(finished).toEqual([[]]);
      await writeFile(target, 'export const color="blue";');
      await vi.waitFor(() => expect(finished).toEqual([[], []]), {
        timeout: 5000
      });
      expect(outputs[1]).toContain(JSON.stringify(url));
      await select("./alternate.mjs");
      await vi.waitFor(() => expect(finished).toHaveLength(3), {
        timeout: 5000
      });
      expect(finished[2]).toEqual([]);
      expect(outputs[2]).not.toContain(url);
      expect(outputs[2]).toContain('"blue"');
      await select("./public.mjs");
      await vi.waitFor(() => expect(finished).toHaveLength(4), {
        timeout: 5000
      });
      expect(finished[3]).toEqual([]);
      expect(outputs[3]).toContain(JSON.stringify(url));
    } finally {
      await context.dispose();
    }
  }
);

async function capture(
  options: CompileOptions,
  plugins: Plugin[] = [],
  expectedColor?: string
) {
  const observer = createCompileResolutionObserver(options);
  const build = (observe: boolean) =>
    esbuild.build({
      ...compilationResolutionOptions(options),
      stdin: {
        contents: options.contents,
        loader: "ts",
        sourcefile: "owner.css.ts",
        resolveDir: dirname(options.filePath)
      },
      bundle: true,
      metafile: true,
      write: false,
      logLevel: "silent",
      plugins: [
        ...(observe ? [observer.plugin] : []),
        ...resolvedImportPlugin(options),
        ...plugins.map((plugin) =>
          observe ? observer.observePlugin(plugin) : plugin
        )
      ]
    });
  const ordinary = await build(false);
  const observed = await build(true);
  expect(observed.outputFiles[0]?.text).toBe(ordinary.outputFiles[0]?.text);
  expect(observed.metafile).toEqual(ordinary.metafile);
  if (expectedColor !== undefined) {
    const module = { exports: {} };
    runInNewContext(observed.outputFiles[0]!.text, { module });
    expect(module.exports).toMatchObject({ color: expectedColor });
  }
  return observer.finish(observed.metafile);
}

describe("native compilation resolution proofs", () => {
  it("does not take ownership through a caller alias or opaque handler", async () => {
    const cssIssuer = resolve(process.cwd(), "../css/dist/esm/index.mjs");
    const filePath = join(process.cwd(), "src/role-proof.css.ts");
    const request = "#mincho-variant-role";

    for (const [alias, opaque] of [
      [
        {
          "@vanilla-extract/css/functionSerializer":
            "custom-function-serializer"
        },
        false
      ],
      [undefined, true]
    ] as const) {
      const options = { filePath, alias };
      const resolveWith = async (
        plugins: Plugin[],
        conditions: string[] | undefined
      ) => {
        let selected: ResolveResult | undefined;
        await esbuild.build({
          ...compilationResolutionOptions(options),
          conditions,
          stdin: { contents: "" },
          bundle: true,
          write: false,
          plugins: [
            ...plugins,
            {
              name: "observe-native-css-role-decline",
              setup(build) {
                build.onStart(async () => {
                  selected = await build.resolve(request, {
                    importer: cssIssuer,
                    namespace: "file",
                    resolveDir: dirname(cssIssuer),
                    kind: "import-statement"
                  });
                });
              }
            }
          ]
        });
        expect(selected?.errors).toEqual([]);
        expect(selected?.namespace).toBe("file");
        expect(selected?.external).toBe(false);
        return selected;
      };
      for (const [conditions, extension] of [
        [undefined, "mjs"],
        [[], "cjs"]
      ] as const) {
        const native = await resolveWith([], conditions && [...conditions]);
        expect(native?.path.endsWith("variantRole." + extension)).toBe(true);
        const deferred: string[] = [];
        const observed = await resolveWith(
          [
            deferHostRoleLoads(
              () => opaque,
              (path) => deferred.push(path)
            )
          ],
          conditions && [...conditions]
        );
        const cjsRole = createRequire(cssIssuer).resolve(request);
        const esmRole = join(dirname(cssIssuer), "runtime/variantRole.mjs");
        expect(deferred).toEqual(opaque ? [cjsRole, esmRole] : []);
        expect(observed).toEqual(native);
      }
    }
  });

  it.each(["#mincho-variant-role", "#mincho-*"])(
    "preserves the native external request for the private CSS role (%s)",
    async (external) => {
      const cssIssuer = resolve(process.cwd(), "../css/dist/esm/index.mjs");
      const filePath = join(process.cwd(), "src/role-proof.css.ts");
      const options = { filePath, externals: [external] };
      const specifier = "#mincho-variant-role";
      const bundle = async (plugins: Plugin[]) => {
        const result = await esbuild.build({
          ...compilationResolutionOptions(options),
          entryPoints: [cssIssuer],
          bundle: true,
          write: false,
          metafile: true,
          plugins
        });
        return Object.values(result.metafile.outputs).flatMap(
          (output) => output.imports
        );
      };
      const native = await bundle([]);
      expect(native).toContainEqual(
        expect.objectContaining({ path: specifier, external: true })
      );
      expect(
        await bundle([
          deferHostRoleLoads(
            () => true,
            () => {}
          )
        ])
      ).toEqual(native);
    }
  );

  it("keeps the host's local tsconfig target for the private CSS role", async () => {
    const options = await fixture("");
    const importer = resolve(process.cwd(), "../css/dist/esm/index.mjs");
    options.filePath = join(process.cwd(), "src/role-proof.css.ts");
    const specifier = "#mincho-variant-role";
    const target = join(options.cwd!, "local-role.mjs");
    await writeFile(target, "export const role = 'local';");
    const select = async (plugins: Plugin[]) => {
      let result: ResolveResult | undefined;
      await esbuild.build({
        ...compilationResolutionOptions(options),
        tsconfigRaw: { compilerOptions: { paths: { [specifier]: [target] } } },
        stdin: { contents: "" },
        bundle: true,
        write: false,
        plugins: [
          ...plugins,
          {
            name: "read-local-role",
            setup(build) {
              build.onStart(async () => {
                result = await build.resolve(specifier, {
                  importer,
                  namespace: "file",
                  resolveDir: dirname(importer),
                  kind: "import-statement"
                });
              });
            }
          }
        ]
      });
      return result;
    };
    const native = await select([]);
    expect(native).toMatchObject({ path: target, errors: [], external: false });
    expect(
      await select([
        deferHostRoleLoads(
          () => true,
          () => {}
        )
      ])
    ).toEqual(native);
  });

  it.each([false, true])(
    "follows the host's private role constructor with preserveSymlinks=%s",
    async (preserveSymlinks) => {
      const cssIssuer = resolve(process.cwd(), "../css/dist/esm/index.mjs");
      const filePath = join(process.cwd(), "src/role-proof.css.ts");
      const options = await fixture(
        `import { rules } from ${JSON.stringify(cssIssuer)};
         export const className = rules({ base: { color: "blue" } })({});`
      );
      const target = join(options.cwd!, "role.mjs");
      const constructor = join(options.cwd!, "createRuntimeFn.mjs");
      const installed = join(options.cwd!, "installed");
      await mkdir(installed);
      const legacy = join(installed, "variantRole.mjs");
      await writeFile(
        legacy,
        `import {createRuntimeFn} from "./createRuntimeFn.mjs";
        export const createSerializedVariant = (config, vars) => createRuntimeFn({...config, propVars:vars});
        export const prepareImplicitCxRole = value => ({value});`
      );
      await writeFile(
        join(installed, "createRuntimeFn.mjs"),
        'export const createRuntimeFn = () => () => "theme-green";'
      );
      await symlink(legacy, target);
      await writeFile(
        constructor,
        'export function createRuntimeFn() { return () => "theme-blue"; }'
      );
      const compiled = await compile({
        ...options,
        cwd: process.cwd(),
        filePath,
        originalPath: filePath,
        esbuild: {
          ...esbuild,
          build: (base) =>
            esbuild.build({
              ...base,
              preserveSymlinks,
              tsconfigRaw: {
                compilerOptions: { paths: { "#mincho-variant-role": [target] } }
              }
            })
        }
      });
      expect(compiled.watchFiles.includes(constructor)).toBe(preserveSymlinks);
      expect(compiled.source).toContain(
        preserveSymlinks ? "theme-blue" : "theme-green"
      );
    }
  );

  it("returns actual private role file dependencies to the parent", async () => {
    const cssIssuer = resolve(process.cwd(), "../css/dist/esm/index.mjs");
    const filePath = join(process.cwd(), "src/role-proof.css.ts");
    const role = createRequire(
      createRequire(filePath).resolve("@mincho-js/css")
    ).resolve("#mincho-variant-role");
    const nativeRole = resolve(dirname(cssIssuer), "runtime/variantRole.mjs");
    const constructor = resolve(
      dirname(cssIssuer),
      "runtime/createRuntimeFn.mjs"
    );
    const compiled = await compile({
      filePath,
      originalPath: filePath,
      resolverCache: new Map(),
      contents:
        "export { rules as realRules } from " + JSON.stringify(cssIssuer)
    });
    expect(compiled.source).toContain("realRules");
    expect(compiled.watchFiles).not.toContain(role);
    expect(compiled.watchFiles).toEqual(
      expect.arrayContaining([nativeRole, constructor])
    );
  });

  it("replays the native module key for a private CSS role and leaves foreign imports alone", async () => {
    const base = await fixture("");
    const root = base.cwd!;
    const application = {
      ...base,
      filePath: join(process.cwd(), "src/role-proof.css.ts")
    };
    const specifier = "#mincho-variant-role";
    const appOwner = resolve(
      process.cwd(),
      "../css/dist/esm/runtime/variantRole.mjs"
    );
    const cssIssuer = resolve(process.cwd(), "../css/dist/esm/index.mjs");
    const makeRequest = (importer: string) => ({
      importer,
      namespace: "file",
      resolveDir: dirname(importer),
      kind: "import-statement" as const,
      with: {}
    });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        type: "module",
        imports: { [specifier]: "./foreign.js" }
      })
    );
    const foreign = join(root, "foreign.js");
    await writeFile(foreign, 'export const marker = "foreign";');
    const request = makeRequest(cssIssuer);
    await esbuild.build({
      ...compilationResolutionOptions(application),
      stdin: { contents: "", resolveDir: root },
      bundle: true,
      write: false,
      plugins: [
        deferHostRoleLoads(
          () => true,
          () => {}
        ),
        {
          name: "mincho:verify-private-role-module",
          setup(build) {
            build.onStart(async () => {
              const actual = await build.resolve(specifier, request);
              expect(actual.errors).toEqual([]);
              expect(actual).toMatchObject({ external: false, path: appOwner });
              const other = await build.resolve(
                specifier,
                makeRequest(base.filePath)
              );
              expect(other.errors).toEqual([]);
              expect(other).toMatchObject({ external: false, path: foreign });
              const { external, namespace, path, sideEffects, suffix } = actual;
              expect(
                await validateCompileResolutions(application, {
                  version: 1,
                  records: [
                    {
                      request: { specifier, ...request },
                      result: {
                        path,
                        namespace,
                        suffix,
                        external,
                        sideEffects,
                        physicalPath: await realpath(appOwner)
                      }
                    }
                  ]
                })
              ).toBe(true);
            });
          }
        }
      ]
    });
  });

  it.each([
    "extension",
    "nearer-package",
    "package-exports",
    "side-effects"
  ] as const)(
    "rechecks %s lookup changes without recompiling or loading sources",
    async (change) => {
      const options = await fixture(
        `export { color } from "${change === "extension" ? "./dep" : "theme-tokens"}";`
      );
      const root = options.cwd!;
      await mkdir(join(root, "node_modules", "theme-tokens"), {
        recursive: true
      });
      const packagePath = join(root, "node_modules", "theme-tokens");
      const nearer = join(root, "app", "node_modules", "theme-tokens");
      await writeFile(
        join(packagePath, "package.json"),
        '{"exports":"./red.js"}'
      );
      await writeFile(join(packagePath, "red.js"), 'export const color="red";');
      await writeFile(
        join(packagePath, "blue.js"),
        'export const color="blue";'
      );
      await writeFile(join(root, "app", "dep.js"), 'export const color="red";');
      const manifest = await capture(options, [], "red");
      expect(manifest).toBeDefined();

      const build = vi.fn(esbuild.build);
      const context = vi.fn(esbuild.context);
      const observedOptions = {
        ...options,
        esbuild: { ...esbuild, build, context }
      };
      expect(await validateCompileResolutions(observedOptions, manifest)).toBe(
        true
      );
      expect(build).not.toHaveBeenCalled();
      expect(context).toHaveBeenCalledTimes(1);
      expect(context.mock.calls[0]?.[0].stdin?.contents).toBe("");

      if (change === "extension")
        await writeFile(
          join(root, "app", "dep.ts"),
          'export const color="blue";'
        );
      else if (change === "nearer-package") {
        await mkdir(nearer, { recursive: true });
        await writeFile(join(nearer, "package.json"), '{"main":"index.js"}');
        await writeFile(join(nearer, "index.js"), 'export const color="blue";');
      } else
        await writeFile(
          join(packagePath, "package.json"),
          JSON.stringify({
            exports: change === "package-exports" ? "./blue.js" : "./red.js",
            ...(change === "side-effects" ? { sideEffects: false } : {})
          })
        );

      expect(await validateCompileResolutions(observedOptions, manifest)).toBe(
        false
      );
      expect(build).not.toHaveBeenCalled();
      const updated = await capture(
        options,
        [],
        change === "side-effects" ? "red" : "blue"
      );
      const selected = updated?.records[0]?.result;
      expect(selected?.path).toBe(
        change === "extension"
          ? join(root, "app/dep.ts")
          : change === "nearer-package"
            ? join(nearer, "index.js")
            : join(
                packagePath,
                change === "package-exports" ? "blue.js" : "red.js"
              )
      );
      expect(selected?.sideEffects).toBe(change !== "side-effects");
      expect(await validateCompileResolutions(options, updated)).toBe(true);
    }
  );

  it("retains native alias priority instead of recursively rewriting alias targets", async () => {
    const options = await fixture('export {color} from "first";');
    for (const [name, color] of [
      ["second", "red"],
      ["third", "blue"]
    ]) {
      const directory = join(options.cwd!, "node_modules", name!);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "package.json"), '{"main":"index.js"}');
      await writeFile(
        join(directory, "index.js"),
        `export const color="${color}";`
      );
    }
    options.alias = { first: "second", second: "third" };
    const manifest = await capture(options);
    expect(manifest?.records[0]?.result.path).toContain("/second/index.js");
    expect(await validateCompileResolutions(options, manifest)).toBe(true);
  });

  it.each(["paths", "baseUrl"] as const)(
    "replays native tsconfig %s in each importer's resolution directory",
    async (setting) => {
      const options = await fixture('export {color} from "./nested/dep";');
      const directory = join(options.cwd!, "app", "nested");
      await mkdir(directory);
      await writeFile(
        join(directory, "dep.ts"),
        'export {color} from "tokens";'
      );
      for (const color of ["red", "blue"]) {
        await mkdir(join(directory, color));
        await writeFile(
          join(directory, color, "tokens.ts"),
          `export const color="${color}";`
        );
      }
      const configure = (color: string) =>
        writeFile(
          join(directory, "tsconfig.json"),
          JSON.stringify({
            compilerOptions:
              setting === "paths"
                ? { paths: { tokens: [`./${color}/tokens.ts`] } }
                : { baseUrl: `./${color}` }
          })
        );
      await configure("red");
      const manifest = await capture(options);
      expect(
        manifest?.records.find(({ request }) => request.specifier === "tokens")
      ).toMatchObject({
        request: { importer: join(directory, "dep.ts"), resolveDir: directory },
        result: { path: join(directory, "red", "tokens.ts") }
      });
      expect(await validateCompileResolutions(options, manifest)).toBe(true);
      await configure("blue");
      expect(await validateCompileResolutions(options, manifest)).toBe(false);
      const changed = await capture(options);
      expect(
        changed?.records.find(({ request }) => request.specifier === "tokens")
          ?.result.path
      ).toBe(join(directory, "blue", "tokens.ts"));
      expect(await validateCompileResolutions(options, changed)).toBe(true);
    }
  );

  it("records conditional import/require modes, attributes and external edges", async () => {
    const options = await fixture(`import {color} from "theme-tokens";
      import data from "./data.json" with {type:"json"};
      import fs from "node:fs";
      export const values=[color,require("theme-tokens").color,data,fs];`);
    const directory = join(options.cwd!, "node_modules", "theme-tokens");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "package.json"),
      '{"exports":{"import":"./import.js","require":"./require.cjs"}}'
    );
    await writeFile(
      join(directory, "import.js"),
      'export const color="import";'
    );
    await writeFile(join(directory, "require.cjs"), 'exports.color="require";');
    await writeFile(join(options.cwd!, "app", "data.json"), '{"value":1}');
    const manifest = await capture(options);
    const calls =
      manifest?.records.filter(
        (record) => record.request.specifier === "theme-tokens"
      ) ?? [];
    expect(new Set(calls.map((record) => record.request.kind))).toEqual(
      new Set(["import-statement", "require-call"])
    );
    expect(new Set(calls.map((record) => record.result.path)).size).toBe(2);
    expect(
      manifest?.records.some((record) => record.request.with.type === "json")
    ).toBe(true);
    expect(
      manifest?.records.some(
        (record) => record.result.external && record.result.path === "node:fs"
      )
    ).toBe(true);
    expect(await validateCompileResolutions(options, manifest)).toBe(true);
  });

  it("keeps optional unresolved imports unchanged but marks their graph unknown", async () => {
    const options = await fixture(
      'let optional;try{optional=require("missing-optional");}catch{};export {optional};'
    );
    const manifest = await capture(options);
    expect(manifest).toBeUndefined();
    expect(await validateCompileResolutions(options, manifest)).toBe(false);
  });

  it.each([
    [
      "decorators",
      "const sealed = (value: unknown) => value; export @sealed class Factory {}"
    ],
    [
      "class-private-field",
      "export class Factory { #value = 1; value() { return this.#value; } }"
    ],
    ["object-rest-spread", "export const copy = value => ({ ...value });"]
  ])(
    "retains resolution proofs when lowering %s creates internal runtime helpers",
    async (syntax, source) => {
      const options = await fixture('export * from "./dependency.ts";');
      await writeFile(join(options.cwd!, "app", "dependency.ts"), source);
      const lower: Plugin = {
        name: "lower-syntax",
        setup(build) {
          build.initialOptions.supported = { [syntax]: false };
        }
      };
      const manifest = await capture(options, [lower]);
      expect(manifest).toBeDefined();
      expect(await validateCompileResolutions(options, manifest)).toBe(true);
    }
  );

  it("still records and revalidates a real external import named like the internal runtime", async () => {
    const options = await fixture('export * from "<runtime>";');
    options.externals = ["<runtime>"];
    const manifest = await capture(options);
    expect(manifest?.records).toHaveLength(1);
    expect(manifest?.records[0]?.request.specifier).toBe("<runtime>");
    expect(await validateCompileResolutions(options, manifest)).toBe(true);
    expect(
      await validateCompileResolutions({ ...options, externals: [] }, manifest)
    ).toBe(false);
  });

  it("retains resolution proofs through a query-bearing physical importer", async () => {
    const options = await fixture(
      'export { color } from "./dep.js?theme=dark";'
    );
    await writeFile(
      join(options.cwd!, "app", "dep.js"),
      'export { color } from "./leaf.js";'
    );
    await writeFile(
      join(options.cwd!, "app", "leaf.js"),
      'export const color = "red";'
    );
    const manifest = await capture(options);
    expect(manifest).toBeDefined();
    expect(await validateCompileResolutions(options, manifest)).toBe(true);
  });

  it("rejects glob graphs whose future imports are not in the observed edge set", async () => {
    const options = await fixture(
      "export const load=name=>import(`./parts/${name}.js`);"
    );
    await mkdir(join(options.cwd!, "app", "parts"));
    await writeFile(
      join(options.cwd!, "app", "parts", "red.js"),
      'export default "red";'
    );
    expect(await capture(options)).toBeUndefined();
  });

  it.each(["import", "require"])(
    "rejects an initially empty %s glob even when its warning is suppressed",
    async (loader) => {
      const options = await fixture(
        `export const load = name => ${loader}(\`./parts/\${name}.js\`);`
      );
      const directory = join(options.cwd!, "app", "parts");
      await mkdir(directory);
      const silence: Plugin = {
        name: "silence-empty-glob",
        setup(build) {
          build.initialOptions.logOverride = { "empty-glob": "silent" };
        }
      };
      const manifest = await capture(options, [silence]);
      expect(manifest).toBeUndefined();
      await writeFile(join(directory, "blue.js"), 'export default "blue";');
      expect(await validateCompileResolutions(options, manifest)).toBe(false);
      expect(await capture(options, [silence])).toBeUndefined();
    }
  );

  it("leaves opaque resolver hooks in their original order without double invocation", async () => {
    const options = await fixture('export {color} from "virtual-theme";');
    const resolve = vi.fn(() => ({ path: "theme", namespace: "virtual" }));
    const plugin: Plugin = {
      name: "opaque-resolver",
      setup(build) {
        build.onResolve({ filter: /^virtual-theme$/ }, resolve);
        build.onLoad({ filter: /.*/, namespace: "virtual" }, () => ({
          contents: 'export const color="red";',
          loader: "js"
        }));
      }
    };
    expect(await capture(options, [plugin])).toBeUndefined();
    // One ordinary build and one observed build, each invokes the hook once.
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("does not trust plugin data hidden behind an onLoad-only bridge", async () => {
    const options = await fixture('export {color} from "./dep.js";');
    await writeFile(
      join(options.cwd!, "app", "dep.js"),
      'export {color} from "./leaf.js";'
    );
    await writeFile(
      join(options.cwd!, "app", "leaf.js"),
      'export const color="red";'
    );
    const plugin: Plugin = {
      name: "opaque-load-context",
      setup(build) {
        build.onLoad({ filter: /dep\.js$/ }, () => ({
          contents: 'export {color} from "./leaf.js";',
          loader: "js",
          resolveDir: join(options.cwd!, "app"),
          pluginData: { hidden: true }
        }));
      }
    };
    expect(await capture(options, [plugin])).toBeUndefined();
  });

  it("revalidates host-resolved mappings from their lexical path", async () => {
    const options = await fixture('export {color} from "virtual-theme";');
    const root = options.cwd!;
    await writeFile(join(root, "red.js"), 'export const color="red";');
    await writeFile(join(root, "blue.js"), 'export const color="blue";');
    const link = join(root, "current.js");
    await symlink(join(root, "red.js"), link);
    options.resolvedImports = { "virtual-theme": link };
    const manifest = await capture(options);
    expect(await validateCompileResolutions(options, manifest)).toBe(true);
    await rm(link);
    await symlink(join(root, "blue.js"), link);
    expect(await validateCompileResolutions(options, manifest)).toBe(false);
  });
});
