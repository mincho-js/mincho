import { useCacheFixtureCwd } from "./test/cacheFixtureCwd.js";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import esbuild, { type Plugin } from "esbuild";
import { expect, it, onTestFinished, vi } from "vitest";
import { processDefineRulesPresetRegistryFile } from "./defineRulesPreset.js";
import { CompilationDiagnostics } from "./diagnostics.js";
import { compile, type CompileOptions } from "./compile.js";
import { CompilationCache } from "./compilationCache.js";

const sdk = createRequire(join(process.cwd(), "package.json"));
const api = "@vanilla-extract/css/fileScope";
const roleName = "#mincho-variant-role";

async function put(path: string, contents: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
}

async function installedCss(sharedConstructor?: string) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "mincho-installed-role-"))
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const installed = dirname(dirname(dirname(sdk.resolve("@mincho-js/css"))));
  await cp(join(installed, "dist"), join(root, "dist"), {
    recursive: true,
    // These tests load the package at runtime and never type-check the fixture.
    filter: (src) => !/\.d\.[cm]?ts(?:\.map)?$/.test(src)
  });
  await cp(join(installed, "package.json"), join(root, "package.json"));
  const cssRequire = createRequire(sdk.resolve("@mincho-js/css"));
  // An ordinary Node installation with the same peers as the built release.
  for (const [name, entries] of [
    [
      "@vanilla-extract/css",
      [".", "./adapter", "./fileScope", "./functionSerializer"]
    ],
    ...[
      "@mincho-js/transform-to-vanilla",
      "@fastify/deepmerge",
      "clsx",
      "@emotion/hash",
      "postcss-selector-parser"
    ].map((name) => [name, ["."]] as const)
  ] as const) {
    const directory = join(root, "node_modules", name);
    const targets: Record<string, string> = {};
    for (const entry of entries) {
      const file = (entry === "." ? "index" : entry.slice(2)) + ".cjs";
      const relative = entry === "." ? name : name + "/" + entry.slice(2);
      await put(
        join(directory, file),
        `module.exports=require(${JSON.stringify(cssRequire.resolve(relative))});`
      );
      targets[entry] = "./" + file;
    }
    await put(
      join(directory, "package.json"),
      JSON.stringify({ name, exports: targets })
    );
  }
  const filePath = join(root, "entry.ts");
  const issuer = createRequire(filePath);
  const cssEntry = issuer.resolve("@mincho-js/css");
  const role = createRequire(cssEntry).resolve(roleName);
  const lexicalConstructor = join(dirname(role), "createRuntimeFn.cjs");
  if (sharedConstructor) {
    await rm(lexicalConstructor);
    await symlink(sharedConstructor, lexicalConstructor);
  }
  const constructor = createRequire(role).resolve("./createRuntimeFn.cjs");
  const consumer = join(dirname(cssEntry), "role-consumer.cjs");
  const esmConsumer = join(root, "dist/esm/role-consumer.mjs");
  await put(consumer, `module.exports=require("${roleName}")`);
  await put(esmConsumer, `export * from "${roleName}"`);
  const options: CompileOptions = {
    cwd: root,
    filePath,
    originalPath: filePath,
    resolverCache: new Map(),
    contents: `module.exports = require(${JSON.stringify(consumer)});`
  };
  function evaluate<T>(source: string): T {
    const module = { exports: {} };
    runInNewContext(source, {
      require: issuer,
      structuredClone,
      module,
      exports: module.exports
    });
    return module.exports as T;
  }
  return {
    root,
    role,
    constructor,
    cssEntry,
    esmConsumer,
    issuer,
    options,
    evaluate
  };
}

it("retains an issued callable when the host serializer installs only preferred own data", async () => {
  const { issuer, role } = await installedCss();
  await put(
    issuer.resolve("@vanilla-extract/css/functionSerializer"),
    'exports.addFunctionSerializer = (fn, recipe) => Object.defineProperty(fn, "__function_serializer__", {value: recipe});'
  );
  const { prepareImplicitCxRole } = issuer(role) as Role;
  const { recipe } = issuer("@mincho-js/css/compat") as {
    recipe(options: object): () => string;
  };
  const scope = issuer(api);
  scope.setFileScope("preferred.css.ts", "test");
  try {
    const issued = recipe({ base: "manual" });
    expect(issued().split(" ")).toContain("manual");
    expect(Object.hasOwn(issued, "__recipe__")).toBe(false);
    expect(Object.hasOwn(issued, "__function_serializer__")).toBe(true);
    expect(prepareImplicitCxRole(issued).value).toBe(issued);
  } finally {
    scope.endFileScope();
  }
});

it("loads the selected ESM role once and runs the caller's serializer alias", async () => {
  const { root, esmConsumer, options, evaluate } = await installedCss();
  const role = join(dirname(esmConsumer), "runtime/variantRole.mjs");
  const serializer = join(root, "caller-serializer.mjs");
  await put(
    serializer,
    'export const addFunctionSerializer = () => () => "alias-blue";'
  );
  const contents = `export { className } from ${JSON.stringify(esmConsumer)};`;
  const load = vi.fn(() => ({
    contents: `import {addFunctionSerializer} from "@vanilla-extract/css/functionSerializer";
      export const className = addFunctionSerializer()();`,
    loader: "js" as const,
    resolveDir: dirname(role)
  }));
  const host: Plugin = {
    name: "native-role-color",
    setup(build) {
      build.onLoad(
        { filter: /variantRole[.]mjs$/, namespace: "file" },
        (args) => {
          expect(args.path).toBe(role);
          return load();
        }
      );
    }
  };
  const alias = { "@vanilla-extract/css/functionSerializer": serializer };
  const native = await esbuild.build({
    absWorkingDir: root,
    stdin: { contents, resolveDir: root },
    alias,
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    plugins: [host]
  });
  expect(evaluate(native.outputFiles[0]!.text)).toHaveProperty(
    "className",
    "alias-blue"
  );
  expect(load).toHaveBeenCalledTimes(1);
  load.mockClear();
  const result = await compile({
    ...options,
    contents,
    esbuild: {
      ...esbuild,
      build: (options) =>
        esbuild.build({
          ...options,
          alias,
          plugins: [...(options.plugins ?? []), host]
        })
    }
  });
  expect(load).toHaveBeenCalledTimes(1);
  expect(evaluate(result.source)).toHaveProperty("className", "alias-blue");
});

