import { tsxView } from "./test/tsxView.js";
import { useCacheFixtureCwd } from "./test/cacheFixtureCwd.js";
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
import { dirname, join, parse, relative } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import esbuild from "esbuild";
import { loadPartialConfig, type TransformOptions } from "@babel/core";
import { cachedCompile } from "./compileCache.js";
import { compile, type CompileOptions } from "./compile.js";
import { CompilationCache } from "./compilationCache.js";
import { cacheDigest, CompilationInputs } from "./compilationInputs.js";
import { CompilationDiagnostics } from "./diagnostics.js";
import { processDefineRulesPresetRegistryFile } from "./defineRulesPreset.js";

async function nativeJsxFixture() {
  const load = createRequire(join(process.cwd(), "package.json"));
  const root = await realpath(await mkdtemp(join(tmpdir(), "jsx-selection-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  useCacheFixtureCwd(root);
  const dependency = join(root, "dependency");
  const inner = join(dependency, "inner");
  await mkdir(inner, { recursive: true });
  const filePath = join(root, "entry.ts");
  const view = join(inner, "view.tsx");
  const contents = 'export {color} from "./dependency/inner/view";';
  await writeFile(join(root, "package.json"), '{"name":"native-jsx"}');
  await writeFile(filePath, contents);
  await writeFile(
    view,
    'const React={createElement:()=>"default"}; function h(){return "red"} function paint(){return "blue"} export const color=<swatch/>;'
  );
  const choose = (file: string, jsxFactory: string) =>
    writeFile(file, JSON.stringify({ compilerOptions: { jsxFactory } }));
  const run = async (
    cache?: CompilationCache,
    options?: Partial<CompileOptions>
  ) => {
    const result = await compile({
      cwd: root,
      filePath,
      originalPath: filePath,
      contents,
      resolverCache: new Map(),
      cache,
      ...options
    });
    const mod = { exports: { color: "" } };
    new Function("module", "exports", "require", result.source)(
      mod,
      mod.exports,
      load
    );
    return { ...result, color: mod.exports.color };
  };
  return { root, dependency, inner, view, choose, run };
}

it.each(["memory", "filesystem"] as const)(
  "rechecks equal-byte JSX config targets on a %s hit and at publication",
  async (storage) => {
    const { root, dependency, choose, run } = await nativeJsxFixture();
    const selected = join(dependency, "tsconfig.json");
    const config = (dir: string) => join(root, dir, "tsconfig.json");
    const base = (dir: string) => join(root, dir, "base.json");
    for (const dir of ["a", "b"]) {
      await mkdir(join(root, dir));
      await writeFile(config(dir), '{"extends":"./base.json"}');
      await choose(base(dir), dir === "a" ? "h" : "paint");
    }
    const point = async (dir: string) => {
      await symlink(config(dir), selected + ".next");
      await disk.rename(selected + ".next", selected);
    };
    const open = () => {
      const cache = new CompilationCache();
      cache.configure({ type: storage }, join(root, "cache"), "jsx");
      return cache;
    };
    await point("a");
    const build = countNativeBuilds();
    let cache = open();
    expect((await run(cache)).color).toBe("red");
    if (storage === "filesystem") cache = open();
    const warm = await run(cache);
    expect(warm.color).toBe("red");
    expect(warm.watchFiles).toEqual(
      expect.arrayContaining([selected, config("a"), base("a")])
    );
    expect(build).toHaveBeenCalledTimes(1);
    await point("b");
    if (storage === "filesystem") cache = open();
    const changed = await run(cache);
    expect((await run()).color).toBe("blue");
    expect(changed.color).toBe("blue");
    expect(changed.watchFiles).toEqual(
      expect.arrayContaining([selected, config("b"), base("b")])
    );
    expect(changed.watchFiles).not.toContain(config("a"));
    expect(changed.watchFiles).not.toContain(base("a"));
    await choose(base("a"), "unused");
    cache.begin();
    expect((await run(cache)).color).toBe("blue");
    expect(build).toHaveBeenCalledTimes(3);
    await point("a");
    await expect(cache.end()).rejects.toThrow(selected);
  }
);

it("follows nearer JSX configs in lookup order and ignores shadowed files", async () => {
  const { root, dependency, inner, choose, run } = await nativeJsxFixture();
  const far = join(root, "tsconfig.json");
  const middle = join(dependency, "jsconfig.json");
  const preferred = join(dependency, "tsconfig.json");
  const nearest = join(inner, "jsconfig.json");
  await choose(far, "h");
  const cache = new CompilationCache();
  const build = countNativeBuilds();
  const first = await run(cache);
  expect(first.color).toBe("red");
  expect(first.watchDirs).toEqual(expect.arrayContaining([inner, dependency]));
  expect((await run(cache)).color).toBe("red");
  expect(build).toHaveBeenCalledTimes(1);
  await choose(middle, "paint");
  const closer = await run(cache);
  expect((await run()).color).toBe("blue");
  expect(closer.color).toBe("blue");
  expect(closer.watchFiles).toContain(middle);
  expect(closer.watchFiles).not.toContain(far);
  await choose(far, "unused");
  expect((await run(cache)).color).toBe("blue");
  expect(build).toHaveBeenCalledTimes(3);
  await choose(preferred, "h");
  const shadowed = await run(cache);
  expect(shadowed.color).toBe("red");
  expect(shadowed.watchFiles).toContain(preferred);
  expect(shadowed.watchFiles).not.toContain(middle);
  expect(shadowed.watchDirs).not.toContain(dependency);
  await choose(nearest, "paint");
  expect((await run(cache)).color).toBe("blue");
  await unlink(nearest);
  expect((await run(cache)).color).toBe("red");
  await unlink(preferred);
  expect((await run(cache)).color).toBe("blue");
});

it.each(["before", "after"])(
  "reuses the implicit config fallback when its export appears %s publication",
  async (timing) => {
    const { inner, choose, run } = await nativeJsxFixture();
    const project = join(inner, "tsconfig.json");
    const searchDir = createRequire(project).resolve.paths("settings")![0];
    expect(dirname(searchDir)).toBe(inner);
    const pkg = join(searchDir, "settings");
    const fallback = join(pkg, "fallback.json");
    const preferred = join(pkg, "preferred.json");
    const staged = join(pkg, "next.json");
    await mkdir(pkg, { recursive: true });
    await writeFile(project, '{"extends":"settings"}');
    await writeFile(
      join(pkg, "package.json"),
      '{"name":"settings","exports":"./preferred.json","tsconfig":"fallback.json"}'
    );
    await choose(fallback, "h");
    await choose(staged, "paint");
    const cache = new CompilationCache();
    const build = countNativeBuilds();
    expect((await run(cache)).color).toBe("red");

    cache.begin();
    const warm = await run(cache);
    expect(warm.color).toBe("red");
    expect(warm.watchFiles).toEqual(
      expect.arrayContaining([fallback, preferred])
    );
    expect(build).toHaveBeenCalledTimes(1);
    if (timing === "after") await cache.end();
    await disk.rename(staged, preferred);
    if (timing === "before")
      await expect(cache.end()).rejects.toThrow(preferred);

    const changed = await run(cache);
    expect(changed.color).toBe("blue");
    expect(changed.watchFiles).toContain(preferred);
    expect(changed.watchFiles).not.toContain(fallback);
    await choose(fallback, "unused");
    expect((await run(cache)).color).toBe("blue");
    expect(build).toHaveBeenCalledTimes(2);
  }
);

it("watches the ordinary implicit JSX config without a cache", async () => {
  const { root, choose, run } = await nativeJsxFixture();
  const config = join(root, "tsconfig.json");
  await choose(config, "h");
  const first = await run();
  expect(first.color).toBe("red");
  expect(first.watchFiles).toContain(config);
  await choose(config, "paint");
  expect((await run()).color).toBe("blue");
});

it("attributes implicit JSX config only to native resolver fallthrough", async () => {
  const { dependency, view, choose, run } = await nativeJsxFixture();
  const config = join(dependency, "tsconfig.json");
  await choose(config, "h");
  const hook = (select: boolean): esbuild.Plugin => ({
    name: "view-resolver",
    setup(build) {
      build.onResolve({ filter: /\/view$/ }, () =>
        select ? { path: view } : undefined
      );
    }
  });
  const declined = await run(undefined, { plugins: [hook(false)] });
  expect(declined.color).toBe("red");
  expect(declined.watchFiles).toContain(config);
  const supplied = await run(undefined, { plugins: [hook(true)] });
  expect(supplied.color).toBe("default");
  expect(supplied.watchFiles).not.toContain(config);
});

it.each(["alias", "paths", "paths noop"])(
  "samples the native %s target's JSX config before reading its source",
  async (mode) => {
    const { root, view, inner, choose, run } = await nativeJsxFixture();
    if (mode !== "alias")
      await writeFile(
        join(root, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            paths: { namedView: ["./dependency/inner/view.tsx"] }
          }
        })
      );
    const project = join(inner, "tsconfig.json");
    const cache = new CompilationCache();
    await choose(project, "h");
    let edit = true;
    const options = {
      ...(mode === "paths noop" && {
        plugins: [
          {
            name: "noop",
            setup(build: esbuild.PluginBuild) {
              build.onLoad({ filter: /view[.]tsx$/ }, () => undefined);
            }
          }
        ]
      }),
      contents: 'export {color} from "namedView";',
      ...(mode === "alias" && { alias: { namedView: view } }),
      readFile: async (file: string) => {
        if (file === view && edit) {
          edit = false;
          await choose(project, "paint");
        }
        return readFile(file, "utf8");
      }
    };
    cache.begin();
    expect((await run(cache, options)).color).toBe("red");
    await expect(cache.end()).rejects.toThrow(project);
    expect((await run(cache, options)).color).toBe("blue");

    // Without a cache the compile itself is the publication boundary.
    await choose(project, "h");
    edit = true;
    await expect(run(undefined, options)).rejects.toThrow(project);
    expect((await run(undefined, options)).color).toBe("blue");
  }
);

it("keeps native extends order and recovers after an invalid parent", async () => {
  const { dependency, choose, run } = await nativeJsxFixture();
  const project = join(dependency, "tsconfig.json");
  const base = join(dependency, "base.json");
  const override = join(dependency, "override.json");
  await writeFile(project, '{"extends":["./base","./override.json"]}');
  await choose(base, "h");
  await choose(override, "paint");
  const cache = new CompilationCache();
  const first = await run(cache);
  expect(first.color).toBe("blue");
  expect(first.watchFiles).toEqual(
    expect.arrayContaining([project, base, override])
  );
  await writeFile(override, '{"compilerOptions":');
  await expect(run(cache)).rejects.toThrow(/override\.json/);
  await writeFile(override, "{}");
  expect((await run(cache)).color).toBe("red");
  await writeFile(
    base,
    '{"extends":"./tsconfig.json","compilerOptions":{"jsxFactory":"paint"}}'
  );
  expect((await run(cache)).color).toBe("blue");
});

it.each(["memory", "filesystem"] as const)(
  "rechecks the winning mapped link after a proven %s hit",
  async (storage) => {
    const cwd = await realpath(
      await mkdtemp(join(tmpdir(), "mapped-cache-hit-"))
    );
    const evaluateRequire = createRequire(join(process.cwd(), "package.json"));
    const cd = vi.spyOn(process, "cwd").mockReturnValue(cwd);
    onTestFinished(async () => {
      cd.mockRestore();
      await rm(cwd, { recursive: true, force: true });
    });
    await writeFile(join(cwd, "package.json"), '{"name":"consumer"}');
    for (const c of ["green", "blue"]) {
      await mkdir(join(cwd, c));
      await writeFile(
        join(cwd, c, "entry.js"),
        'export {color} from "./leaf.js";'
      );
      await writeFile(
        join(cwd, c, "leaf.js"),
        "export const color=" + JSON.stringify(c)
      );
    }
    const link = join(cwd, "entry-link.js"),
      owner = join(cwd, "owner.js");
    const point = async (c: string) => {
      await symlink(join(cwd, c, "entry.js"), link + ".next");
      await disk.rename(link + ".next", link);
    };
    await point("green");
    const openCache = () => {
      const c = new CompilationCache();
      c.configure({ type: storage }, join(cwd, "cache"), "warm-link");
      return c;
    };
    let cache = openCache();
    const build = countNativeBuilds();
    const run = async () => {
      const r = await compile({
        cache,
        cwd,
        filePath: owner,
        originalPath: owner,
        contents: 'export {color} from "mapped";',
        resolvedImports: { mapped: link },
        resolverCache: new Map()
      });
      const m = { exports: { color: "" } };
      new Function("module", "exports", "require", r.source)(
        m,
        m.exports,
        evaluateRequire
      );
      return m.exports.color;
    };
    cache.begin();
    expect(await run()).toBe("green");
    await cache.end();
    if (storage === "filesystem") cache = openCache();
    const diagnostics = new CompilationDiagnostics({ json: "unused.json" });
    cache.begin();
    expect(await diagnostics.run(owner, "warm-link", run)).toBe("green");
    await cache.end();
    const events = diagnostics
      .snapshot()
      .builds.flatMap((entry) => entry.events);
    const hit = events.find((event) => event.phase === "cache-hit");
    expect(hit).toBeDefined();
    if (storage === "filesystem") {
      const diskHit = events.find((event) => event.phase === "disk-cache-hit");
      expect(diskHit?.detail).toMatchObject(hit!.detail as { key: string });
    }
    cache.begin();
    expect(await run()).toBe("green");
    expect(build).toHaveBeenCalledTimes(1);
    await point("blue");
    await expect(cache.end()).rejects.toThrow(/inputs changed/);
    cache.begin();
    expect(await run()).toBe("blue");
    await cache.end();
    expect(build).toHaveBeenCalledTimes(2);
    await point("green");
    cache = openCache();
    build.mockClear();
    const native = await originalBuild();
    build.mockImplementationOnce(async (options) => {
      const out = await native(options);
      expect(out.outputFiles![0].text).toContain("green");
      await point("blue");
      return out;
    });
    // A fresh cache namespace forces a cold build even for filesystem storage.
    cache.configure({ type: storage }, join(cwd, "cold-cache"), "cold-link");
    cache.begin();
    await expect(
      (async () => {
        await run();
        await cache.end();
      })()
    ).rejects.toThrow(/inputs changed/);
    build.mockImplementationOnce(async (options) => {
      await point("green");
      return native(options);
    });
    cache.begin();
    expect(await run()).toBe("green");
    await cache.end();
  }
);

it("skips a directory in speculative Babel extends discovery", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "babel-optional-dir-"))
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  onTestFinished(() => cwd.mockRestore());
  const dir = join(root, "inactive"),
    config = join(root, "babel.config.json"),
    dep = join(root, "child.js"),
    owner = join(root, "owner.js");
  await mkdir(dir);
  await writeFile(join(root, "package.json"), '{"name":"probe"}');
  await writeFile(dep, 'export const color="green"');
  await writeFile(
    config,
    JSON.stringify({ env: { inactive: { extends: "./inactive" } } })
  );
  const opened = vi.spyOn(disk, "open");
  const physical = disk.readFile.bind(disk),
    spy = vi
      .spyOn(disk, "readFile")
      .mockImplementation((path, opts) => physical(path, opts));
  syncBuiltinESMExports();
  try {
    const run = () =>
      compile({
        cwd: root,
        cache: new CompilationCache(),
        originalPath: owner,
        filePath: owner,
        contents: 'export {color} from "./child.js";',
        resolverCache: new Map()
      });
    expect((await run()).source).toContain("green");
    expect(spy.mock.calls.filter(([path]) => path === dir)).toHaveLength(0);
    expect(opened.mock.calls.some(([path]) => path === dir)).toBe(false);
    const configFile = join(root, "shared.json"),
      link = join(root, "link.json");
    await writeFile(configFile, '{"comments":true}');
    await symlink(configFile, link);
    await writeFile(
      config,
      JSON.stringify({
        extends: "./link.json",
        env: { inactive: { extends: "./inactive" } }
      })
    );
    const cache = new CompilationCache();
    cache.begin();
    const selected = await compile({
      cwd: root,
      cache,
      originalPath: owner,
      filePath: owner,
      contents: 'export {color} from "./child.js";',
      resolverCache: new Map()
    });
    expect(selected.source).toContain("green");
    expect(opened.mock.calls.some(([path]) => path === link)).toBe(true);
    await writeFile(configFile, '{"comments":false}');
    await expect(cache.end()).rejects.toThrow(/inputs changed/);
    await writeFile(config, '{"extends":"./inactive"}');
    await expect(run()).rejects.toThrow(/inactive|directory/i);
  } finally {
    spy.mockRestore();
    opened.mockRestore();
    syncBuiltinESMExports();
  }
});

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
      const directory = target.endsWith("directory");
      const point = async (color: string) => {
        const dest = directory
          ? join(root, color)
          : join(root, color, "tokens.ts");
        await symlink(dest, link, directory ? "dir" : "file");
        expect((await disk.lstat(link)).isSymbolicLink()).toBe(true);
        expect(await disk.readlink(link)).toBe(dest);
        expect((await disk.stat(link)).isFile()).toBe(!directory);
      };
      await point("red");
      const replacement = "current";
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
      // Both previous targets still exist.
      await unlink(link);
      await point("blue");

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
      [false, true].flatMap((restoreBeforePublication) =>
        (target === "relative-file" ? [false, true] : [false]).map(
          (overlay) => ({
            target,
            restoreBeforePublication,
            overlay
          })
        )
      )
    )
  )(
    "publishes a $target alias only while its selected target still matches (restored before publication: $restoreBeforePublication, overlay: $overlay)",
    async ({ target, restoreBeforePublication, overlay }) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "cache-alias-publication-"))
      );
      const load = createRequire(join(process.cwd(), "package.json"));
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
      const note = join(root, "note.txt");
      if (overlay) await writeFile(note, "disk-note");
      const options = {
        cache: new CompilationCache(),
        esbuild: { ...esbuild, build },
        originalPath: join(root, "owner.ts"),
        filePath: join(root, "owner.css.ts"),
        cwd: root,
        contents:
          `export { color } from "${directory ? "preset/tokens" : "preset"}";` +
          (overlay ? 'export {default as note} from "./note.txt";' : ""),
        ...(overlay && {
          readFileBytes: (p: string) =>
            p === note
              ? Promise.resolve(Buffer.from("reader-note"))
              : readFile(p)
        }),
        alias: {
          preset: target.startsWith("relative")
            ? `./${replacement}`
            : join(root, replacement)
        },
        resolverCache: new Map<string, string>()
      };

      options.cache.begin();
      const diagnostics = new CompilationDiagnostics({ json: "unused.json" });
      const result = await diagnostics.run(
        options.filePath,
        "publication",
        () => compile(options)
      );
      const exported = (source: string) => {
        const mod = { exports: { color: "", note: "" } };
        new Function("module", "exports", "require", source)(
          mod,
          mod.exports,
          load
        );
        return mod.exports;
      };
      const selected = exported(result.source);
      expect(selected.color).toBe("blue");
      if (overlay) expect(selected.note).toBe("reader-note");
      expect(build).toHaveBeenCalledTimes(1);
      const created = diagnostics
        .snapshot()
        .builds.flatMap((b) => b.events)
        .filter((event) => event.phase === "cache-created");
      expect(created).toEqual([
        expect.objectContaining({
          detail: expect.objectContaining({
            retained: !overlay && !restoreBeforePublication
          })
        })
      ]);

      if (overlay && !restoreBeforePublication) {
        await retarget("red");
        await expect(options.cache.end()).rejects.toThrow(options.originalPath);
        return;
      }
      if (restoreBeforePublication)
        await expect(options.cache.end()).rejects.toThrow(/inputs changed/);
      else await options.cache.end();
      // Return to blue before the next lookup to distinguish non-publication
      // from publishing a blue entry and invalidating it later at red.
      if (restoreBeforePublication) await retarget("blue");
      expect(exported((await compile(options)).source).color).toBe("blue");
      const blueBuilds = restoreBeforePublication ? 2 : 1;
      expect(build).toHaveBeenCalledTimes(blueBuilds);

      await retarget("red");
      expect(exported((await compile(options)).source).color).toBe("red");
      expect(exported((await compile(options)).source).color).toBe("red");
      expect(build).toHaveBeenCalledTimes(blueBuilds + (overlay ? 2 : 1));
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
    const cacheDir = join(process.cwd(), ".cache");
    await mkdir(cacheDir, { recursive: true });
    const root = await mkdtemp(join(cacheDir, "scope-query-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    useCacheFixtureCwd(root);
    const filePath = join(root, "resolve-scope-api.css.ts");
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
    useCacheFixtureCwd(root);
    try {
      await writeFile(join(root, "package.json"), '{"name":"jsx-fixture"}');
      const dep = join(root, "dependency");
      await mkdir(dep);
      const config = join(dep, "tsconfig.json");
      const parent = join(dep, "base.json");
      const unrelated = join(dep, "unused.json");
      const factory = (name: string) =>
        JSON.stringify({ compilerOptions: { jsxFactory: name } });
      await writeFile(config, '{"extends":"./base.json"}');
      await writeFile(parent, factory("h"));
      await writeFile(unrelated, factory("paint"));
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

      await writeFile(unrelated, factory("h"));
      expect(await evaluate(await compile(options))).toBe(await evaluate(cold));
      expect(build).toHaveBeenCalledTimes(2);

      await writeFile(parent, factory("paint"));
      const fresh = await evaluate(await compile(base));
      expect(fresh).toContain("paint:tomato");
      const changed = await compile(options);
      expect(await evaluate(changed)).toBe(fresh);
      expect(
        changed.watchFiles
          .filter((path) => [config, parent, unrelated].includes(path))
          .sort()
      ).toEqual([parent, config].sort());
      expect(await evaluate(await compile(options))).toBe(fresh);
      expect(build).toHaveBeenCalledTimes(4);

      await writeFile(config, factory("h"));
      const direct = await compile(options);
      expect(await evaluate(direct)).toContain("jsx:tomato");
      expect(direct.watchFiles).not.toContain(parent);
      expect(build).toHaveBeenCalledTimes(5);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["file", "symlink"])(
    "revalidates the selected standalone jsconfig (%s) on a warm compile",
    async (layout) => {
      const load = createRequire(join(process.cwd(), "package.json"));
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "native-jsconfig-"))
      );
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      useCacheFixtureCwd(root);
      const views = join(root, "views");
      await mkdir(views);
      const filePath = join(root, "index.ts");
      const contents = 'export {color} from "./views/palette";';
      const jsconfig = join(views, "jsconfig.json");
      const backing = layout === "file" ? jsconfig : join(root, "factory.json");
      const factory = (name: string) =>
        JSON.stringify({ compilerOptions: { jsxFactory: name } });
      await writeFile(join(root, "package.json"), '{"name":"native-jsconfig"}');
      await writeFile(filePath, contents);
      await writeFile(
        join(views, "palette.tsx"),
        'function h(){return "blue"} function paint(){return "green"} export const color=<swatch/>;'
      );
      await writeFile(join(root, "tsconfig.json"), factory("paint"));
      await writeFile(backing, factory("h"));
      if (backing !== jsconfig) await symlink(backing, jsconfig);

      const cache = new CompilationCache();
      const options = { cwd: root, filePath, originalPath: filePath, contents };
      const run = (store?: CompilationCache) =>
        compile({ ...options, cache: store, resolverCache: new Map() });
      const color = (source: string) => {
        const mod = { exports: { color: "" } };
        new Function("module", "exports", "require", source)(
          mod,
          mod.exports,
          load
        );
        return mod.exports.color;
      };
      const build = countNativeBuilds();
      expect(color((await run(cache)).source)).toBe("blue");
      expect(color((await run(cache)).source)).toBe("blue");
      expect(build).toHaveBeenCalledTimes(1);

      await writeFile(backing, factory("paint"));
      expect(color((await run()).source)).toBe("green");
      const edited = await run(cache);
      expect(color(edited.source)).toBe("green");
      expect(edited.watchFiles).toEqual(
        expect.arrayContaining([jsconfig, backing])
      );
      expect(build).toHaveBeenCalledTimes(3);
      cache.begin();
      expect(color((await run(cache)).source)).toBe("green");
      expect(build).toHaveBeenCalledTimes(3);
      await writeFile(backing, factory("h"));
      await expect(cache.end()).rejects.toThrow(jsconfig);

      const tsconfig = join(views, "tsconfig.json");
      await writeFile(tsconfig, factory("paint"));
      const shadowed = await run(cache);
      expect(color(shadowed.source)).toBe("green");
      expect(shadowed.watchFiles).toContain(tsconfig);
      expect(shadowed.watchFiles).not.toContain(jsconfig);
      expect(shadowed.watchFiles).not.toContain(backing);
      await writeFile(backing, factory("unused"));
      expect(color((await run(cache)).source)).toBe("green");
      expect(build).toHaveBeenCalledTimes(4);
    }
  );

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
    useCacheFixtureCwd(root);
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
  const root = await realpath(await mkdtemp(join(tmpdir(), "host-text-")));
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
  const root = await realpath(await mkdtemp(join(tmpdir(), "reader-io-")));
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
  const root = await realpath(await mkdtemp(join(tmpdir(), "compile-reader-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  useCacheFixtureCwd(root);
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

it.each(["explicit", "implicit", "standalone"] as const)(
  "validates a resolution-only export through %s publication",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "resolution-only-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const filePath = join(root, "owner.js"),
      pkg = join(root, "node_modules", "tokens"),
      dist = join(pkg, "dist"),
      manifest = join(pkg, "package.json");
    await mkdir(dist, { recursive: true });
    await writeFile(join(root, "package.json"), '{"name":"consumer"}');
    await writeFile(join(dist, "package.json"), '{"name":"isolated-scope"}');
    for (const c of ["green", "blue"])
      await writeFile(
        join(dist, c + ".js"),
        "exports.color=" + JSON.stringify(c)
      );
    const choose = (c: string) =>
      writeFile(
        manifest,
        JSON.stringify({ name: "tokens", exports: "./dist/" + c + ".js" })
      );
    await choose("green");
    let edit = true;
    const emitted: string[] = [];
    const plugin: esbuild.Plugin = {
      name: "resolution-only",
      setup(b) {
        b.onEnd(async (r) => {
          emitted.push(r.outputFiles![0].text);
          if (edit) {
            edit = false;
            await choose("blue");
          }
        });
      }
    };
    const cache = mode === "standalone" ? undefined : new CompilationCache();
    const request = {
      originalPath: filePath,
      filePath,
      cwd: root,
      cache,
      resolverCache: new Map<string, string>(),
      contents: 'export {color} from "tokens";',
      plugins: [plugin],
      cacheBridge: {
        plugin,
        key: "manifest",
        capture: () => ({ files: [], data: null }),
        restore: async () => true
      }
    };
    if (mode === "explicit") {
      cache!.begin();
      await compile(request);
      await expect(cache!.end()).rejects.toThrow(/inputs changed/);
    } else await expect(compile(request)).rejects.toThrow(/inputs changed/);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toContain('"green"');
    expect((await compile(request)).source).toContain('"blue"');
    // A host-selected file can have the same address as the old package export.
    // Its continued selection is independent of changes to package exports.
    const redirect: esbuild.Plugin = {
      name: "fixed-tokens",
      setup(b) {
        b.onResolve({ filter: /^tokens$/ }, () => ({
          path: join(dist, "green.js")
        }));
      }
    };
    await choose("green");
    edit = true;
    const fixed = await compile({ ...request, plugins: [redirect, plugin] });
    expect(fixed.source).toContain('"green"');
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

it("validates selected bytes after a pending file revision", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "revision-inputs-"))
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const palette = join(root, "palette.txt");
  const cache = new CompilationCache();
  await writeFile(palette, "green");
  cache.begin();
  let entered!: () => void, release!: () => void;
  const checking = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await cache.withInputs(async (inputs) => {
    expect(Buffer.from(await inputs.readFile(palette)).toString()).toBe(
      "green"
    );
    inputs.observeFileRevision(join(root, "config.json"), async () => {
      entered();
      await pending;
      return true;
    });
  });
  const publication = cache.end();
  await checking;
  try {
    await writeFile(palette, "blue");
  } finally {
    release();
  }
  await expect(publication).rejects.toThrow(palette);
  cache.begin();
  await cache.withInputs(async (inputs) => {
    expect(Buffer.from(await inputs.readFile(palette)).toString()).toBe("blue");
  });
  await cache.end();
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
  let checking!: () => void, finish!: () => void;
  const started = new Promise<void>((r) => {
    checking = r;
  });
  const pending = new Promise<void>((r) => {
    finish = r;
  });
  await cache.withInputs(async (inputs) => {
    inputs.observeFileRevision(entry, async () => {
      checking();
      await pending;
      return true;
    });
  });
  const publishing = cache.end();
  await started;
  try {
    await writeFile(config, "{}");
  } finally {
    finish();
  }
  await expect(publishing).rejects.toThrow(config);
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
  const read = disk.readFile.bind(disk);
  const session = vi.fn((path: string) => read(path));
  cache.begin(session);
  const probe = vi.spyOn(disk, "readFile").mockImplementation((path, opts) => {
    if (path === ignored)
      return Promise.reject(new Error("optional metadata unavailable"));
    return read(path, opts);
  });
  syncBuiltinESMExports();
  try {
    const result = await compile({
      cwd: root,
      originalPath: filePath,
      filePath,
      contents: 'export {color} from "palette";',
      cache,
      resolverCache: new Map()
    });
    const m = { exports: { color: "" } };
    new Function("require", "module", "exports", result.source)(
      createRequire(join(process.cwd(), "package.json")),
      m,
      m.exports
    );
    expect(m.exports.color).toBe("green");
    await cache.end();
    expect(probe.mock.calls.filter(([path]) => path === ignored)).toHaveLength(
      1
    );
    expect(
      session.mock.calls.filter(([path]) => path === ignored)
    ).toHaveLength(0);
  } finally {
    probe.mockRestore();
    syncBuiltinESMExports();
  }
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

it.each(["restored", "stable", "redirect"] as const)(
  "validates the exact native relative winner during a physical link change (%s)",
  async (mode) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "relative-aba-")));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const link = join(root, "active.cjs"),
      owner = join(root, "entry.js"),
      targets = ["red", "blue"].map((c) => join(root, c, "same.cjs"));
    await writeFile(join(root, "package.json"), '{"name":"relative-link"}');
    for (const color of ["red", "blue"]) {
      await mkdir(join(root, color));
      await writeFile(
        join(root, color, "same.cjs"),
        'module.exports=require("./leaf.cjs")'
      );
      await writeFile(
        join(root, color, "leaf.cjs"),
        "module.exports=" + JSON.stringify(color)
      );
    }
    const point = async (target: string) => {
      const next = link + ".new";
      await symlink(target, next);
      await disk.rename(next, link);
    };
    await point(mode === "stable" ? targets[1]! : targets[0]!);
    const physical = disk.realpath.bind(disk);
    let samples = 0;
    const spy = vi
      .spyOn(disk, "realpath")
      .mockImplementation(async (file, ...rest) => {
        const actual = await physical(file, ...rest);
        if (file === link && ++samples === 1 && mode === "restored")
          await point(targets[1]!);
        return actual;
      });
    onTestFinished(() => {
      spy.mockRestore();
    });
    const redirect = vi.fn(() => ({ path: targets[1]! })),
      seen: string[] = [];
    const run = compile({
      cwd: root,
      filePath: owner,
      originalPath: owner,
      contents: 'module.exports=require("./active.cjs");',
      resolverCache: new Map(),
      plugins: [
        {
          name: "observe-real-winner",
          setup(b) {
            if (mode === "redirect")
              b.onResolve({ filter: /^\.[/]active[.]cjs$/ }, redirect);
            b.onEnd(async (r) => {
              if (!r.outputFiles?.length) return;
              const m = { exports: {} };
              new Function(
                "module",
                "exports",
                "require",
                r.outputFiles[0]!.text
              )(
                m,
                m.exports,
                createRequire(join(process.cwd(), "package.json"))
              );
              seen.push(String(m.exports));
              if (mode === "restored") await point(targets[0]!);
            });
          }
        }
      ]
    });
    if (mode === "restored") await expect(run).rejects.toThrow(link);
    else {
      const result = await run;
      expect(result.watchFiles.includes(link)).toBe(mode === "stable");
    }
    expect(seen).toEqual(["blue"]);
    expect(redirect).toHaveBeenCalledTimes(mode === "redirect" ? 1 : 0);
  }
);

