import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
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
import { CompilationCache } from "./compilationCache.js";
import { compile, type CompileOptions } from "./compile.js";
import {
  type CompileResolutionManifest,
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

async function installedCssDirectory(root: string) {
  const pkg = join(root, "node_modules", "@vanilla-extract", "css");
  await mkdir(pkg, { recursive: true });
  return pkg;
}

it.each(["child", "parent"] as const)(
  "notifies the %s watch for the selected native external",
  async (mode) => {
    const api = "@vanilla-extract/css/fileScope";
    const options = await fixture(`export {color} from "${api}";`);
    const root = options.cwd!;
    const pkg = await installedCssDirectory(root);
    const nearer = await installedCssDirectory(dirname(options.filePath));
    await writeFile(
      join(nearer, "near.mjs"),
      'export const color="unused-nearer";'
    );
    const nearManifest = join(nearer, "package.json");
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
    const link = join(root, "selected.mjs");
    await symlink(target, link);
    const palette = join(root, "palette.mjs"),
      otherPalette = join(root, "other.mjs"),
      theme = join(root, "theme.mjs");
    await writeFile(palette, 'export const tone="palette-red";');
    await writeFile(otherPalette, 'export const tone="palette-blue";');
    await symlink(palette, theme);
    options.contents += 'export {tone} from "virtual:palette";';
    await writeFile(options.filePath, options.contents);
    const retarget = async (link: string, file: string) => {
      await symlink(file, link + ".new");
      await rename(link + ".new", link);
    };
    const mapped = {
      ...options,
      resolvedImports: { [api]: link, "virtual:palette": theme },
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
                  expect(result.watchFiles).toContain(link);
                  expect(result.watchFiles).toContain(theme);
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
      const until = async (value: string) =>
        vi.waitFor(
          () => {
            expect(finished.at(-1)).toEqual([]);
            expect(outputs.at(-1)).toContain(value);
          },
          { timeout: 5000 }
        );
      const alternate = join(pkg, "alternate.mjs");
      await retarget(link, alternate);
      await until('"unexpected-alternate"');
      await writeFile(alternate, 'export const color="edited-selection";');
      await until('"edited-selection"');
      await retarget(link, target);
      await until(JSON.stringify(url));
      await retarget(theme, otherPalette);
      await until('"palette-blue"');
      await writeFile(otherPalette, 'export const tone="palette-green";');
      await until('"palette-green"');
      await retarget(theme, palette);
      await until('"palette-red"');
      await new Promise((resolve) => setTimeout(resolve, 450));
      const count = finished.length;
      await writeFile(
        join(nearer, "near.mjs"),
        'export const color="unused-nearer-b";'
      );
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(finished).toHaveLength(count);
      await writeFile(
        nearManifest,
        JSON.stringify({
          name: "@vanilla-extract/css",
          exports: { "./fileScope": "./near.mjs" }
        })
      );
      await until('"blue"');
      expect(outputs.at(-1)).not.toContain(url);
      expect(outputs.at(-1)).not.toContain("unused-nearer");
      await rm(nearManifest);
      await until(JSON.stringify(url));
    } finally {
      await context.dispose();
    }
  }
);

it.each(["directory-child", "directory-parent", "redirect-parent"] as const)(
  "rebuilds the selected directory input in a real watch (%s)",
  async (mode) => {
    const api = "@vanilla-extract/css/fileScope",
      contents = 'export {color} from "' + api + '";';
    const opts = await fixture(contents),
      root = opts.cwd!,
      dir = join(root, "choices"),
      target = join(root, "scope.mjs");
    const manifest = join(dir, "package.json"),
      marker = join(dir, "selected.txt");
    await mkdir(dir);
    await writeFile(opts.filePath, contents);
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "@vanilla-extract/css",
        exports: {
          "./fileScope": { import: "./scope.mjs", require: "./scope.cjs" }
        }
      })
    );
    await writeFile(target, 'import color from "./pick.cjs";export {color};');
    await writeFile(
      join(root, "scope.cjs"),
      "exports.hasFileScope=()=>false;exports.setFileScope=exports.endFileScope=()=>{};"
    );
    await writeFile(
      join(root, "pick.cjs"),
      'module.exports=require("./choices");'
    );
    for (const [name, color] of [
      ["index", "red"],
      ["blue", "blue"],
      ["green", "green"]
    ]) {
      await writeFile(
        join(dir, name + ".js"),
        "module.exports=" + JSON.stringify(color)
      );
      await writeFile(
        join(root, color + ".mjs"),
        "export const color=" + JSON.stringify(color)
      );
    }
    const mapped: CompileOptions = {
      ...opts,
      format: "esm",
      resolvedImports: { [api]: target }
    };
    let receives = 0;
    if (mode === "redirect-parent")
      mapped.plugins = [
        {
          name: "directory-membership",
          setup(b) {
            b.onResolve({ filter: /fileScope$/ }, async (args) => {
              if (args.importer !== opts.filePath) return;
              receives++;
              const color = (await fs.readdir(dir)).includes("selected.txt")
                ? "blue"
                : "red";
              return {
                path: pathToFileURL(join(root, color + ".mjs")).href,
                external: true,
                watchDirs: [dir]
              };
            });
          }
        }
      ];
    const colors: string[] = [];
    const plugins =
      mode === "directory-child"
        ? resolvedImportPlugin(mapped)
        : [
            {
              name: "parent",
              setup(b: esbuild.PluginBuild) {
                b.onLoad({ filter: /owner[.]css[.]ts$/ }, async () => {
                  const r = await compile(mapped);
                  if (mode === "redirect-parent")
                    expect(r.watchDirs).toContain(dir);
                  else expect(r.watchFiles).toContain(manifest);
                  return {
                    contents: r.source,
                    watchFiles: r.watchFiles,
                    watchDirs: r.watchDirs
                  };
                });
              }
            }
          ];
    const ctx = await esbuild.context({
      absWorkingDir: root,
      entryPoints: [opts.filePath],
      platform: "node",
      format: "esm",
      bundle: mode === "directory-child",
      write: false,
      plugins: [
        ...plugins,
        {
          name: "observe",
          setup(b) {
            b.onEnd((r) => {
              if (r.errors.length || !r.outputFiles) return;
              const src =
                'import {createRequire} from "node:module";const require=createRequire(' +
                JSON.stringify(opts.filePath) +
                ");" +
                r.outputFiles[0]!.text;
              const url =
                "data:text/javascript;base64," +
                Buffer.from(src).toString("base64");
              colors.push(
                execFileSync(
                  process.execPath,
                  [
                    "--input-type=module",
                    "-e",
                    "import {color} from " +
                      JSON.stringify(url) +
                      ";console.log(color)"
                  ],
                  { encoding: "utf8" }
                ).trim()
              );
            });
          }
        }
      ]
    });
    const wait = (color: string) =>
      vi.waitFor(() => expect(colors.at(-1)).toBe(color), { timeout: 6000 });
    try {
      await ctx.watch();
      await wait("red");
      if (mode === "redirect-parent") await writeFile(marker, "chosen");
      else await writeFile(manifest, '{"main":"blue.js"}');
      await wait("blue");
      if (mode === "redirect-parent") {
        await rm(marker);
        await wait("red");
        expect(receives).toBe(colors.length);
      } else {
        await writeFile(manifest, '{"main":"green.js"}');
        await wait("green");
      }
      const count = colors.length;
      await writeFile(join(root, "blue.mjs"), 'export const color="unused";');
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(colors).toHaveLength(count);
    } finally {
      await ctx.dispose();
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
    const cssIssuer = resolve(process.cwd(), "../css/dist/esm/index.mjs");
    const specifier = "#mincho-variant-role";
    const foreign = join(root, "foreign.js");
    const foreignIssuer = join(root, "owner.js");
    const pkg = {
      name: "foreign",
      type: "module",
      imports: { [specifier]: "./foreign.js" }
    };
    await writeFile(join(root, "package.json"), JSON.stringify(pkg));
    await writeFile(foreign, 'export const marker = "foreign";');
    await writeFile(foreignIssuer, `export { marker } from "${specifier}";`);
    const options = {
      ...base,
      cwd: process.cwd(),
      filePath: join(process.cwd(), "src/role-proof.css.ts"),
      contents: `export { rules } from ${JSON.stringify(cssIssuer)};
        export { marker } from ${JSON.stringify(foreignIssuer)};`
    };
    // Compare against stock bundled import selection, independently of the
    // compiler's standalone Node conditions and private-role resolver.
    const records: CompileResolutionManifest["records"][number][] = [];
    const bundle = await esbuild.build({
      absWorkingDir: options.cwd,
      entryPoints: [foreignIssuer],
      bundle: true,
      write: false,
      platform: "node",
      format: "cjs",
      plugins: [
        {
          name: "observe-native-private-role",
          setup(build) {
            build.onStart(async () => {
              for (const importer of [cssIssuer, foreignIssuer]) {
                const from = {
                  importer,
                  namespace: "file",
                  resolveDir: dirname(importer),
                  kind: "import-statement" as const,
                  with: {}
                };
                const selected = await build.resolve(specifier, from);
                expect(selected.errors).toEqual([]);
                const { path, namespace, suffix, external, sideEffects } =
                  selected;
                records.push({
                  request: { ...from, specifier },
                  result: {
                    path,
                    namespace,
                    suffix,
                    external,
                    sideEffects,
                    physicalPath: await realpath(path)
                  }
                });
              }
            });
          }
        }
      ]
    });
    const module = { exports: {} };
    runInNewContext(bundle.outputFiles[0]!.text, { module });
    expect(module.exports).toMatchObject({ marker: "foreign" });
    const role = join(dirname(cssIssuer), "runtime/variantRole.mjs");
    expect(
      records.map(({ result }) => [result.path, result.sideEffects])
    ).toEqual([
      [role, false],
      [foreign, true]
    ]);
    expect(createRequire(cssIssuer).resolve(specifier)).toMatch(
      /variantRole\.cjs$/
    );
    const compiled = await compile(options);
    expect(compiled.watchFiles).toEqual(
      expect.arrayContaining([role, foreign])
    );
    const manifest = { version: 1 as const, records };
    expect(await validateCompileResolutions(options, manifest)).toBe(true);
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ ...pkg, sideEffects: false })
    );
    expect(await validateCompileResolutions(options, manifest)).toBe(false);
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
it.each(["child", "parent"] as const)(
  "watches scope changes and the first installed manifest in the %s",
  async (mode) => {
    const api = "@vanilla-extract/css/fileScope",
      options = await fixture('export {color} from "' + api + '";');
    const root = options.cwd!,
      app = dirname(options.filePath),
      target = join(app, "tone.mjs"),
      near = join(app, "package.json"),
      top = join(root, "package.json");
    const pkg = await installedCssDirectory(app),
      installed = join(pkg, "package.json");
    const manifest = (entry: string) =>
      JSON.stringify({
        name: "@vanilla-extract/css",
        exports: { "./fileScope": { import: entry, require: "./stub.cjs" } }
      });
    await writeFile(target, 'export const color="mapped-blue"');
    await symlink(target, join(pkg, "tone.mjs"));
    await writeFile(top, manifest("./app/tone.mjs"));
    await writeFile(options.filePath, options.contents);
    const mapped = {
      ...options,
      format: "esm" as const,
      resolvedImports: { [api]: target }
    };
    const result: string[] = [];
    const ctx = await esbuild.context({
      absWorkingDir: root,
      platform: "node",
      format: "esm",
      entryPoints: [options.filePath],
      bundle: mode === "child",
      outfile: join(root, "out.mjs"),
      write: false,
      plugins: [
        ...(mode === "child"
          ? resolvedImportPlugin(mapped)
          : [
              {
                name: "parent",
                setup(b: esbuild.PluginBuild) {
                  b.onLoad({ filter: /owner[.]css[.]ts$/ }, async () => {
                    const out = await compile(mapped);
                    return { contents: out.source, watchFiles: out.watchFiles };
                  });
                }
              }
            ]),
        {
          name: "record",
          setup(b) {
            b.onEnd((out) => {
              if (out.errors.length === 0)
                result.push(out.outputFiles![0].text);
            });
          }
        }
      ]
    });
    const wait = async (external: boolean) =>
      vi.waitFor(
        () => {
          expect(result.length).toBeGreaterThan(0);
          expect(
            result.at(-1)!.includes(pathToFileURL(target).href),
            JSON.stringify(result)
          ).toBe(external);
          if (!external) expect(result.at(-1)).toContain("mapped-blue");
        },
        { timeout: 3000 }
      );
    try {
      await ctx.watch();
      await wait(true);
      const sibling = join(root, "sibling.json");
      const initial = await compile(mapped);
      expect(initial.watchFiles).toContain(near);
      expect(initial.watchFiles).not.toContain(installed);
      expect(initial.watchFiles).not.toContain(sibling);
      const count = result.length;
      await writeFile(sibling, "{}");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(result).toHaveLength(count);
      await writeFile(near, '{"name":"other"}');
      await wait(false);
      expect((await compile(mapped)).watchFiles).toEqual(
        expect.arrayContaining([near, installed])
      );
      await writeFile(near, manifest("./tone.mjs"));
      await wait(true);
      await writeFile(near, '{"name":"other"}');
      await wait(false);
      await writeFile(installed, manifest("./tone.mjs"));
      await wait(true);
      await rm(installed);
      await wait(false);
      await rm(near);
      await wait(true);
    } finally {
      await ctx.dispose();
    }
  }
);