it.each(["append", "prepend"] as const)(
  "preserves the actual host role load (%s)",
  async (order) => {
    const { root, role, esmConsumer, options } = await installedCss();
    const token = { color: "blue" };
    const load = vi.fn();
    const resolve = vi.fn();
    const host: Plugin = {
      name: "selected-implementation",
      setup(build) {
        if (order === "append")
          build.onResolve({ filter: /^#mincho-variant-role$/ }, () => {
            resolve();
            return {
              path: role,
              pluginData: token,
              warnings: [{ text: "selected local role" }]
            };
          });
        build.onLoad({ filter: /variantRole\.(?:cjs|mjs)$/ }, (args) => {
          load(args.path, args.pluginData);
          return {
            contents: 'export const token={};export const color=()=>"blue";',
            loader: "js"
          };
        });
      }
    };
    const contents = `import {color,token} from ${JSON.stringify(esmConsumer)};
      import * as role from ${JSON.stringify(esmConsumer)};
      import {globalStyle} from "@vanilla-extract/css";
      import {setFileScope,endFileScope} from "@vanilla-extract/css/fileScope";
      setFileScope("theme.css.ts","theme");
      globalStyle(".host-selected",{color:color()});
      endFileScope();
      export const shared = token === role.token;`;
    const checkCss = async (source: string) => {
      const emitted: string[] = [];
      const evaluated = await processDefineRulesPresetRegistryFile({
        filePath: options.filePath,
        source,
        serializeVirtualCssPath: ({ source: css }) => {
          emitted.push(css);
          return "";
        }
      });
      expect(emitted.join("")).toMatch(/\.host-selected\s*\{\s*color:\s*blue/);
      expect(evaluated.source).toContain("export var shared = true");
    };
    const native = await esbuild.build({
      absWorkingDir: root,
      stdin: { contents, resolveDir: root },
      bundle: true,
      platform: "node",
      external: ["@vanilla-extract/*"],
      format: "cjs",
      write: false,
      logLevel: "silent",
      plugins: [host]
    });
    const expectedLoad = load.mock.calls.slice();
    const expectedResolves = resolve.mock.calls.length;
    await checkCss(native.outputFiles[0]!.text);
    expect(expectedLoad).toEqual([
      [
        order === "append"
          ? role
          : join(dirname(esmConsumer), "runtime/variantRole.mjs"),
        order === "append" ? token : undefined
      ]
    ]);
    load.mockClear();
    resolve.mockClear();
    let warnings: string[] = [];
    const result = await compile({
      ...options,
      contents,
      esbuild: {
        ...esbuild,
        async build(base) {
          const supplied = base.plugins ?? [];
          if (order === "prepend") supplied.unshift(host);
          const result = await esbuild.build({
            ...base,
            logLevel: "silent",
            plugins: order === "append" ? [...supplied, host] : supplied
          });
          warnings = result.warnings.map((w) => w.text);
          return result;
        }
      }
    });
    await checkCss(result.source);
    expect(load.mock.calls).toEqual(expectedLoad);
    expect(resolve).toHaveBeenCalledTimes(expectedResolves);
    expect(warnings).toEqual(native.warnings.map((w) => w.text));
  }
);

it.each([false, true])(
  "preserves the reader and selected Babel pass for an opaque SDK tail (wrapped %s)",
  async (wrapped) => {
    const { root, options, evaluate, esmConsumer } = await installedCss();
    const role = join(dirname(esmConsumer), "runtime/variantRole.mjs");
    await put(role, 'export const color = "pink";');
    const contents = `export {color} from ${JSON.stringify(esmConsumer)};`;
    const load = vi.fn(() => ({
      contents: 'export const color = "blue";',
      loader: "js" as const
    }));
    const reader = vi.fn(() => 'export const color = "red";');
    const end = vi.fn(() => undefined);
    const build = async (
      withReader: boolean | "session",
      supplies: boolean
    ) => {
      const host: Plugin = {
        name: "role-sdk",
        setup(build) {
          if (supplies) build.onLoad({ filter: /variantRole[.]mjs$/ }, load);
          build.onEnd(end);
        }
      };
      const cache =
        withReader === "session" ? new CompilationCache() : undefined;
      cache?.begin(async (file) =>
        file === role ? Buffer.from(reader()) : readFile(file)
      );
      const compiled = await compile({
        cache,
        ...options,
        contents,
        readFile:
          withReader === true
            ? (file) =>
                file === role
                  ? Promise.resolve(reader())
                  : readFile(file, "utf8")
            : undefined,
        esbuild: {
          ...esbuild,
          build: (child) =>
            esbuild.build({
              ...child,
              plugins: [
                ...(child.plugins ?? []).map((plugin) =>
                  wrapped
                    ? {
                        name: plugin.name,
                        setup: (b: esbuild.PluginBuild) => plugin.setup(b)
                      }
                    : plugin
                ),
                host
              ]
            })
        }
      });
      const value = evaluate<{ color: string }>(compiled.source).color;
      if (cache) await expect(cache.end()).rejects.toThrow(role);
      return value;
    };

    expect(await build(false, true)).toBe("blue");
    expect(load).toHaveBeenCalledTimes(1);
    expect(await build(true, false)).toBe("red");
    expect(await build(true, true)).toBe("red");
    expect(reader).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(1);

    expect(await build("session", false)).toBe("red");
    expect(reader).toHaveBeenCalledTimes(3);
    expect(end).toHaveBeenCalledTimes(4);

    await put(join(root, ".browserslistrc"), "chrome 101");
    const log = join(root, "role-pass.txt");
    await put(log, "");
    await put(
      join(root, "role-paint.cjs"),
      `const { appendFileSync } = require("node:fs");
       const { join } = require("node:path");
       module.exports = () => ({
         pre() { appendFileSync(join(__dirname, "role-pass.txt"), "visit;"); },
         visitor: {
           StringLiteral(p) { if (p.node.value === "pink") p.node.value = "purple"; }
         }
       });`
    );
    const enabled = join(root, "selected-role");
    await put(
      join(root, "babel.config.cjs"),
      `const { appendFileSync, existsSync } = require("node:fs");
       const { join } = require("node:path");
       module.exports = { overrides: [{
         test(file) {
           if (!existsSync(join(__dirname, "selected-role"))) return false;
           if (file !== join(__dirname, "dist/esm/runtime/variantRole.mjs")) return false;
           appendFileSync(join(__dirname, "role-pass.txt"), "select;");
           return true;
         },
         plugins: [join(__dirname, "role-paint.cjs")]
       }] };`
    );
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    onTestFinished(() => cwd.mockRestore());

    expect(await build(false, true)).toBe("blue");
    expect(await readFile(log, "utf8")).toBe("");
    expect(load).toHaveBeenCalledTimes(2);
    await put(enabled, "");
    expect(await build(false, true)).toBe("purple");
    expect(await readFile(log, "utf8")).toBe("select;visit;");
    expect(load).toHaveBeenCalledTimes(2);
    expect(end).toHaveBeenCalledTimes(6);
  }
);

it("loads the released recipe's generated or shared role through declared hooks", async () => {
  const { root, options, evaluate } = await installedCss();
  const target = join(root, "palette.cjs");
  const manifest: { exports: { "./compat": { import: { default: string } } } } =
    JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const compat = join(root, manifest.exports["./compat"].import.default);
  const transform = join(root, "paint.cjs");
  await put(
    transform,
    'module.exports=()=>({visitor:{StringLiteral(p){if(p.node.value==="pink")p.node.value="red"}}});'
  );
  await put(
    join(root, "babel.config.json"),
    JSON.stringify({ plugins: [transform] })
  );
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  onTestFinished(() => cwd.mockRestore());

  const external = [
    "@vanilla-extract/css",
    "@fastify/deepmerge",
    "@mincho-js/transform-to-vanilla"
  ];
  const recipe = `import {recipe} from ${JSON.stringify(compat)};
    import {setFileScope,endFileScope} from "@vanilla-extract/css/fileScope";
    setFileScope("palette.css.ts","palette");
    const selected=recipe({base:"manual"});
    endFileScope();
    export const color=selected();`;
  const native = async (contents: string, plugins: Plugin[]) => {
    const result = await esbuild.build({
      absWorkingDir: root,
      stdin: { contents, resolveDir: root },
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
      external,
      define: { PALETTE: "true" },
      plugins
    });
    return result.outputFiles[0]!.text;
  };
  const input = { ...options, externals: external, format: "cjs" as const };
  for (const source of [
    await native(recipe, []),
    (await compile({ ...input, contents: recipe })).source
  ]) {
    expect(evaluate<{ color: string }>(source).color.split(" ")).toContain(
      "manual"
    );
  }

  const blueSource = `const palette = () => "blue";
            exports.createSerializedVariant = () => palette;
            exports.prepareImplicitCxRole = () => ({ value: null });`;
  let supplies = true;
  const choose = vi.fn(() => ({ path: target }));
  const load = vi.fn(() => {
    return supplies
      ? { contents: blueSource, loader: "js" as const }
      : undefined;
  });
  const host: Plugin = {
    name: "palette-provider",
    setup(build) {
      if (build.initialOptions.define?.PALETTE !== "true") return;
      build.onResolve({ filter: /^#mincho-variant-role$/ }, choose);
      build.onLoad({ filter: /palette[.]cjs$/ }, load);
    }
  };
  for (const disk of [false, true]) {
    if (disk)
      await put(
        target,
        `const palette = () => "pink";
         exports.createSerializedVariant = () => palette;
         exports.prepareImplicitCxRole = () => ({ value: null });`
      );
    const contents = disk
      ? recipe +
        `import {createSerializedVariant} from "./palette.cjs";
        export const shared=selected===createSerializedVariant();`
      : recipe;
    for (const supply of disk ? [true, false] : [true]) {
      supplies = supply;
      for (const kind of ["native", "declared"] as const) {
        choose.mockClear();
        load.mockClear();
        const source =
          kind === "native"
            ? await native(contents, [host])
            : (
                await compile({
                  ...input,
                  contents,
                  plugins: [host],
                  esbuild: {
                    ...esbuild,
                    build: (child) =>
                      esbuild.build({
                        ...child,
                        define: { ...child.define, PALETTE: "true" }
                      })
                  }
                })
              ).source;
        const result = evaluate<{ color: string; shared?: boolean }>(source);
        expect(result.color).toBe(
          supply ? "blue" : kind === "native" ? "pink" : "red"
        );
        if (disk) expect(result.shared).toBe(true);
        expect(choose).toHaveBeenCalledWith(
          expect.objectContaining({ importer: compat })
        );
        expect(load).toHaveBeenCalledTimes(1);
      }
    }
  }
});

it("preserves each released issuer's native constructor request and selected module identity", async () => {
  const { root, options, evaluate } = await installedCss();
  const esm = join(root, "dist/esm"),
    compat = join(esm, "compat.mjs");
  const chunks = (await readdir(join(root, "dist"))).filter((file) =>
    /^rules-.+[.]js$/.test(file)
  );
  expect(chunks).toHaveLength(1);
  const rulesChunk = join(root, "dist", chunks[0]!);
  const contents = `import {recipe} from ${JSON.stringify(compat)};
    import {rules} from ${JSON.stringify(join(esm, "index.mjs"))};
    import {setFileScope,endFileScope} from "@vanilla-extract/css/fileScope";
    setFileScope("host.css.ts","test");
    export const colors=[recipe({base:"manual"})(),rules({color:"red"})()];
    endFileScope();`;
  const external = [
    "@vanilla-extract",
    "@mincho-js/transform-to-vanilla",
    "@fastify/deepmerge",
    "clsx",
    "@emotion/hash",
    "postcss-selector-parser"
  ];
  const constructorSources = new Map([
    ["same", 'export const createRuntimeFn = () => () => "same";'],
    ["compat", 'export const createRuntimeFn = () => () => "compat";'],
    ["rules", 'export const createRuntimeFn = () => () => "rules";']
  ]);
  for (const shared of [false, true]) {
    for (const backend of ["native", "declared", "sdk"] as const) {
      const resolved: [string, string][] = [],
        loads: string[] = [];
      const ended = vi.fn();
      const host: Plugin = {
        name: "host-issued-constructor",
        setup(build) {
          build.onResolve({ filter: /createRuntimeFn[.]mjs$/ }, (args) => {
            const label = args.importer === compat ? "compat" : "rules";
            resolved.push([args.importer, args.path]);
            return { path: shared ? "same" : label, namespace: "palette" };
          });
          build.onLoad({ filter: /.*/, namespace: "palette" }, ({ path }) => {
            loads.push(path);
            const contents = constructorSources.get(path);
            if (contents === undefined)
              throw new Error(`Unexpected virtual constructor: ${path}`);
            return { contents };
          });
          build.onEnd(ended);
        }
      };
      const source =
        backend === "native"
          ? (
              await esbuild.build({
                stdin: { contents, resolveDir: root },
                platform: "node",
                format: "cjs",
                external,
                bundle: true,
                write: false,
                plugins: [host]
              })
            ).outputFiles[0]!.text
          : (
              await compile({
                ...options,
                contents,
                externals: external,
                ...(backend === "declared"
                  ? { plugins: [host] }
                  : {
                      esbuild: {
                        ...esbuild,
                        build: (child) =>
                          esbuild.build({
                            ...child,
                            plugins: [...(child.plugins ?? []), host]
                          })
                      }
                    })
              })
            ).source;
      expect(evaluate<{ colors: string[] }>(source).colors).toEqual(
        shared ? ["same", "same"] : ["compat", "rules"]
      );
      expect(resolved).toHaveLength(2);
      expect(resolved).toEqual(
        expect.arrayContaining([
          [compat, "./runtime/createRuntimeFn.mjs"],
          [rulesChunk, "./esm/runtime/createRuntimeFn.mjs"]
        ])
      );
      expect(loads.sort()).toEqual(shared ? ["same"] : ["compat", "rules"]);
      expect(ended).toHaveBeenCalledTimes(1);
    }
  }
});

it("evaluates each host-selected constructor once per graph and preserves linked inherited recipes", async () => {
  const { root, role, issuer, constructor, options, evaluate } =
    await installedCss();
  useCacheFixtureCwd(root);
  const esm = join(root, "dist/esm");
  const event = "mincho-constructor:" + root;
  const initialized: string[] = [];
  const listener = (value: string) => initialized.push(value);
  process.on(event, listener);
  onTestFinished(() => {
    process.off(event, listener);
  });
  const calls: string[] = [];
  const observeCall = (name: string) => calls.push(name);
  process.on(event + ":call", observeCall);
  onTestFinished(() => {
    process.off(event + ":call", observeCall);
  });
  const original = await readFile(constructor, "utf8");
  const mark = (color: string) =>
    original +
    `\nrequire("node:process").emit(${JSON.stringify(event)},${JSON.stringify(color)});
     const construct=exports.createRuntimeFn, reconstruct=exports.createCompiledRuntimeFn;
     const mark=name=>require("node:process").emit(${JSON.stringify(event + ":call")},name);
     exports.createRuntimeFn = config => {mark("author");return construct({...config,defaultClassName:config.defaultClassName+" "+${JSON.stringify(color)}})};
     exports.createCompiledRuntimeFn=(...args)=>{mark("runtime");return reconstruct(...args)};`;
  await put(constructor, mark("cjs-A"));
  const esmCtor = join(esm, "runtime/createRuntimeFn.mjs");
  const esmSource = await readFile(esmCtor, "utf8");
  await put(
    esmCtor,
    'import process from "node:process";process.emit(' +
      JSON.stringify(event) +
      ',"esm");\n' +
      esmSource.replace(
        "const createRuntimeFn = (config) => {",
        "const createRuntimeFn = (config) => {process.emit(" +
          JSON.stringify(event + ":call") +
          ',"esm-author");config={...config,defaultClassName:config.defaultClassName+" esm"};'
      )
  );
  const cache = new CompilationCache();
  const diag = new CompilationDiagnostics({ json: "unused.json" });
  const input = {
    ...options,
    cache,
    externals: [
      "@fastify/deepmerge",
      "@mincho-js/transform-to-vanilla",
      "clsx",
      "@emotion/hash",
      "postcss-selector-parser"
    ],
    contents: `import {createRuntimeFn as direct} from ${JSON.stringify(constructor)};
      import {recipe} from ${JSON.stringify(join(esm, "compat.mjs"))};
      import {rules} from ${JSON.stringify(join(esm, "index.mjs"))};
      import {setFileScope,endFileScope} from "@vanilla-extract/css/fileScope";
      setFileScope("owned.css.ts","test");
      export const compat=recipe({base:"manual"}), parent=rules({color:"blue"});
      export const child=rules.extends(parent,{color:"red"});
      export const ordinary = direct({defaultClassName:"plain",variantClassNames:{},defaultVariants:{},compoundVariants:[],propVars:{}})();
      endFileScope();`
  };
  const build = () =>
    diag.run(options.filePath, "issuance", () => compile(input));
  type PublicRecipes = {
    compat: () => string;
    parent: () => string;
    child: () => string;
    ordinary: string;
  };
  const verify = (source: string, generation: string) => {
    const result = evaluate<PublicRecipes>(source);
    expect(result.compat().split(" ")).toEqual(
      expect.arrayContaining(["manual", "esm"])
    );
    expect(result.parent().split(" ")).toContain("esm");
    expect(result.child().split(" ")).toEqual(
      expect.arrayContaining(result.parent().split(" "))
    );
    const nativeRole = issuer(role) as Role;
    expect(result.ordinary).toBe("plain " + generation);
    for (const value of [result.compat, result.parent, result.child])
      expect(nativeRole.prepareImplicitCxRole(value).value).toBeNull();
    return result;
  };
  const first = await build();
  const before = verify(first.source, "cjs-A");
  expect(calls.splice(0)).toEqual([
    "esm-author",
    "esm-author",
    "esm-author",
    "author"
  ]);
  expect(initialized.splice(0).sort()).toEqual(["cjs-A", "esm"]);
  expect(first.watchFiles).toContain(constructor);
  verify((await build()).source, "cjs-A");
  expect(initialized.splice(0).sort()).toEqual(["cjs-A", "esm"]);
  expect(
    diag.snapshot().builds.flatMap((b) => b.events.map((e) => e.phase))
  ).toContain("cache-hit");
  await put(constructor, mark("cjs-B"));
  verify((await build()).source, "cjs-B");
  verify(first.source, "cjs-A");
  expect(before.child().split(" ")).toContain("esm");
  expect(initialized.sort()).toEqual(["cjs-A", "cjs-B", "esm", "esm"]);
  expect(calls.splice(0)).toEqual(
    Array.from({ length: 3 }, () => [
      "esm-author",
      "esm-author",
      "esm-author",
      "author"
    ]).flat()
  );
  const css: string[] = [];
  const linked = "./linked-styles.cjs";
  const serialized = await processDefineRulesPresetRegistryFile({
    filePath: options.filePath,
    source: first.source,
    cssScopeOrigins: first.cssScopeOrigins,
    serializeVirtualCssPath: ({ source }) => {
      css.push(source);
      return `import ${JSON.stringify(linked)};`;
    }
  });
  expect(calls.splice(0)).toEqual([
    "esm-author",
    "esm-author",
    "esm-author",
    "author"
  ]);
  expect(serialized.source).toContain(linked);
  await put(
    join(root, linked),
    'require("node:process").emit(' +
      JSON.stringify(event + ":call") +
      ',"css");'
  );
  const runtime = evaluate<PublicRecipes>(
    (await esbuild.transform(serialized.source, { format: "cjs" })).code
  );
  expect(calls.filter((name) => name === "runtime")).toHaveLength(3);
  expect(calls.filter((name) => name === "css")).toHaveLength(css.length);
  expect(calls).not.toContain("author");
  expect(runtime.compat().split(" ")).toContain("manual");
  const parentClass = runtime.parent().split(" ")[0]!;
  expect(css.join("\n")).toContain("." + parentClass);
  expect(css.join("\n")).toMatch(/color:\s*blue/);
  expect(css.join("\n")).toMatch(/color:\s*red/);
  expect(runtime.child().split(" ")).toContain(parentClass);
});

type Role = {
  createSerializedVariant: (config: object, vars: object) => () => string;
  prepareImplicitCxRole: (value: unknown) => { value: unknown };
  constructorIdentity: object;
};

it("refreshes bundled consumers independently while preserving same-installation serializer receipts", async () => {
  const { root, role, constructor, cssEntry, issuer, options, evaluate } =
    await installedCss();
  useCacheFixtureCwd(root);
  const publicCss = issuer("@mincho-js/css") as {
    rules: (options: object) => () => string;
  };
  const scope = issuer(api) as {
    setFileScope: (file: string, name: string) => void;
    endFileScope: () => void;
  };
  scope.setFileScope("theme.css.ts", "theme");
  let nativeRecipe: () => string;
  try {
    nativeRecipe = publicCss.rules({ base: { color: "green" } });
  } finally {
    scope.endFileScope();
  }
  const original = issuer(role) as Role;
  const oldReceipt = original.prepareImplicitCxRole(nativeRecipe);
  expect(oldReceipt.value).toBeNull();
  const impl = await readFile(role, "utf8");
  await writeFile(
    role,
    impl +
      `
      // Installed roles predating the issuance receipt selected the constructor themselves.
      const register = exports.createSerializedVariant;
      const ctor = require("./createRuntimeFn.cjs");
      exports.constructorIdentity = ctor.identity;
      exports.createSerializedVariant = (config, vars) => register(config, vars, ctor.createRuntimeFn);`
  );
  await writeFile(
    constructor,
    'exports.createRuntimeFn = () => () => "green"; exports.identity = {};'
  );
  // An independent installation resolves the very same constructor through a link.
  const other = await installedCss(constructor);
  await writeFile(other.role, await readFile(role));
  const cache = new CompilationCache();
  const diag = new CompilationDiagnostics({ json: "unused.json" });
  const phases = () =>
    diag.snapshot().builds.flatMap((b) => b.events.map((e) => e.phase));
  const get = async (opts = options) => {
    const result = await diag.run(opts.filePath, "test", () =>
      compile({ ...opts, cache })
    );
    expect(result.watchFiles).toContain(constructor);
    return evaluate<Role>(result.source);
  };
  const originalSource = (await compile({ ...options, cache })).source;
  const first = await get();
  const secondOwner = await get(other.options);
  expect(first.constructorIdentity).toBeTruthy();
  expect(
    secondOwner.constructorIdentity,
    "each evaluation instantiates its own bundled constructor"
  ).not.toBe(first.constructorIdentity);
  expect(secondOwner.createSerializedVariant).not.toBe(
    first.createSerializedVariant
  );
  const fromSharedConstructor = secondOwner.createSerializedVariant({}, {});
  expect(
    secondOwner.prepareImplicitCxRole(fromSharedConstructor).value
  ).toBeNull();
  expect((await get()).createSerializedVariant({}, {})()).toBe("green");
  expect(phases()).toContain("cache-hit");
  const green = first.createSerializedVariant({}, {});
  expect(green()).toBe("green");
  expect(first.prepareImplicitCxRole(nativeRecipe).value).toBeNull();
  expect(original.prepareImplicitCxRole(green).value).toBeNull();
  await writeFile(
    constructor,
    'exports.createRuntimeFn = () => () => "blue"; exports.identity = {};'
  );
  const current = await get();
  // Two still-live consumers may execute their compiled snapshots out of order.
  expect(evaluate<Role>(originalSource).createSerializedVariant({}, {})()).toBe(
    "green"
  );
  expect((await get()).createSerializedVariant({}, {})()).toBe("blue");
  const blue = current.createSerializedVariant({}, {});
  expect(blue()).toBe("blue");
  expect(green()).toBe("green");
  expect(current.constructorIdentity).not.toBe(first.constructorIdentity);
  const otherBlue = await get(other.options);
  expect(otherBlue.constructorIdentity).not.toBe(current.constructorIdentity);
  expect(otherBlue.createSerializedVariant({}, {})()).toBe("blue");
  expect(otherBlue.prepareImplicitCxRole(blue).value).toBe(blue);
  expect(current.prepareImplicitCxRole(nativeRecipe).value).toBeNull();
  expect(original.prepareImplicitCxRole(blue).value).toBeNull();
  expect(oldReceipt.value).toBeNull();
  expect(issuer(cssEntry)).toBe(publicCss);
  expect(issuer(role)).toBe(original);
  const meta = Object.getOwnPropertyDescriptor(
    nativeRecipe,
    "__recipe__"
  )!.value;
  meta.importName = "custom";
  expect(oldReceipt.value).toBe(nativeRecipe);
  expect(current.prepareImplicitCxRole(nativeRecipe).value).toBe(nativeRecipe);
  const secondBefore = await get(other.options);
  await writeFile(
    role,
    (await readFile(role, "utf8")) + "\nexports.revision = 2;"
  );
  const roleOnly = await get();
  expect(roleOnly.createSerializedVariant).not.toBe(
    current.createSerializedVariant
  );
  expect((roleOnly as Role & { revision: number }).revision).toBe(2);
  expect(roleOnly.createSerializedVariant({}, {})()).toBe("blue");
  expect(
    roleOnly.prepareImplicitCxRole(roleOnly.createSerializedVariant({}, {}))
      .value
  ).toBeNull();
  expect(
    (await get(other.options)) as Role & { revision?: number }
  ).not.toHaveProperty("revision");
  expect(secondBefore.createSerializedVariant({}, {})()).toBe("blue");
  // Both targets remain readable. The native key and constructor behavior must
  // follow a retargeted release link even in the warm application process.
  const otherLink = join(dirname(other.role), "createRuntimeFn.cjs");
  const alternate = join(dirname(other.role), "alternate.cjs");
  await put(
    alternate,
    'exports.createRuntimeFn=()=>()=>"orange";exports.identity={};'
  );
  await rm(otherLink);
  await symlink(alternate, otherLink);
  const moved = await compile({ ...other.options, cache });
  expect(moved.watchFiles).toContain(alternate);
  expect(evaluate<Role>(moved.source).createSerializedVariant({}, {})()).toBe(
    "orange"
  );
  expect((await get()).createSerializedVariant({}, {})()).toBe("blue");
});

it("rejects a bundled link retargeted after selection and recovers the current input", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "mincho-linked-constructors-"))
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const a = join(root, "green", "implementation.cjs");
  const b = join(root, "blue", "implementation.cjs");
  for (const [file, color] of [
    [a, "green"],
    [b, "blue"]
  ] as const) {
    await put(file, 'exports.get=()=>require("./color.json").color;');
    await put(join(dirname(file), "color.json"), JSON.stringify({ color }));
  }
  const { role, options, evaluate } = await installedCss(a);
  const constructor = join(dirname(role), "createRuntimeFn.cjs");
  await put(role, 'exports.get=require("./createRuntimeFn.cjs").get;');
  const use = async (target: string) => {
    await rm(constructor);
    await symlink(target, constructor);
  };
  const cache = new CompilationCache();
  let transitioned = false;
  cache.begin(async (file) => {
    const bytes = await readFile(file);
    if (file === role && !transitioned) {
      transitioned = true;
      await use(b);
    }
    return bytes;
  });
  const first = await compile({ ...options, cache });
  expect(transitioned).toBe(true);
  const read = (source: string) => evaluate<{ get(): string }>(source).get();
  expect(read(first.source)).toBe("blue");
  await use(a);
  await expect(cache.end()).rejects.toThrow(
    /inputs changed during compilation/
  );
  cache.begin();
  expect(read((await compile({ ...options, cache })).source)).toBe("green");
  await use(b);
  await expect(cache.end()).rejects.toThrow(
    /inputs changed during compilation/
  );
  expect(read((await compile({ ...options, cache })).source)).toBe("blue");
});