it.each([
  "dotted",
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
      link = join(
        root,
        timing === "dotted" ? "palette.colors.ts" : "selected.cjs"
      );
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
      if (timing === "onEnd" || timing === "dotted") await move();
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
        : timing === "dotted"
          ? 'module.exports=require("./palette.colors")'
          : 'module.exports=require("./selected.cjs")',
      plugins,
      resolverCache: new Map<string, string>()
    };
    if (timing === "dotted") {
      const stock = await esbuild.build({
        absWorkingDir: root,
        stdin: { contents: options.contents, resolveDir: root },
        bundle: true,
        write: false,
        metafile: true
      });
      expect(Object.keys(stock.metafile.inputs)).toContain("green/input.cjs");
    }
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
it.each(["memory", "filesystem"] as const)(
  "revalidates the fallback's selected Babel config at publication (%s)",
  async (storage) => {
    const load = createRequire(join(process.cwd(), "package.json"));
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "child-babel-bridge-"))
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "package.json"), '{"name":"babel-bridge"}');
    const dep = join(root, "dep");
    await mkdir(dep);
    const config = join(dep, ".babelrc.json");
    let timestamp = Date.now() / 1000;
    const choose = async (color: string) => {
      await writeFile(
        config,
        JSON.stringify({ plugins: [[join(dep, "paint.cjs"), { color }]] })
      );
      await disk.utimes(config, ++timestamp, timestamp);
    };
    await choose("green");
    await writeFile(
      join(dep, "palette.js"),
      'export const color="replace-me";'
    );
    await writeFile(
      join(dep, "paint.cjs"),
      'module.exports=(_,o)=>({visitor:{StringLiteral(p){if(p.node.value==="replace-me")p.node.value=o.color}}});'
    );
    const filePath = join(root, "entry.js");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    onTestFinished(() => cwd.mockRestore());
    const builds = countNativeBuilds();
    for (const accept of [true, false]) {
      builds.mockClear();
      const cache = new CompilationCache();
      cache.configure(
        { type: storage },
        join(root, "cache"),
        "babel-bridge-" + accept
      );
      const plugin = { name: "bridge", setup() {} };
      const restore = vi.fn(async () => {
        if (!accept) await choose("blue");
        return accept;
      });
      const read = () =>
        compile({
          filePath,
          originalPath: filePath,
          cwd: root,
          contents: 'export {color} from "./dep/palette";',
          cache,
          plugins: [plugin],
          cacheBridge: {
            key: "paint",
            persistent: true,
            plugin,
            capture: () => ({ files: [], data: {} }),
            restore
          },
          resolverCache: new Map()
        });
      const value = (source: string) => {
        const m = { exports: {} as { color: string } };
        new Function("module", "exports", "require", source)(
          m,
          m.exports,
          load
        );
        return m.exports.color;
      };
      await choose("green");
      const begin = () =>
        cache.begin(
          storage === "filesystem" ? (path) => readFile(path) : undefined
        );
      begin();
      const before = await read();
      expect(value(before.source)).toBe(accept ? "green" : "blue");
      expect(before.watchFiles).toContain(config);
      expect(restore).toHaveBeenCalledTimes(1);
      expect(builds).toHaveBeenCalledTimes(accept ? 1 : 2);
      if (!accept) {
        await cache.end();
        begin();
        expect(value((await read()).source)).toBe("blue");
      }
      await choose("purple");
      await expect(cache.end()).rejects.toThrow(config);
      await choose("blue");
      begin();
      expect(value((await read()).source)).toBe("blue");
      await cache.end();
    }
  }
);

