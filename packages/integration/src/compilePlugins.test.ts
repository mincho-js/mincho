import { countNativeBuilds } from "./test/nativeBuild.js";
import esbuild from "esbuild";
import { processDefineRulesPresetRegistryFile } from "./defineRulesPreset.js";
import { promises as fs } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import type { TransformOptions } from "@babel/core";
import * as vanillaCss from "@vanilla-extract/css";
import * as vanillaFileScope from "@vanilla-extract/css/fileScope";
import { addFileScope } from "@vanilla-extract/integration";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compile } from "./compile.js";
import { typescriptPresetPath } from "./babelPreset.js";
import { CompilationCache } from "./compilationCache.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))
  );
});

async function fixture() {
  const root = await fs.realpath(
    await fs.mkdtemp(join(tmpdir(), "mincho-child-plugins-"))
  );
  roots.push(root);
  await fs.writeFile(join(root, "package.json"), '{"name":"child-fixture"}');
  const dependency = join(root, "dependency.custom");
  await fs.writeFile(
    dependency,
    "This disk source must be replaced by the caller loader."
  );
  return { root, dependency };
}

describe("caller loaders in child compilation", () => {
  it.each([false, true])(
    "retains virtual public APIs without granting artifact provenance (emits: %s)",
    async (emits) => {
      await fs.mkdir(join(process.cwd(), ".cache"), { recursive: true });
      const root = await fs.mkdtemp(join(process.cwd(), ".cache/virtual-api-"));
      roots.push(root);
      await fs.writeFile(join(root, "package.json"), '{"name":"virtual-api"}');
      const filePath = join(root, "entry.js");
      const result = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        contents: `export {value} from 'virtual:tokens';`,
        plugins: [
          {
            name: "virtual-scope-reader",
            setup(build) {
              build.onResolve({ filter: /^virtual:tokens$/ }, () => ({
                path: "tokens",
                namespace: "virtual-tokens"
              }));
              build.onLoad(
                { filter: /.*/, namespace: "virtual-tokens" },
                () => ({
                  contents: emits
                    ? `import {setFileScope,endFileScope} from '@vanilla-extract/css/fileScope';import {style} from '@vanilla-extract/css';setFileScope('virtual','virtual-api');export const value=style({color:'red'});endFileScope();`
                    : `import {hasFileScope} from '@vanilla-extract/css/fileScope';export const value=typeof hasFileScope();`,
                  loader: "js"
                })
              );
            }
          }
        ]
      });
      const serialized = vi.fn(() => "");
      const pending = processDefineRulesPresetRegistryFile({
        filePath,
        source: result.source,
        cssScopeOrigins: result.cssScopeOrigins,
        serializeCssArtifact: serialized
      });
      if (emits)
        await expect(pending).rejects.toThrow("Missing CSS scope provenance");
      else expect((await pending).source).toContain("boolean");
      expect(serialized).not.toHaveBeenCalled();
    }
  );

  it.each(["assert", "with"] as const)(
    "preserves caller-selected ESM import %s syntax in the emitted child bytes",
    async (keyword) => {
      const { root } = await fixture();
      const filePath = join(root, "entry.ts");
      let emittedSource = "";
      const result = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        externals: ["./theme.json"],
        contents: `import theme from "./theme.json" ${keyword} { type: "json" }; export const color = theme.color;`,
        esbuild: {
          ...esbuild,
          async build(options) {
            const output = await esbuild.build({
              ...options,
              format: "esm",
              supported: { "import-assertions": true }
            });
            emittedSource = output.outputFiles?.[0]?.text ?? "";
            return output;
          }
        }
      });
      expect(emittedSource).toContain(
        `from "./theme.json" ${keyword} { type: "json" };`
      );
      expect(result.source).toBe(emittedSource);
    }
  );

  it.each([
    'import defer * as theme from "optional-theme";',
    'import source theme from "optional-theme";'
  ])(
    "preserves caller-selected ESM phase syntax in emitted bytes: %s",
    async (statement) => {
      const { root } = await fixture();
      const filePath = join(root, "entry.js");
      let emittedSource = "";
      const result = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        externals: ["optional-theme"],
        contents: statement + " export { theme };",
        esbuild: {
          ...esbuild,
          async build(options) {
            const output = await esbuild.build({
              ...options,
              format: "esm",
              target: "esnext"
            });
            emittedSource = output.outputFiles?.[0]?.text ?? "";
            return output;
          }
        }
      });
      expect(emittedSource).toContain(statement);
      expect(result.source).toBe(emittedSource);
    }
  );

  it.each([false, true])(
    "shares the native ESM fileScope stack with an entry and its dependency (mapped: %s)",
    async (mapped) => {
      const cacheDir = join(process.cwd(), ".cache");
      await fs.mkdir(cacheDir, { recursive: true });
      const root = await fs.mkdtemp(join(cacheDir, "esm-file-scope-"));
      roots.push(root);
      const filePath = join(root, "entry.ts");
      await fs.writeFile(
        join(root, "helper.ts"),
        `import { hasFileScope } from "@vanilla-extract/css/fileScope";
      export function dependencyHasScope() { return hasFileScope(); }`
      );
      const result = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        resolvedImports: mapped
          ? {
              "@vanilla-extract/css/fileScope": createRequire(filePath).resolve(
                "@vanilla-extract/css/fileScope"
              )
            }
          : undefined,
        contents: `
        import { hasFileScope } from "@vanilla-extract/css/fileScope";
        import { dependencyHasScope } from "./helper";
        export const scoped = () => [hasFileScope(), dependencyHasScope()];
      `,
        esbuild: {
          ...esbuild,
          build: (options) =>
            esbuild.build({
              ...options,
              format: "esm",
              banner: {
                js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);'
              }
            })
        }
      });
      await fs.writeFile(join(root, "output.mjs"), result.source);
      const runner = join(root, "verify.mjs");
      await fs.writeFile(
        runner,
        `import { scoped } from "./output.mjs";
       import { setFileScope, endFileScope } from "@vanilla-extract/css/fileScope";
       const closed = scoped();
       setFileScope("shared.css.ts", "esm-fixture");
       try { process.stdout.write(JSON.stringify([closed, scoped()])); }
       finally { endFileScope(); }`
      );
      expect(
        execFileSync(process.execPath, [runner], { encoding: "utf8" })
      ).toBe("[[false,false],[true,true]]");
    }
  );

  it.each([
    ["jsx", false, false],
    ["jsx", true, false],
    ["ts", false, false],
    ["ts", false, true]
  ] as const)(
    "loads the selected .%s fileScope source in an ESM child (redirected %s, installed %s)",
    async (ext, redirected, installed) => {
      const { root } = await fixture();
      const api = "@vanilla-extract/css/fileScope";
      const filePath = join(root, "owner.ts");
      const packageDir = installed
        ? join(root, "node_modules", "@vanilla-extract", "css")
        : root;
      await fs.mkdir(packageDir, { recursive: true });
      const target = join(packageDir, "scope." + ext);
      await fs.writeFile(
        join(packageDir, "package.json"),
        JSON.stringify({
          name: "@vanilla-extract/css",
          exports: {
            "./fileScope": { import: "./scope." + ext, require: "./scope.cjs" }
          }
        })
      );
      await fs.writeFile(
        join(packageDir, "scope.cjs"),
        "exports.hasFileScope = () => false; exports.endFileScope = exports.setFileScope = () => {};"
      );
      await fs.writeFile(
        target,
        ext === "jsx"
          ? "/** @jsx h */ const h = name => name; export const paint = () => <blue/>;"
          : installed
            ? 'const color: string = "blue"; export const paint = () => color;'
            : 'enum Color { Blue = "blue" } export const paint = () => Color.Blue;'
      );
      const alternative = join(root, "alternative.mjs");
      await fs.writeFile(alternative, 'export const paint = () => "green";');
      const redirect = vi.fn(() => ({
        path: pathToFileURL(alternative).href,
        external: true
      }));
      const { source } = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        format: "esm",
        ...(ext === "ts" && { loader: { ".ts": "ts" as const } }),
        resolvedImports: { [api]: target },
        plugins: redirected
          ? [
              {
                name: "alternate-scope",
                setup(build) {
                  build.onResolve(
                    { filter: /^@vanilla-extract\/css\/fileScope$/ },
                    (args) =>
                      args.kind === "import-statement" ? redirect() : undefined
                  );
                }
              }
            ]
          : [],
        contents: `export {paint} from "${api}"`
      });
      const output = join(root, "output.mjs");
      await fs.writeFile(
        output,
        'import {createRequire} from "node:module"; const require=createRequire(import.meta.url);\n' +
          source
      );
      const runner = join(root, "verify.mjs");
      await fs.writeFile(
        runner,
        'import {paint} from "./output.mjs"; process.stdout.write(paint());'
      );
      expect(
        execFileSync(process.execPath, [runner], { encoding: "utf8" })
      ).toBe(redirected ? "green" : "blue");
      expect(redirect).toHaveBeenCalledTimes(redirected ? 1 : 0);
    }
  );

  it.each(["file", "external", "decline", "redirect"] as const)(
    "honors a declared resolver for an official mapped ESM import (%s)",
    async (choice) => {
      const { root } = await fixture();
      const api = "@vanilla-extract/css/fileScope";
      const filePath = join(root, "entry.js");
      const target = join(root, "scope.mjs");
      const url = pathToFileURL(target).href;
      await fs.writeFile(
        join(root, "package.json"),
        JSON.stringify({
          name: "@vanilla-extract/css",
          exports: {
            "./fileScope": {
              module: "./scope.mjs",
              import: "./bare.mjs",
              require: "./scope.cjs"
            }
          }
        })
      );
      await fs.writeFile(
        join(root, "scope.cjs"),
        "exports.hasFileScope = () => false; exports.endFileScope = exports.setFileScope = () => {};"
      );
      await fs.writeFile(
        target,
        "let color = 'red'; export const paint = () => color; export const change = () => { color = 'green' };"
      );
      await fs.writeFile(
        join(root, "bare.mjs"),
        "export const paint = () => 'bare';"
      );
      const alternate = join(root, "alternate.mjs");
      await fs.writeFile(alternate, 'export const paint=()=>"alternate";');
      const selected: string[] = [];
      const loaded = vi.fn(() => ({
        contents: "export const paint = () => 'blue';",
        loader: "js" as const
      }));
      const { source, watchFiles } = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        format: "esm",
        contents: `import * as scope from "${api}"; export {scope}; export const dynamic = () => import("${api}");`,
        resolvedImports: { [api]: target },
        plugins: [
          {
            name: "select-scope",
            setup(build) {
              build.onResolve(
                { filter: /^@vanilla-extract\/css\/fileScope$/ },
                (args) => {
                  if (
                    args.kind !== "import-statement" &&
                    args.kind !== "dynamic-import"
                  )
                    return;
                  selected.push(args.kind);
                  if (choice === "file")
                    return { path: target, namespace: "file" };
                  if (choice === "external")
                    return { path: url, external: true, watchFiles: [target] };
                  if (choice === "redirect")
                    return {
                      path: pathToFileURL(alternate).href,
                      external: true,
                      watchFiles: [alternate]
                    };
                }
              );
              build.onLoad(
                { filter: /scope\.mjs$/, namespace: "file" },
                loaded
              );
            }
          }
        ]
      });
      expect(watchFiles.includes(target)).toBe(choice !== "redirect");
      expect(watchFiles.includes(alternate)).toBe(choice === "redirect");
      const output = join(root, "output.mjs");
      await fs.writeFile(
        output,
        'import {createRequire} from "node:module"; const require = createRequire(import.meta.url);\n' +
          source
      );
      const runner = join(root, "verify.mjs");
      await fs.writeFile(
        runner,
        `import * as native from "./scope.mjs";
        import * as bare from "@vanilla-extract/css/fileScope";
        import {scope, dynamic} from "./output.mjs";
        const before = scope.paint(); native.change();
        console.log(JSON.stringify([bare.paint(), scope === bare, scope === await dynamic(), scope === native, before, scope.paint()]));`
      );
      expect(selected.sort()).toEqual(["dynamic-import", "import-statement"]);
      expect(loaded).toHaveBeenCalledTimes(choice === "file" ? 1 : 0);
      expect(
        JSON.parse(
          execFileSync(process.execPath, [runner], { encoding: "utf8" })
        )
      ).toEqual(
        choice === "file"
          ? ["bare", false, true, false, "blue", "blue"]
          : choice === "redirect"
            ? ["bare", false, true, false, "alternate", "alternate"]
            : ["bare", false, true, true, "red", "green"]
      );
    }
  );

  it.each(["mjs", "cjs"] as const)(
    "shares a declared mapped .%s file with its bundled relative consumer",
    async (ext) => {
      const { root } = await fixture();
      const api = "@vanilla-extract/css/fileScope",
        filePath = join(root, "owner.js"),
        name = "public." + ext,
        target = join(root, name);
      await fs.writeFile(
        join(root, "package.json"),
        JSON.stringify({
          name: "@vanilla-extract/css",
          exports: {
            "./fileScope": { import: "./" + name, require: "./scaffold.cjs" }
          }
        })
      );
      await fs.writeFile(
        join(root, "scaffold.cjs"),
        "exports.hasFileScope=()=>false;exports.setFileScope=exports.endFileScope=()=>{};"
      );
      const counter =
        'globalThis.initializations=(globalThis.initializations??0)+1;let color="pink";';
      await fs.writeFile(
        target,
        counter +
          (ext === "mjs"
            ? 'export const hasFileScope=()=>color;export const paint=()=>{color="green"};'
            : 'exports[["has","File","Scope"].join("")]=()=>color;exports.paint=()=>{color="dynamic-blue"};')
      );
      const select = vi.fn(() => ({ path: target }));
      const result = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        format: "esm",
        resolverCache: new Map(),
        resolvedImports: { [api]: target },
        plugins: [
          {
            name: "bundle-public-scope",
            setup(b) {
              b.onResolve(
                { filter: /^@vanilla-extract\/css\/fileScope$/ },
                (args) =>
                  args.kind === "import-statement" ? select() : undefined
              );
            }
          }
        ],
        contents: `import {hasFileScope as mapped,paint} from "${api}";import {hasFileScope as local} from "./${name}";const before=local();paint();export const result=[globalThis.initializations,mapped===local,before,local()];`
      });
      const output = join(root, "checked.mjs");
      await fs.writeFile(
        output,
        'import {createRequire} from "node:module";const require=createRequire(import.meta.url);\n' +
          result.source
      );
      const actual = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import {result} from ${JSON.stringify(pathToFileURL(output).href)};console.log(JSON.stringify(result));`
        ],
        { encoding: "utf8" }
      );
      expect(JSON.parse(actual)).toEqual([
        1,
        true,
        "pink",
        ext === "mjs" ? "green" : "dynamic-blue"
      ]);
      expect(select).toHaveBeenCalledTimes(1);
    }
  );

  async function publicScopeFixture(disk: string) {
    const { root } = await fixture();
    const spec = "@vanilla-extract/css/fileScope";
    const filePath = join(root, "entry.js");
    const target = join(root, "scope.mjs");
    await fs.writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "@vanilla-extract/css",
        exports: {
          "./fileScope": { import: "./scope.mjs", require: "./scope.cjs" }
        }
      })
    );
    await fs.writeFile(
      join(root, "scope.cjs"),
      "exports.hasFileScope=()=>false;exports.setFileScope=exports.endFileScope=()=>{};"
    );
    await fs.writeFile(target, disk);
    return {
      target,
      options: {
        cwd: root,
        filePath,
        originalPath: filePath,
        format: "esm" as const,
        resolverCache: new Map<string, string>(),
        resolvedImports: { [spec]: target }
      }
    };
  }

  function runMapped(output: string, entry: string, run: string, setup = "") {
    const program =
      `import {createRequire} from "node:module";const require=createRequire(${JSON.stringify(entry)});\n` +
      output;
    const url =
      "data:text/javascript;base64," + Buffer.from(program).toString("base64");
    return execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `${setup}\nconst compiled = await import(${JSON.stringify(url)});${run}`
      ],
      { encoding: "utf8" }
    );
  }

  it.each(["reader", "browser", "define"] as const)(
    "keeps a mapped ESM file in the %s child graph",
    async (mode) => {
      const { options, target } = await publicScopeFixture(
        mode === "define"
          ? "export const color=THEME;"
          : 'export const color="pink";'
      );
      const reads = vi.fn(async (file: string) =>
        file === target
          ? 'export const color="blue";'
          : fs.readFile(file, "utf8")
      );
      let metafile: esbuild.Metafile | undefined;
      const result = await compile({
        ...options,
        contents: 'export {color} from "@vanilla-extract/css/fileScope";',
        ...(mode === "reader"
          ? { readFile: reads }
          : {
              esbuild: {
                ...esbuild,
                async build(child) {
                  const built = await esbuild.build({
                    ...child,
                    define:
                      mode === "define"
                        ? { THEME: JSON.stringify("child-blue") }
                        : child.define,
                    platform: mode === "browser" ? "browser" : child.platform,
                    metafile: true
                  });
                  metafile = built.metafile;
                  return built;
                }
              }
            })
      });
      if (mode !== "reader") {
        expect(metafile).toBeDefined();
        const outputs = Object.values(metafile!.outputs);
        const input = relative(options.cwd, target).split(sep).join("/");
        expect(
          outputs.some((out) => (out.inputs[input]?.bytesInOutput ?? 0) > 0)
        ).toBe(true);
        const imports = outputs.flatMap((out) =>
          out.imports
            .filter(
              (edge) =>
                edge.external &&
                (edge.kind === "import-statement" ||
                  edge.kind === "dynamic-import")
            )
            .map((edge) => edge.path)
        );
        expect(imports).not.toContain("@vanilla-extract/css/fileScope");
        expect(imports).not.toContain(pathToFileURL(target).href);
      }
      expect(reads.mock.calls.filter(([file]) => file === target)).toHaveLength(
        mode === "reader" ? 1 : 0
      );
      expect(
        runMapped(
          result.source,
          options.filePath,
          "process.stdout.write(compiled.color)"
        )
      ).toBe({ reader: "blue", browser: "pink", define: "child-blue" }[mode]);
    }
  );

  it("keeps distinct plain and attributed mappings after a resolver declines", async () => {
    const disk = 'export const color="pink";';
    const { options, target } = await publicScopeFixture(disk);
    const url = pathToFileURL(target).href;
    const result = await compile({
      ...options,
      contents:
        'import * as scope from "@vanilla-extract/css/fileScope"; import text from "@vanilla-extract/css/fileScope" with {type:"text"}; export {scope,text};',
      plugins: [
        {
          name: "decline-mapping",
          setup(build) {
            build.onResolve({ filter: /fileScope$/ }, () => undefined);
          }
        }
      ]
    });
    expect(result.source).toContain(url);
    expect(
      JSON.parse(
        runMapped(
          result.source,
          options.filePath,
          `import * as native from ${JSON.stringify(url)};console.log(JSON.stringify([native===compiled.scope,compiled.text]));`
        )
      )
    ).toEqual([true, disk]);
  });

  it("selects the mapped session input on cold and warm requests and rejects a divergent publication", async () => {
    const disk = 'export const color="pink";';
    const { options, target } = await publicScopeFixture(disk);
    const cache = new CompilationCache();
    const builds = countNativeBuilds();
    cache.configure({ type: "memory" }, options.cwd, "mapped-session");
    const contents = 'export {color} from "@vanilla-extract/css/fileScope";';
    let previous: string | undefined;
    for (const value of [undefined, "pink", "pink", "blue", undefined]) {
      const before = builds.mock.calls.length;
      const reader = vi.fn(async (path: string) =>
        path === target
          ? Buffer.from(`export const color=${JSON.stringify(value)};`)
          : fs.readFile(path)
      );
      cache.begin(value ? reader : undefined);
      const result = await compile({ ...options, cache, contents });
      expect(result.source.includes(pathToFileURL(target).href)).toBe(
        value === undefined
      );
      expect(
        runMapped(
          result.source,
          options.filePath,
          "process.stdout.write(compiled.color)"
        )
      ).toBe(value ?? "pink");
      expect(
        reader.mock.calls.filter(([path]) => path === target)
      ).toHaveLength(value ? 1 : 0);
      if (previous === "pink" && value === "pink")
        expect(builds.mock.calls.length).toBe(before);
      previous = value;
      if (value === "blue")
        await expect(cache.end()).rejects.toThrow(
          /inputs changed during compilation/
        );
      else await cache.end();
    }
  });

  it("keeps the native CJS fileScope token or executes one transformed child implementation", async () => {
    const { root } = await fixture();
    const api = "@vanilla-extract/css/fileScope";
    const filePath = join(root, "owner.js"),
      runtime = join(root, "scope.cjs");
    await fs.writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "@vanilla-extract/css",
        exports: { "./fileScope": "./scope.cjs" }
      })
    );
    await fs.writeFile(
      runtime,
      'exports.token = {}; exports.paint = () => THEME; exports.source = "disk"; exports.setFileScope = exports.endFileScope = () => {};'
    );
    const options = {
      cwd: root,
      filePath,
      originalPath: filePath,
      format: "esm" as const,
      resolvedImports: { [api]: runtime },
      resolverCache: new Map<string, string>()
    };
    const url = pathToFileURL(runtime).href;
    const plain = await compile({
      ...options,
      contents: `import * as scope from "${api}";export {scope};`
    });
    expect(plain.watchFiles).toContain(runtime);
    expect(
      JSON.parse(
        runMapped(
          plain.source,
          filePath,
          `import * as direct from ${JSON.stringify(url)};
      globalThis.THEME="node-pink";
      console.log(JSON.stringify([compiled.scope===direct,typeof direct.token==="object" && direct.token!==null && compiled.scope.token===direct.token,compiled.scope.paint()]));`
        )
      )
    ).toEqual([true, true, "node-pink"]);

    const read = vi.fn(async (path: string) => {
      const text = await fs.readFile(path, "utf8");
      return path === runtime ? text.replace('"disk"', '"reader"') : text;
    });
    for (const overlay of [false, true]) {
      const end = vi.fn(() => undefined);
      const child = await compile({
        ...options,
        ...(overlay && { readFile: read }),
        contents: `import * as scope from "${api}"; import local from "./scope.cjs";
        export const result=[typeof scope.token==="object" && scope.token!==null && scope.token===local.token,scope.paint(),local.source];`,
        plugins: [
          {
            name: "child-theme",
            setup(b) {
              b.initialOptions.define = { THEME: JSON.stringify("child-blue") };
              b.onEnd(end);
            }
          }
        ]
      });
      expect(child.watchFiles).toContain(runtime);
      expect(
        JSON.parse(
          runMapped(
            child.source,
            filePath,
            "console.log(JSON.stringify(compiled.result));"
          )
        )
      ).toEqual([true, "child-blue", overlay ? "reader" : "disk"]);
      expect(read.mock.calls.filter(([path]) => path === runtime)).toHaveLength(
        overlay ? 1 : 0
      );
      expect(end).toHaveBeenCalledTimes(1);
    }
  });

  it("scopes a Babel-transformed CSS producer when it wins a mapped runtime redirect", async () => {
    const { root } = await fixture();
    const issuer = join(process.cwd(), "package.json");
    const filePath = join(root, "owner.js"),
      runtime = join(root, "scope.cjs"),
      producer = join(root, "producer.cjs");
    const api = "@vanilla-extract/css/fileScope";
    const fromWorkspace = `require("node:module").createRequire(${JSON.stringify(issuer)})`;
    await fs.writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "@vanilla-extract/css",
        exports: { ".": "./css.cjs", "./fileScope": "./scope.cjs" }
      })
    );
    await fs.writeFile(runtime, `module.exports=${fromWorkspace}("${api}");`);
    await fs.writeFile(
      join(root, "css.cjs"),
      `module.exports=${fromWorkspace}("@vanilla-extract/css");`
    );
    await fs.writeFile(
      producer,
      'require("@vanilla-extract/css").globalStyle(".redirect",{color:"before-babel"});exports.marker="producer";'
    );
    await fs.writeFile(
      join(root, ".babelrc.json"),
      JSON.stringify({ plugins: ["./paint.cjs"] })
    );
    await fs.writeFile(
      join(root, "paint.cjs"),
      'module.exports=()=>({visitor:{StringLiteral(p){if(p.node.value==="before-babel")p.node.value="green"}}});'
    );
    const choose = vi.fn(() => ({ path: producer }));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const result = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        format: "esm",
        contents: `export {marker} from "${api}";`,
        resolvedImports: { [api]: runtime },
        resolverCache: new Map(),
        plugins: [
          {
            name: "select-producer",
            setup(b) {
              b.initialOptions.define = { THEME: '"blue"' };
              b.onResolve({ filter: /fileScope$/ }, (args) =>
                args.importer === filePath && args.kind === "import-statement"
                  ? choose()
                  : undefined
              );
            }
          }
        ]
      });
      const setup = `import {createRequire} from "node:module"; const load=createRequire(${JSON.stringify(issuer)});
        const cssObjs=[], scopes=[];
        load("@vanilla-extract/css/adapter").setAdapter({
          appendCss(css,scope){cssObjs.push(css);scopes.push(scope.filePath)},registerClassName(){},registerComposition(){},
          markCompositionUsed(){},onEndFileScope(){},getIdentOption(){return "short"}
        });`;
      const actual = JSON.parse(
        runMapped(
          result.source,
          filePath,
          `const css=load("@vanilla-extract/css/transformCss").transformCss({
        cssObjs,localClassNames:[],composedClassLists:[],usedCompositions:[]
      }).join("");console.log(JSON.stringify([compiled.marker,scopes,css]));`,
          setup
        )
      );
      expect(actual).toEqual([
        "producer",
        ["producer.cjs"],
        expect.stringMatching(/[.]redirect\s*\{\s*color: green;/)
      ]);
      expect(result.watchFiles).toContain(producer);
      expect(choose).toHaveBeenCalledTimes(1);
    } finally {
      cwd.mockRestore();
    }
  });

  it.each(["memory", "disk"] as const)(
    "qualifies native output before %s lookup and executes opaque options and callbacks",
    async (storage) => {
      const { root } = await fixture();
      const filePath = join(root, "owner.js");
      const api = "@vanilla-extract/css/fileScope";
      await fs.writeFile(
        join(root, "package.json"),
        JSON.stringify({
          name: "@vanilla-extract/css",
          exports: { "./fileScope": "./scope.cjs" }
        })
      );
      const scope = join(root, "scope.cjs");
      await fs.writeFile(
        scope,
        "exports.flavor='stock';exports.setFileScope=exports.endFileScope=()=>{};"
      );
      const cacheDir = join(root, "cache");
      await fs.mkdir(cacheDir);
      const memory = new CompilationCache();
      const getCache = () => {
        if (storage === "memory") return memory;
        const cache = new CompilationCache();
        cache.configure(undefined, cacheDir, "child-format");
        return cache;
      };
      const options = {
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        resolvedImports: { [api]: scope },
        contents: `import {flavor} from "${api}";export const color=flavor+(typeof THEME==="undefined"?"":THEME);`
      };
      const esmFile = join(root, "result #1%.mjs");
      const cjsFile = join(root, "result #1%.cjs");
      const run = join(root, "run.mjs");
      await fs.writeFile(esmFile, "");
      await fs.writeFile(cjsFile, "");
      await fs.writeFile(
        run,
        "const output=await import(process.argv[2]);process.stdout.write(output.color ?? output.default.color);"
      );
      const execute = async (source: string, format: "esm" | "cjs") => {
        const file = format === "esm" ? esmFile : cjsFile;
        const nativeRequire =
          'import {createRequire} from "node:module";const require=createRequire(import.meta.url);';
        await fs.writeFile(
          file,
          (format === "esm" ? nativeRequire : "") + "\n" + source
        );
        return execFileSync(process.execPath, [run, pathToFileURL(file).href], {
          encoding: "utf8"
        });
      };
      const native = countNativeBuilds();
      for (const [format, count] of [
        ["esm", 1],
        ["esm", 1],
        ["cjs", 2],
        ["cjs", 2],
        ["esm", 2]
      ] as const) {
        const result = await compile({ ...options, cache: getCache(), format });
        expect(await execute(result.source, format)).toBe("stock");
        expect(native).toHaveBeenCalledTimes(count);
        if (format === "esm") expect(result.watchFiles).toContain(scope);
      }
      let format: "cjs" | "esm" = "esm";
      let color = "";
      const onEnd = vi.fn(() => {});
      const builder: typeof esbuild = {
        ...esbuild,
        build: (base) =>
          esbuild.build({
            ...base,
            format,
            define: { THEME: JSON.stringify(color) },
            plugins: [
              ...(base.plugins ?? []),
              {
                name: "observe",
                setup(build) {
                  build.onEnd(onEnd);
                }
              }
            ]
          })
      };
      for (const [next, value] of [
        ["esm", "green"],
        ["cjs", "blue"],
        ["cjs", "red"]
      ] as const) {
        onEnd.mockClear();
        format = next;
        color = value;
        const result = await compile({
          ...options,
          cache: getCache(),
          esbuild: builder,
          format: next
        });
        expect(await execute(result.source, format)).toBe("stock" + color);
        expect(onEnd).toHaveBeenCalledTimes(1);
      }
    }
  );

  it("keeps the selected ESM external when import and require have distinct targets", async () => {
    const { root } = await fixture();
    const filePath = join(root, "entry.js");
    const api = "@vanilla-extract/css/fileScope";
    await fs.writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "@vanilla-extract/css",
        exports: {
          "./fileScope": {
            module: "./library.mjs",
            import: "./import.mjs",
            require: "./require.cjs"
          }
        }
      })
    );
    const importFile = join(root, "import.mjs");
    const libraryFile = join(root, "library.mjs");
    await fs.writeFile(
      libraryFile,
      'export const flavor = "library", token = {};'
    );
    const local = join(root, "palette.ts");
    await fs.writeFile(
      importFile,
      'export const flavor = "import", token = {};'
    );
    await fs.writeFile(
      local,
      'export const flavor: string = "local", token = {};'
    );
    await fs.writeFile(
      join(root, "require.cjs"),
      'exports.flavor = "require"; exports.token = {}; exports.hasFileScope = () => false; exports.setFileScope = exports.endFileScope = () => {};'
    );
    const runner = join(root, "verify.mjs");
    await fs.writeFile(
      runner,
      `import { flavor, shared, sameMappedToken } from "./output.mjs";
      import {token} from "@vanilla-extract/css/fileScope";
      import {token as library} from "./library.mjs";
      process.stdout.write(flavor + ":" + shared(token) + ":" + shared(library) + ":" + sameMappedToken);`
    );
    for (const [mapped, flavor] of [
      [undefined, "import"],
      [createRequire(filePath).resolve(api), "require"],
      [importFile, "import"],
      [libraryFile, "library"],
      [local, "local"]
    ] as const) {
      const build = countNativeBuilds();
      const options: Parameters<typeof compile>[0] = {
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        cache: new CompilationCache(),
        contents: `import { flavor, token } from "@vanilla-extract/css/fileScope";
          const deferred = await import("@vanilla-extract/css/fileScope");
          export {flavor}; export const sameMappedToken = typeof token === "object" && token !== null && deferred.token === token && deferred.flavor === flavor; export const shared = other => token === other && deferred.token === other;`,
        resolvedImports: mapped ? { [api]: mapped } : undefined,
        format: "esm"
      };
      const output = await compile(options);
      expect((await compile(options)).source).toBe(output.source);
      expect(build).toHaveBeenCalledTimes(1);
      expect(output.watchFiles.includes(local)).toBe(mapped === local);
      await fs.writeFile(
        join(root, "output.mjs"),
        'import {createRequire} from "node:module"; const require=createRequire(import.meta.url);\n' +
          output.source
      );
      expect(
        execFileSync(process.execPath, [runner], { encoding: "utf8" })
      ).toBe(
        flavor +
          ":" +
          (flavor === "import") +
          ":" +
          (flavor === "library") +
          ":true"
      );
    }
  });

  it.each([
    ["tokens.js", "default"],
    ["tokens.mjs", "default"],
    ["tokens.tsx", "default"],
    ["tokens.js", "js"],
    ["tokens.js", undefined]
  ] as const)(
    "records the physical CSS producer for caller-loaded %s with loader %s",
    async (filename, loader) => {
      const cacheDir = join(process.cwd(), ".cache");
      await fs.mkdir(cacheDir, { recursive: true });
      const root = await fs.realpath(
        await fs.mkdtemp(join(cacheDir, "default-script-loader-"))
      );
      roots.push(root);
      await fs.writeFile(
        join(root, "package.json"),
        '{"name":"default-script-loader"}'
      );
      const filePath = join(root, "entry.ts");
      const dependency = join(root, filename);
      await fs.writeFile(dependency, "// Supplied by the loader.");
      const result = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        contents: `export { token } from "./${filename}";`,
        plugins: [
          {
            name: "load-scoped-token",
            setup(build) {
              build.onLoad({ filter: /tokens\.(?:m?js|tsx)$/ }, () => ({
                contents: `
                  import {globalStyle} from "@vanilla-extract/css";
                  import {setFileScope,endFileScope} from "@vanilla-extract/css/fileScope";
                  setFileScope(${JSON.stringify(filename)}, "default-script-loader");
                  globalStyle(".loader-token",{color:"green"});
                  endFileScope();
                  export const token${filename.endsWith(".tsx") ? ": string" : ""} = "ready";
                `,
                loader
              }));
            }
          }
        ]
      });
      const serializeCssArtifact = vi.fn(() => "");
      const evaluated = await processDefineRulesPresetRegistryFile({
        filePath,
        ...result,
        serializeCssArtifact
      });
      expect(evaluated.source).toContain("export var token = 'ready';");
      expect(serializeCssArtifact).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          origin: dependency,
          cssObjs: [
            {
              type: "global",
              selector: ".loader-token",
              rule: { color: "green" }
            }
          ]
        })
      );
    }
  );

  it("keeps a caller-loaded CSS resource with an effective non-script loader untouched", async () => {
    const { root } = await fixture();
    const filePath = join(root, "entry.ts");
    const dependency = join(root, "resource.css");
    await fs.writeFile(dependency, "unused disk contents");
    const loader: NonNullable<esbuild.BuildOptions["loader"]> = {
      ".css": "text"
    };
    const payload = ".ordinary { color: green; }";
    const result = await compile({
      cwd: root,
      filePath,
      originalPath: filePath,
      resolverCache: new Map(),
      contents: 'export {default as text} from "./resource.css";',
      loader,
      plugins: [
        {
          name: "load-css-as-text",
          setup(build) {
            const loader: esbuild.Loader = "default";
            build.onLoad({ filter: /resource\.css$/ }, () => ({
              loader,
              contents: payload
            }));
          }
        }
      ]
    });
    const module = { exports: {} as { text?: string } };
    runInNewContext(result.source, {
      module,
      exports: module.exports,
      require: () => vanillaFileScope
    });
    expect(module.exports.text).toBe(payload);
    expect(result.cssScopeOrigins).not.toContainEqual(
      expect.objectContaining({ origin: dependency })
    );
  });

  it("parses sloppy CommonJS output using its emitted grammar", async () => {
    const { root } = await fixture();
    const filePath = join(root, "entry.cjs");
    const result = await compile({
      cwd: root,
      filePath,
      originalPath: filePath,
      resolverCache: new Map(),
      contents: `with ({answer:42}) { module.exports.answer=answer; }`
    });
    const module = { exports: {} as { answer?: number } };
    runInNewContext(result.source, {
      module,
      exports: module.exports,
      require: () => vanillaFileScope
    });
    expect(module.exports.answer).toBe(42);
  });

  it.each([false, true])(
    "keeps host-resolved entry imports out of dependency-local resolution (dependencyGraph: %s)",
    async (dependencyGraph) => {
      const { root } = await fixture();
      const dependency = join(root, "dependency");
      const nestedPackage = join(dependency, "node_modules", "shared");
      const appModule = join(root, "app-shared.ts");

      await fs.mkdir(nestedPackage, { recursive: true });
      await fs.writeFile(appModule, 'export const value = "app";');
      await fs.writeFile(
        join(nestedPackage, "package.json"),
        '{"name":"shared","main":"index.js"}'
      );
      await fs.writeFile(
        join(nestedPackage, "index.js"),
        'exports.value = "dependency";'
      );
      await fs.writeFile(
        join(dependency, "index.ts"),
        'export { value } from "shared";'
      );

      const compiled = await compile({
        cwd: root,
        filePath: join(root, "entry.ts"),
        originalPath: join(root, "entry.ts"),
        resolverCache: new Map(),
        contents: `import { value as app } from "shared";
        import { value as dependency } from "./dependency/index.ts";
        export const values = [app, dependency];`,
        resolvedImports: { shared: appModule },
        dependencyGraph
      });
      const module = { exports: {} as { values: string[] } };

      runInNewContext(compiled.source, {
        module,
        exports: module.exports,
        require(id: string) {
          if (id === "@vanilla-extract/css/fileScope") return vanillaFileScope;
          throw new Error(`Unexpected dependency: ${id}`);
        }
      });

      expect(module.exports.values).toEqual(["app", "dependency"]);
      expect(compiled.watchFiles).toContain(appModule);
      expect(compiled.watchFiles).toContain(join(nestedPackage, "index.js"));
    }
  );

  it("keeps the entry mapping out of a virtual module with the same filename", async () => {
    const { root } = await fixture();
    const filePath = join(root, "owner.js");
    const red = join(root, "red.js");
    const blue = join(root, "blue.js");
    await fs.writeFile(red, 'export default "red";');
    await fs.writeFile(blue, 'export default "blue";');
    const result = await compile({
      cwd: root,
      filePath,
      originalPath: filePath,
      resolverCache: new Map(),
      contents:
        'import owner from "palette"; import view from "themed-view"; export const colors = [owner, view];',
      resolvedImports: { palette: red },
      plugins: [
        {
          name: "themed-view",
          setup(build) {
            build.onResolve({ filter: /^themed-view$/ }, () => ({
              path: filePath,
              namespace: "view"
            }));
            build.onLoad({ filter: /.*/, namespace: "view" }, () => ({
              contents: 'export {default} from "palette";',
              resolveDir: root
            }));
            build.onResolve({ filter: /^palette$/, namespace: "view" }, () => ({
              path: blue
            }));
          }
        }
      ]
    });
    const module = { exports: {} as { colors: string[] } };
    runInNewContext(result.source, {
      module,
      exports: module.exports,
      require: () => vanillaFileScope
    });
    expect(module.exports.colors).toEqual(["red", "blue"]);
    expect(result.watchFiles).toEqual(expect.arrayContaining([red, blue]));
  });

  it("resolves a query for the host's mapped fileScope without executing the module", async () => {
    const { root } = await fixture();
    const filePath = join(root, "entry.js");
    const api = "@vanilla-extract/css/fileScope";
    const target = join(root, "selected.cjs");
    const marker = join(root, "executed.txt");
    await fs.writeFile(
      target,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "selected"); exports.marker = "scope";`
    );
    const { source } = await compile({
      cwd: root,
      filePath,
      originalPath: filePath,
      resolverCache: new Map(),
      contents: `exports.path = require.resolve("@vanilla-extract/css/fileScope");`,
      resolvedImports: { [api]: target }
    });
    const module = { exports: {} as { path: string } };
    const require = Object.assign(vi.fn(), {
      resolve: createRequire(filePath).resolve
    });
    runInNewContext(source, { module, exports: module.exports, require });
    expect(module.exports.path).toBe(target);
    expect(require).not.toHaveBeenCalled();
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(createRequire(filePath)(target).marker).toBe("scope");
    expect(await fs.readFile(marker, "utf8")).toBe("selected");
  });

  it("executes the exact entry fileScope mapping and watches its implementation", async () => {
    const { root } = await fixture();
    const filePath = join(root, "entry.ts");
    const target = join(root, "mapped-scope.cjs");
    const writeScope = (flavor: string) =>
      fs.writeFile(
        target,
        `exports.readVariant = () => ${JSON.stringify(flavor)}; exports.hasFileScope = () => false; exports.setFileScope = exports.endFileScope = () => {};`
      );
    await writeScope("host");
    const build = countNativeBuilds();
    const options = {
      cache: new CompilationCache(),
      esbuild: { ...esbuild, build },
      cwd: root,
      filePath,
      originalPath: filePath,
      resolverCache: new Map<string, string>(),
      contents: `const scope = require("@vanilla-extract/css/fileScope");
        exports.flavor = scope.readVariant?.() ?? "native";`,
      resolvedImports: { "@vanilla-extract/css/fileScope": target }
    };
    const readFlavor = async () => {
      const result = await compile(options);
      const module = { exports: {} as { flavor: string } };
      runInNewContext(result.source, {
        module,
        exports: module.exports,
        require: () => vanillaFileScope
      });
      expect(result.watchFiles).toContain(target);
      return module.exports.flavor;
    };
    expect(await readFlavor()).toBe("host");
    expect(await readFlavor()).toBe("host");
    expect(build).toHaveBeenCalledTimes(1);
    await writeScope("updated");
    expect(await readFlavor()).toBe("updated");
    expect(build).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "reuses the official mapped CJS facade and updates its CSS on a palette change (persistent: %s)",
    async (persistent) => {
      const cacheDir = join(process.cwd(), ".cache");
      await fs.mkdir(cacheDir, { recursive: true });
      const root = await fs.mkdtemp(join(cacheDir, "official-file-scope-"));
      roots.push(root);
      await fs.writeFile(
        join(root, "package.json"),
        '{"name":"official-scope"}'
      );
      const filePath = join(root, "entry.js");
      const api = "@vanilla-extract/css/fileScope";
      const cache = new CompilationCache();
      const palette = join(root, "palette.js");
      const writePalette = (color: string) =>
        fs.writeFile(palette, "export const color = " + JSON.stringify(color));
      await writePalette("green");
      const build = countNativeBuilds();
      const options = {
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        esbuild: { ...esbuild, build },
        contents: `const scope = require("@vanilla-extract/css/fileScope");
        const { style } = require("@vanilla-extract/css");
        scope.setFileScope("theme.css.ts", "official-scope");
        exports.cls = style({ color: require("./palette.js").color });
        scope.endFileScope();`,
        resolvedImports: { [api]: createRequire(filePath).resolve(api) }
      };
      const assertMapped = async (color: string) => {
        const current = persistent ? new CompilationCache() : cache;
        if (persistent)
          current.configure(undefined, join(root, "cache"), "official-scope");
        const result = await compile({ ...options, cache: current });
        const artifact = vi.fn(() => "");
        await processDefineRulesPresetRegistryFile({
          ...result,
          filePath,
          serializeCssArtifact: artifact
        });
        expect(artifact).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            origin: filePath,
            cssObjs: expect.arrayContaining([
              expect.objectContaining({ rule: { color } })
            ])
          })
        );
      };
      await assertMapped("green");
      await assertMapped("green");
      expect(build).toHaveBeenCalledTimes(1);
      await writePalette("blue");
      await assertMapped("blue");
      await assertMapped("blue");
      expect(build).toHaveBeenCalledTimes(2);
    }
  );

  it("revalidates an entry mapping retargeted between the installed API and a local module", async () => {
    const { root } = await fixture();
    const api = "@vanilla-extract/css/fileScope";
    const filePath = join(root, "entry.js");
    const issuer = createRequire(filePath);
    // Unpack the installed package for a native symlink. The fixture issuer
    // resolves its fileScope self-reference through the real package exports.
    const manifest = createRequire(join(process.cwd(), "package.json")).resolve(
      "@vanilla-extract/css/package.json"
    );
    await fs.cp(dirname(manifest), root, { recursive: true });
    const official = issuer.resolve(api);
    const local = join(root, "theme.cjs");
    await fs.writeFile(local, 'exports.flavor = "local";');
    const mapping = join(root, "selected.cjs");
    const build = countNativeBuilds();
    const options = {
      cwd: root,
      filePath,
      originalPath: filePath,
      cache: new CompilationCache(),
      resolverCache: new Map(),
      esbuild: { ...esbuild, build },
      contents: `exports.flavor = require("@vanilla-extract/css/fileScope").flavor;`,
      resolvedImports: { [api]: mapping }
    };
    let builds = 0;
    for (const target of [official, local, official]) {
      if (builds) await fs.unlink(mapping);
      await fs.symlink(target, mapping);
      builds++;
      for (let use = 0; use < 2; use++) {
        const { source, watchFiles } = await compile(options);
        const module = { exports: {} as { flavor: string } };
        const load = vi.fn((name: string) => {
          expect(name).toBe(api);
          return { ...vanillaFileScope, flavor: "official" };
        });
        runInNewContext(source, {
          module,
          exports: module.exports,
          require: load
        });
        expect(module.exports.flavor).toBe(
          target === official ? "official" : "local"
        );
        if (target === official) expect(load).toHaveBeenCalledWith(api);
        expect(watchFiles.includes(local)).toBe(target === local);
        expect(build).toHaveBeenCalledTimes(builds);
      }
    }
  });

  it.each([
    ["no alias", undefined, undefined],
    ["exact", { "@vanilla-extract/css/fileScope": "scope-shim" }, "scope-shim"],
    [
      "package prefix",
      { "@vanilla-extract/css": "scope-shim" },
      "scope-shim/fileScope"
    ],
    [
      "identity exact before package",
      {
        "@vanilla-extract/css": "scope-shim",
        "@vanilla-extract/css/fileScope": "@vanilla-extract/css/fileScope"
      },
      undefined
    ],
    [
      "exact before another package target",
      {
        "@vanilla-extract/css": "other-scope",
        "@vanilla-extract/css/fileScope": "scope-shim"
      },
      "scope-shim"
    ]
  ] as const)(
    "preserves esbuild's native fileScope alias choice (%s)",
    async (_mode, alias, target) => {
      const { root } = await fixture();
      const filePath = join(root, "entry.js");
      const result = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        contents: `
          const scope = require("@vanilla-extract/css/fileScope");
          export const flavor = scope.readVariant?.() ?? "native";
        `,
        externals: ["scope-shim", "other-scope"],
        esbuild: {
          ...esbuild,
          build: (options) => esbuild.build({ ...options, alias })
        }
      });
      const module = { exports: {} as { flavor?: string } };
      const load = vi.fn((id: string) =>
        target && id === target
          ? { ...vanillaFileScope, readVariant: () => "mapped" }
          : vanillaFileScope
      );
      runInNewContext(result.source, {
        module,
        exports: module.exports,
        require: load
      });
      expect(module.exports.flavor).toBe(target ? "mapped" : "native");
      expect(load).toHaveBeenCalledExactlyOnceWith(
        target ?? "@vanilla-extract/css/fileScope"
      );
      if (target) {
        expect(result.source).not.toContain("mincho:css-scope-runtime:");
      } else {
        expect(result.source).toContain("mincho:css-scope-runtime:");
      }
    }
  );

  it("preserves caller fileScope resolver selection in direct execution", async () => {
    const { root } = await fixture();
    const selected = vi.fn();
    const result = await compile({
      cwd: root,
      filePath: join(root, "entry.js"),
      originalPath: join(root, "entry.js"),
      resolverCache: new Map(),
      contents: `const scope=require('@vanilla-extract/css/fileScope');export const selected=scope.getFileScope().filePath;`,
      plugins: [
        {
          name: "caller-file-scope",
          setup(build) {
            build.onResolve(
              { filter: /^@vanilla-extract\/css\/fileScope$/ },
              () => {
                selected();
                return { path: "caller-owned-scope", external: true };
              }
            );
          }
        }
      ]
    });
    const module = { exports: {} as { selected: string } };
    runInNewContext(result.source, {
      module,
      exports: module.exports,
      require(id: string) {
        if (id === "caller-owned-scope")
          return { getFileScope: () => ({ filePath: "caller-selected" }) };
        throw new Error("Unexpected " + id);
      }
    });
    expect(selected).toHaveBeenCalledOnce();
    expect(module.exports.selected).toBe("caller-selected");
  });

  it("does not grant artifact authority to a caller-overridden fileScope API", async () => {
    await fs.mkdir(join(process.cwd(), ".cache"), { recursive: true });
    const root = await fs.mkdtemp(
      join(process.cwd(), ".cache/override-scope-")
    );
    roots.push(root);
    await fs.writeFile(join(root, "package.json"), '{"name":"scope-override"}');
    const alternate = join(root, "alternate-scope.cjs");
    await fs.writeFile(
      alternate,
      'module.exports = require("@vanilla-extract/css/fileScope");'
    );
    const filePath = join(root, "entry.js");
    const selected = vi.fn();
    const result = await compile({
      cwd: root,
      filePath,
      originalPath: filePath,
      resolverCache: new Map(),
      contents: `const scope=require('@vanilla-extract/css/fileScope');const {style}=require('@vanilla-extract/css');scope.setFileScope('custom.css.ts','custom');exports.cls=style({color:'red'});scope.endFileScope();`,
      plugins: [
        {
          name: "caller-file-scope",
          setup(build) {
            build.onResolve(
              { filter: /^@vanilla-extract\/css\/fileScope$/ },
              () => {
                selected();
                return { path: alternate, external: true };
              }
            );
          }
        }
      ]
    });
    const artifact = vi.fn(() => "");
    await expect(
      processDefineRulesPresetRegistryFile({
        filePath,
        source: result.source,
        cssScopeOrigins: result.cssScopeOrigins,
        serializeCssArtifact: artifact
      })
    ).rejects.toThrow("Missing CSS scope provenance");
    expect(selected).toHaveBeenCalledOnce();
    expect(artifact).not.toHaveBeenCalled();
  });

  it("loads generated dependencies outside a named package", async () => {
    const { root } = await fixture();
    const generated = await fs.mkdtemp(join(tmpdir(), "mincho-generated-"));
    roots.push(generated);
    const dependency = join(generated, "tokens.ts");
    await fs.writeFile(
      join(root, "color.ts"),
      'export const color = "royalblue";'
    );

    const compiled = await compile({
      cwd: root,
      filePath: join(root, "entry.ts"),
      originalPath: join(root, "entry.ts"),
      contents: 'export { value } from "virtual:tokens";',
      // Control the absence contract instead of inheriting /tmp's ancestors.
      readPackageFile: async (path) =>
        path === join(root, "package.json")
          ? fs.readFile(path, "utf8")
          : undefined,
      resolverCache: new Map(),
      plugins: [
        {
          name: "generated-tokens",
          setup(build) {
            build.onResolve({ filter: /^virtual:tokens$/ }, () => ({
              path: dependency,
              namespace: "file"
            }));
            build.onLoad({ filter: /tokens\.ts$/ }, () => ({
              contents:
                'import { color } from "./color.ts"; export const value: string = color;',
              loader: "ts",
              resolveDir: root
            }));
          }
        }
      ]
    });
    const module = { exports: {} as { value: string } };
    runInNewContext(compiled.source, {
      module,
      exports: module.exports,
      require(id: string) {
        if (id === "@vanilla-extract/css/fileScope") return vanillaFileScope;
        throw new Error(`Unexpected dependency: ${id}`);
      }
    });

    expect(module.exports.value).toBe("royalblue");
    expect(compiled.source).toContain(
      JSON.stringify(
        relative(root, dependency)
          .split(sep)
          .map((segment) =>
            segment === ".." ? "%2E%2E" : encodeURIComponent(segment)
          )
          .join("/")
      )
    );
    expect(vanillaFileScope.hasFileScope()).toBe(false);
  });

  it.each(["tsx", undefined] as const)(
    "scopes and transforms caller contents with loader %s",
    async (loader) => {
      const { root, dependency } = await fixture();
      const resolveDir = join(root, "loaded");
      await fs.mkdir(resolveDir);
      await fs.writeFile(
        join(resolveDir, "color.ts"),
        'export const color = "red";'
      );
      const pluginData = { loaded: true };
      const resolved = vi.fn();
      const skipped = vi.fn();
      const contents = `import { styled } from "@mincho-js/react";
      import { color } from "./color.ts";
      export const Box = styled("div", { color });
      ${loader ? 'export const view = <div title="loaded" />;' : ""}`;

      const compiled = await compile({
        cwd: root,
        filePath: join(root, "entry.tsx"),
        originalPath: join(root, "entry.tsx"),
        contents: 'export { Box } from "./dependency.custom";',
        resolverCache: new Map(),
        externals: ["@mincho-js/react", "@mincho-js/react/runtime"],
        loader: { ".custom": "text" },
        plugins: [
          {
            name: "caller-loader",
            async setup(build) {
              await Promise.resolve();
              build.onLoad(
                { filter: /\.custom$/, namespace: "file" },
                () => undefined
              );
              build.onLoad({ filter: /\.custom$/, namespace: "file" }, () => ({
                contents: loader
                  ? new TextEncoder().encode(contents)
                  : contents,
                ...(loader ? { loader } : {}),
                resolveDir,
                pluginData
              }));
              build.onLoad({ filter: /\.custom$/, namespace: "file" }, skipped);
              build.onResolve({ filter: /^\.\/color\.ts$/ }, (args) => {
                resolved(args.pluginData);
                return undefined;
              });
            }
          }
        ]
      });

      expect(compiled.source).toContain(
        JSON.stringify(relative(root, dependency))
      );
      expect(compiled.source).toContain("$$styled");
      expect(compiled.source).toContain('var color = "red"');
      expect(compiled.watchFiles).toContain(dependency);
      expect(compiled.watchFiles).toContain(join(resolveDir, "color.ts"));
      expect(resolved).toHaveBeenCalledWith(pluginData);
      expect(skipped).not.toHaveBeenCalled();
    }
  );

  it.each([
    {
      namespace: "file",
      loader: "text",
      contents: "raw non-JavaScript contents"
    },
    {
      namespace: "virtual",
      loader: "js",
      contents: 'export default "virtual contents";'
    }
  ] as const)(
    "preserves $namespace contents with the $loader loader",
    async ({ namespace, loader, contents }) => {
      const { root, dependency } = await fixture();
      const compiled = await compile({
        cwd: root,
        filePath: join(root, "entry.tsx"),
        originalPath: join(root, "entry.tsx"),
        contents: 'export { default } from "./dependency.custom";',
        resolverCache: new Map(),
        plugins: [
          {
            name: "caller-loader",
            setup(build) {
              build.onResolve({ filter: /\.custom$/ }, () => ({
                path: dependency,
                namespace
              }));
              build.onLoad({ filter: /\.custom$/, namespace }, () => ({
                contents,
                loader,
                resolveDir: dirname(dependency)
              }));
            }
          }
        ]
      });
      expect(compiled.source).toContain(
        namespace === "file" ? contents : "virtual contents"
      );
      expect(
        compiled.cssScopeOrigins.some((entry) => entry.origin === dependency)
      ).toBe(false);
      expect(compiled.source).not.toContain(
        JSON.stringify(relative(root, dependency))
      );
    }
  );
});