it("observes the native implementation bytes while an external config disables reuse", async () => {
  const { root, role, constructor, options, evaluate } = await installedCss();
  await put(join(root, ".babelrc.json"), "{}");
  await put(role, 'exports.color=require("./createRuntimeFn.cjs").color;');
  await put(constructor, 'exports.color="green";');
  const cache = new CompilationCache();
  const cacheRun = vi.spyOn(cache, "run");
  const plain = join(root, "ordinary.cjs");
  await put(plain, 'exports.token="disk";');
  const readText = vi.fn(async (file: string) =>
    file === plain ? 'exports.token="caller";' : readFile(file, "utf8")
  );
  const request = {
    ...options,
    cache,
    readFile: readText,
    contents:
      options.contents + 'module.exports.token=require("./ordinary.cjs").token;'
  };
  cache.begin();
  expect(
    evaluate<{ color: string; token: string }>((await compile(request)).source)
  ).toMatchObject({ color: "green", token: "caller" });
  await put(constructor, 'exports.color="blue";');
  await expect(cache.end()).rejects.toThrow(
    /inputs changed during compilation/
  );
  expect(
    evaluate<{ color: string }>((await compile(request)).source).color
  ).toBe("blue");
  expect(readText).toHaveBeenCalledWith(plain);
  expect(readText).toHaveBeenCalledWith(constructor);
  expect(cacheRun).not.toHaveBeenCalled();
});