it("keeps parent snapshots and discards a nested accepted replay when its parent declines", async () => {
  const dir = await mkdtemp(join(tmpdir(), "replay-frames-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const existing = join(dir, "existing"),
    nested = join(dir, "nested"),
    missing = join(dir, "missing"),
    concurrent = join(dir, "concurrent");
  await Promise.all(
    [existing, nested, concurrent].map((file) => writeFile(file, "green"))
  );
  const reader = vi.fn((file: string) => readFile(file));
  const inputs = new CompilationInputs(reader);
  const value = async (file: string) =>
    Buffer.from(await inputs.readFile(file)).toString();
  expect(await value(existing)).toBe("green");
  let release!: () => void;
  const pending = new Promise<void>((done) => {
    release = done;
  });
  let observed!: () => void;
  const ready = new Promise<void>((done) => {
    observed = done;
  });
  const declining = inputs.tryReplay(async () => {
    expect(
      await inputs.tryReplay(async () => {
        expect(await value(nested)).toBe("green");
        expect(await inputs.readOptionalFile(missing)).toBeUndefined();
        return true;
      })
    ).toBe(true);
    expect(await value(existing)).toBe("green");
    expect(await value(concurrent)).toBe("green");
    observed();
    await pending;
    return false;
  });
  await ready;
  await Promise.all(
    [existing, nested, missing, concurrent].map((file) =>
      writeFile(file, "blue")
    )
  );
  expect(await value(concurrent)).toBe("blue");
  release();
  expect(await declining).toBe(false);
  expect(await value(existing)).toBe("green");
  expect(await value(nested)).toBe("blue");
  expect(await value(missing)).toBe("blue");
  expect(await value(concurrent)).toBe("blue");
  expect(reader.mock.calls.filter(([p]) => p === concurrent)).toHaveLength(2);
  expect((await inputs.validate()).files).toEqual([existing]);
  inputs.close();
});

it.each([false, true])(
  "publishes only consumed snapshots when parallel frames merge (first reader: %s)",
  async (firstCompletesFirst) => {
    const dir = await mkdtemp(join(tmpdir(), "consumed-reads-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "color");
    await writeFile(file, "blue");
    for (const consume of [false, true]) {
      let release!: () => void;
      const pending = new Promise<void>((done) => {
        release = done;
      });
      let ready!: () => void;
      const started = new Promise<void>((done) => {
        ready = done;
      });
      const reader = vi
        .fn()
        .mockResolvedValueOnce(Buffer.from("red"))
        .mockResolvedValue(Buffer.from("blue"));
      const inputs = new CompilationInputs(reader);
      const first = inputs.tryReplay(async () => {
        const bytes = consume
          ? await inputs.readFile(file)
          : (await inputs.probeFile(file)).bytes!;
        expect(Buffer.from(bytes).toString()).toBe("red");
        ready();
        await pending;
        return true;
      });
      await started;
      let finish!: () => void;
      const secondPending = new Promise<void>((done) => {
        finish = done;
      });
      let read!: () => void;
      const secondReady = new Promise<void>((done) => {
        read = done;
      });
      const second = inputs.tryReplay(async () => {
        expect(
          await inputs.unchanged(new Map([[file, cacheDigest("blue")]]))
        ).toBe(true);
        read();
        await secondPending;
        return true;
      });
      await secondReady;
      if (firstCompletesFirst) {
        release();
        await first;
        finish();
      } else {
        finish();
        await second;
        release();
      }
      await Promise.all([first, second]);
      expect(await inputs.validate()).toEqual({
        files: consume ? [file] : [],
        directories: []
      });
      expect(reader).toHaveBeenCalledTimes(2);
      inputs.close();
    }
  }
);

it.each([false, true])(
  "samples reader backing for each selected load in a shared session (changes: %s)",
  async (changes) => {
    const root = await mkdtemp(join(tmpdir(), "two-child-loads-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const file = join(root, "color.txt"),
      filePath = join(root, "entry.js");
    await writeFile(join(root, "package.json"), '{"name":"two-reads"}');
    const cache = new CompilationCache(),
      readFileBytes = vi.fn((f: string) => readFile(f));
    const build = vi.fn((o: esbuild.BuildOptions) => esbuild.build(o));
    cache.begin();
    for (const color of ["green", changes ? "blue" : "green"]) {
      await writeFile(file, color);
      const result = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        contents: 'export {default as color} from "./color.txt";',
        cache,
        readFileBytes,
        esbuild: { ...esbuild, build },
        resolverCache: new Map()
      });
      const m = { exports: { color: "" } };
      new Function("module", "exports", "require", result.source)(
        m,
        m.exports,
        createRequire(join(process.cwd(), "package.json"))
      );
      expect(m.exports.color).toBe(color);
    }
    expect(build).toHaveBeenCalledTimes(2);
    expect(readFileBytes.mock.calls.filter(([f]) => f === file)).toHaveLength(
      2
    );
    if (changes) {
      await writeFile(file, "green");
      await expect(cache.end()).rejects.toThrow(file);
    } else await cache.end();
  }
);

it("validates conflicting bytes accepted by concurrent replay frames", async () => {
  const dir = await mkdtemp(join(tmpdir(), "replay-conflict-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "color");
  await writeFile(file, "red");
  const inputs = new CompilationInputs();
  let release!: () => void, observed!: () => void;
  const pending = new Promise<void>((done) => {
      release = done;
    }),
    ready = new Promise<void>((done) => {
      observed = done;
    });
  const first = inputs.tryReplay(async () => {
    expect(Buffer.from(await inputs.readFile(file)).toString()).toBe("red");
    observed();
    await pending;
    return true;
  });
  await ready;
  await writeFile(file, "blue");
  expect(
    await inputs.tryReplay(async () => {
      expect(Buffer.from(await inputs.readFile(file)).toString()).toBe("blue");
      return true;
    })
  ).toBe(true);
  release();
  expect(await first).toBe(true);
  expect((await inputs.validate()).files).toEqual([file]);
  inputs.close();
});

it("retains both accepted physical reads of the same backing", async () => {
  const root = await mkdtemp(join(tmpdir(), "accepted-reads-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "color.txt"),
    inputs = new CompilationInputs();
  for (const value of ["green", "blue"]) {
    await writeFile(file, value);
    expect(
      await inputs.tryReplay(() => inputs.observeCallerBacking(file))
    ).toBe(true);
  }
  await writeFile(file, "green");
  expect(await inputs.validate()).toEqual({ files: [file], directories: [] });
  inputs.close();
});

it.each([
  ["explicit", true],
  ["explicit", false],
  ["session", true],
  ["session", false]
] as const)(
  "checks the physical backing selected after a declined bridge (%s reader, revert %s)",
  async (mode, revert) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "bridge-backing-"))
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const entry = join(root, "owner.js"),
      file = join(root, "color.txt");
    await writeFile(join(root, "package.json"), '{"name":"bridge-backing"}');
    await writeFile(file, "green");
    const cache = new CompilationCache(),
      reader = vi.fn((filename: string) => readFile(filename));
    const build = vi.fn();
    const plugin: esbuild.Plugin = {
      name: "observable-bridge",
      setup(b) {
        b.onStart(build);
      }
    };
    const restore = vi.fn(async () => {
      await writeFile(file, "blue");
      return false;
    });
    cache.begin(mode === "session" ? reader : undefined);
    const result = await compile({
      cache,
      cwd: root,
      filePath: entry,
      originalPath: entry,
      contents: 'export {default as color} from "./color.txt";',
      resolverCache: new Map(),
      readFileBytes: mode === "explicit" ? reader : undefined,
      plugins: [plugin],
      cacheBridge: {
        plugin,
        key: "backing",
        capture: () => ({ files: [], data: null }),
        restore
      }
    });
    const mod = { exports: { color: "" } };
    new Function("module", "exports", "require", result.source)(
      mod,
      mod.exports,
      createRequire(join(process.cwd(), "package.json"))
    );
    expect(mod.exports.color).toBe("blue");
    expect(restore).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledTimes(2);
    expect(reader.mock.calls.filter(([f]) => f === file)).toHaveLength(2);
    if (revert) {
      await writeFile(file, "green");
      await expect(cache.end()).rejects.toThrow(file);
    } else await cache.end();
  }
);

it.each([true, false])(
  "validates only the accepted legacy bridge capture (restore %s)",
  async (accept) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "bridge-digests-"))
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const [first, second, fallback] = ["a.txt", "b.txt", "fallback.txt"].map(
      (f) => join(root, f)
    );
    await Promise.all([
      writeFile(first, "red"),
      writeFile(second, "blue"),
      writeFile(fallback, "green"),
      writeFile(join(root, "package.json"), '{"name":"captured-assets"}')
    ]);
    const cache = new CompilationCache();
    let builds = 0,
      files: { path: string; digest: string }[] = [];
    const plugin: esbuild.Plugin = {
      name: "capture-colors",
      setup(b) {
        b.onStart(() => {
          builds++;
          files = [];
        });
        b.onResolve({ filter: /^captured-colors$/ }, () => ({
          path: "colors",
          namespace: "captured"
        }));
        b.onLoad({ filter: /.*/, namespace: "captured" }, async () => {
          const colors = [];
          for (const path of builds === 1 ? [first, second] : [fallback]) {
            const text = await readFile(path, "utf8");
            files.push({ path, digest: cacheDigest(text) });
            colors.push(text);
          }
          return {
            contents: "export default " + JSON.stringify(colors.join("+"))
          };
        });
        b.onEnd(async () => {
          if (builds === 1) await writeFile(first, "pink");
        });
      }
    };
    const restore = vi.fn(async () => accept);
    const filePath = join(root, "entry.js");
    const load = createRequire(join(process.cwd(), "package.json"));
    const run = async () => {
      const result = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        cache,
        resolverCache: new Map(),
        plugins: [plugin],
        cacheBridge: {
          key: "captured-colors",
          plugin,
          capture: () => ({ files, data: null }),
          restore
        },
        contents: 'export {default as color} from "captured-colors";'
      });
      const mod = { exports: { color: "" } };
      new Function("module", "exports", "require", result.source)(
        mod,
        mod.exports,
        load
      );
      return mod.exports.color;
    };
    cache.begin();
    expect(await run()).toBe(accept ? "red+blue" : "green");
    expect(restore).toHaveBeenCalledTimes(1);
    expect(builds).toBe(accept ? 1 : 2);
    await writeFile(second, "purple");
    if (accept) {
      await expect(cache.end()).rejects.toThrow(second);
      cache.begin();
      expect(await run()).toBe("green");
    }
    await cache.end();
  }
);