describe("CommonJS dependencies in child compilation", () => {
  function evaluate(source: string) {
    const events: string[] = [];
    const module = {
      exports: {} as {
        load?: () => void;
        value?: string;
        visits?: string;
        tag?: string;
      }
    };
    runInNewContext(source, {
      module,
      exports: module.exports,
      events,
      require(id: string) {
        if (id === "@vanilla-extract/css/fileScope")
          return {
            setFileScope() {},
            endFileScope() {},
            hasFileScope: () => false,
            getAndIncrementRefCounter: () => 0
          };
        if (id === "lazy-package") {
          events.push("lazy");
          return {};
        }
        throw new Error(`Unexpected dependency: ${id}`);
      }
    });

    return { events, exports: module.exports };
  }

  it.each(["dependency.component", "dependency.custom.ts"])(
    "executes the configured JSX loader for scoped %s dependencies",
    async (name) => {
      const { root } = await fixture();
      const child = join(root, name);
      await fs.writeFile(child, 'export const tag = "disk";');
      const filePath = join(root, "entry.ts");
      const readFile = vi.fn(async (file: string) =>
        file === child
          ? "const React = {createElement: tag => tag}; export const tag = <received />;"
          : fs.readFile(file, "utf8")
      );
      const output = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        contents: 'export {tag} from "./' + name + '";',
        readFile,
        loader: { ".component": "jsx", ".custom.ts": "jsx" }
      });
      expect(readFile).toHaveBeenCalledWith(child);
      expect(evaluate(output.source).exports.tag).toBe("received");
      expect(output.watchFiles).toContain(child);
    }
  );

  it.each([false, true])(
    "keeps preset visitation and emitted values across shared syntax (own pass=%s)",
    async (ownPass) => {
      const { root } = await fixture();
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      try {
        const filePath = join(root, "owner.ts");
        const log = join(root, "visits.txt");
        await fs.writeFile(
          join(root, "palette.js"),
          'export const value="seed"; export const visits="start";'
        );
        await fs.writeFile(
          join(root, "babel.config.cjs"),
          `
        const log = phase => require("node:fs").appendFileSync(${JSON.stringify(log)}, phase+" ");
        const preset = label => () => ({plugins:[() => ({visitor:{
          Program:{ enter(){ log("+"+label) }, exit(){ log("-"+label) } },
          StringLiteral(path){ if(path.node.value.startsWith("seed")) { log(label); path.node.value += label } }
        }})]});
        module.exports={overrides:[{test: filename=>filename?.endsWith("palette.js"),
          wrapPluginVisitorMethod(key,type,fn) {
            return function(...args) {
              const result=fn.apply(this,args);
              if(type==="exit" && args[0].isProgram()) {
                const entry=args[0].node.body.find(s=>s.declaration?.declarations?.[0]?.id.name==="visits");
                if(entry) entry.declaration.declarations[0].init.value+="|"+key;
              }
              return result;
            }
          },
          passPerPreset:${ownPass}, presets:[preset("A"),preset("B")]}]};
      `
        );
        let originalVisits: unknown;
        for (const parserPlugins of [[], ["decorators-legacy"]] as const) {
          await fs.writeFile(log, "");
          const result = await compile({
            cwd: root,
            filePath,
            originalPath: filePath,
            resolverCache: new Map(),
            contents: 'export {value,visits} from "./palette.js";',
            parserPlugins: [...parserPlugins]
          });
          const output = evaluate(result.source).exports;
          expect(output.visits).toMatch(/^start[|]/);
          if (!parserPlugins.length) originalVisits = output.visits;
          else expect(output.visits).toBe(originalVisits);
          expect(output.value).toBe(ownPass ? "seedAB" : "seedBA");
          expect((await fs.readFile(log, "utf8")).trim()).toBe(
            ownPass ? "+A A -A +B B -B" : "+B +A B A -B -A"
          );
        }
      } finally {
        cwd.mockRestore();
      }
    }
  );

  it("preserves statements before a late CommonJS dependency", async () => {
    const { root } = await fixture();
    await fs.writeFile(
      join(root, "dependency.cjs"),
      'exports.value = events.join(",");'
    );

    const compiled = await compile({
      filePath: join(root, "entry.cjs"),
      originalPath: join(root, "entry.cjs"),
      contents:
        'events.push("ready"); module.exports = require("./dependency.cjs");',
      cwd: root,
      resolverCache: new Map()
    });

    expect(evaluate(compiled.source).exports.value).toBe("ready");
  });

  it.each([false, true])(
    "restores parent identifiers across nested and repeated CommonJS dependencies (pre-scoped: %s)",
    async (prescoped) => {
      const { root } = await fixture();
      const entry = join(root, "entry.cjs");
      const child = join(root, "child.cjs");
      const styles = `const { style } = require("@vanilla-extract/css");
      exports.first = style({color: "red"});
      exports.second = style({color: "blue"});
      exports.third = style({color: "green"});`;

      const childSource = styles.replace(
        "exports.second =",
        'exports.grandchild = require("./grandchild.cjs"); exports.second ='
      );
      await fs.writeFile(join(root, "grandchild.cjs"), styles);
      await fs.writeFile(
        child,
        prescoped
          ? addFileScope({
              source: childSource,
              filePath: child,
              rootPath: root,
              packageName: "child-fixture"
            })
          : childSource
      );

      async function run(file: string, contents: string) {
        const compiled = await compile({
          filePath: file,
          originalPath: file,
          contents,
          cwd: root,
          resolverCache: new Map()
        });
        const module = { exports: {} as Record<string, unknown> };
        runInNewContext(compiled.source, {
          module,
          exports: module.exports,
          require(id: string) {
            if (id === "@vanilla-extract/css") return vanillaCss;
            if (id === "@vanilla-extract/css/fileScope")
              return vanillaFileScope;
            throw new Error(`Unexpected dependency: ${id}`);
          }
        });
        expect(vanillaFileScope.hasFileScope()).toBe(false);
        expect(vanillaFileScope.getAndIncrementRefCounter()).toBe(0);

        return module.exports;
      }

      const expectedEntry = await run(entry, styles);
      const expectedChild = await run(child, styles);
      const result = await run(
        entry,
        styles
          .replace(
            "exports.second =",
            'const fileScope = 1, parentCounter = 2, index = 3; exports.child = require("./child.cjs"); exports.second ='
          )
          .replace(
            "exports.third =",
            'exports.repeated = require("./child.cjs"); exports.locals = [fileScope, parentCounter, index]; exports.third ='
          )
      );

      expect(result).toMatchObject(expectedEntry);
      expect(result.child).toMatchObject(expectedChild);
      expect(result.repeated).toBe(result.child);
      expect(result.locals).toEqual([1, 2, 3]);
    }
  );

  it("leaves tsconfig-enabled entry syntax for esbuild", async () => {
    const { root } = await fixture();
    await fs.writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { experimentalDecorators: true } })
    );
    const compiled = await compile({
      filePath: join(root, "entry.ts"),
      originalPath: join(root, "entry.ts"),
      contents: `
        require("lazy-package");
        function mark(_target: unknown, _key: unknown, index: number) {
          events.push(String(index));
        }
        class Example { constructor(@mark value: string) {} }
        exports.value = new Example("ok").constructor.name;
      `,
      cwd: root,
      resolverCache: new Map(),
      externals: ["lazy-package"],
      plugins: [
        {
          name: "project-tsconfig",
          setup(build) {
            build.initialOptions.tsconfig = join(root, "tsconfig.json");
          }
        }
      ]
    });
    const result = evaluate(compiled.source);

    expect(result.exports.value).toBe("Example");
    expect(result.events).toEqual(["lazy", "0"]);
  });

  it.each([
    { kind: "file", dependencyGraph: false },
    { kind: "file", dependencyGraph: true },
    { kind: "caller-loader", dependencyGraph: false },
    { kind: "caller-loader", dependencyGraph: true }
  ])(
    "forwards configured decorator syntax through $kind dependencies (dependencyGraph=$dependencyGraph)",
    async ({ kind, dependencyGraph }) => {
      const { root } = await fixture();
      const dependency = join(
        root,
        kind === "file" ? "decorated.ts" : "decorated.custom"
      );
      const contents = `
        const events: string[] = [];
        function sealed(value: typeof Factory) {
          events.push("decorated");
          return value;
        }
        export @sealed class Factory {
          static marker: string = "original";
        }
        export const value = events.join(",");
      `;
      await fs.writeFile(
        dependency,
        kind === "file" ? contents : 'export const value = "disk";'
      );
      const options = {
        filePath: join(root, "entry.ts"),
        originalPath: join(root, "entry.ts"),
        contents: `export { value } from ${JSON.stringify(dependency)};`,
        cwd: root,
        resolverCache: new Map<string, string>(),
        dependencyGraph,
        parserPlugins: [
          ["decorators", { decoratorsBeforeExport: false }]
        ] as NonNullable<TransformOptions["parserOpts"]>["plugins"]
      };
      const compiled = await compile({
        ...options,
        plugins:
          kind === "caller-loader"
            ? [
                {
                  name: "decorated-typescript",
                  setup(build) {
                    build.onLoad({ filter: /decorated\.custom$/ }, () => ({
                      contents,
                      loader: "ts"
                    }));
                  }
                }
              ]
            : []
      });

      expect(evaluate(compiled.source).exports.value).toBe("decorated");
      expect(compiled.watchFiles).toContain(dependency);
    }
  );

  it.each([false, true])(
    "honors the child Babel TypeScript preset in .js with an owner JSX flag (isTSX: %s)",
    async (isTSX) => {
      const { root } = await fixture();
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      try {
        await fs.writeFile(
          join(root, "babel.config.cjs"),
          `module.exports = { overrides: [{
          test: filename => filename?.endsWith("palette.js"),
          presets: [[${JSON.stringify(typescriptPresetPath)}, { allExtensions: true, isTSX: ${isTSX} }]],
          plugins: [({ types }) => ({ visitor: {
            JSXElement(path) { path.replaceWith(types.stringLiteral(path.node.openingElement.name.name)); }
          } })]
        }] };`
        );
        await fs.writeFile(
          join(root, "palette.js"),
          "export const value = " +
            (isTSX ? "<blue />" : '<string>"blue"') +
            ";"
        );
        const filePath = join(root, "owner.tsx");
        for (const parserPlugins of [[], ["jsx" as const]]) {
          const result = await compile({
            cwd: root,
            filePath,
            originalPath: filePath,
            resolverCache: new Map(),
            contents: 'export { value } from "./palette.js";',
            parserPlugins
          });
          expect(evaluate(result.source).exports.value).toBe("blue");
        }
      } finally {
        cwd.mockRestore();
      }
    }
  );

  it.each([
    ["importAssertions", false],
    ["deprecatedImportAssert", true]
  ] as const)(
    "preserves the child's %s import AST and emitted value",
    async (syntax, ownPass) => {
      const { root } = await fixture();
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      try {
        const filePath = join(root, "owner.tsx");
        const child = join(root, "palette.js");
        await fs.writeFile(
          child,
          'import color from "./tokens.json" assert {type:"json"}; export {color};'
        );
        await fs.writeFile(
          join(root, "babel.config.cjs"),
          `module.exports={overrides:[{
        test: /palette[.]js$/, passPerPreset: ${ownPass},
        presets:[()=>({plugins:[({types:t})=>({
          manipulateOptions(opts,p) {
            ${
              syntax === "importAssertions"
                ? 'p.plugins.push("importAssertions");'
                : 'opts.generatorOpts.importAttributesKeyword ??= "with"; p.plugins.push("deprecatedImportAssert", ["importAttributes", {deprecatedAssertSyntax:true}]);'
            }
          },
          visitor:{ImportDeclaration(path){
            const attrs=path.node.${syntax === "importAssertions" ? "assertions" : "attributes"};
            if(attrs?.[0]?.value.value !== "json") throw Error("wrong import AST");
            path.replaceWith(t.variableDeclaration("const", [t.variableDeclarator(t.identifier("color"),t.stringLiteral("blue"))]));
          }}
        })]})]
      }]}`
        );
        const built = await compile({
          cwd: root,
          filePath,
          originalPath: filePath,
          resolverCache: new Map(),
          contents: 'export {color as value} from "./palette.js";',
          parserPlugins:
            syntax === "importAssertions"
              ? [
                  "deprecatedImportAssert",
                  ["importAttributes", { deprecatedAssertSyntax: true }]
                ]
              : ["importAssertions"]
        });
        expect(evaluate(built.source).exports.value).toBe("blue");
        expect(built.watchFiles).toContain(child);
      } finally {
        cwd.mockRestore();
      }
    }
  );

  it.each([
    [
      "v8intrinsic",
      "placeholders",
      "export const value = %Paint()",
      'CallExpression(p){if(p.node.callee.type==="V8IntrinsicIdentifier" && p.node.callee.name==="Paint") p.replaceWith(t.stringLiteral("blue"));}'
    ],
    [
      "placeholders",
      "v8intrinsic",
      "export const value = %%COLOR%%",
      'Placeholder(p){if(p.node.name.name==="COLOR") p.replaceWith(t.stringLiteral("blue"));}'
    ],
    [
      "moduleAttributes",
      "deprecatedImportAssert",
      'import value from "./unused" with type: "json"; export {value};',
      undefined
    ],
    [
      "deprecatedImportAssert",
      "moduleAttributes",
      'import value from "./unused" assert { type: "json" }; export {value};',
      undefined
    ]
  ] as const)(
    "keeps %s child syntax with %s on the owner",
    async (child, owner, source, visitor) => {
      const { root } = await fixture();
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      try {
        const filePath = join(root, "owner.tsx");
        const syntax = (
          flag: typeof child | typeof owner
        ): NonNullable<
          NonNullable<TransformOptions["parserOpts"]>["plugins"]
        >[number] =>
          flag === "moduleAttributes" ? [flag, { version: "may-2020" }] : flag;
        const lowerImport = `ImportDeclaration(p) {
          if (p.node.attributes?.some(a => a.key.name === "type" && a.value.value === "json"))
            p.replaceWith(t.variableDeclaration("const", [t.variableDeclarator(t.identifier("value"), t.stringLiteral("blue"))]));
        }`;
        await Promise.all(
          ["palette.js", "without-flag.js"].map((name) =>
            fs.writeFile(join(root, name), source)
          )
        );
        await fs.writeFile(
          join(root, "babel.config.cjs"),
          `module.exports={overrides:[
          {test:/palette[.]js$/,parserOpts:{plugins:[${JSON.stringify(syntax(child))}]}},
          {test:/(palette|without-flag)[.]js$/,plugins:[({types:t})=>({visitor:{${visitor ?? lowerImport}}})]}
        ]};`
        );
        const run = (name: string) =>
          compile({
            cwd: root,
            filePath,
            originalPath: filePath,
            resolverCache: new Map(),
            contents: `export {value} from "./${name}.js";`,
            parserPlugins: [syntax(owner)]
          });
        expect(evaluate((await run("palette")).source).exports.value).toBe(
          "blue"
        );
        await expect(run("without-flag")).rejects.toThrow(
          /unexpected token|requires enabling|deprecated|semicolon/i
        );
      } finally {
        cwd.mockRestore();
      }
    }
  );

  it.each(["flow", "typescript"] as const)(
    "uses the child Babel config for %s instead of the owner's dialect",
    async (dialect) => {
      const { root } = await fixture();
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      try {
        const isFlow = dialect === "flow";
        const dependency = join(root, "palette.js");
        await fs.writeFile(
          dependency,
          isFlow
            ? 'type Palette = {|color:string|}; export const palette: Palette = {color:"blue"};'
            : 'type Palette = {color:string}; export const palette: Palette = {color:"blue"};'
        );
        await fs.writeFile(
          join(root, "babel.config.cjs"),
          `module.exports = { overrides: [{
            test: filename => filename?.endsWith("palette.js"),
            ${isFlow ? "" : 'parserOpts: { plugins: ["typescript"] },'}
            plugins: [() => ({
              ${
                isFlow
                  ? `manipulateOptions(_options, {plugins}) {
                if (!plugins.some(p => (Array.isArray(p) ? p[0] : p) === "typescript"))
                  plugins.push("flow");
              },`
                  : ""
              }
              visitor: {
                ${isFlow ? "TypeAlias" : "TSTypeAliasDeclaration"}(path) { path.remove(); },
                Identifier(path) { path.node.typeAnnotation = null; }
              }
            })]
          }] };`
        );
        const filePath = join(root, "owner.tsx");
        const compiled = await compile({
          cwd: root,
          filePath,
          originalPath: filePath,
          resolverCache: new Map(),
          contents:
            'import { palette } from "./palette.js"; export const value = palette.color;',
          parserPlugins: ["jsx", isFlow ? "typescript" : "flow"]
        });
        expect(evaluate(compiled.source).exports.value).toBe("blue");
        expect(compiled.watchFiles).toContain(dependency);
      } finally {
        cwd.mockRestore();
      }
    }
  );

  it.each([
    [false, false, false],
    [false, true, false],
    [true, true, false],
    [true, false, true],
    [true, true, true]
  ] as const)(
    "uses child preset options before inherited decorators (own pass=%s, inherited=%s, legacy=%s)",
    async (ownPass, inherited, legacy) => {
      const { root } = await fixture();
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      try {
        const dependency = join(root, "palette.ts");
        await fs.writeFile(
          dependency,
          `const seal = (value: unknown) => value;
           ${legacy ? "@seal export" : "export @seal"} class Palette { static color = "blue"; }
           export const value = Palette.color;`
        );
        await fs.writeFile(
          join(root, "babel.config.cjs"),
          `let invocations = 0;
           module.exports = { overrides: [{
            test: filename => filename?.endsWith("palette.ts"),
            passPerPreset: ${ownPass},
            presets: [() => ({ plugins: [() => ({
              manipulateOptions(_options, parser) {
                invocations++;
                parser.plugins.push(${legacy ? '"decorators-legacy"' : '["decorators", { decoratorsBeforeExport: false }]'});
              },
              visitor: { ClassDeclaration(path) {
                if (invocations !== 1) throw new Error("child parser hook must run once");
                path.node.decorators = null;
              } }
            })] })]
           }] };`
        );
        const filePath = join(root, "owner.tsx");
        const compiled = await compile({
          cwd: root,
          filePath,
          originalPath: filePath,
          resolverCache: new Map(),
          contents: 'export { value } from "./palette.ts";',
          ...(inherited
            ? {
                parserPlugins: [
                  ["decorators", { decoratorsBeforeExport: true }]
                ]
              }
            : {})
        });
        expect(evaluate(compiled.source).exports.value).toBe("blue");
        expect(compiled.watchFiles).toContain(dependency);
      } finally {
        cwd.mockRestore();
      }
    }
  );

  it.each(["ts", "tsx", "jsx", "js"] as const)(
    "keeps the dependency's %s JSX mode with inherited decorator syntax",
    async (extension) => {
      const { root } = await fixture();
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      try {
        const suffix = `palette.${extension}`;
        const dependency = join(root, suffix);
        if (extension === "js") {
          await fs.writeFile(
            join(root, "babel.config.cjs"),
            `module.exports = { overrides: [{
              test: filename => filename?.endsWith("palette.js"),
              parserOpts: { plugins: ["jsx"] },
              plugins: [({ types }) => ({ visitor: {
                JSXElement(path) { path.replaceWith(types.stringLiteral(path.node.openingElement.name.name)); }
              } })]
            }] };`
          );
        }
        const expression =
          extension === "ts" ? '(<const>{ color: "blue" }).color' : "<blue />";
        await fs.writeFile(
          dependency,
          `const seal = value => value;
            const React = {createElement: tag => tag};
            export @seal class Palette { static color = ${expression}; }
            export const value = Palette.color;`
        );
        const filePath = join(root, "owner.tsx");
        const compiled = await compile({
          cwd: root,
          filePath,
          originalPath: filePath,
          resolverCache: new Map(),
          contents: `export { value } from "./${suffix}";`,
          parserPlugins: [
            ...(extension === "js" ? [] : ["jsx" as const]),
            ["decorators", { decoratorsBeforeExport: false }]
          ]
        });
        expect(evaluate(compiled.source).exports.value).toBe("blue");
        expect(compiled.watchFiles).toContain(dependency);
      } finally {
        cwd.mockRestore();
      }
    }
  );

  it("reports invalid entry syntax through esbuild", async () => {
    const { root } = await fixture();

    await expect(
      compile({
        filePath: join(root, "entry.ts"),
        originalPath: join(root, "entry.ts"),
        contents: 'require("lazy-package"); const value = ;',
        cwd: root,
        resolverCache: new Map(),
        externals: ["lazy-package"]
      })
    ).rejects.toThrow(/Unexpected/);
  });

  it.each(["entry", "dependency"])(
    "keeps optional and lazy requires guarded in the %s",
    async (location) => {
      const { root, dependency } = await fixture();
      const guarded = `
        try { require("missing-optional-package"); } catch {}
        exports.load = () => require("lazy-package");
        if (false) require("unreachable-package");
        class Unused { value = require("lazy-package"); }
        events.push("evaluated");
      `;
      await fs.writeFile(dependency, guarded);
      const compiled = await compile({
        filePath: join(root, "entry.cjs"),
        originalPath: join(root, "entry.cjs"),
        contents:
          location === "entry"
            ? guarded
            : 'module.exports = require("./dependency.custom");',
        cwd: root,
        resolverCache: new Map(),
        loader: { ".custom": "js" },
        externals: ["lazy-package"]
      });
      const result = evaluate(compiled.source);

      expect(result.events).toEqual(["evaluated"]);
      result.exports.load!();
      expect(result.events).toEqual(["evaluated", "lazy"]);
    }
  );

  it.each(["ts", "cts", "custom", "loaded"])(
    "parses %s dependencies with their actual TypeScript loader",
    async (extension) => {
      const { root } = await fixture();
      const dependency = join(root, `assertion.${extension}`);
      const contents =
        '// require is only a comment\nexport const value = <string>"ok";';
      await fs.writeFile(dependency, contents);
      const compiled = await compile({
        filePath: join(root, "entry.tsx"),
        originalPath: join(root, "entry.tsx"),
        contents: `export { value } from "./assertion.${extension}";`,
        cwd: root,
        resolverCache: new Map(),
        loader: { ".custom": "ts" },
        plugins:
          extension === "loaded"
            ? [
                {
                  name: "caller-typescript",
                  setup(build) {
                    build.onLoad({ filter: /\.loaded$/ }, () => ({
                      contents,
                      loader: "ts"
                    }));
                  }
                }
              ]
            : []
      });

      expect(evaluate(compiled.source).exports.value).toBe("ok");
      expect(compiled.watchFiles).toContain(dependency);
    }
  );

  it("does not resolve type-only import-equals dependencies", async () => {
    const { root } = await fixture();
    await fs.writeFile(
      join(root, "types.cts"),
      'import T = require("missing-type-package"); export const value: T = "ok";'
    );
    const compiled = await compile({
      filePath: join(root, "entry.tsx"),
      originalPath: join(root, "entry.tsx"),
      contents: 'export { value } from "./types.cts";',
      cwd: root,
      resolverCache: new Map()
    });

    expect(evaluate(compiled.source).exports.value).toBe("ok");
    expect(compiled.source).not.toContain("missing-type-package");
  });

  it("does not resolve type-only import-equals dependencies alongside JSX", async () => {
    const { root } = await fixture();
    await fs.writeFile(
      join(root, "types.tsx"),
      'import T = require("missing-type-package"); type Value = T.Member; const view = <div />; export const value = "ok";'
    );
    const compiled = await compile({
      filePath: join(root, "entry.tsx"),
      originalPath: join(root, "entry.tsx"),
      contents: 'export { value } from "./types.tsx";',
      cwd: root,
      resolverCache: new Map()
    });

    expect(evaluate(compiled.source).exports.value).toBe("ok");
    expect(compiled.source).not.toContain("missing-type-package");
  });
});

