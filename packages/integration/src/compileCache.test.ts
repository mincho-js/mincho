import { createRequire, syncBuiltinESMExports } from "node:module";
import { countNativeBuilds, originalBuild } from "./test/nativeBuild.js";
import disk, {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  writeFile,
  rm,
  realpath,
  symlink,
  unlink
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import esbuild from "esbuild";
import { loadPartialConfig, type TransformOptions } from "@babel/core";
import { cachedCompile } from "./compileCache.js";
import { compile } from "./compile.js";
import { CompilationCache } from "./compilationCache.js";
import { CompilationDiagnostics } from "./diagnostics.js";
import { processDefineRulesPresetRegistryFile } from "./defineRulesPreset.js";

it("rejects a live dependency retarget instead of assigning another producer's assets", async () => {
  const cacheDir = join(process.cwd(), ".cache");
  await mkdir(cacheDir, { recursive: true });
  const root = await realpath(
    await mkdtemp(join(cacheDir, "selected-physical-origin-"))
  );
  try {
    const link = join(root, "theme.css.ts");
    const filePath = join(root, "owner.css.ts");
    await writeFile(join(root, "package.json"), '{"name":"native-symlink"}');
    for (const color of ["red", "blue"]) {
      await mkdir(join(root, color));
      await writeFile(
        join(root, color, "theme.css.ts"),
        `import {globalStyle} from '@vanilla-extract/css';globalStyle('.probe',{color:'${color}',backgroundImage:'url("./icon.svg")'});`
      );
      await writeFile(join(root, color, "icon.svg"), `<svg>${color}</svg>`);
    }
    const first = join(root, "red", "theme.css.ts");
    const next = join(root, "blue", "theme.css.ts");
    await symlink(first, link);
    const options = {
      cwd: root,
      filePath,
      originalPath: filePath,
      contents: 'import "./theme.css.ts";',
      resolverCache: new Map(),
      esbuild: {
        ...esbuild,
        build<T extends esbuild.BuildOptions>(
          options: Parameters<typeof esbuild.build<T>>[0]
        ) {
          return esbuild.build<T>(
            Object.assign({}, options, { preserveSymlinks: true })
          );
        }
      }
    };
    const assertOrigin = async (origin: string, color: string) => {
      const result = await compile(options);
      const observed: unknown[] = [];
      await processDefineRulesPresetRegistryFile({
        ...result,
        filePath,
        async serializeCssArtifact(artifact) {
          observed.push([
            artifact.origin,
            artifact.cssObjs,
            await readFile(join(dirname(artifact.origin), "icon.svg"), "utf8")
          ]);
          return "";
        }
      });
      expect(observed).toEqual([
        [
          origin,
          expect.arrayContaining([
            expect.objectContaining({
              rule: expect.objectContaining({ color })
            })
          ]),
          `<svg>${color}</svg>`
        ]
      ]);
    };
    await assertOrigin(first, "red");
    const cache = new CompilationCache();
    const readSource = vi.spyOn(cache, "readFile");
    const cachedMode = await compile({ ...options, cache });
    expect(readSource).toHaveBeenCalledWith(first);
    expect(readSource).not.toHaveBeenCalledWith(link);
    expect(cachedMode.watchFiles).toEqual(
      expect.arrayContaining([first, link])
    );

    let retargeted = false;
    await expect(
      compile({
        ...options,
        async readFile(file) {
          const contents = await readFile(file, "utf8");
          if (file === link) {
            await unlink(link);
            await symlink(next, link);
            retargeted = true;
          }
          return contents;
        }
      })
    ).rejects.toThrow(
      "Mincho source producer changed during compilation: " + link
    );
    expect(retargeted).toBe(true);
    await assertOrigin(next, "blue");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("sidecar compilation cache", () => {
  it("invalidates scoped dependencies when configured parser plugins change", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "compile-parser-"))
    );
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    onTestFinished(async () => {
      cwd.mockRestore();
      await rm(root, { recursive: true, force: true });
    });
    await writeFile(
      join(root, "package.json"),
      '{"name":"compile-parser-fixture"}'
    );
    await writeFile(
      join(root, "dependency.ts"),
      `
      const sealed = (value: unknown) => value;
      export @sealed class Factory {}
    `
    );
    const build = countNativeBuilds();
    const options = {
      cache: new CompilationCache(),
      esbuild: { ...esbuild, build },
      cwd: root,
      filePath: join(root, "entry.css.ts"),
      originalPath: join(root, "entry.ts"),
      contents: 'export { Factory } from "./dependency.ts";',
      resolverCache: new Map<string, string>(),
      parserPlugins: [
        ["decorators", { decoratorsBeforeExport: false }]
      ] as NonNullable<TransformOptions["parserOpts"]>["plugins"]
    };

    await compile({ ...options, resolverCache: new Map() });
    await compile({ ...options, resolverCache: new Map() });
    expect(build).toHaveBeenCalledTimes(1);
    await expect(
      compile({ ...options, resolverCache: new Map(), parserPlugins: [] })
    ).rejects.toThrow(/decorators/);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it.each(["alias", "resolvedImports"] as const)(
    "resolves authoring source %s and invalidates changed targets",
    async (resolution) => {
      const root = await mkdtemp(join(tmpdir(), "compile-alias-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      await writeFile(
        join(root, "package.json"),
        '{"name":"compile-alias-fixture"}'
      );
      for (const color of ["red", "blue"])
        await writeFile(
          join(root, `${color}.ts`),
          `export const color = "${color}";`
        );
      const build = countNativeBuilds();
      const options = {
        cache: new CompilationCache(),
        esbuild: { ...esbuild, build },
        originalPath: join(root, "owner.ts"),
        filePath: join(root, "owner.css.ts"),
        cwd: root,
        contents: 'export { color } from "test-preset";',
        resolverCache: new Map<string, string>()
      };
      const run = (color: string) =>
        compile({
          ...options,
          [resolution]: { "test-preset": join(root, `${color}.ts`) }
        });

      expect((await run("red")).source).toContain('"red"');
      expect((await run("blue")).source).toContain('"blue"');
      expect((await run("red")).source).toContain('"red"');
      expect(build).toHaveBeenCalledTimes(2);
    }
  );

  it.each([
    { target: "package", persistent: false },
    { target: "package", persistent: true },
    { target: "scoped-package-subpath", persistent: false },
    { target: "directory-subpath", persistent: false },
    { target: "directory-subpath", persistent: true },
    { target: "package-import", persistent: false },
    { target: "package-import", persistent: true },
    { target: "relative-path", persistent: true }
  ] as const)(
    "follows retargeted $target resolutions with persistent cache $persistent",
    async ({ target, persistent }) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "cache-package-alias-"))
      );
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      onTestFinished(async () => {
        cwd.mockRestore();
        await rm(root, { recursive: true, force: true });
      });
      await writeFile(
        join(root, "package.json"),
        '{"name":"package-alias-test"}'
      );
      const scoped = target === "scoped-package-subpath";
      const directory = target === "directory-subpath";
      const packageName = scoped ? "@fixture/theme-tokens" : "theme-tokens";
      await mkdir(join(root, "node_modules", ...(scoped ? ["@fixture"] : [])), {
        recursive: true
      });
      if (directory) await mkdir(join(root, "alias-root"));
      for (const color of ["red", "blue"]) {
        await mkdir(join(root, color));
        await writeFile(
          join(root, color, "package.json"),
          JSON.stringify({
            name: packageName,
            exports: { ".": "./tokens.ts", "./tokens": "./tokens.ts" }
          })
        );
        await writeFile(
          join(root, color, "tokens.ts"),
          `export const color = "${color}";`
        );
      }
      const link = directory
        ? join(root, "alias-root", "current")
        : join(root, "node_modules", packageName);
      await symlink(join(root, "red"), link, "dir");
      const cacheDirectory = join(root, "cache");
      const createCache = () => {
        const cache = new CompilationCache();
        if (persistent)
          cache.configure(undefined, cacheDirectory, "alias-test");
        return cache;
      };
      const cache = createCache();
      const build = countNativeBuilds();
      const diagnostics = new CompilationDiagnostics({ json: "unused.json" });
      const options = {
        cache,
        esbuild: { ...esbuild, build },
        originalPath: join(root, "owner.ts"),
        filePath: join(root, "owner.css.ts"),
        cwd: root,
        contents: `export { color } from "${target === "package-import" ? packageName : directory ? "preset/current/tokens.ts" : "preset"}";`,
        alias:
          target === "package-import"
            ? undefined
            : {
                preset: directory
                  ? "./alias-root"
                  : target === "relative-path"
                    ? "./node_modules/theme-tokens/tokens.ts"
                    : scoped
                      ? `${packageName}/tokens`
                      : packageName
              },
        resolverCache: new Map<string, string>()
      };
      const run = () =>
        diagnostics.run(options.filePath, "package-alias", () =>
          compile({ ...options, cache: persistent ? createCache() : cache })
        );

      expect((await run()).source).toContain('"red"');
      expect((await run()).source).toContain('"red"');
      // Old physical files, source and alias text remain unchanged. A fresh
      // cache instance also exercises the previous persistent manifest.
      await unlink(link);
      await symlink(join(root, "blue"), link, "dir");
      expect((await run()).source).toContain('"blue"');
      expect((await run()).source).toContain('"blue"');

      // Exact resolution proofs retain warm hits for every supported shape.
      expect(build).toHaveBeenCalledTimes(2);
      const bypasses = diagnostics
        .snapshot()
        .builds.flatMap((entry) => entry.events)
        .filter(
          (entry) =>
            entry.phase === "cache-bypass" &&
            (entry.detail as { reason?: string })?.reason ===
              "unverifiable-resolution"
        );
      expect(bypasses).toHaveLength(0);
      if (persistent)
        expect((await readdir(cacheDirectory)).length).toBeGreaterThan(0);
    }
  );

  it.each([
    { option: "alias", target: "absolute-file" },
    { option: "alias", target: "relative-file" },
    { option: "alias", target: "absolute-directory" },
    { option: "alias", target: "relative-directory" },
    { option: "resolvedImports", target: "absolute-file" }
  ] as const)(
    "invalidates $option when its $target symlink changes target",
    async ({ option, target }) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "cache-alias-retarget-"))
      );

      // Keep Babel's cwd fingerprint independent of sibling test fixtures.
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      onTestFinished(async () => {
        cwd.mockRestore();
        await rm(root, { recursive: true, force: true });
      });

      await writeFile(
        join(root, "package.json"),
        '{"name":"alias-retarget-test"}'
      );
      await mkdir(join(root, "app"));
      for (const color of ["red", "blue"]) {
        await mkdir(join(root, color));
        await writeFile(
          join(root, color, "tokens.ts"),
          `export const color = "${color}";`
        );
      }

      const link = join(root, "current");
      await symlink(join(root, "red"), link, "dir");

      const directory = target.endsWith("directory");
      const replacement = directory ? "current" : "current/tokens.ts";
      const build = countNativeBuilds();
      const options = {
        cache: new CompilationCache(),
        esbuild: { ...esbuild, build },
        originalPath: join(root, "app", "owner.ts"),
        filePath: join(root, "app", "owner.css.ts"),
        cwd: root,
        contents: `export { color } from "${directory ? "preset/tokens" : "preset"}";`,
        [option]: {
          preset: target.startsWith("relative")
            ? `./${replacement}`
            : join(root, replacement)
        },
        resolverCache: new Map<string, string>()
      };

      expect((await compile(options)).source).toContain('"red"');
      expect((await compile(options)).source).toContain('"red"');
      expect(build).toHaveBeenCalledTimes(1);

      // The entry, alias string and old physical dependency stay unchanged.
      // Only the symlink destination moves to another existing directory.
      await unlink(link);
      await symlink(join(root, "blue"), link, "dir");

      expect((await compile(options)).source).toContain('"blue"');
      expect((await compile(options)).source).toContain('"blue"');
      expect(build).toHaveBeenCalledTimes(2);
    }
  );

  it.each(
    [
      "absolute-file",
      "relative-file",
      "absolute-directory",
      "relative-directory"
    ].flatMap((target) =>
      [false, true].map((restoreBeforePublication) => ({
        target,
        restoreBeforePublication
      }))
    )
  )(
    "publishes a $target alias only while its selected target still matches (restored before publication: $restoreBeforePublication)",
    async ({ target, restoreBeforePublication }) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "cache-alias-publication-"))
      );
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      onTestFinished(async () => {
        cwd.mockRestore();
        await rm(root, { recursive: true, force: true });
      });

      await writeFile(
        join(root, "package.json"),
        '{"name":"alias-publication-test"}'
      );
      for (const color of ["red", "blue"]) {
        await mkdir(join(root, color));
        await writeFile(
          join(root, color, "tokens.ts"),
          `export const color = "${color}";`
        );
      }

      const link = join(root, "current");
      await symlink(join(root, "red"), link, "dir");
      const directory = target.endsWith("directory");
      const replacement = directory ? "current" : "current/tokens.ts";
      const build = countNativeBuilds();
      const retarget = async (color: string) => {
        await unlink(link);
        await symlink(join(root, color), link, "dir");
      };
      const nativeBuild = await originalBuild();
      build.mockImplementationOnce(async (options) => {
        await retarget("blue");
        const result = await nativeBuild(options);
        if (restoreBeforePublication) await retarget("red");
        return result;
      });
      const options = {
        cache: new CompilationCache(),
        esbuild: { ...esbuild, build },
        originalPath: join(root, "owner.ts"),
        filePath: join(root, "owner.css.ts"),
        cwd: root,
        contents: `export { color } from "${directory ? "preset/tokens" : "preset"}";`,
        alias: {
          preset: target.startsWith("relative")
            ? `./${replacement}`
            : join(root, replacement)
        },
        resolverCache: new Map<string, string>()
      };

      const diagnostics = new CompilationDiagnostics({ json: "unused.json" });
      const result = await diagnostics.run(
        options.filePath,
        "publication",
        () => compile(options)
      );
      expect(result.source).toContain('"blue"');
      expect(build).toHaveBeenCalledTimes(1);
      const created = diagnostics
        .snapshot()
        .builds.flatMap((b) => b.events)
        .filter((event) => event.phase === "cache-created");
      expect(created).toEqual([
        expect.objectContaining({
          detail: expect.objectContaining({
            retained: !restoreBeforePublication
          })
        })
      ]);

      // Return to blue before the next lookup to distinguish non-publication
      // from publishing a blue entry and invalidating it later at red.
      if (restoreBeforePublication) await retarget("blue");
      expect((await compile(options)).source).toContain('"blue"');
      const blueBuilds = restoreBeforePublication ? 2 : 1;
      expect(build).toHaveBeenCalledTimes(blueBuilds);

      await retarget("red");
      expect((await compile(options)).source).toContain('"red"');
      expect((await compile(options)).source).toContain('"red"');
      expect(build).toHaveBeenCalledTimes(blueBuilds + 1);
    }
  );

  it.each(["absolute", "relative"] as const)(
    "does not reuse unresolved %s aliases after extension-resolved symlinks move",
    async (target) => {
      const root = await mkdtemp(join(tmpdir(), "cache-alias-extension-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));

      await writeFile(
        join(root, "package.json"),
        '{"name":"alias-extension-test"}'
      );
      for (const color of ["red", "blue"])
        await writeFile(
          join(root, `${color}.ts`),
          `export const color = "${color}";`
        );

      const link = join(root, "current.ts");
      await symlink(join(root, "red.ts"), link);

      const options = {
        cache: new CompilationCache(),
        originalPath: join(root, "owner.ts"),
        filePath: join(root, "owner.css.ts"),
        cwd: root,
        contents: 'export { color } from "preset";',
        alias: {
          preset: target === "relative" ? "./current" : join(root, "current")
        },
        resolverCache: new Map<string, string>()
      };

      expect((await compile(options)).source).toContain('"red"');
      await unlink(link);
      await symlink(join(root, "blue.ts"), link);
      expect((await compile(options)).source).toContain('"blue"');
    }
  );

  it.each([false, true])(
    "resolves direct-file mapped symlinks from their physical owner (cache: %s)",
    async (cached) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "mapped-file-symlink-"))
      );
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      onTestFinished(async () => {
        cwd.mockRestore();
        await rm(root, { recursive: true, force: true });
      });

      await writeFile(
        join(root, "package.json"),
        '{"name":"mapped-file-symlink-test"}'
      );
      await mkdir(join(root, "app"));
      await writeFile(
        join(root, "app", "tokens.ts"),
        'export const color = "wrong-owner";'
      );
      for (const color of ["red", "blue"]) {
        await mkdir(join(root, color));
        await writeFile(
          join(root, color, "index.ts"),
          'export { color } from "./tokens";'
        );
        await writeFile(
          join(root, color, "tokens.ts"),
          `export const color = "${color}";`
        );
      }

      const link = join(root, "app", "preset.ts");
      await symlink(join(root, "red", "index.ts"), link);
      const build = countNativeBuilds();
      const options = {
        cache: cached ? new CompilationCache() : undefined,
        esbuild: { ...esbuild, build },
        originalPath: join(root, "app", "owner.ts"),
        filePath: join(root, "app", "owner.css.ts"),
        cwd: root,
        contents: 'export { color } from "preset";',
        resolvedImports: { preset: link },
        resolverCache: new Map<string, string>()
      };

      for (const color of ["red", "blue"]) {
        if (color === "blue") {
          await unlink(link);
          await symlink(join(root, color, "index.ts"), link);
        }

        for (let repeat = 0; repeat < 2; repeat++) {
          const result = await compile(options);
          expect(result.source).toContain(`"${color}"`);
          expect(result.source).not.toContain("wrong-owner");
          expect(result.watchFiles).toContain(join(root, color, "index.ts"));
          expect(result.watchFiles).toContain(join(root, color, "tokens.ts"));
        }
      }

      expect(build).toHaveBeenCalledTimes(cached ? 2 : 4);
    }
  );

  it("reuses the native external edge for a scope API resolution query", async () => {
    const filePath = join(process.cwd(), "src/resolve-scope-api.css.ts");
    const build = countNativeBuilds();
    const options = {
      filePath,
      originalPath: filePath,
      contents:
        'export const descriptor = require.resolve("@vanilla-extract/css/fileScope");',
      cache: new CompilationCache(),
      resolverCache: new Map(),
      esbuild: { ...esbuild, build }
    };
    const first = await compile(options);
    expect(first.source).toContain(
      'require.resolve("@vanilla-extract/css/fileScope")'
    );
    expect((await compile(options)).source).toBe(first.source);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("keeps a dependency's native tsconfig JSX factory on cold and warm compiles", async () => {
    const cacheDir = join(process.cwd(), ".cache");
    await mkdir(cacheDir, { recursive: true });
    const root = await mkdtemp(join(cacheDir, "native-jsx-factory-"));
    try {
      await writeFile(join(root, "package.json"), '{"name":"jsx-fixture"}');
      const dep = join(root, "dependency");
      await mkdir(dep);
      const config = join(dep, "tsconfig.json");
      await writeFile(config, '{"compilerOptions":{"jsxFactory":"h"}}');
      await writeFile(
        join(dep, "view.tsx"),
        `function h(tag: string){return "jsx:" + tag}
          function paint(tag: string){return "paint:" + tag}
          export const color = <tomato />;`
      );
      const filePath = join(root, "owner.css.ts");
      const build = countNativeBuilds();
      const base = {
        cwd: root,
        originalPath: filePath,
        filePath,
        contents: 'export {color} from "./dependency/view";',
        esbuild: { ...esbuild, build },
        resolverCache: new Map()
      };
      const evaluate = async (result: Awaited<ReturnType<typeof compile>>) =>
        (await processDefineRulesPresetRegistryFile({ ...result, filePath }))
          .source;
      const uncached = await compile(base);
      expect(await evaluate(uncached)).toContain("jsx:tomato");
      const options = { ...base, cache: new CompilationCache() };
      const cold = await compile(options);
      expect(await evaluate(cold)).toBe(await evaluate(uncached));
      const warm = await compile(options);
      expect(await evaluate(warm)).toBe(await evaluate(uncached));
      expect(build).toHaveBeenCalledTimes(2);

      await writeFile(config, '{"compilerOptions":{"jsxFactory":"paint"}}');
      const changed = await compile(options);
      expect(await evaluate(changed)).toContain("paint:tomato");
      expect(build).toHaveBeenCalledTimes(3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("invalidates when a workspace symlink is retargeted", async () => {
    const root = await mkdtemp(join(tmpdir(), "cache-retarget-"));
    const alias = join(root, "workspace");
    try {
      for (const color of ["red", "blue"]) {
        const directory = join(root, color);
        await mkdir(directory);
        await writeFile(
          join(directory, "package.json"),
          '{"name":"retarget-test"}'
        );
        await writeFile(
          join(directory, "dep.ts"),
          `export const color = "${color}";`
        );
      }
      const options = {
        cwd: alias,
        filePath: join(alias, "owner.css.ts"),
        originalPath: join(alias, "owner.ts"),
        contents: 'export { color } from "./dep";',
        cache: new CompilationCache(),
        resolverCache: new Map<string, string>()
      };
      await symlink(join(root, "red"), alias, "dir");
      expect((await compile(options)).source).toContain('"red"');
      await unlink(alias);
      await symlink(join(root, "blue"), alias, "dir");
      expect((await compile(options)).source).toContain('"blue"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("observes Babel root config creation, edits and removal outside the owner ancestry", async () => {
    // Keep sibling fixture creation out of observed workspace directory entries.
    await mkdir(join(process.cwd(), ".cache"), { recursive: true });
    const root = await mkdtemp(join(process.cwd(), ".cache", "cache-test-"));
    const babelRoot = join(root, "app");
    const sourceRoot = join(root, "source");
    let cwd: ReturnType<typeof vi.spyOn> | undefined;

    try {
      await mkdir(babelRoot);
      await mkdir(sourceRoot);
      await writeFile(
        join(sourceRoot, "package.json"),
        '{"name":"cache-test"}'
      );
      await writeFile(
        join(sourceRoot, "dep.ts"),
        'export const color = "red";'
      );

      for (const color of ["blue", "green"])
        await writeFile(
          join(babelRoot, `${color}.cjs`),
          `module.exports = () => ({ visitor: { StringLiteral(path) { if (path.node.value === "red") path.node.value = "${color}"; } } });`
        );

      cwd = vi.spyOn(process, "cwd").mockReturnValue(babelRoot);

      const build = countNativeBuilds();
      const options = {
        cache: new CompilationCache(),
        esbuild: { ...esbuild, build },
        originalPath: join(sourceRoot, "owner.ts"),
        filePath: join(sourceRoot, "owner.css.ts"),
        cwd: sourceRoot,
        contents: 'export { color } from "./dep";',
        resolverCache: new Map<string, string>()
      };

      expect((await compile(options)).source).toContain("red");
      expect((await compile(options)).source).toContain("red");
      expect(build).toHaveBeenCalledTimes(1);

      const config = join(babelRoot, "babel.config.json");

      for (const color of ["blue", "green"]) {
        await writeFile(
          config,
          JSON.stringify({ plugins: [join(babelRoot, `${color}.cjs`)] })
        );

        expect((await compile(options)).source).toContain(color);
      }

      await rm(config);

      expect((await compile(options)).source).toContain("red");
      expect((await compile(options)).source).toContain("red");
      expect(build).toHaveBeenCalledTimes(3);
    } finally {
      cwd?.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("revalidates tsconfig paths for a sliced dependency graph", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "cache-tsconfig-"))
    );
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    onTestFinished(async () => {
      cwd.mockRestore();
      await rm(root, { recursive: true, force: true });
    });
    await writeFile(
      join(root, "package.json"),
      '{"name":"cache-tsconfig-test"}'
    );
    for (const color of ["red", "blue"])
      await writeFile(
        join(root, `${color}.ts`),
        `export const palette={color:"${color}",unused:"UNUSED_GRAPH_MEMBER"};`
      );
    const configure = (color: string) =>
      writeFile(
        join(root, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { paths: { tokens: [`./${color}.ts`] } }
        })
      );
    await configure("red");
    const build = countNativeBuilds();
    const options = {
      cache: new CompilationCache(),
      dependencyGraph: true,
      esbuild: { ...esbuild, build },
      originalPath: join(root, "owner.ts"),
      filePath: join(root, "owner.css.ts"),
      cwd: root,
      contents:
        'import {palette} from "tokens";export const color=palette.color;',
      resolverCache: new Map<string, string>()
    };
    const first = await compile(options);
    expect(first.source).toContain('"red"');
    expect(first.source).not.toContain("UNUSED_GRAPH_MEMBER");
    expect((await compile(options)).source).toBe(first.source);
    expect(build).toHaveBeenCalledTimes(1);
    await configure("blue");
    const changed = await compile(options);
    expect(changed.source).toContain('"blue"');
    expect(changed.source).not.toContain("UNUSED_GRAPH_MEMBER");
    expect((await compile(options)).source).toBe(changed.source);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "invalidates same-target package sideEffects metadata (persistent: %s)",
    async (persistent) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "cache-side-effects-"))
      );
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      onTestFinished(async () => {
        cwd.mockRestore();
        await rm(root, { recursive: true, force: true });
      });
      await writeFile(
        join(root, "package.json"),
        '{"name":"cache-side-effects-test"}'
      );
      const directory = join(root, "node_modules", "package-effect");
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "index.js"),
        "globalThis.PACKAGE_SIDE_EFFECT=true;"
      );
      const configure = (sideEffects: boolean) =>
        writeFile(
          join(directory, "package.json"),
          JSON.stringify({
            name: "package-effect",
            main: "index.js",
            sideEffects
          })
        );
      await configure(true);
      const createCache = () => {
        const cache = new CompilationCache();
        if (persistent)
          cache.configure(undefined, join(root, "cache"), "side-effects-test");
        return cache;
      };
      const cache = createCache();
      const build = countNativeBuilds();
      const options = {
        esbuild: { ...esbuild, build },
        originalPath: join(root, "owner.ts"),
        filePath: join(root, "owner.css.ts"),
        cwd: root,
        contents: 'import "package-effect";export const color="red";',
        resolverCache: new Map<string, string>()
      };
      const run = () =>
        compile({ ...options, cache: persistent ? createCache() : cache });
      const first = await run();
      expect(first.source).toContain("PACKAGE_SIDE_EFFECT");
      expect((await run()).source).toBe(first.source);
      expect(build).toHaveBeenCalledTimes(1);
      // Source bytes and the selected package file are unchanged.
      await configure(false);
      const changed = await run();
      expect(changed.source).not.toContain("PACKAGE_SIDE_EFFECT");
      expect((await run()).source).toBe(changed.source);
      expect(build).toHaveBeenCalledTimes(2);
    }
  );

  it("reuses sliced compilation while retaining absent Babel configuration watches and invalidation", async () => {
    // Isolate both data modules and Babel's working directory from sibling tests.
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "cache-graph-test-"))
    );

    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);

    try {
      await writeFile(
        join(root, "package.json"),
        '{"name":"cache-graph-test"}'
      );
      await writeFile(
        join(root, "dep.ts"),
        'export const palette={red:"red",unused:"UNUSED_GRAPH_MEMBER"};'
      );

      const build = countNativeBuilds();
      const cache = new CompilationCache();
      const diagnostics = new CompilationDiagnostics({ json: "unused.json" });
      const options = {
        cache,
        dependencyGraph: true,
        esbuild: { ...esbuild, build },
        originalPath: join(root, "owner.ts"),
        filePath: join(root, "owner.css.ts"),
        cwd: root,
        contents:
          'import {palette} from "./dep"; export const color=palette.red;',
        resolverCache: new Map<string, string>()
      };

      const run = () =>
        diagnostics.run(options.filePath, "compile-test", () =>
          compile(options)
        );

      const configFile = join(root, ".babelrc.json");
      const first = await run();

      expect(first.source).not.toContain("UNUSED_GRAPH_MEMBER");
      expect(first.watchFiles).toContain(configFile);
      expect((await run()).source).toBe(first.source);
      expect(build).toHaveBeenCalledTimes(1);

      cache.invalidate(configFile);
      await run();

      expect(build).toHaveBeenCalledTimes(2);

      await writeFile(configFile, '{"comments":false}');

      expect((await run()).source).toContain("UNUSED_GRAPH_MEMBER");
      expect(build).toHaveBeenCalledTimes(3);

      await rm(configFile);

      // The absent configuration restores the complete earlier fingerprint, so
      // its previously sliced result is valid again without compiling anew.
      const restored = await run();

      expect(restored.source).toBe(first.source);
      expect(restored.source).not.toContain("UNUSED_GRAPH_MEMBER");
      expect(build).toHaveBeenCalledTimes(3);

      await run();

      expect(build).toHaveBeenCalledTimes(3);

      const events = diagnostics
        .snapshot()
        .builds.flatMap((entry) => entry.events);

      expect(events.some((entry) => entry.phase === "cache-hit")).toBe(true);
      expect(
        events.some(
          (entry) =>
            entry.phase === "cache-bypass" &&
            (entry.detail as { reason?: string })?.reason ===
              "unobserved-watch-file"
        )
      ).toBe(false);
      expect(
        events.some(
          (entry) =>
            entry.phase === "cache-bypass" &&
            (entry.detail as { reason?: string })?.reason ===
              "external-babel-configuration"
        )
      ).toBe(true);
    } finally {
      cwd.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("invalidates a loaded sibling's Babel configuration before graph slicing", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "cache-sibling-test-"))
    );

    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);

    try {
      await mkdir(join(root, "app"));
      await mkdir(join(root, "shared"));
      await writeFile(
        join(root, "package.json"),
        '{"name":"cache-sibling-test"}'
      );
      await writeFile(
        join(root, "shared", "dep.ts"),
        'export const palette={red:"red",unused:"SIBLING_MEMBER"};'
      );

      const build = countNativeBuilds();
      const diagnostics = new CompilationDiagnostics({ json: "unused.json" });
      const options = {
        cache: new CompilationCache(),
        dependencyGraph: true,
        esbuild: { ...esbuild, build },
        originalPath: join(root, "app", "owner.ts"),
        filePath: join(root, "app", "owner.css.ts"),
        cwd: root,
        contents:
          'import {palette} from "../shared/dep"; export const color=palette.red;',
        resolverCache: new Map<string, string>()
      };

      const run = () =>
        diagnostics.run(options.filePath, "compile-test", () =>
          compile(options)
        );

      const configFile = join(root, "shared", ".babelrc.json");
      const first = await run();

      expect(first.source).not.toContain("SIBLING_MEMBER");
      expect(first.watchFiles).toContain(configFile);

      await run();

      expect(build).toHaveBeenCalledTimes(1);

      await writeFile(configFile, '{"comments":false}');

      expect((await run()).source).toContain("SIBLING_MEMBER");
      expect(build).toHaveBeenCalledTimes(2);

      await writeFile(configFile, '{"comments":false,"compact":true}');

      expect((await run()).source).toContain("SIBLING_MEMBER");
      expect(build).toHaveBeenCalledTimes(3);

      const events = diagnostics
        .snapshot()
        .builds.flatMap((entry) => entry.events);

      expect(
        events.some(
          (entry) =>
            entry.phase === "dependency-graph-bypass" &&
            (entry.detail as { reason?: string })?.reason ===
              "external-babel-configuration"
        )
      ).toBe(true);

      await rm(configFile);

      expect((await run()).source).not.toContain("SIBLING_MEMBER");

      await run();

      expect(build).toHaveBeenCalledTimes(4);
    } finally {
      cwd.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips unchanged compilation and invalidates source, dependencies and configuration", async () => {
    // Keep sibling fixture creation out of observed workspace directory entries.
    await mkdir(join(process.cwd(), ".cache"), { recursive: true });
    const root = await mkdtemp(join(process.cwd(), ".cache", "cache-test-"));

    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);

    try {
      await writeFile(join(root, "package.json"), '{"name":"cache-test"}');
      await writeFile(join(root, "dep.ts"), 'export const color = "red";');

      const build = countNativeBuilds();
      const options = {
        cache: new CompilationCache(),
        esbuild: { ...esbuild, build },
        originalPath: join(root, "owner.ts"),
        filePath: join(root, "owner.css.ts"),
        cwd: root,
        contents: 'export { color } from "./dep";',
        resolverCache: new Map<string, string>()
      };

      const first = await compile(options);

      expect((await compile(options)).source).toBe(first.source);
      expect(build).toHaveBeenCalledTimes(1);

      await writeFile(join(root, "dep.ts"), 'export const color = "blue";');

      expect((await compile(options)).source).toContain("blue");
      expect(build).toHaveBeenCalledTimes(2);

      await writeFile(
        join(root, "tsconfig.json"),
        '{"compilerOptions":{"target":"es2020"}}'
      );
      await compile(options);

      expect(build).toHaveBeenCalledTimes(3);

      options.contents = "export const changed = true;";

      expect((await compile(options)).source).toContain("changed");
      expect(build).toHaveBeenCalledTimes(4);
    } finally {
      cwd.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});