function cssOnLoadResult(
  contents: string,
  { watchFiles, watchDirs }: Awaited<ReturnType<typeof compile>>
): esbuild.OnLoadResult {
  return {
    contents,
    loader: "css",
    watchFiles,
    watchDirs
  };
}

it.each([
  { edit: "explicit file", preserveSymlinks: false },
  { edit: "inherited parent", preserveSymlinks: false },
  { edit: "inherited parent", preserveSymlinks: true }
])(
  "watches an explicit child tsconfig through external Babel ($edit, preserveSymlinks=$preserveSymlinks)",
  async ({ edit, preserveSymlinks }) => {
    const sdkDirectory = process.cwd();
    const load = createRequire(join(sdkDirectory, "package.json"));
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "explicit-tsconfig-"))
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    // Model a project entered after the SDK loaded. Using the current cwd to
    // resolve its default would select a different file even after normalizing "..".
    const babelRoot = join(
      root,
      relative(parse(sdkDirectory).root, sdkDirectory)
    );
    await mkdir(babelRoot, { recursive: true });
    useCacheFixtureCwd(babelRoot);
    const work = join(root, "child");
    const configs = join(root, "configs");
    await Promise.all([mkdir(work), mkdir(configs)]);
    const filePath = join(root, "entry.tsx");
    const contents = 'export {color} from "./view.tsx";';
    const alternate = join(configs, "alternate.json");
    const link = join(work, "selected.json");
    const parent = join(preserveSymlinks ? work : configs, "base.json");
    const edited = edit === "explicit file" ? alternate : parent;
    const choose = (file: string, factory: string) =>
      writeFile(
        file,
        JSON.stringify({ compilerOptions: { jsxFactory: factory } })
      );
    await Promise.all([
      writeFile(join(root, "package.json"), '{"name":"caller-style"}'),
      writeFile(join(babelRoot, "babel.config.json"), "{}"),
      writeFile(filePath, contents),
      writeFile(join(root, "view.tsx"), 'export const color="disk";'),
      choose(join(root, "tsconfig.json"), "unused"),
      writeFile(alternate, '{"extends":"./base.json"}'),
      choose(join(configs, "base.json"), "h"),
      choose(join(work, "base.json"), "h"),
      symlink(alternate, link)
    ]);
    const supply = () =>
      tsxView(
        'function h(){return "blue"} function paint(){return "red"} export const color=<swatch/>;'
      );
    const caller: esbuild.Plugin = {
      name: "caller-view",
      setup(b) {
        if (edit === "explicit file") {
          delete b.initialOptions.absWorkingDir;
          b.initialOptions.tsconfig = relative(sdkDirectory, link);
        } else {
          b.initialOptions.absWorkingDir = work;
          b.initialOptions.tsconfig = "selected.json";
        }
        b.initialOptions.preserveSymlinks = preserveSymlinks;
        b.onLoad({ filter: /[/\\]view\.tsx$/, namespace: "file" }, supply);
      }
    };
    const resolverCache = new Map<string, string>();
    const run = (plugins = [caller]) =>
      compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        contents,
        plugins,
        resolverCache
      });
    function css(source: string) {
      const mod = { exports: { color: "" } };
      new Function("module", "exports", "require", source)(
        mod,
        mod.exports,
        load
      );
      return `.swatch{color:${mod.exports.color}}`;
    }
    const stockCss = async () =>
      css(
        (
          await esbuild.build({
            entryPoints: [filePath],
            bundle: true,
            write: false,
            platform: "node",
            format: "cjs",
            plugins: [caller]
          })
        ).outputFiles[0].text
      );

    const styles: string[] = [];
    const errors: string[] = [];
    let watches: string[] = [];
    const ctx = await esbuild.context({
      absWorkingDir: root,
      entryPoints: ["render:swatch"],
      bundle: true,
      write: false,
      minifyWhitespace: true,
      tsconfigRaw: {},
      outfile: "out.css",
      plugins: [
        {
          name: "render-style",
          setup(b) {
            b.onResolve({ filter: /^render:swatch$/ }, () => ({
              path: "swatch.css",
              namespace: "render"
            }));
            b.onLoad({ filter: /.*/, namespace: "render" }, async () => {
              const out = await run();
              watches = out.watchFiles;
              return cssOnLoadResult(css(out.source), out);
            });
            b.onEnd((result) => {
              errors.push(...result.errors.map((e) => e.text));
              if (!result.errors.length)
                styles.push(result.outputFiles![0].text.trim());
            });
          }
        }
      ]
    });
    const expectColor = async (color: string) => {
      const stock = await stockCss();
      expect(stock).toBe(`.swatch{color:${color}}`);
      await vi.waitFor(
        () => {
          expect(errors).toEqual([]);
          expect(styles.at(-1), JSON.stringify({ styles, watches })).toBe(
            stock
          );
        },
        { timeout: 5000 }
      );
    };
    try {
      await ctx.watch();
      await expectColor("blue");
      expect(watches).toContain(join(babelRoot, "babel.config.json"));
      await choose(edited, "paint");
      await expectColor("red");
      expect(watches).not.toContain(join(root, "tsconfig.json"));
      expect(watches).not.toContain(
        join(preserveSymlinks ? configs : work, "base.json")
      );
    } finally {
      await ctx.dispose();
    }

    // esbuild can read the config concurrently with onStart. Replace it
    // atomically so both revisions are valid throughout the publication check.
    await choose(edited + ".next", "h");
    await expect(
      run([
        caller,
        {
          name: "edit-before-publication",
          setup(b) {
            b.onStart(() => disk.rename(edited + ".next", edited));
          }
        }
      ])
    ).rejects.toThrow(edited);
    if (edit === "explicit file") {
      const inline = await run([
        caller,
        {
          name: "inline-config",
          setup(b) {
            delete b.initialOptions.tsconfig;
            b.initialOptions.tsconfigRaw = {
              compilerOptions: { jsxFactory: "paint" }
            };
          }
        }
      ]);
      expect(css(inline.source)).toBe(".swatch{color:red}");
      for (const config of [
        link,
        alternate,
        parent,
        join(root, "tsconfig.json")
      ])
        expect(inline.watchFiles).not.toContain(config);
      for (const raw of [
        { extends: "./base.json" },
        '{"extends":"./base.json"}'
      ]) {
        const inherited = await run([
          caller,
          {
            name: "inherit-inline-config",
            setup(b) {
              b.initialOptions.absWorkingDir = work;
              delete b.initialOptions.tsconfig;
              b.initialOptions.tsconfigRaw =
                raw as esbuild.BuildOptions["tsconfigRaw"];
            }
          }
        ]);
        expect(css(inherited.source)).toBe(".swatch{color:blue}");
        expect(inherited.watchFiles).toContain(join(work, "base.json"));
      }
    }
  }
);