it.each(["node", "browser"] as const)(
  "keeps the selected role executable on the %s platform",
  async (platform) => {
    const { root, options, esmConsumer, evaluate } = await installedCss();
    const esmRole = join(root, "dist/esm/runtime/variantRole.mjs");
    await put(esmRole, 'export const value="browser-role";');
    await put(
      join(root, "dist/cjs/runtime/variantRole.cjs"),
      'exports.value="node-role";'
    );
    const contents = "export {value} from " + JSON.stringify(esmConsumer) + ";";
    const native = await esbuild.build({
      stdin: { contents, resolveDir: root },
      bundle: true,
      write: false,
      format: "cjs",
      platform
    });
    expect(evaluate<{ value: string }>(native.outputFiles[0]!.text).value).toBe(
      "browser-role"
    );
    const result = await compile({
      ...options,
      format: "cjs",
      contents,
      esbuild: {
        ...esbuild,
        build: (options) => esbuild.build({ ...options, platform })
      }
    });
    expect(evaluate<{ value: string }>(result.source).value).toBe(
      evaluate<{ value: string }>(native.outputFiles[0]!.text).value
    );
  }
);

it("retires a removed exact constructor link and recovers its fresh selection", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "returned-constructor-"))
  );
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "green.cjs");
  await put(target, 'exports.color="green";');
  const { options, role, evaluate } = await installedCss(target);
  const spec = "./createRuntimeFn.cjs",
    link = join(dirname(role), "createRuntimeFn.cjs");
  await put(role, 'exports.color=require("./createRuntimeFn.cjs").color;');
  const native = createRequire(role);
  const fresh = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "-e",
          `const r=require("node:module").createRequire(process.argv[1]);try{console.log(JSON.stringify(r.resolve(process.argv[2])))}catch(e){console.log(JSON.stringify(e.code))}`,
          role,
          spec
        ],
        { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } }
      )
    ) as string;
  expect(native.resolve(spec)).toBe(target);
  const cache = new CompilationCache();
  const request = { ...options, cache };
  const read = (src: string) => evaluate<{ color: string }>(src).color;
  expect(read((await compile(request)).source)).toBe("green");
  cache.begin();
  expect(read((await compile(request)).source)).toBe("green");
  await rm(link);
  expect(fresh()).toBe("MODULE_NOT_FOUND");
  await expect(cache.end()).rejects.toThrow(/changed during compilation/);
  await expect(compile(request)).rejects.toThrow();
  await put(link, 'exports.color="blue";');
  expect(fresh()).toBe(link);
  expect(read((await compile(request)).source)).toBe("blue");
  await rm(link);
  await symlink(target, link);
  expect(fresh()).toBe(target);
  expect(read((await compile(request)).source)).toBe("green");
});