// An opaque Babel config disables result caching, not input consistency.
it.each([false, true])(
  "snapshots package reads while bypassing compilation caching (edit %s)",
  async (edit) => {
    const root = await mkdtemp(join(tmpdir(), "bypass-snapshot-"));
    try {
      await writeFile(join(root, "package.json"), '{"name":"entry"}');
      await writeFile(join(root, ".babelrc"), "{}");
      const dependency = join(root, "outside");
      await mkdir(dependency);
      const manifest = join(dependency, "package.json");
      await writeFile(manifest, '{"name":"before"}');
      const cache = new CompilationCache();
      const cacheRun = vi.spyOn(cache, "run");
      const seen: Array<string | undefined> = [];
      const run = cachedCompile(
        {
          cache,
          cwd: root,
          filePath: join(root, "entry.css.ts"),
          originalPath: join(root, "entry.ts"),
          contents: "export {};",
          resolverCache: new Map()
        },
        async (options) => {
          expect(options.readPackageFile).toBeTypeOf("function");
          seen.push(await options.readPackageFile!(manifest));
          if (edit) await writeFile(manifest, '{"name":"after"}');
          seen.push(await options.readPackageFile!(manifest));
          return {
            source: "export {};",
            cssScopeOrigins: [],
            watchFiles: [manifest]
          };
        }
      );
      if (edit)
        await expect(run).rejects.toThrow(
          "Mincho inputs changed during compilation: " + manifest
        );
      else await expect(run).resolves.toMatchObject({ source: "export {};" });
      expect(cacheRun).not.toHaveBeenCalled();
      expect(seen).toEqual(['{"name":"before"}', '{"name":"before"}']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.each(["file", "missing"])(
  "rejects a snapshotted package directory becoming %s before publication",
  async (next) => {
    const root = await mkdtemp(join(tmpdir(), "directory-snapshot-"));
    const manifest = join(root, "package.json");
    try {
      await mkdir(manifest);
      const cache = new CompilationCache();
      await expect(
        cachedCompile(
          {
            cache,
            cwd: root,
            filePath: join(root, "entry.css.ts"),
            originalPath: join(root, "entry.ts"),
            contents: "export {};",
            resolverCache: new Map()
          },
          async (options) => {
            await expect(
              options.readPackageFile!(manifest)
            ).rejects.toMatchObject({ code: "EISDIR" });
            await rm(manifest, { recursive: true });
            if (next === "file")
              await writeFile(manifest, '{"name":"new-owner"}');
            return {
              source: "export {};",
              cssScopeOrigins: [],
              watchFiles: [manifest]
            };
          }
        )
      ).rejects.toThrow("inputs changed during compilation");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.each([false, true])(
  "invalidates byte-identical producer retargeting (persistent: %s)",
  async (persistent) => {
    await mkdir(join(process.cwd(), ".cache"), { recursive: true });
    const root = await mkdtemp(
      join(process.cwd(), ".cache", "physical-producer-cache-")
    );
    try {
      await writeFile(
        join(root, "package.json"),
        '{"name":"physical-producer-cache"}'
      );
      const stylesheet = `import {style} from '@vanilla-extract/css';
      export const box=style({backgroundImage:'url("./icon.svg")'});`;
      for (const directory of ["a", "b"]) {
        await mkdir(join(root, directory));
        await writeFile(join(root, directory, "tokens.ts"), stylesheet);
        await writeFile(
          join(root, directory, "icon.svg"),
          `<svg>${directory}</svg>`
        );
      }
      const alias = join(root, "tokens.ts");
      const issuer = join(root, "entry.css.ts");
      await symlink(join(root, "a", "tokens.ts"), alias);
      const build = countNativeBuilds();
      const makeCache = () => {
        const cache = new CompilationCache();
        if (persistent)
          cache.configure(
            undefined,
            join(root, "results"),
            "producer-retarget"
          );
        return cache;
      };
      let cache = makeCache();
      const run = () =>
        compile({
          filePath: issuer,
          originalPath: issuer,
          cwd: root,
          cache,
          esbuild: { ...esbuild, build },
          contents: "export * from './tokens';",
          resolverCache: new Map()
        });
      const serialize = async (
        compiled: Awaited<ReturnType<typeof compile>>,
        expected: string
      ) => {
        const origins: string[] = [];
        await processDefineRulesPresetRegistryFile({
          ...compiled,
          filePath: issuer,
          async serializeCssArtifact(artifact) {
            origins.push(artifact.origin);
            expect(JSON.stringify(artifact.cssObjs)).toContain("./icon.svg");
            const asset = await readFile(
              join(dirname(artifact.origin), "icon.svg"),
              "utf8"
            );
            expect(asset).toBe(`<svg>${expected}</svg>`);
            return "";
          }
        });
        expect(origins).toEqual([join(root, expected, "tokens.ts")]);
      };
      await serialize(await run(), "a");
      expect(build).toHaveBeenCalledTimes(1);
      if (persistent) cache = makeCache(); // real disk restore, not a memory hit
      await serialize(await run(), "a");
      expect(build).toHaveBeenCalledTimes(1);
      await unlink(alias);
      await symlink(join(root, "b", "tokens.ts"), alias);
      if (persistent) cache = makeCache();
      await serialize(await run(), "b");
      expect(build).toHaveBeenCalledTimes(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.each([true, false])(
  "validates scoped Babel configuration after a forwarding SDK emits its actual child (cache %s)",
  async (useCache) => {
    const root = await mkdtemp(join(tmpdir(), "wrapped-config-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const filePath = join(root, "entry.js"),
      config = join(root, "babel.config.json");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    onTestFinished(() => cwd.mockRestore());
    await writeFile(join(root, "package.json"), '{"name":"wrapped-child"}');
    await writeFile(join(root, "palette.js"), 'export const color="before";');
    await writeFile(
      join(root, "paint.cjs"),
      'module.exports=()=>({visitor:{StringLiteral(p){if(p.node.value==="before")p.node.value="painted"}}});'
    );
    await writeFile(
      config,
      JSON.stringify({ plugins: [join(root, "paint.cjs")] })
    );
    const cache = new CompilationCache(),
      run = vi.spyOn(cache, "run");
    let edits = 0;
    const builder: typeof esbuild = {
      ...esbuild,
      async build(options) {
        const result = await esbuild.build(options);
        expect(result.outputFiles?.[0]?.text).toContain("painted");
        if (++edits === 2) await writeFile(config, "{}");
        return result;
      }
    };
    const input = {
      cwd: root,
      cache: useCache ? cache : undefined,
      filePath,
      originalPath: filePath,
      resolverCache: new Map(),
      esbuild: builder,
      contents: 'export {color} from "./palette.js";'
    };
    expect((await compile(input)).source).toContain("painted");
    await expect(compile(input)).rejects.toThrow(
      /inputs changed during compilation/
    );
    expect(run).not.toHaveBeenCalled();
  }
);

it.each([
  { registration: "declared", supplies: false },
  { registration: "declared", supplies: true },
  { registration: "appended", supplies: false },
  { registration: "appended", supplies: true },
  { registration: "reordered", supplies: true }
])(
  "observes the winning data fallback ($registration, supplies=$supplies)",
  async ({ registration, supplies }) => {
    const root = await mkdtemp(join(tmpdir(), "host-data-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "package.json"), '{"name":"data-test"}');
    const file = join(root, "palette.data"),
      entry = join(root, "entry.js");
    let editOnEnd = false;
    const load = vi.fn(() =>
      supplies
        ? { contents: '{"color":"blue"}', loader: "json" as const }
        : undefined
    );
    const end = vi.fn(async () => {
      if (editOnEnd) await writeFile(file, '{"color":"teal"}');
    });
    const passive = registration === "appended" && !supplies;
    const host: esbuild.Plugin = {
      name: "palette",
      setup(build) {
        if (!passive) build.onLoad({ filter: /palette[.]data$/ }, load);
        build.onEnd(end);
      }
    };
    const sdk: typeof esbuild = {
      ...esbuild,
      build(options) {
        const plugins = [...(options.plugins ?? [])];
        if (registration === "appended") plugins.push(host);
        if (registration === "reordered") {
          const index = plugins.findIndex((p) => p.name === host.name);
          const [registered] = plugins.splice(index, 1);
          plugins.push(registered!);
        }
        return esbuild.build({
          ...options,
          loader: { ...options.loader, ".data": "json" },
          plugins
        });
      }
    };
    const opts = {
      cwd: root,
      filePath: entry,
      originalPath: entry,
      resolverCache: new Map(),
      contents: 'export {color} from "./palette.data";',
      plugins: registration === "appended" ? [] : [host],
      esbuild: sdk
    };
    await writeFile(file, '{"color":"green"}');
    const expected = supplies ? "blue" : "green";
    expect((await compile(opts)).source).toContain(expected);

    const ownsBytes = registration === "declared" && !supplies;
    editOnEnd = true;
    const standalone = compile(opts);
    if (ownsBytes)
      await expect(standalone).rejects.toThrow(
        /inputs changed during compilation/
      );
    else expect((await standalone).source).toContain(expected);

    editOnEnd = false;
    await writeFile(file, '{"color":"green"}');
    const cache = new CompilationCache();
    cache.begin();
    expect((await compile({ ...opts, cache })).source).toContain(expected);
    await writeFile(file, '{"color":"teal"}');
    if (ownsBytes)
      await expect(cache.end()).rejects.toThrow(
        /inputs changed during compilation/
      );
    else await cache.end();
    expect(load).toHaveBeenCalledTimes(passive ? 0 : 3);
    expect(end).toHaveBeenCalledTimes(3);
  }
);

it("lets a later text loader supply a missing file before any disk read", async () => {
  const root = await mkdtemp(join(tmpdir(), "host-text-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "entry.js"),
    file = join(root, "swatch.txt");
  await writeFile(join(root, "package.json"), '{"name":"host-text"}');
  const load = vi.fn<() => esbuild.OnLoadResult | undefined>();
  load.mockReturnValueOnce({ contents: "host blue", loader: "text" });
  const host: esbuild.Plugin = {
    name: "generated-swatch",
    setup(build) {
      build.onResolve({ filter: /^swatch$/ }, () => ({ path: file }));
      build.onLoad({ filter: /swatch[.]txt$/ }, load);
    }
  };
  const sdk: typeof esbuild = {
    ...esbuild,
    build: (opts) =>
      esbuild.build({
        ...opts,
        logLevel: "silent",
        plugins: [...(opts.plugins ?? []), host]
      })
  };
  const request = {
    cwd: root,
    filePath: entry,
    originalPath: entry,
    resolverCache: new Map(),
    esbuild: sdk,
    contents: 'export {default as paint} from "swatch";'
  };
  const read = vi.spyOn(disk, "readFile");
  syncBuiltinESMExports();
  try {
    expect((await compile(request)).source).toContain("host blue");
    expect(load).toHaveBeenCalledTimes(1);
    expect(read.mock.calls.some(([path]) => path === file)).toBe(false);
    await expect(compile(request)).rejects.toThrow(
      /Cannot read file.*swatch[.]txt/
    );
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    read.mockRestore();
    syncBuiltinESMExports();
  }
});

it("uses the caller's bytes when their backing cannot be observed initially", async () => {
  const root = await mkdtemp(join(tmpdir(), "reader-io-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "entry.js");
  const file = join(root, "swatch.txt");
  await writeFile(join(root, "package.json"), '{"name":"reader-fixture"}');
  await writeFile(file, "green");
  const read = disk.readFile.bind(disk);
  const options = {
    cwd: root,
    originalPath: entry,
    filePath: entry,
    resolverCache: new Map(),
    contents: 'export {default as value} from "./swatch.txt";'
  };
  const provider = vi.fn(async (path: string) =>
    path === file ? Buffer.from("reader blue") : read(path)
  );
  const cache = new CompilationCache();
  const diskRead = vi
    .spyOn(disk, "readFile")
    .mockImplementation((path, options) => {
      if (path === file)
        return Promise.reject(
          Object.assign(new Error("backing unavailable"), { code: "EIO" })
        );
      return read(path, options);
    });
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 2; i++) {
      cache.begin();
      const result = await compile({
        ...options,
        cache,
        readFileBytes: provider
      });
      expect(result.source).toContain("reader blue");
      await cache.end();
    }
    expect(provider.mock.calls.filter(([p]) => p === file)).toHaveLength(2);
    await expect(
      compile({
        ...options,
        readFileBytes: async () => {
          throw new Error("provider unavailable");
        }
      })
    ).rejects.toThrow("provider unavailable");
  } finally {
    diskRead.mockRestore();
    syncBuiltinESMExports();
  }
});

it("checks supplied data bytes before reusing a native result", async () => {
  const root = await mkdtemp(join(tmpdir(), "compile-reader-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "package.json"), '{"name":"reader-test"}');
  const file = join(root, "palette.json"),
    entry = join(root, "entry.js");
  await writeFile(file, '{"color":"green"}');
  const cache = new CompilationCache();
  const options = {
    cwd: root,
    filePath: entry,
    originalPath: entry,
    resolverCache: new Map(),
    cache,
    contents: 'export {color} from "./palette.json";'
  };
  const count = countNativeBuilds();
  expect((await compile(options)).source).toContain("green");
  let value = '{"color":"green"}';
  const readFileBytes = vi.fn(async (fileName: string) =>
    fileName === file ? Buffer.from(value) : readFile(fileName)
  );
  const request = { ...options, readFileBytes };
  expect((await compile(request)).source).toContain("green");
  const builds = count.mock.calls.length;
  expect((await compile(request)).source).toContain("green");
  expect(count).toHaveBeenCalledTimes(builds);
  value = '{"color":"blue"}';
  expect((await compile(request)).source).toContain("blue");
  expect(readFileBytes).toHaveBeenCalledWith(file);
});

it.each(["stock", "caller", "snapshot"] as const)(
  "validates selected CJS palette bytes at CSS publication with %s reads",
  async (mode) => {
    const cacheDir = join(process.cwd(), ".cache");
    await mkdir(cacheDir, { recursive: true });
    const root = await realpath(
      await mkdtemp(join(cacheDir, "publication-palette-"))
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "package.json"), '{"name":"consumer"}');
    const palette = join(root, "palette.cjs");
    const token = join(root, "token.cjs");
    const filePath = join(root, "owner.css.ts");
    const putColor = (color: string) =>
      writeFile(palette, 'exports.color = "' + color + '";');
    await putColor("green");
    await writeFile(token, 'exports.name = "disk";');
    const cache = new CompilationCache();
    const snapshot = new Map<string, string>();
    let paletteReads = 0;
    const readFileForChild = async (file: string) => {
      if (file === palette) paletteReads++;
      if (file === token) return 'exports.name = "overlay";';
      if (mode !== "snapshot") return readFile(file, "utf8");
      if (!snapshot.has(file)) snapshot.set(file, await readFile(file, "utf8"));
      return snapshot.get(file)!;
    };
    const begin = () => {
      snapshot.clear();
      cache.begin();
    };
    const build = () =>
      compile({
        cwd: root,
        originalPath: filePath,
        filePath,
        cache,
        resolverCache: new Map(),
        ...(mode !== "stock" ? { readFile: readFileForChild } : {}),
        plugins: [{ name: "uncached-child", setup() {} }],
        contents: `import {globalStyle} from "@vanilla-extract/css";
      const {color}=require("./palette.cjs"), {name}=require("./token.cjs");
      globalStyle("."+name,{color});`
      });
    const publish = async (result: Awaited<ReturnType<typeof build>>) => {
      await cache.end();
      const css: string[] = [];
      await processDefineRulesPresetRegistryFile({
        ...result,
        filePath,
        serializeVirtualCssPath: ({ source }) => {
          css.push(source);
          return "";
        }
      });
      return css.join("\n");
    };
    const selector = mode !== "stock" ? ".overlay" : ".disk";
    begin();
    const first = await publish(await build());
    expect(first).toContain(selector);
    expect(first).toContain("color: green");
    begin();
    const pending = await build();
    await cache.withInputs(async (inputs) => {
      inputs.observeResolutions(async () => {
        await putColor("blue");
        return [];
      });
    });
    await expect(publish(pending)).rejects.toThrow(
      "Mincho inputs changed during compilation: " + palette
    );
    begin();
    const next = await publish(await build());
    expect(next).toContain(selector);
    expect(next).toContain("color: blue");
    expect(paletteReads).toBe(mode === "stock" ? 0 : 3);
  }
);

it("accepts an unavailable cache-only lockfile while compiling a readable owner", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "optional-cache-metadata-"))
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "entry.js");
  await writeFile(join(root, "package.json"), '{"name":"optional-cache"}');
  const cache = new CompilationCache();
  cache.begin(async (file) => {
    if (file === join(root, "yarn.lock"))
      throw new Error("lockfile unavailable");
    return readFile(file);
  });
  const result = await compile({
    cwd: root,
    originalPath: entry,
    filePath: entry,
    cache,
    contents: 'export const color="green"',
    resolverCache: new Map()
  });
  expect(result.source).toContain('"green"');
  await cache.end();
});

it("validates source bytes after pending resolution work", async () => {
  const root = await mkdtemp(join(tmpdir(), "publication-inputs-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "palette.ts");
  await writeFile(file, "green");
  const cache = new CompilationCache();
  cache.begin();
  await cache.withInputs(async (inputs) => {
    expect(Buffer.from(await inputs.readFile(file)).toString()).toBe("green");
    inputs.observeResolutions(async () => {
      await writeFile(file, "blue");
      return [];
    });
  });
  await expect(cache.end()).rejects.toThrow(
    /inputs changed during compilation/
  );
  expect(Buffer.from(await cache.readFile(file)).toString()).toBe("blue");
});

it("publishes the configuration used for the actual SDK child or rejects its changed revision", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "babel-selection-"))
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const require = createRequire(join(process.cwd(), "package.json"));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  onTestFinished(() => {
    cwd.mockRestore();
  });
  const filePath = join(root, "entry.js"),
    config = join(root, "babel.config.json");
  const paint = join(root, "paint.cjs");
  await writeFile(join(root, "package.json"), '{"name":"babel-selection"}');
  await writeFile(join(root, "palette.js"), 'export const color="green"');
  await writeFile(
    paint,
    'module.exports=()=>({visitor:{StringLiteral(p){if(p.node.value==="green")p.node.value="blue"}}});'
  );
  await writeFile(config, "{}");
  const selected: string[] = [];
  let change: "after" | "before" | undefined;
  const blue = JSON.stringify({ plugins: [paint] });
  const builder: typeof esbuild = {
    ...esbuild,
    async build(options) {
      if (change === "before") await writeFile(config, blue);
      try {
        const out = await esbuild.build(options);
        const instance = { exports: { color: "" } };
        new Function("module", "exports", "require", out.outputFiles![0]!.text)(
          instance,
          instance.exports,
          require
        );
        selected.push(instance.exports.color);
        return out;
      } finally {
        if (change) await writeFile(config, "{}");
      }
    }
  };
  const options = {
    cwd: root,
    originalPath: filePath,
    filePath,
    contents: 'export {color} from "./palette.js"',
    resolverCache: new Map(),
    esbuild: builder
  };
  expect((await compile(options)).source).toContain('"green"');
  await writeFile(config, blue);
  expect((await compile(options)).source).toContain('"blue"');
  // This attempt actually emits blue before restoration invalidates publication.
  change = "after";
  await expect(compile(options)).rejects.toThrow(
    /inputs changed during compilation/
  );
  expect(await readFile(config, "utf8")).toBe("{}");
  change = undefined;
  expect((await compile(options)).source).toContain('"green"');
  expect(selected).toEqual(["green", "blue", "blue", "green"]);
  // A change even earlier, before Babel selects the config, may reject before emit.
  change = "before";
  await expect(compile(options)).rejects.toThrow(
    /inputs changed during compilation/
  );
  expect(await readFile(config, "utf8")).toBe("{}");
});

it("publishes a Babel-selected dependency when only an ignored package config changes", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "babel-candidate-"))
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const load = createRequire(join(process.cwd(), "package.json"));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  onTestFinished(() => cwd.mockRestore());
  const palette = join(root, "node_modules", "palette");
  await mkdir(palette, { recursive: true });
  const entry = join(root, "entry.js");
  const source = join(palette, "index.js");
  const ignored = join(palette, ".babelrc.json");
  const selected = join(root, "babel.config.json");
  await writeFile(join(root, "package.json"), '{"name":"app"}');
  await writeFile(
    join(palette, "package.json"),
    '{"name":"palette","main":"index.js"}'
  );
  await writeFile(source, 'exports.color = "green";');
  await writeFile(ignored, '{"comments":true}');
  const paint = join(root, "paint.cjs");
  await writeFile(
    paint,
    'module.exports=()=>({visitor:{StringLiteral(p){if(p.node.value==="green")p.node.value="blue"}}});'
  );
  await writeFile(selected, JSON.stringify({ plugins: [paint] }));
  const files = (
    loadPartialConfig({ filename: source }) as {
      files?: ReadonlySet<string>;
    } | null
  )?.files;
  expect(files?.has(selected)).toBe(true);
  expect(files?.has(ignored)).toBe(false);
  const options = {
    cwd: root,
    originalPath: entry,
    filePath: entry,
    contents: 'module.exports = require("palette").color;',
    resolverCache: new Map<string, string>()
  };
  const atEnd = (file: string) => ({
    name: "change-one-config",
    setup(build: esbuild.PluginBuild) {
      build.onEnd(() => writeFile(file, '{"comments":false}'));
    }
  });
  const evaluate = (source: string) => {
    const mod = { exports: {} };
    new Function("module", "exports", "require", source)(
      mod,
      mod.exports,
      load
    );
    return mod.exports;
  };
  const stable = await readFile(selected, "utf8");
  const duringDiscovery: typeof esbuild = {
    ...esbuild,
    async build(options) {
      await unlink(selected);
      try {
        return await esbuild.build(options);
      } finally {
        await writeFile(selected, stable);
      }
    }
  };
  await expect(
    compile({ ...options, esbuild: duringDiscovery })
  ).rejects.toThrow(/Babel configuration disappeared during selection/);
  expect(
    evaluate((await compile({ ...options, plugins: [atEnd(ignored)] })).source)
  ).toBe("blue");
  await expect(
    compile({ ...options, plugins: [atEnd(selected)] })
  ).rejects.toThrow(/inputs changed during compilation/);
  expect(evaluate((await compile(options)).source)).toBe("green");

  await Promise.all([unlink(selected), unlink(ignored)]);
  const cache = new CompilationCache();
  const builds = countNativeBuilds();
  const cached = async () =>
    evaluate((await compile({ ...options, cache })).source);
  expect(await cached()).toBe("green");
  expect(await cached()).toBe("green");
  expect(builds).toHaveBeenCalledTimes(1);
  await writeFile(ignored, '{"comments":true}');
  expect(await cached()).toBe("green");
  await writeFile(ignored, '{"comments":false}');
  expect(await cached()).toBe("green");
  expect(builds).toHaveBeenCalledTimes(3);
  await unlink(ignored);
  expect(await cached()).toBe("green");
  expect(await cached()).toBe("green");
  expect(builds).toHaveBeenCalledTimes(4);

  const fresh = new CompilationCache();
  fresh.begin();
  expect(evaluate((await compile({ ...options, cache: fresh })).source)).toBe(
    "green"
  );
  await writeFile(selected, stable);
  await expect(fresh.end()).rejects.toThrow(
    /inputs changed during compilation/
  );
  expect(evaluate((await compile({ ...options, cache: fresh })).source)).toBe(
    "blue"
  );
});

it("publishes the current graph after a reader rejects a physically unchanged cache entry", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "babel-replay-graph-"))
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const load = createRequire(join(process.cwd(), "package.json"));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  onTestFinished(() => cwd.mockRestore());
  const entry = join(root, "entry.js"),
    choose = join(root, "choose.cjs");
  const old = join(root, "old"),
    current = join(root, "current");
  const selected = join(current, "token.cjs");
  const pointer = (side: string) =>
    `module.exports = require("./${side}/token.cjs");`;
  await Promise.all([mkdir(old), mkdir(current)]);
  await writeFile(join(root, "package.json"), '{"name":"reader-graph"}');
  await writeFile(join(old, "token.cjs"), 'exports.color = "orange";');
  await writeFile(selected, 'exports.color = "blue";');
  await writeFile(choose, pointer("old"));
  const cache = new CompilationCache(),
    builds = countNativeBuilds();
  let overlay = false;
  const run = async () => {
    cache.begin();
    const result = await compile({
      cache,
      cwd: root,
      originalPath: entry,
      filePath: entry,
      contents: 'module.exports = require("./choose.cjs").color;',
      resolverCache: new Map(),
      readFile: (file) =>
        file === choose && overlay
          ? Promise.resolve(pointer("current"))
          : readFile(file, "utf8")
    });
    const mod = { exports: {} };
    new Function("module", "exports", "require", result.source)(
      mod,
      mod.exports,
      load
    );
    return mod.exports;
  };
  expect(await run()).toBe("orange");
  await cache.end();
  expect(await run()).toBe("orange");
  await cache.end();
  expect(builds).toHaveBeenCalledTimes(1);
  overlay = true;
  expect(await run()).toBe("blue");
  await writeFile(join(old, ".babelrc.json"), "{}");
  await cache.end();
  expect(builds).toHaveBeenCalledTimes(2);
  expect(await run()).toBe("blue");
  await writeFile(selected, 'exports.color = "purple";');
  await expect(cache.end()).rejects.toThrow(
    /inputs changed during compilation/
  );
  expect(await run()).toBe("purple");
  await cache.end();
});

it("publishes a physical Babel transform when the session reader declines its config", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "physical-babel-")));
  const load = createRequire(join(process.cwd(), "package.json"));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  onTestFinished(async () => {
    cwd.mockRestore();
    await rm(root, { recursive: true, force: true });
  });
  const config = join(root, "babel.config.json"),
    entry = join(root, "owner.js");
  const plugin = join(root, "paint.cjs");
  await writeFile(join(root, "package.json"), '{"name":"physical-babel"}');
  await writeFile(join(root, "color.js"), 'export const color="green";');
  await writeFile(
    plugin,
    'module.exports=()=>({visitor:{StringLiteral(p){if(p.node.value==="green")p.node.value="blue"}}});'
  );
  await writeFile(config, JSON.stringify({ plugins: [plugin] }));
  const cache = new CompilationCache();
  const reader = async (file: string) => {
    if (file === config)
      throw new Error("caller does not read Babel configuration");
    return readFile(file);
  };
  const run = async () => {
    cache.begin(reader);
    const result = await compile({
      cache,
      cwd: root,
      filePath: entry,
      originalPath: entry,
      contents: 'export {color} from "./color.js";',
      resolverCache: new Map()
    });
    expect(result.watchFiles).toContain(config);
    const instance = { exports: { color: "" } };
    new Function("require", "module", "exports", result.source)(
      load,
      instance,
      instance.exports
    );
    return instance.exports.color;
  };
  expect(await run()).toBe("blue");
  await cache.end();
  expect(await run()).toBe("blue");
  await writeFile(config, "{}");
  await expect(cache.end()).rejects.toThrow(
    /inputs changed during compilation/
  );
  expect(await run()).toBe("green");
  await cache.end();
});

it("compiles a dependency when Babel ignores its unreadable cache candidate", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ignored-babel-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, "node_modules", "palette");
  await mkdir(pkg, { recursive: true });
  const filePath = join(root, "entry.js"),
    ignored = join(pkg, ".babelrc.json");
  await writeFile(join(root, "package.json"), '{"name":"palette-app"}');
  await writeFile(
    join(pkg, "package.json"),
    '{"name":"palette","main":"index.js"}'
  );
  await writeFile(join(pkg, "index.js"), 'exports.color="green"');
  await writeFile(ignored, '{"plugins":["./ignored-plugin"]}');
  const cache = new CompilationCache();
  cache.begin(async (file) => {
    if (file === ignored) throw new Error("optional metadata unavailable");
    return readFile(file);
  });
  expect(
    (
      await compile({
        cwd: root,
        originalPath: filePath,
        filePath,
        contents: 'export {color} from "palette";',
        cache,
        resolverCache: new Map()
      })
    ).source
  ).toContain('"green"');
  await cache.end();
});

it("uses the native directory main from a package manifest with a UTF-8 BOM", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "bom-main-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const load = createRequire(join(process.cwd(), "package.json"));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  onTestFinished(() => cwd.mockRestore());
  const owner = join(root, "owner.ts");
  const directory = join(root, "palette");
  const main = join(directory, "src", "paint.ts");
  const decoy = join(directory, "index.js");
  await mkdir(dirname(main), { recursive: true });
  await writeFile(join(root, "package.json"), '{"name":"consumer"}');
  await writeFile(
    join(directory, "package.json"),
    '\uFEFF{"main":"./src/paint.ts"}'
  );
  await writeFile(main, 'export const color: string = "green";');
  await writeFile(decoy, 'exports.color = "wrong-index";');
  const contents = 'module.exports = require("./palette").color;';
  const native = await esbuild.build({
    absWorkingDir: root,
    stdin: { contents, sourcefile: "owner.ts", resolveDir: root },
    bundle: true,
    format: "cjs",
    platform: "node",
    metafile: true,
    write: false
  });
  expect(Object.keys(native.metafile.inputs)).toContain("palette/src/paint.ts");
  const execute = (source: string) => {
    const mod = { exports: {} };
    new Function("module", "exports", "require", source)(
      mod,
      mod.exports,
      load
    );
    return mod.exports;
  };
  const expected = execute(native.outputFiles[0].text);
  expect(expected).toBe("green");
  const build = () =>
    compile({
      cwd: root,
      originalPath: owner,
      filePath: owner,
      contents,
      resolverCache: new Map()
    });
  const result = await build();
  expect(result.watchFiles).toContain(main);
  expect(result.watchFiles).not.toContain(decoy);
  expect(execute(result.source)).toBe(expected);
  await writeFile(
    join(root, "babel.config.cjs"),
    `module.exports = {
    plugins: [() => ({visitor: {StringLiteral(path) {
      if (path.node.value === "green") path.node.value = "gold";
    }}})]
  };`
  );
  await writeFile(join(root, ".babelrc.json"), "{}");
  const configured = await build();
  expect(configured.watchFiles).toContain(main);
  expect(execute(configured.source)).toBe("gold");
});