it.each([
  "parent",
  "package-directory",
  "conditional-export",
  "wildcard-export",
  "implicit-symlink"
] as const)(
  "tracks the actual %s tsconfig selected by the child",
  async (layout) => {
    const load = createRequire(join(process.cwd(), "package.json"));
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "selected-config-"))
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    useCacheFixtureCwd(root);
    const app = join(root, "library", "app");
    const pkg = join(root, "node_modules", "settings");
    await mkdir(app, { recursive: true });
    await mkdir(join(pkg, "configs"), { recursive: true });
    await writeFile(join(root, "package.json"), '{"name":"project"}');
    await writeFile(join(root, "babel.config.json"), "{}");
    const config = (factory: string) =>
      JSON.stringify({ compilerOptions: { jsxFactory: factory } });
    const selected =
      layout === "implicit-symlink"
        ? join(root, "library", "base.json")
        : layout === "wildcard-export"
          ? join(pkg, "configs", "theme.json")
          : layout === "parent"
            ? join(dirname(app), "tsconfig.json")
            : layout === "package-directory"
              ? join(pkg, "configs", "tsconfig.json")
              : join(pkg, "preferred.json");
    if (layout === "implicit-symlink") {
      const target = join(root, "library", "project.json");
      await writeFile(target, '{"extends":"./base.json"}');
      await writeFile(join(app, "base.json"), config("blue"));
      await symlink(target, join(app, "tsconfig.json"));
    } else {
      await writeFile(
        join(app, "tsconfig.json"),
        JSON.stringify({
          extends:
            layout === "wildcard-export"
              ? "settings/theme"
              : layout === "parent"
                ? ".."
                : "settings"
        })
      );
    }
    await writeFile(
      join(pkg, "package.json"),
      JSON.stringify(
        layout === "wildcard-export"
          ? {
              name: "settings",
              exports: { "./*": "./configs/*.json" },
              tsconfig: "fallback.json"
            }
          : layout === "conditional-export"
            ? {
                name: "settings",
                exports: {
                  require: "./preferred.json",
                  default: "./other.json"
                },
                tsconfig: "fallback.json"
              }
            : { name: "settings", tsconfig: "configs" }
      )
    );
    await writeFile(
      layout === "conditional-export" || layout === "wildcard-export"
        ? join(pkg, "fallback.json")
        : selected,
      config("red")
    );
    await writeFile(
      join(app, "paint.tsx"),
      'function red(){return "red"} function blue(){return "blue"} export const color=<paint/>;'
    );
    const filePath = join(root, "entry.ts");
    const contents = 'export {color} from "./library/app/paint";';
    await writeFile(filePath, contents);
    const options = {
      cwd: root,
      filePath,
      originalPath: filePath,
      contents,
      resolverCache: new Map<string, string>()
    };
    const cache = new CompilationCache();
    cache.configure({ type: "memory" }, root, "selected-config");
    cache.begin();
    const before = await compile({ ...options, cache });
    const evaluate = (source: string) => {
      const module = { exports: {} as { color: string } };
      new Function("module", "exports", "require", source)(
        module,
        module.exports,
        load
      );
      return module.exports.color;
    };
    expect(evaluate(before.source)).toBe("red");
    await writeFile(selected, config("blue"));
    expect(evaluate((await compile(options)).source)).toBe("blue");
    expect.soft(before.watchFiles).toContain(selected);
    await expect(cache.end()).rejects.toThrow();
  }
);