it.each(
  (["decline", "redirect", "same-file"] as const).flatMap((choice) =>
    [false, true].map((opaque) => ({ choice, opaque }))
  )
)(
  "adopts the selected mapping through publication after a host $choice (opaque prefix $opaque)",
  async ({ choice, opaque }) => {
    const api = "@vanilla-extract/css/fileScope",
      options = await fixture(
        'export {color} from "@vanilla-extract/css/fileScope";export const later=async()=>(await import("@vanilla-extract/css/fileScope")).color;'
      ),
      root = options.cwd!;
    const pkg = await installedCssDirectory(root);
    const first = join(pkg, "first.mjs"),
      next = join(pkg, "next.mjs"),
      link = join(root, "selection.mjs"),
      redirect = join(root, "other.mjs"),
      manifest = join(pkg, "package.json");
    const set = (f: string) =>
      writeFile(
        manifest,
        JSON.stringify({
          name: "@vanilla-extract/css",
          exports: { "./fileScope": { import: f, require: "./scope.cjs" } }
        })
      );
    await set("./first.mjs");
    await writeFile(first, 'export const color="first";');
    await writeFile(next, 'export const color="next";');
    await writeFile(redirect, 'export const color="redirect";');
    await symlink(first, link);
    const cache = new CompilationCache();
    const queried = vi.fn(),
      ended = vi.fn();
    const guard = { nested: true };
    const hook = vi.fn((args: esbuild.OnResolveArgs) => {
      expect(args.pluginData === undefined || args.pluginData === guard).toBe(
        true
      );
      return undefined;
    });
    let editOnEnd = false;
    const route = vi.fn(() =>
      choice === "redirect"
        ? {
            external: true,
            path: pathToFileURL(redirect).href,
            watchFiles: [redirect]
          }
        : choice === "same-file"
          ? { external: true, path: pathToFileURL(first).href }
          : undefined
    );
    const read = () =>
      compile({
        ...options,
        format: "esm",
        cache,
        resolvedImports: { [api]: link },
        ...(opaque && {
          esbuild: {
            ...esbuild,
            build: <T extends esbuild.BuildOptions>(
              opts: Parameters<typeof esbuild.build<T>>[0]
            ) =>
              esbuild.build<T>(
                Object.assign({}, opts, {
                  plugins: [
                    {
                      name: "sdk-observer",
                      setup(b: esbuild.PluginBuild) {
                        b.onResolve({ filter: /fileScope$/ }, hook);
                      }
                    },
                    ...(opts.plugins ?? [])
                  ]
                })
              )
          }
        }),
        plugins: [
          {
            name: "choose",
            setup(b) {
              b.onEnd(async () => {
                ended();
                if (editOnEnd) await set("./first.mjs");
              });
              b.onResolve({ filter: /fileScope$/ }, async (args) => {
                if (args.pluginData === guard) {
                  queried();
                  return undefined;
                }
                const nested = await b.resolve(args.path, {
                  importer: args.importer,
                  resolveDir: args.resolveDir,
                  kind: args.kind,
                  namespace: args.namespace,
                  pluginData: guard
                });
                expect(nested.errors).toEqual([]);
                return route();
              });
            }
          }
        ]
      });
    const value = async (source: string) => {
      const mod = await import(
        "data:text/javascript;base64," + Buffer.from(source).toString("base64")
      );
      expect(await mod.later()).toBe(mod.color);
      return mod.color;
    };
    for (const change of ["manifest", "link"]) {
      cache.begin();
      const result = await read();
      expect(await value(result.source)).toBe(
        choice === "redirect" ? "redirect" : "first"
      );
      for (const f of [manifest, first, link])
        expect(result.watchFiles.includes(f)).toBe(choice === "decline");
      if (change === "manifest") await set("./next.mjs");
      else {
        await symlink(next, link + ".new");
        await rename(link + ".new", link);
      }
      if (choice !== "decline") await cache.end();
      else
        await expect(cache.end()).rejects.toThrow(
          change === "manifest" ? manifest : link
        );
      if (change === "manifest") await set("./first.mjs");
    }
    await set("./next.mjs");
    cache.begin();
    expect(await value((await read()).source)).toBe(
      choice === "redirect"
        ? "redirect"
        : choice === "same-file"
          ? "first"
          : "next"
    );
    await cache.end();
    editOnEnd = true;
    cache.begin();
    const attempt = async () => {
      const out = await read();
      const color = await value(out.source);
      await cache.end();
      return color;
    };
    if (choice === "decline") await expect(attempt()).rejects.toThrow(manifest);
    else
      expect(await attempt()).toBe(
        choice === "same-file" ? "first" : "redirect"
      );
    expect(route).toHaveBeenCalledTimes(8);
    expect(queried).toHaveBeenCalledTimes(8);
    expect(ended).toHaveBeenCalledTimes(4);
    expect(hook).toHaveBeenCalledTimes(opaque ? 16 : 0);
  }
);