it.each([
  ["default", false],
  ["default", true],
  ["host", false]
] as const)(
  "uses the adopted target's sideEffects for unused and used recipe imports (%s, effectful constructor: %s)",
  async (mode, flip) => {
    const { root, options, evaluate } = await installedCss();
    const compat = join(root, "dist/esm/compat.mjs");
    const event = "mincho-effects:" + root;
    const seen: string[] = [];
    const mark = (value: string) => seen.push(value);
    process.on(event, mark);
    onTestFinished(() => {
      process.off(event, mark);
    });
    for (const format of ["esm", "cjs"]) {
      const esm = format === "esm";
      const dir = join(root, "dist", format, "runtime");
      const ext = esm ? "mjs" : "cjs";
      const effect = (kind: string) =>
        `require("node:process").emit(${JSON.stringify(event)}, "${format}-${kind}");`;
      await put(
        join(dir, "package.json"),
        JSON.stringify({
          sideEffects: [
            "./" +
              (esm !== flip ? "createRuntimeFn" : "variantRole") +
              "." +
              ext
          ]
        })
      );
      await put(
        join(dir, "variantRole." + ext),
        effect("role") +
          (esm
            ? "export const prepareImplicitCxRole=()=>({value:null});"
            : "exports.prepareImplicitCxRole=()=>({value:null});") +
          (esm
            ? "export const createSerializedVariant"
            : "exports.createSerializedVariant") +
          `=(c,v,make)=>()=>"${format}-role/"+make()();`
      );
      await put(
        join(dir, "createRuntimeFn." + ext),
        effect("ctor") +
          (esm ? "export const createRuntimeFn" : "exports.createRuntimeFn") +
          `=()=>()=>"${format}-ctor";`
      );
    }
    const external = [
      "@vanilla-extract/css",
      "@fastify/deepmerge",
      "@mincho-js/transform-to-vanilla"
    ];
    for (const used of [false, true]) {
      const contents = `import ${used ? "{recipe} from " : ""}${JSON.stringify(compat)};
      import {setFileScope,endFileScope} from "@vanilla-extract/css/fileScope";setFileScope("theme.css.ts","theme");
      export const color=${used ? 'recipe({base:"manual"})()' : '"plain"'};endFileScope();`;
      const conditions = mode === "host" ? [] : undefined;
      const native = await esbuild.build({
        stdin: { contents, resolveDir: root },
        bundle: true,
        write: false,
        format: "cjs",
        platform: "node",
        external,
        conditions
      });
      const result = await compile({
        ...options,
        contents,
        externals: external,
        ...(mode === "host"
          ? {
              esbuild: {
                ...esbuild,
                build: (child) => esbuild.build({ ...child, conditions })
              }
            }
          : {})
      });
      const run = (source: string) => {
        seen.length = 0;
        const color = evaluate<{ color: string }>(source).color;
        return { color, events: seen.slice().sort() };
      };
      const role = mode === "host" ? "cjs" : "esm";
      const nativeResult = run(native.outputFiles[0]!.text);
      expect(nativeResult.color).toBe(used ? role + "-role/esm-ctor" : "plain");
      if (!used)
        expect(nativeResult.events).toEqual(
          mode === "host"
            ? ["cjs-role", "esm-ctor"]
            : [flip ? "esm-role" : "esm-ctor"]
        );
      const current = run(result.source);
      expect(current).toEqual(nativeResult);
      if (used)
        expect(current.events).toEqual([role + "-role", "esm-ctor"].sort());
    }
  }
);

it.each(["esm", "cjs"] as const)(
  "validates the selected %s runtime manifest on an uncached build",
  async (format) => {
    const { root, options, esmConsumer, evaluate } = await installedCss();
    const manifest = join(root, "dist", format, "runtime/package.json");
    await put(join(root, ".babelrc.json"), "{}");
    await put(
      join(root, "dist/cjs/runtime/variantRole.cjs"),
      'exports.color="green";'
    );
    await put(
      join(root, "dist/esm/runtime/variantRole.mjs"),
      'export const color="esm";'
    );
    const cache = new CompilationCache();
    cache.begin();
    const result = await compile({
      ...options,
      cache,
      contents:
        format === "esm"
          ? `export {color} from ${JSON.stringify(esmConsumer)};`
          : options.contents
    });
    expect(evaluate<{ color: string }>(result.source).color).toBe(
      format === "esm" ? "esm" : "green"
    );
    await put(manifest, JSON.stringify({ sideEffects: true }));
    await expect(cache.end()).rejects.toThrow(/changed during compilation/);
  }
);

it("refreshes a nested relative constructor input across link removal and native bundle fallbacks", async () => {
  const { root, role, constructor, options, evaluate } = await installedCss();
  const leaf = join(dirname(constructor), "color.json");
  const green = join(root, "green.json");
  await put(green, '{"color":"green"}');
  await symlink(green, leaf);
  await put(role, 'exports.color=require("./createRuntimeFn.cjs").color;');
  await put(constructor, 'exports.color=require("./color.json").color;');
  const cache = new CompilationCache();
  const read = async () =>
    evaluate<{ color: string }>((await compile({ ...options, cache })).source)
      .color;
  const requireHere = createRequire(constructor);
  expect(requireHere.resolve("./color.json")).toBe(green);
  await rm(leaf);
  await expect(read()).rejects.toThrow(/Could not resolve/);
  await symlink(green, leaf);
  expect(await read()).toBe("green");
  cache.begin();
  expect(await read()).toBe("green");
  await rm(leaf);
  await expect(cache.end()).rejects.toThrow(/changed during compilation/);
  await expect(read()).rejects.toThrow();
  await put(leaf + ".js", 'exports.color="extension";');
  expect(await read()).toBe("extension");
  await put(leaf, '{"color":"blue"}');
  expect(await read()).toBe("blue");
  await rm(leaf);
  await rm(leaf + ".js");
  await put(join(leaf, "index.js"), 'exports.color="index";');
  expect(await read()).toBe("index");
  await put(join(leaf, "package.json"), '\uFEFF{"main":"entry.ts"}');
  await put(join(leaf, "entry.ts"), 'export const color: string = "main";');
  expect(await read()).toBe("main");
  await rm(leaf, { recursive: true });
  await symlink(green, leaf);
  expect(await read()).toBe("green");
});