it.each(["local", "package"] as const)(
  "publishes the selected dependency tsconfig and %s parent through an external Babel bypass",
  checkDependencyConfig
);

async function checkDependencyConfig(layout: "local" | "package") {
  const load = createRequire(join(process.cwd(), "package.json"));
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "dependency-tsconfig-"))
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  useCacheFixtureCwd(root);
  const app = join(root, "app"),
    shared = join(root, "shared"),
    shadow = join(root, "tsconfig.json");
  await Promise.all([mkdir(app), mkdir(shared)]);
  await writeFile(join(root, "package.json"), '{"name":"project"}');
  await writeFile(join(root, "babel.config.json"), "{}");
  await writeFile(shadow, "{}");
  await writeFile(join(app, "tsconfig.json"), "{}");
  const selected = join(shared, "tsconfig.json");
  const packageName = "@fixture/tsconfig";
  // Install into the declaring config's first ordinary package search location.
  const pkg = join(
    createRequire(selected).resolve.paths(packageName)![0],
    packageName
  );
  const configDir = layout === "package" ? pkg : shared;
  const base = join(configDir, "base.json");
  const manifest = join(pkg, "package.json");
  const factory = join(pkg, "factory.json");
  if (layout === "package") {
    await mkdir(pkg, { recursive: true });
    await writeFile(
      manifest,
      JSON.stringify({ name: packageName, tsconfig: "factory" })
    );
    await writeFile(factory, '{"extends":"./base.json"}');
  } else {
    await mkdir(join(shared, "base"));
  }
  const choose = (name: string) =>
    writeFile(base, JSON.stringify({ compilerOptions: { jsxFactory: name } }));
  const map = (color: string) =>
    writeFile(
      selected,
      JSON.stringify({
        extends: layout === "package" ? packageName : "./base",
        compilerOptions: {
          baseUrl: ".",
          paths: { "project-tone": ["./" + color] }
        }
      })
    );
  const filePath = join(app, "entry.tsx");
  const contents = 'export {color} from "../shared/view";';
  await writeFile(filePath, contents);
  await writeFile(
    join(shared, "view.tsx"),
    'import {tone} from "project-tone"; function h(){return tone} function paint(){return tone==="tomato"?"coral":"lightsteelblue"} export const color=<swatch/>;'
  );
  for (const tone of ["steelblue", "tomato"])
    await writeFile(
      join(shared, tone + ".ts"),
      "export const tone=" + JSON.stringify(tone)
    );
  const cache = new CompilationCache(),
    count = countNativeBuilds();
  function execute(source: string) {
    const m = { exports: {} as { color: string } };
    new Function("require", "module", "exports", source)(load, m, m.exports);
    return m.exports.color;
  }
  const options = {
    cwd: root,
    filePath,
    originalPath: filePath,
    contents,
    resolverCache: new Map<string, string>()
  };
  const run = (cache?: CompilationCache) => compile({ ...options, cache });
  const stock = async () =>
    execute(
      (
        await esbuild.build({
          entryPoints: [filePath],
          bundle: true,
          platform: "node",
          format: "cjs",
          write: false
        })
      ).outputFiles[0].text
    );
  await choose("h");
  await map("steelblue");
  expect(await stock()).toBe("steelblue");
  const standalone = await run();
  expect(execute(standalone.source)).toBe("steelblue");
  const configInputs =
    layout === "package"
      ? [selected, manifest, factory, base]
      : [selected, base];
  expect(standalone.watchFiles).toEqual(expect.arrayContaining(configInputs));
  if (layout === "package") {
    const previousManifest = await readFile(manifest);
    const plain = "./public.base.json";
    const encoded = "./public%20base.json";
    await mkdir(join(pkg, "dir"));
    for (const [target, filename, wins] of [
      [plain, "public.base.json", true],
      [[null, plain], "public.base.json", true],
      [["./absent.json", plain], "public.base.json", false],
      [encoded, "public base.json", true],
      ["./public%2520base.json", "public%20base.json", true],
      [encoded, "public%20base.json", false],
      [{ node: null, default: plain }, "public.base.json", false],
      [{ node: [null], default: plain }, "public.base.json", false],
      [{ node: [{ browser: null }], default: plain }, "public.base.json", true],
      [{ node: { require: null }, default: plain }, "public.base.json", false],
      ["./dir%2Fbase.json", join("dir", "base.json"), false],
      ["./bad%ZZ.json", "bad%ZZ.json", false]
    ] as const) {
      const appeared = join(pkg, filename);
      await writeFile(
        manifest,
        JSON.stringify({
          name: packageName,
          exports: target,
          tsconfig: "factory"
        })
      );
      cache.begin();
      const fallback = await run(cache);
      expect(execute(fallback.source)).toBe("steelblue");
      expect(fallback.watchFiles).toEqual(expect.arrayContaining(configInputs));
      expect(
        fallback.watchFiles.includes(appeared),
        JSON.stringify(target)
      ).toBe(wins);
      // Even an unreadable file at an unselected spelling must not abort
      // publication. Create it with its final permissions in one operation.
      await writeFile(appeared, '{"compilerOptions":{"jsxFactory":"paint"}}', {
        mode: wins ? 0o600 : 0
      });
      if (wins) await expect(cache.end()).rejects.toThrow(appeared);
      else await cache.end();
      const next = await run(cache);
      const expected = await stock();
      expect(expected).toBe(wins ? "lightsteelblue" : "steelblue");
      expect(execute(next.source)).toBe(expected);
      expect(next.watchFiles).toContain(wins ? appeared : base);
      if (wins) expect(next.watchFiles).not.toContain(base);
      await unlink(appeared);
    }
    // A selected export must still surface the native read diagnostic.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const blocked = join(pkg, "blocked.json");
      await writeFile(blocked, "{}", { mode: 0 });
      await writeFile(
        manifest,
        JSON.stringify({
          name: packageName,
          exports: "./blocked.json",
          tsconfig: "factory"
        })
      );
      await expect(stock()).rejects.toThrow("blocked.json");
      await expect(run()).rejects.toThrow("blocked.json");
    }
    await writeFile(manifest, previousManifest);
  }
  cache.begin();
  const first = await run(cache);
  expect(execute(first.source)).toBe("steelblue");
  await choose("paint");
  await expect(cache.end()).rejects.toThrow(base);
  expect(first.watchFiles).toEqual(expect.arrayContaining(configInputs));
  expect(first.watchFiles).not.toContain(shadow);
  cache.begin();
  expect(execute((await run(cache)).source)).toBe("lightsteelblue");
  await cache.withInputs(async (inputs) => {
    inputs.observeResolutions(async () => {
      await map("tomato");
      return [];
    });
  });
  await expect(cache.end()).rejects.toThrow(selected);
  expect(await stock()).toBe("coral");
  const before = count.mock.calls.length;
  for (let i = 0; i < 2; i++) {
    cache.begin();
    expect(execute((await run(cache)).source)).toBe("coral");
    await writeFile(
      shadow,
      JSON.stringify({ compilerOptions: { jsxFactory: "unused" + i } })
    );
    await cache.end();
  }
  expect(count.mock.calls.length - before).toBe(2);

  const unused = join(root, "unselected"),
    unusedFile = join(unused, "only.tsx"),
    unusedConfig = join(unused, "tsconfig.json");
  await mkdir(unused);
  await writeFile(unusedFile, "export const nope=1;");
  await writeFile(unusedConfig, "{}");
  const query: esbuild.Plugin = {
    name: "query-only",
    setup(b) {
      b.onStart(async () => {
        const found = await b.resolve("../unselected/only.tsx", {
          importer: filePath,
          resolveDir: app,
          kind: "import-statement",
          namespace: "file"
        });
        expect(found.path).toBe(unusedFile);
      });
    }
  };
  cache.begin();
  const queried = await compile({ ...options, cache, plugins: [query] });
  expect(execute(queried.source)).toBe("coral");
  expect(queried.watchFiles).not.toContain(unusedConfig);
  await writeFile(unusedConfig, '{"compilerOptions":{"jsxFactory":"unused"}}');
  await cache.end();

  // Modify the config inside a winning file load, before the metafile exists.
  // A post-build sample would certify the new config against earlier output.
  cache.begin();
  let edits = 0;
  await compile({
    ...options,
    cache,
    readFile: async (file) => {
      if (file === join(shared, "view.tsx")) {
        edits++;
        await choose("h");
      }
      return readFile(file, "utf8");
    }
  });
  expect(edits).toBe(1);
  await expect(cache.end()).rejects.toThrow(base);
  await choose("paint");
  const alternate = "alternate.json";
  if (layout === "package")
    await writeFile(
      join(pkg, alternate),
      '{"compilerOptions":{"jsxFactory":"paint"}}'
    );
  const styleWatch = (
    styles: string[],
    compileStyle: () => ReturnType<typeof run>
  ) =>
    esbuild.context({
      bundle: true,
      write: false,
      stdin: { contents: 'import "fixture:style"', resolveDir: app },
      plugins: [
        {
          name: "render-style",
          setup(b) {
            b.onResolve({ filter: /^fixture:style$/ }, () => ({
              path: "theme",
              namespace: "render"
            }));
            b.onLoad({ filter: /.*/, namespace: "render" }, async () => {
              const out = await compileStyle();
              return cssOnLoadResult(
                `.swatch{color:${execute(out.source)}}`,
                out
              );
            });
            b.onEnd((r) => {
              if (!r.errors.length)
                styles.push(
                  r.outputFiles!.find((f) => f.path.endsWith(".css"))!.text
                );
            });
          }
        }
      ],
      outdir: join(root, "out")
    });
  const loader = layout === "package" ? "tsx" : "jsx";
  const supply = vi.fn((): esbuild.OnLoadResult => ({
    loader,
    contents:
      'function h(){return "blue"} function paint(){return "red"} export const color=<swatch/>;'
  }));
  const caller: esbuild.Plugin = {
    name: "caller-view",
    setup(b) {
      b.onLoad({ filter: /[/\\]view\.tsx$/, namespace: "file" }, supply);
    }
  };
  const runCaller = (cache?: CompilationCache) =>
    compile({ ...options, cache, plugins: [caller] });
  await choose("h");
  const callerStyles: string[] = [];
  const callerWatch = await styleWatch(callerStyles, runCaller);
  try {
    await callerWatch.watch();
    await vi.waitFor(
      () => expect(callerStyles.at(-1)).toContain("color: blue"),
      {
        timeout: 5000
      }
    );
    await choose("paint");
    await vi.waitFor(
      () => expect(callerStyles.at(-1)).toContain("color: red"),
      {
        timeout: 5000
      }
    );
    expect(supply).toHaveBeenCalledTimes(2);
  } finally {
    await callerWatch.dispose();
  }
  cache.begin();
  const supplied = await runCaller(cache);
  expect(execute(supplied.source)).toBe("red");
  expect(supplied.watchFiles).toEqual(expect.arrayContaining(configInputs));
  await choose("h");
  await expect(cache.end()).rejects.toThrow(base);
  await choose("paint");

  const styles: string[] = [];
  const ctx = await styleWatch(styles, run);
  try {
    await ctx.watch();
    await vi.waitFor(() => expect(styles.at(-1)).toContain("color: coral"), {
      timeout: 5000
    });
    await writeFile(unusedConfig, "{}");
    await new Promise((done) => setTimeout(done, 450));
    expect(styles).toHaveLength(1);
    await choose("h");
    await vi.waitFor(() => expect(styles.at(-1)).toContain("color: tomato"), {
      timeout: 5000
    });
    await map("steelblue");
    await vi.waitFor(
      () => expect(styles.at(-1)).toContain("color: steelblue"),
      { timeout: 5000 }
    );
    if (layout === "package") {
      cache.begin();
      expect(execute((await run(cache)).source)).toBe("steelblue");
      await writeFile(
        manifest,
        JSON.stringify({
          name: packageName,
          tsconfig: "factory",
          exports: { require: "./" + alternate, default: "./factory.json" }
        })
      );
      await expect(cache.end()).rejects.toThrow(manifest);
      await vi.waitFor(
        () => expect(styles.at(-1)).toContain("color: lightsteelblue"),
        { timeout: 5000 }
      );
      const fresh = await run();
      expect(execute(fresh.source)).toBe(await stock());
      expect(fresh.watchFiles).toContain(join(pkg, alternate));
      expect(fresh.watchFiles).not.toContain(base);
    }
  } finally {
    await ctx.dispose();
  }
  const jsconfig = join(shared, "jsconfig.json");
  await disk.rename(selected, jsconfig);
  cache.begin();
  const nearest = await run(cache);
  expect(execute(nearest.source)).toBe(await stock());
  expect(nearest.watchFiles).toEqual(
    expect.arrayContaining([jsconfig, selected])
  );
  expect(nearest.watchFiles).not.toContain(shadow);
  await map("tomato");
  await expect(cache.end()).rejects.toThrow(selected);
}