it("keeps public fileScope require.resolve external without an unused facade", async () => {
  const { root } = await fixture();
  const result = await compile({
    esbuild: {
      ...esbuild,
      build: async (options) => {
        const result = await esbuild.build(options);
        expect(result.warnings).toEqual([]);
        return result;
      }
    },
    cwd: root,
    filePath: join(root, "entry.css.js"),
    originalPath: join(root, "entry.js"),
    contents: `module.exports.path=require.resolve('@vanilla-extract/css/fileScope');`,
    resolverCache: new Map()
  });
  const resolve = vi.fn(() => "official-path");
  const requireModule = vi.fn((name) =>
    name === "@vanilla-extract/css/fileScope" ? vanillaFileScope : undefined
  );
  const module = { exports: {} as { path?: string } };
  runInNewContext(result.source, {
    module,
    exports: module.exports,
    require: Object.assign(requireModule, { resolve })
  });
  expect(module.exports.path).toBe("official-path");
  expect(resolve).toHaveBeenCalledWith("@vanilla-extract/css/fileScope");
  // This source contains no CSS authoring, so the compiler needs no wrapper.
  expect(requireModule).not.toHaveBeenCalled();
});

it.each([true, false])(
  "retains producer attribution when a caller externalizes the unchanged official API (explicit path: %s)",
  async (explicitPath) => {
    await fs.mkdir(join(process.cwd(), ".cache"), { recursive: true });
    const root = await fs.mkdtemp(
      join(process.cwd(), ".cache/external-scope-")
    );
    roots.push(root);
    await fs.writeFile(join(root, "package.json"), '{"name":"external-scope"}');
    const filePath = join(root, "entry.js");
    const observed = vi.fn();
    const result = await compile({
      cwd: root,
      filePath,
      originalPath: filePath,
      contents: `import {style} from '@vanilla-extract/css';export const value=style({color:'red'});`,
      resolverCache: new Map(),
      plugins: [
        {
          name: "public-external",
          setup(build) {
            build.onResolve(
              { filter: /^@vanilla-extract\/css\/fileScope$/ },
              (args) => {
                observed(args.importer);
                return {
                  ...(explicitPath ? { path: args.path } : {}),
                  external: true
                };
              }
            );
          }
        }
      ]
    });
    const artifacts: Array<{ origin: string }> = [];
    await processDefineRulesPresetRegistryFile({
      filePath,
      source: result.source,
      cssScopeOrigins: result.cssScopeOrigins,
      serializeCssArtifact(artifact) {
        artifacts.push(artifact);
        return "";
      }
    });
    expect(observed).toHaveBeenCalledTimes(1);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]!.origin).toBe(filePath);
  }
);

it("accepts emitted CommonJS top-level return without weakening capability checks", async () => {
  const { root } = await fixture();
  const filePath = join(root, "entry.cjs");
  const result = await compile({
    cwd: root,
    filePath,
    originalPath: filePath,
    contents: "exports.answer=42; return; exports.answer=0;",
    resolverCache: new Map(),
    plugins: [
      {
        name: "preserve-return",
        setup(build) {
          build.initialOptions.banner = { js: "if (false) return;" };
        }
      }
    ]
  });
  // Let Node apply its CommonJS wrapper in a separate process: an early
  // return may leave that process's file-scope stack open.
  const cacheDir = join(process.cwd(), ".cache");
  await fs.mkdir(cacheDir, { recursive: true });
  const outputDir = await fs.mkdtemp(join(cacheDir, "commonjs-return-"));
  roots.push(outputDir);
  const runnerPath = join(outputDir, "verify.cjs");
  await fs.writeFile(join(outputDir, "compile-output.cjs"), result.source);
  await fs.writeFile(
    runnerPath,
    'process.stdout.write(JSON.stringify(require("./compile-output.cjs").answer));'
  );
  expect(
    execFileSync(process.execPath, [runnerPath], { encoding: "utf8" })
  ).toBe("42");
});