it("renders the selected ESM issuer while its CJS counterpart changes and checks actual CJS reads", async () => {
  const { root, constructor, options, evaluate } = await installedCss();
  const leaf = join(dirname(constructor), "createClassRuntimeFn.cjs");
  const bytes = await readFile(leaf);
  const cache = new CompilationCache();
  const contents = `import {recipe} from "./dist/esm/compat.mjs";
    import {setFileScope,endFileScope} from "@vanilla-extract/css/fileScope";
    setFileScope("issued.css.ts","palette");export const color=recipe({base:{color:"green"}})();endFileScope();`;
  const build = (selected = contents) =>
    compile({
      ...options,
      cache,
      contents: selected,
      externals: [
        "@fastify/deepmerge",
        "@mincho-js/transform-to-vanilla",
        "clsx",
        "@emotion/hash",
        "postcss-selector-parser"
      ]
    });
  const rendered = async (result: Awaited<ReturnType<typeof build>>) => {
    const css: string[] = [];
    const output = await processDefineRulesPresetRegistryFile({
      filePath: options.filePath,
      source: result.source,
      cssScopeOrigins: result.cssScopeOrigins,
      serializeVirtualCssPath: ({ source }) => {
        css.push(source);
        return "";
      }
    });
    const { color } = evaluate<{ color: string }>(
      (await esbuild.transform(output.source, { format: "cjs" })).code
    );
    expect(css).toHaveLength(1);
    expect(css[0]).toContain("." + color.split(" ")[0]);
    expect(css[0]).toMatch(/color:\s*green/);
    return color;
  };
  await put(
    constructor,
    (await readFile(constructor, "utf8")) +
      '\nconst make=exports.createRuntimeFn; exports.createRuntimeFn=c=>make({...c,defaultClassName:c.defaultClassName+" managed"});'
  );
  await rm(leaf);
  cache.begin();
  const native = await build();
  expect(native.watchFiles).toContain(
    join(root, "dist/esm/runtime/createClassRuntimeFn.mjs")
  );
  expect(native.watchFiles).not.toContain(leaf);
  const esmColor = await rendered(native);
  expect(esmColor).not.toContain(" managed");
  const cjs = contents.replace(
    "./dist/esm/compat.mjs",
    "./dist/cjs/compat.cjs"
  );
  await writeFile(leaf, bytes);
  await cache.end();
  expect(await rendered(await build())).toBe(esmColor);
  expect(await rendered(await build(cjs))).toMatch(/ managed$/);
  await put(leaf, "module.exports = ;");
  expect(await rendered(await build())).toBe(esmColor);
  await expect(build(cjs)).rejects.toThrow();
  await writeFile(leaf, bytes);
  const brokenRead = "could not read selected constructor input";
  cache.begin(async (file) => {
    if (file === leaf) throw new Error(brokenRead);
    return readFile(file);
  });
  try {
    expect(await rendered(await build())).toBe(esmColor);
    await expect(build(cjs)).rejects.toThrow(brokenRead);
  } finally {
    await cache.end(false);
  }
});

it("preserves repeated and distinct native suffix instances in a constructor", async () => {
  const { role, constructor, options, evaluate } = await installedCss();
  await put(role, 'module.exports = require("./createRuntimeFn.cjs")');
  await put(
    join(dirname(constructor), "state.cjs"),
    'module.exports = {color:"green"};'
  );
  await put(
    constructor,
    `const a=require("./state.cjs?first"), again=require("./state.cjs?first"), b=require("./state.cjs?second");
    a.color="blue";exports.colors=[again.color,b.color];`
  );
  const cache = new CompilationCache();
  for (let use = 0; use < 2; use++)
    expect(
      evaluate<{ colors: string[] }>(
        (await compile({ ...options, cache })).source
      ).colors
    ).toEqual(["blue", "green"]);
});

it("resolves bundled export conditions and shares an ordinary package with its other consumer", async () => {
  const { root, role, constructor, options, evaluate } = await installedCss();
  await put(role, 'module.exports=require("./createRuntimeFn.cjs")');
  const pkg = join(root, "node_modules", "paint-test");
  await put(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "paint-test",
      exports: { import: "./esm.cjs", require: "./cjs.cjs" }
    })
  );
  await put(join(pkg, "esm.cjs"), 'exports.color="green"');
  await put(join(pkg, "cjs.cjs"), 'exports.color="red"');
  await put(
    join(dirname(constructor), "palette.mjs"),
    'import palette from "paint-test";export const color=palette.color;'
  );
  await put(
    constructor,
    'exports.colors=()=>[require("./palette.mjs").color,require("paint-test").color];'
  );
  const contents = 'require("paint-test").color="blue";' + options.contents;
  const cache = new CompilationCache();
  expect(
    evaluate<{ colors(): string[] }>(
      (await compile({ ...options, contents, cache })).source
    ).colors()
  ).toEqual(["green", "blue"]);
});

it("evaluates an optional require when the dependency is absent, installed and removed", async () => {
  const { role, constructor, options, evaluate } = await installedCss();
  await put(role, 'module.exports=require("./createRuntimeFn.cjs")');
  const optional = join(dirname(constructor), "optional.cjs");
  await put(
    constructor,
    'exports.color=()=>{try{return require("./optional.cjs")}catch{return "green"}};'
  );
  const cache = new CompilationCache();
  const color = async () =>
    evaluate<{ color(): string }>(
      (await compile({ ...options, cache })).source
    ).color();
  expect(await color()).toBe("green");
  await put(optional, 'module.exports="purple"');
  expect(await color()).toBe("purple");
  await rm(optional);
  expect(await color()).toBe("green");
});

it("updates an initially empty glob when the only matching file is added and removed", async () => {
  const { role, constructor, options, evaluate } = await installedCss();
  await put(role, 'module.exports=require("./createRuntimeFn.cjs")');
  const dir = join(dirname(constructor), "colors"),
    leaf = join(dir, "accent.json");
  await put(join(dir, "README"), "palette");
  await put(
    constructor,
    'exports.color=name=>{try{return require("./colors/"+name+".json")}catch{return "green"}};'
  );
  const cache = new CompilationCache();
  const read = async () =>
    evaluate<{ color(name: string): string }>(
      (await compile({ ...options, cache })).source
    ).color("accent");
  expect(await read()).toBe("green");
  expect(await read()).toBe("green");
  await put(leaf, '"blue"');
  expect(await read()).toBe("blue");
  await rm(leaf);
  expect(await read()).toBe("green");
});

it("retains the application's external package selection inside the constructor", async () => {
  const { root, role, constructor, options, evaluate } = await installedCss();
  const name = "external-palette";
  for (const [base, color] of [
    [root, "blue"],
    [dirname(constructor), "orange"]
  ]) {
    const pkg = join(base, "node_modules", name);
    await put(
      join(pkg, "package.json"),
      JSON.stringify({ name, main: "index.cjs" })
    );
    await put(join(pkg, "index.cjs"), "exports.color=" + JSON.stringify(color));
  }
  await put(role, 'module.exports=require("./createRuntimeFn.cjs")');
  await put(constructor, 'exports.color=require("external-palette").color');
  expect(
    evaluate<{ color: string }>(
      (await compile({ ...options, externals: [name] })).source
    ).color
  ).toBe("blue");
});