it.each([false, true])(
  "keeps the native owner's JSX config through an external Babel bypass (extends %s)",
  async (inherited) => {
    const load = createRequire(join(process.cwd(), "package.json"));
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "native-babel-bypass-"))
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "package.json"), '{"name":"jsx-owner"}');
    await writeFile(join(root, "babel.config.json"), "{}");
    const owner = inherited ? join(root, "project") : root;
    if (inherited) await mkdir(owner);
    const selected = join(owner, "tsconfig.json"),
      config = inherited ? join(root, "base.json") : selected,
      filePath = join(owner, "entry.tsx");
    if (inherited)
      await writeFile(
        selected,
        '{ // relative parent\n"extends":"../base.json", }'
      );
    const choose = (name: string) =>
      writeFile(
        config,
        JSON.stringify({ compilerOptions: { jsxFactory: name } })
      );
    await writeFile(
      join(owner, "view.tsx"),
      'function h(tag){return "jsx:"+tag} function paint(tag){return "paint:"+tag} export const color=<tomato/>;'
    );
    const cache = new CompilationCache();
    const build = countNativeBuilds();
    const read = async () => {
      const out = await compile({
        cache,
        cwd: owner,
        filePath,
        originalPath: filePath,
        contents: 'export {color} from "./view";',
        resolverCache: new Map()
      });
      const m = { exports: {} as { color: string } };
      new Function("require", "module", "exports", out.source)(
        load,
        m,
        m.exports
      );
      return { color: m.exports.color, watches: out.watchFiles };
    };
    await choose("h");
    cache.begin();
    const first = await read();
    expect(first.color).toBe("jsx:tomato");
    await choose("paint");
    await expect(cache.end()).rejects.toThrow(config);
    expect(first.watches).toEqual(expect.arrayContaining([selected, config]));
    for (let i = 0; i < 2; i++) {
      cache.begin();
      expect((await read()).color).toBe("paint:tomato");
      await cache.end();
    }
    expect(build).toHaveBeenCalledTimes(3);
    if (inherited) {
      const rendered: string[] = [];
      const context = await esbuild.context({
        stdin: {
          contents: 'export {color} from "watch-child";',
          resolveDir: owner
        },
        bundle: true,
        format: "cjs",
        write: false,
        plugins: [
          {
            name: "child-watch",
            setup(b) {
              b.onResolve({ filter: /^watch-child$/ }, () => ({
                path: "child",
                namespace: "compiled"
              }));
              b.onLoad({ filter: /.*/, namespace: "compiled" }, async () => {
                const { color, watches } = await read();
                return {
                  contents: "export const color=" + JSON.stringify(color),
                  watchFiles: watches
                };
              });
              b.onEnd((built) => {
                if (built.errors.length) return;
                const m = { exports: {} as { color: string } };
                new Function("module", built.outputFiles![0].text)(m);
                rendered.push(m.exports.color);
              });
            }
          }
        ]
      });
      try {
        await context.watch();
        await vi.waitFor(() => expect(rendered).toEqual(["paint:tomato"]), {
          timeout: 4000
        });
        await choose("h");
        await vi.waitFor(
          () => expect(rendered).toEqual(["paint:tomato", "jsx:tomato"]),
          { timeout: 4000 }
        );
      } finally {
        await context.dispose();
      }
    }
  }
);
it.each(["before", "after", "shared"] as const)(
  "keeps the completed package selection through a declared lookup (%s)",
  async (timing) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "selected-package-"))
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const a = join(root, "a"),
      b = join(root, "b"),
      filePath = join(a, "entry.js");
    const manifest = (dir: string) =>
      join(dir, "node_modules/tokens/package.json");
    const choose = (dir: string, color: string) =>
      writeFile(
        manifest(dir),
        JSON.stringify({ name: "tokens", exports: "./" + color + ".txt" })
      );
    for (const dir of [a, b]) {
      await mkdir(dirname(manifest(dir)), { recursive: true });
      await writeFile(join(dir, "package.json"), '{"name":"app"}');
      for (const color of ["blue", "green"])
        await writeFile(join(dirname(manifest(dir)), color + ".txt"), color);
      await choose(dir, "green");
    }
    if (timing === "shared") {
      await unlink(join(dirname(manifest(b)), "green.txt"));
      await symlink(
        join(dirname(manifest(a)), "green.txt"),
        join(dirname(manifest(b)), "green.txt")
      );
    }
    const cache = new CompilationCache();
    const queries = vi.fn();
    const plugin: esbuild.Plugin = {
      name: "other-package-lookup",
      setup(build) {
        const lookup = async () => {
          const selected = await build.resolve("tokens", {
            resolveDir: b,
            namespace: "file",
            importer: filePath,
            kind: "import-statement"
          });
          expect(selected.errors).toEqual([]);
          queries();
        };
        if (timing === "before") build.onStart(lookup);
        else
          build.onLoad({ filter: /[.]txt$/ }, async () => {
            await lookup();
            return undefined;
          });
      }
    };
    const request = () =>
      compile({
        filePath,
        originalPath: filePath,
        cwd: a,
        contents: 'export {default as color} from "tokens";',
        plugins: [plugin],
        resolverCache: new Map(),
        cache
      });
    const value = (code: string) => {
      const m = { exports: { color: "" } };
      new Function("module", "exports", "require", code)(
        m,
        m.exports,
        createRequire(join(process.cwd(), "package.json"))
      );
      return m.exports.color;
    };
    cache.begin();
    expect(value((await request()).source)).toBe("green");
    await choose(b, "blue");
    await cache.end();
    await choose(b, "green");
    cache.begin();
    expect(value((await request()).source)).toBe("green");
    await choose(a, "blue");
    await expect(cache.end()).rejects.toThrow(manifest(a));
    cache.begin();
    expect(value((await request()).source)).toBe("blue");
    await cache.end();
    expect(queries).toHaveBeenCalledTimes(3);
  }
);