it.each([false, true])(
  "keeps the real edge when an identical lookup outlives the resolver (same-target redirect %s)",
  async (redirect) => {
    const api = "@vanilla-extract/css/fileScope",
      options = await fixture('export {color} from "' + api + '";');
    const pkg = await installedCssDirectory(options.cwd!),
      manifest = join(pkg, "package.json");
    const target = join(pkg, "tone.mjs"),
      link = join(options.cwd!, "mapped.mjs");
    await writeFile(
      manifest,
      JSON.stringify({
        name: "@vanilla-extract/css",
        exports: { "./fileScope": "./tone.mjs" }
      })
    );
    await writeFile(target, 'export const color="blue";');
    await symlink(target, link);
    let entered = false;
    let nested: ReturnType<esbuild.PluginBuild["resolve"]> | undefined;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lookup: esbuild.Plugin = {
      name: "declared-lookup",
      setup(b) {
        b.onEnd(() => {
          release();
        });
        b.onResolve({ filter: /fileScope$/ }, async (args) => {
          expect(args.pluginData).toBeUndefined();
          if (entered) {
            await pending;
            return undefined;
          }
          entered = true;
          nested = b.resolve(args.path, {
            importer: args.importer,
            resolveDir: args.resolveDir,
            namespace: args.namespace,
            kind: args.kind
          });
          return undefined;
        });
      }
    };
    const observe = vi.fn((args: esbuild.OnResolveArgs) => {
      expect(args.pluginData).toBeUndefined();
      if (redirect && observe.mock.calls.length === 1)
        return { external: true, path: pathToFileURL(target).href };
    });
    const sdk: typeof esbuild = {
      ...esbuild,
      build(opts) {
        const plugins = opts.plugins!.flatMap((p) =>
          p.name === "mincho:css-scope-runtime-fallback"
            ? [
                {
                  name: "sdk-choice",
                  setup(b: esbuild.PluginBuild) {
                    b.onResolve({ filter: /fileScope$/ }, observe);
                  }
                },
                p
              ]
            : [p]
        );
        return esbuild.build({ ...opts, plugins });
      }
    };
    const cache = new CompilationCache();
    cache.begin();
    try {
      const output = await compile({
        ...options,
        cache,
        format: "esm",
        resolvedImports: { [api]: link },
        plugins: [lookup],
        esbuild: sdk
      });
      expect(
        (
          await import(
            "data:text/javascript;base64," +
              Buffer.from(output.source).toString("base64")
          )
        ).color
      ).toBe("blue");
      expect(nested).toBeDefined();
      expect((await nested)!.errors).toEqual([]);
      expect(observe).toHaveBeenCalledTimes(2);
      expect(output.watchFiles.includes(link)).toBe(!redirect);
      expect(output.watchFiles.includes(manifest)).toBe(!redirect);
      await writeFile(
        manifest,
        JSON.stringify({
          name: "@vanilla-extract/css",
          exports: { "./fileScope": "./next.mjs" }
        })
      );
      if (redirect) await cache.end();
      else await expect(cache.end()).rejects.toThrow(manifest);
    } finally {
      release();
    }
  }
);