it("calls the consumer's public class factory once inside the same bundled CJS graph", async () => {
  const { root, options, issuer, evaluate } = await installedCss();
  const compat = issuer.resolve("@mincho-js/css/compat");
  const factory = issuer.resolve("@mincho-js/css/rules/createClassRuntimeFn");
  const direct = issuer.resolve("@mincho-js/css/rules/createRuntimeFn");
  expect(createRequire(compat).resolve("./runtime/createRuntimeFn.cjs")).toBe(
    direct
  );
  const contents = `
    import {recipe as esmRecipe} from ${JSON.stringify(join(root, "dist/esm/compat.mjs"))};
    import {setFileScope,endFileScope} from "@vanilla-extract/css/fileScope";
    import {globalStyle} from "@vanilla-extract/css";
    const {recipe} = require(${JSON.stringify(compat)});
    const publicFactory = require(${JSON.stringify(factory)});
    const constructor = require(${JSON.stringify(direct)});
    const make = constructor.createRuntimeFn, buildClass = publicFactory.createClassRuntimeFn;
    export const events = [];
    constructor.createRuntimeFn = (...args) => {events.push("cjs"); return make(...args)};
    publicFactory.createClassRuntimeFn = (...args) => {
      events.push("class");
      const original = buildClass(...args);
      return Object.assign((...args)=>original(...args)+" blue", original);
    };
    setFileScope("consumer.css.ts","consumer");
    events.push("esm");
    export const fromEsm=esmRecipe({base:{color:"green"}})();
    events.push("recipe");
    export const fromCjs=recipe({base:{color:"purple"}})();
    globalStyle(".choice",{color:fromCjs.split(" ").includes("blue")?"blue":"red"});
    endFileScope();
    publicFactory.createClassRuntimeFn=buildClass;
    constructor.createRuntimeFn=make;
  `;
  const external = [
    "@vanilla-extract/css",
    "@fastify/deepmerge",
    "@mincho-js/transform-to-vanilla",
    "clsx",
    "@emotion/hash",
    "postcss-selector-parser"
  ];
  const ends = vi.fn(),
    asset = vi.fn();
  const plugin: Plugin = {
    name: "unrelated-asset",
    setup(build) {
      build.onLoad({ filter: /[.]asset$/ }, asset);
      build.onEnd(() => {
        ends();
      });
    }
  };
  const native = await esbuild.build({
    stdin: { contents, resolveDir: root },
    external,
    platform: "node",
    format: "cjs",
    bundle: true,
    write: false,
    plugins: [plugin]
  });
  const current = await compile({
    ...options,
    contents,
    externals: external,
    plugins: [plugin]
  });
  for (const source of [native.outputFiles[0]!.text, current.source]) {
    const css: string[] = [];
    const output = await processDefineRulesPresetRegistryFile({
      filePath: options.filePath,
      source,
      serializeVirtualCssPath: ({ source }) => {
        css.push(source);
        return "";
      }
    });
    const value = evaluate<{
      events: string[];
      fromCjs: string;
      fromEsm: string;
    }>((await esbuild.transform(output.source, { format: "cjs" })).code);
    expect(value.events).toEqual(["esm", "recipe", "cjs", "class"]);
    expect(value.fromCjs.split(" ")).toContain("blue");
    expect(css.join("\n")).toContain("." + value.fromEsm);
    expect(css.join("\n")).toContain("." + value.fromCjs.split(" ")[0]);
    expect(css.join("\n")).toMatch(/[.]choice\s*\{\s*color:\s*blue/);
  }
  expect(ends).toHaveBeenCalledTimes(2);
  expect(asset).not.toHaveBeenCalled();
});

it("preserves vanilla-extract's preferred serializer when selecting an implicit merger", async () => {
  const { root, options, role } = await installedCss();
  const { processVanillaFile } = await import("@vanilla-extract/integration");
  const css: string[] = [];
  const source = await processVanillaFile({
    filePath: options.filePath,
    source: `
      const { prepareImplicitCxRole } = require(${JSON.stringify(role)});
      const { style } = require("@vanilla-extract/css");
      const { setFileScope, endFileScope } = require("@vanilla-extract/css/fileScope");
      setFileScope("merger.css.ts", "implicit-merger");
      const blue = style({color: "blue"}, "blue");
      const green = style({color: "green"}, "green");
      endFileScope();
      const primary = {importPath: "./runtime.mjs", importName: "primary", args: [blue]};
      const legacy = {importPath: "./runtime.mjs", importName: "legacy", args: [green]};
      const select = (descriptors) =>
        prepareImplicitCxRole(Object.defineProperties(() => "", descriptors)).value;
      const late = () => "";
      const deferred = prepareImplicitCxRole(late);
      require("@vanilla-extract/css/functionSerializer").addFunctionSerializer(late, primary);
      const inherited = () => "";
      const inheritedRole = prepareImplicitCxRole(inherited);
      const prototype = Object.create(Function.prototype, {__function_serializer__: {value: primary}});
      Object.setPrototypeOf(inherited, prototype);
      const shadow = (descriptor) => prepareImplicitCxRole(Object.defineProperty(
        Object.setPrototypeOf(() => "", prototype), "__function_serializer__", descriptor
      )).value;
      let reads = 0;
      const getter = {get() { reads++; return primary; }};
      const legacyProto = Object.create(Function.prototype, {__recipe__: {value:legacy}});
      const inheritedLegacy = (overrides) => prepareImplicitCxRole(Object.defineProperties(
        Object.setPrototypeOf(() => "", legacyProto), overrides
      )).value;
      module.exports = {
        late: deferred.value,
        inherited: inheritedRole.value,
        inheritedLegacy: inheritedLegacy({}),
        preferredOverLegacy: inheritedLegacy({__function_serializer__: {value: primary}}),
        hiddenLegacy: inheritedLegacy({__recipe__: {value: false}}),
        accessorShadowsLegacy: inheritedLegacy({__recipe__: getter}),
        shadowed: shadow({value: false}),
        shadowGetter: shadow(getter),
        primary: select({__function_serializer__: {value: primary}}),
        both: select({__function_serializer__: {value: primary}, __recipe__: {value: legacy}}),
        fallback: select({__function_serializer__: {value: false}, __recipe__: {value: legacy}}),
        getterWithRecipe: select({__function_serializer__: getter, __recipe__: {value: legacy}}),
        getterOnly: select({__function_serializer__: getter}),
        bare: select({}),
        probeReads: reads
      };
    `,
    serializeVirtualCssPath: ({ source }) => {
      css.push(source);
      return "";
    }
  });
  await put(
    join(root, "runtime.mjs"),
    'export const primary = cls => () => "primary:"+cls; export const legacy = cls => () => "legacy:"+cls;'
  );
  await put(join(root, "output.mjs"), source);
  const output: Record<string, string | number | null> = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import * as ns from './output.mjs';
         console.log(JSON.stringify(Object.fromEntries(Object.entries(ns).map(
           ([key, value]) => [key, typeof value === "function" ? value() : value]))));`
      ],
      { cwd: root, encoding: "utf8" }
    )
  );
  expect(output).toMatchObject({ getterOnly: null, bare: null, probeReads: 0 });
  const styles = css.join("\n");
  const blue = /\.([^\s.{]+) \{\s*color: blue;/.exec(styles)?.[1];
  const green = /\.([^\s.{]+) \{\s*color: green;/.exec(styles)?.[1];
  expect(blue).toBeTruthy();
  expect(green).toBeTruthy();
  expect(output).toMatchObject({
    primary: "primary:" + blue,
    late: "primary:" + blue,
    inherited: "primary:" + blue,
    inheritedLegacy: "legacy:" + green,
    preferredOverLegacy: "primary:" + blue,
    hiddenLegacy: null,
    accessorShadowsLegacy: null,
    shadowed: null,
    shadowGetter: null,
    both: "primary:" + blue,
    getterWithRecipe: "primary:" + blue,
    fallback: "legacy:" + green
  });
});

it("shares only registry implementations unchanged by effective defines and injects", async () => {
  const { root, options, evaluate, issuer } = await installedCss();
  const file = join(root, "dist/cjs/runtime/variantRoleRegistry.cjs");
  const contents =
    "export {variantRecipeSerializers as store} from " + JSON.stringify(file);
  const resident = issuer(file).variantRecipeSerializers;
  const inject = join(root, "map-inject.mjs");
  await writeFile(
    inject,
    "const Replacement=Map;export {Replacement as WeakMap};"
  );
  for (const { define, bindings, changed } of [
    { changed: false },
    { define: { "process.env.FOO": '"unused"' }, changed: false },
    { define: { WeakMap: "Map" }, changed: true },
    { bindings: [inject], changed: true }
  ] as {
    define?: Record<string, string>;
    bindings?: string[];
    changed: boolean;
  }[]) {
    const stock = await esbuild.build({
      stdin: { contents, resolveDir: root },
      platform: "node",
      format: "cjs",
      bundle: true,
      write: false,
      define,
      inject: bindings
    });
    const end = vi.fn();
    const compiled = await compile({
      ...options,
      contents,
      plugins: [
        {
          name: "registry-define",
          setup(b) {
            b.initialOptions.define = define;
            b.initialOptions.inject = bindings;
            b.onEnd(end);
          }
        }
      ]
    });
    const store = (source: string) =>
      evaluate<{ store: Map<object, string> }>(source).store;
    const actual = store(compiled.source),
      native = store(stock.outputFiles[0].text);
    expect(actual.constructor.name).toBe(native.constructor.name);
    expect(actual.constructor.name).toBe(changed ? "Map" : "WeakMap");
    expect(actual === resident).toBe(!changed);
    const key = {};
    actual.set(key, "blue");
    expect(actual.get(key)).toBe("blue");
    expect(end).toHaveBeenCalledTimes(1);
  }
});

it.each(["explicit", "session"] as const)(
  "executes the %s reader's registry even when it supplies the released bytes",
  async (mode) => {
    const { root, options, evaluate, issuer } = await installedCss();
    const store = join(root, "dist/cjs/runtime/variantRoleRegistry.cjs");
    const released = await readFile(store, "utf8");
    await put(store, "module.exports={diskOnly:true};");
    const reader = vi.fn((path: string) =>
      path === store ? Promise.resolve(released) : readFile(path, "utf8")
    );
    const cache = new CompilationCache();
    if (mode === "session")
      cache.begin(async (path) => Buffer.from(await reader(path)));
    const result = await compile({
      ...options,
      ...(mode === "explicit" ? { readFile: reader } : { cache }),
      contents: `export {variantRecipeSerializers as store} from ${JSON.stringify(store)};`
    });
    const value = evaluate<{ store: WeakMap<object, string> }>(
      result.source
    ).store;
    const key = {};
    value.set(key, "reader-blue");
    expect(value.get(key)).toBe("reader-blue");
    expect(issuer(store)).toEqual({ diskOnly: true });
    expect(reader.mock.calls.filter(([path]) => path === store)).toHaveLength(
      1
    );
    if (mode === "session")
      await expect(cache.end()).rejects.toThrow(
        /inputs changed during compilation/
      );
  }
);

it.each(["declared", "composed"] as const)(
  "validates a native role after the %s loader chain declines",
  async (mode) => {
    const { esmConsumer, options, evaluate } = await installedCss();
    const role = join(dirname(esmConsumer), "runtime/variantRole.mjs");
    const source = (color: string) =>
      `export const color=${JSON.stringify(color)};`;
    const load = vi.fn<() => { contents: string } | undefined>(),
      end = vi.fn();
    const plugin: Plugin = {
      name: "role-owner",
      setup(b) {
        b.onLoad({ filter: /variantRole[.]mjs$/, namespace: "file" }, load);
        b.onEnd(end);
      }
    };
    const cache = new CompilationCache();
    const request = {
      ...options,
      cache,
      contents: `export {color} from ${JSON.stringify(esmConsumer)};`,
      ...(mode === "declared"
        ? { plugins: [plugin] }
        : {
            esbuild: {
              ...esbuild,
              build: (o: esbuild.BuildOptions) =>
                esbuild.build({
                  ...o,
                  plugins: [
                    ...(o.plugins ?? []).slice(0, -1),
                    plugin,
                    ...(o.plugins ?? []).slice(-1)
                  ]
                })
            } as typeof esbuild
          })
    };
    for (const supply of [undefined, "blue", "pink"]) {
      await put(role, source("pink"));
      load
        .mockReset()
        .mockImplementation(() =>
          supply ? { contents: source(supply) } : undefined
        );
      end.mockReset().mockImplementation(() => put(role, source("green")));
      cache.begin();
      const compiled = await compile(request);
      expect(evaluate<{ color: string }>(compiled.source).color).toBe(
        supply ?? "pink"
      );
      if (supply) await cache.end();
      else
        await expect(cache.end()).rejects.toThrow(
          mode === "composed"
            ? /native role backing changed before publication/
            : /inputs changed during compilation/
        );
      expect(load).toHaveBeenCalledTimes(1);
      expect(end).toHaveBeenCalledTimes(1);
      end.mockReset();
      load.mockReset();
      expect(
        evaluate<{ color: string }>((await compile(request)).source).color
      ).toBe("green");
    }
  }
);

it("retains lifecycle hooks from an opaque SDK tail", async () => {
  const { esmConsumer, options, evaluate } = await installedCss();
  const role = join(dirname(esmConsumer), "runtime/variantRole.mjs");
  await put(role, 'export const color="pink";');
  const end = vi.fn(),
    dispose = vi.fn();
  const request = {
    ...options,
    contents: `export {color} from ${JSON.stringify(esmConsumer)};`,
    esbuild: {
      ...esbuild,
      build: (o: esbuild.BuildOptions) =>
        esbuild.build({
          ...o,
          plugins: [
            ...(o.plugins ?? []),
            {
              name: "opaque-lifecycle",
              setup(b) {
                b.onEnd(() => {
                  end();
                });
                b.onDispose(() => {
                  dispose();
                });
              }
            }
          ]
        })
    } as typeof esbuild
  };
  expect(
    evaluate<{ color: string }>((await compile(request)).source).color
  ).toBe("pink");
  expect(end).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
});

it("uses the local registry when its installation evidence is unreadable", async () => {
  const { root, options, evaluate, issuer } = await installedCss();
  const directory = join(root, "dist/esm");
  const store = join(directory, "runtime/variantRoleRegistry.mjs");
  const stamp = join(directory, "variantIssuers.json");
  const cache = new CompilationCache();
  let unavailable = true;
  const native = issuer(
    join(root, "dist/cjs/runtime/variantRoleRegistry.cjs")
  ).variantRecipeSerializers;
  for (const expectedShared of [false, true]) {
    cache.begin(async (file) => {
      if (file === stamp && unavailable)
        throw Object.assign(new Error("receipt unavailable"), {
          code: "EACCES"
        });
      return readFile(file);
    });
    const built = await compile({
      ...options,
      cache,
      contents: `export {variantRecipeSerializers as store} from ${JSON.stringify(store)}`
    });
    const selected = evaluate<{ store: WeakMap<object, unknown> }>(
      built.source
    ).store;
    const key = {};
    selected.set(key, "blue");
    expect(selected.get(key)).toBe("blue");
    expect(native.get(key)).toBe(expectedShared ? "blue" : undefined);
    await cache.end();
    unavailable = false;
  }
});
it.each([false, true])(
  "recognizes issued compat classes across the selected constructor realm (external %s)",
  async (external) => {
    const { options, root, constructor, issuer, evaluate } =
      await installedCss();
    const esm = join(root, "dist/esm");
    const choose = vi.fn(() => ({ path: constructor, external: true }));
    const out = await compile({
      ...options,
      externals: [
        "@mincho-js/transform-to-vanilla",
        "@fastify/deepmerge",
        "@vanilla-extract",
        "@emotion/hash",
        "postcss-selector-parser"
      ],
      contents: `import {theme, css} from "@mincho-js/css";
        import {recipe} from ${JSON.stringify(join(esm, "compat.mjs"))};
        import {prepareImplicitCxRole} from ${JSON.stringify(join(esm, "runtime/variantRole.mjs"))};
        import {setFileScope,endFileScope} from "@vanilla-extract/css/fileScope";
        setFileScope("compat.css.ts","fixture");
        const [,vars]=theme({color:{accent:"tomato"}});
        export const utility=css({display:"inline-flex",color:vars.color.accent});
        export const issued=recipe({base:["manual",utility]});
        endFileScope();
        export const select=()=>prepareImplicitCxRole(issued).value;`,
      plugins: external
        ? [
            {
              name: "native-constructor",
              setup(b) {
                b.onResolve({ filter: /createRuntimeFn[.]mjs$/ }, choose);
              }
            }
          ]
        : []
    });
    const adapter: typeof import("@vanilla-extract/css/adapter") = issuer(
      "@vanilla-extract/css/adapter"
    );
    const { transformCss }: typeof import("@vanilla-extract/css/transformCss") =
      sdk("@vanilla-extract/css/transformCss");
    const objects: Parameters<typeof transformCss>[0]["cssObjs"] = [];
    adapter.setAdapter({
      appendCss(css) {
        objects.push(css);
      },
      registerClassName() {},
      registerComposition() {},
      markCompositionUsed() {},
      onEndFileScope() {},
      getIdentOption() {
        return "short";
      }
    });
    let result;
    try {
      result = evaluate<{
        issued: () => string;
        select: () => unknown;
        utility: string;
      }>(out.source);
    } finally {
      adapter.removeAdapter();
    }
    expect(result.issued().split(" ")).toEqual(
      expect.arrayContaining(["manual", ...result.utility.split(" ")])
    );
    const css = transformCss({
      cssObjs: objects,
      localClassNames: [result.utility],
      composedClassLists: []
    }).join("");
    expect(css).toMatch(/--[^:]+:\s*tomato/);
    expect(css).toContain("." + result.utility);
    expect(css).toMatch(/display:\s*inline-flex/);
    expect(choose).toHaveBeenCalledTimes(external ? 1 : 0);
    if (external)
      expect(Object.getPrototypeOf(result.issued)).toBe(
        Object.getPrototypeOf(issuer(constructor).createRuntimeFn)
      );
    expect(result.select()).toBeNull();
    const getter = vi.fn(() => true);
    Object.defineProperty(result.issued, "__function_serializer__", {
      configurable: true,
      get: getter
    });
    expect(result.select()).toBe(result.issued);
    expect(getter).not.toHaveBeenCalled();
  }
);