it("rejects an uncached directory JSX config changed during source read", async () => {
  const { inner, view, choose, run } = await nativeJsxFixture();
  const index = join(inner, "index.tsx"),
    project = join(inner, "tsconfig.json");
  await disk.rename(view, index);
  await choose(project, "h");
  const contents = 'export {color} from "./dependency/inner";';
  expect((await run(undefined, { contents })).color).toBe("red");
  const read = vi.fn(async (file: string) => {
    if (file === index) await choose(project, "paint");
    return readFile(file, "utf8");
  });
  await expect(run(undefined, { contents, readFile: read })).rejects.toThrow(
    project
  );
  expect(read.mock.calls.some(([file]) => file === index)).toBe(true);
  expect((await run(undefined, { contents })).color).toBe("blue");
});
it.each([false, true])(
  "validates a higher priority native winner before publication (cache %s)",
  async (supplied) => {
    const { root, run } = await nativeJsxFixture();
    await writeFile(join(root, "tsconfig.json"), "{}");
    const contents = 'export {color} from "./palette";';
    await writeFile(join(root, "palette.js"), 'export const color="red"');
    const winner = join(root, "palette.ts");
    const change = vi.fn(async () => {
      await writeFile(winner, 'export const color="blue"');
    });
    const cache = new CompilationCache();
    const builds = countNativeBuilds();
    expect((await run(cache, { contents })).color).toBe("red");
    const before = builds.mock.calls.length;
    expect(before).toBeGreaterThan(0);
    expect((await run(cache, { contents })).color).toBe("red");
    expect(builds).toHaveBeenCalledTimes(before);
    await expect
      .soft(
        run(supplied ? cache : undefined, {
          contents,
          plugins: [
            {
              name: "new-winner",
              setup(b) {
                b.onEnd(change);
              }
            }
          ]
        })
      )
      .rejects.toThrow(/palette/);
    expect(change).toHaveBeenCalledOnce();
    expect((await run(undefined, { contents })).color).toBe("blue");
    expect((await run(cache, { contents })).color).toBe("blue");
  }
);
it.each([
  "./palette",
  "./palette?palette",
  "absolute",
  "./palette.js",
  "./palette.mjs"
])("validates an uncached extension-resolved link (%s)", async (request) => {
  const { root, run } = await nativeJsxFixture();
  const link = join(
    root,
    request === "./palette.mjs" ? "palette.mts" : "palette.ts"
  );
  for (const color of ["red", "blue"]) {
    await mkdir(join(root, color));
    await writeFile(
      join(root, color, "same.ts"),
      'export {color} from "./leaf";'
    );
    await writeFile(
      join(root, color, "leaf.ts"),
      'export const color="' + color + '";'
    );
  }
  const point = (color: string) => symlink(join(root, color, "same.ts"), link);
  await point("red");
  const contents = `export {color} from ${JSON.stringify(request === "absolute" ? link : request)};`;
  const initial = await run(undefined, { contents });
  expect(initial.color).toBe("red");
  expect.soft(initial.watchFiles).toContain(link);
  const move = vi.fn(async () => {
    await unlink(link);
    await point("blue");
  });
  await expect(
    run(undefined, {
      contents,
      plugins: [
        {
          name: "retarget",
          setup(b) {
            b.onEnd(move);
          }
        }
      ]
    })
  ).rejects.toThrow(link);
  expect(move).toHaveBeenCalledOnce();
  expect((await run(undefined, { contents })).color).toBe("blue");
});