it.each([
  "onEnd",
  "after-compile",
  "pending-resolution",
  "stable-sibling"
] as const)(
  "validates the native relative link when its equal-byte targets have different dependencies (%s)",
  async (timing) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "relative-selection-"))
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const entry = join(root, "entry.ts"),
      link = join(root, "selected.cjs");
    await writeFile(
      join(root, "package.json"),
      '{"name":"relative-selection"}'
    );
    for (const color of ["green", "blue"]) {
      await mkdir(join(root, color));
      await writeFile(
        join(root, color, "input.cjs"),
        'module.exports=require("./palette.cjs")'
      );
      await writeFile(
        join(root, color, "palette.cjs"),
        "module.exports=" + JSON.stringify(color)
      );
    }
    const point = (color: string) =>
      symlink(join(root, color, "input.cjs"), link);
    const move = async () => {
      await unlink(link);
      await point("blue");
    };
    await point("green");
    const end = vi.fn(async () => {
      if (timing === "onEnd") await move();
    });
    const cache = new CompilationCache();
    const redirected =
      timing === "pending-resolution" || timing === "stable-sibling";
    const src = join(root, "src");
    const theme = join(src, "theme.js");
    const supplied = vi.fn(() => ({
      contents: 'module.exports=require("./selected.cjs")',
      resolveDir: root
    }));
    if (redirected) {
      await mkdir(src);
      await writeFile(theme, 'module.exports="disk"');
    }
    const plugins: esbuild.Plugin[] = redirected
      ? [
          {
            name: "theme-loader",
            setup(build) {
              build.onLoad({ filter: /theme[.]js$/ }, supplied);
            }
          }
        ]
      : [];
    const options = {
      cache,
      cwd: root,
      filePath: entry,
      originalPath: entry,
      contents: redirected
        ? 'module.exports=require("./src/theme.js")'
        : 'module.exports=require("./selected.cjs")',
      plugins,
      resolverCache: new Map<string, string>()
    };
    cache.begin();
    const compiled = await compile({
      ...options,
      plugins: [
        ...plugins,
        {
          name: "observe-end",
          setup(build) {
            build.onEnd(end);
          }
        }
      ]
    });
    const color = (source: string) => {
      const m = { exports: {} };
      new Function("module", "exports", "require", source)(
        m,
        m.exports,
        createRequire(join(process.cwd(), "package.json"))
      );
      return m.exports;
    };
    expect(color(compiled.source)).toBe("green");
    expect(compiled.watchFiles).toContain(link);
    if (timing === "after-compile") await move();
    if (redirected) {
      expect(compiled.watchFiles).not.toContain(join(src, "selected.cjs"));
      expect(supplied).toHaveBeenCalledTimes(1);
      await cache.withInputs(async (inputs) => {
        inputs.observeResolutions(async () => {
          if (timing === "pending-resolution") await move();
          else await writeFile(join(src, "sibling.txt"), "updated");
          return [];
        });
      });
    }
    if (timing === "stable-sibling") await cache.end();
    else
      await expect(cache.end()).rejects.toThrow(/changed during compilation/);
    expect(end).toHaveBeenCalledTimes(1);
    expect(color((await compile(options)).source)).toBe(
      timing === "stable-sibling" ? "green" : "blue"
    );
  }
);
