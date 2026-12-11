import { useCacheFixtureCwd } from "./test/cacheFixtureCwd.js";
import { promisify } from "node:util";
import { countNativeBuilds } from "./test/nativeBuild.js";
import esbuild from "esbuild";
import { processDefineRulesPresetRegistryFile } from "./defineRulesPreset.js";
import { promises as fs } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import type { TransformOptions } from "@babel/core";
import * as vanillaCss from "@vanilla-extract/css";
import * as vanillaFileScope from "@vanilla-extract/css/fileScope";
import { addFileScope } from "@vanilla-extract/integration";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compile } from "./compile.js";
import {
  compilationResolutionOptions,
  createCompileResolutionObserver,
  resolvedImportPlugin
} from "./compileResolution.js";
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

async function scopePackageDirectory(root: string, installed: boolean) {
  const dir = installed
    ? join(root, "node_modules", "@vanilla-extract", "css")
    : root;
  if (installed) await fs.mkdir(dir, { recursive: true });
  return dir;
}

it.skipIf(process.platform === "win32")(
  "watches the real file selected alongside injected define inputs",
  async () => {
    const { root } = await fixture();
    const real = join(root, "<define:PALETTE>");
    const unread = join(root, "<define:UNUSED>");
    await Promise.all([
      fs.writeFile(real, 'export default "teal"'),
      fs.writeFile(unread, 'export default "pink"')
    ]);
    const filePath = join(root, "entry.js");
    const result = await compile({
      cwd: root,
      filePath,
      originalPath: filePath,
      resolverCache: new Map(),
      contents:
        'import color from "./<define:PALETTE>"; export const colors = [color, PALETTE.accent];',
      define: { PALETTE: '{"accent":"navy"}', UNUSED: "[]" }
    });
    expect(result.watchFiles).toContain(real);
    expect(result.watchFiles).not.toContain(unread);
    const mod = { exports: {} };
    runInNewContext(result.source, {
      module: mod,
      require: createRequire(join(process.cwd(), "package.json"))
    });
    expect(mod.exports).toMatchObject({ colors: ["teal", "navy"] });
  }
);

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
      const api = "@vanilla-extract/css/fileScope";
      const target = createRequire(filePath).resolve(api);
      await fs.writeFile(
        join(root, "helper.ts"),
        `import { hasFileScope } from "@vanilla-extract/css/fileScope";
      import { globalStyle } from "@vanilla-extract/css";
      export function dependencyHasScope() { return hasFileScope(); }
      export function paint(color) { globalStyle(".shared-scope", { color }); }`
      );
      const result = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        resolvedImports: mapped ? { [api]: target } : undefined,
        contents: `
        import { hasFileScope } from "@vanilla-extract/css/fileScope";
        import { dependencyHasScope, paint } from "./helper";
        export const scoped = () => [hasFileScope(), dependencyHasScope()];
        export const paintScoped = () => paint(hasFileScope() ? "teal" : "red");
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
      if (mapped) expect(result.source).toContain(pathToFileURL(target).href);
      await fs.writeFile(join(root, "output.mjs"), result.source);
      const runner = join(root, "verify.mjs");
      await fs.writeFile(
        runner,
        `import { scoped, paintScoped } from "./output.mjs";
       import { setFileScope, endFileScope } from "@vanilla-extract/css/fileScope";
       import { setAdapter, removeAdapter } from "@vanilla-extract/css/adapter";
       import { transformCss } from "@vanilla-extract/css/transformCss";
       const closed = scoped();
       const cssObjs = [];
       export const scopes = [];
       setAdapter({ appendCss(rule, scope) { cssObjs.push(rule); scopes.push(scope); },
         onEndFileScope() {}, getIdentOption() { return "short"; } });
       setFileScope("shared.css.ts", "esm-fixture");
       export let open;
       try { open = scoped(); paintScoped(); } finally { endFileScope(); removeAdapter(); }
       export const after = scoped();
       export const css = transformCss({ cssObjs, localClassNames: [],
         composedClassLists: [], usedCompositions: [] }).join("");
       export { closed };`
      );
      expect(createRequire(filePath)(runner)).toMatchObject({
        closed: [false, false],
        open: [true, true],
        after: [false, false],
        scopes: [{ filePath: "shared.css.ts", packageName: "esm-fixture" }],
        css: expect.stringMatching(/[.]shared-scope\s*\{\s*color:\s*teal;/)
      });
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
      const packageDir = await scopePackageDirectory(root, installed);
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
      const link = join(root, "selection.mjs");
      await fs.symlink(target, link);
      const read = vi.fn(async (file: string) =>
        file === target
          ? 'export const paint=()=>"child";'
          : fs.readFile(file, "utf8")
      );
      const end = vi.fn(() => {});
      const selected: string[] = [];
      const loaded = vi.fn(() =>
        choice === "file"
          ? {
              contents: "export const paint = () => 'blue';",
              loader: "js" as const
            }
          : undefined
      );
      const { source, watchFiles } = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        resolverCache: new Map(),
        format: "esm",
        contents: `import * as scope from "${api}"; export {scope}; export const dynamic = () => import("${api}");`,
        resolvedImports: { [api]: link },
        ...((choice === "decline" || choice === "external") && {
          readFile: read
        }),
        plugins: [
          {
            name: "select-scope",
            setup(build) {
              build.onEnd(end);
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
      expect(watchFiles.includes(link)).toBe(choice === "decline");
      expect(read.mock.calls.filter(([f]) => f === target)).toHaveLength(
        choice === "decline" ? 1 : 0
      );
      expect(end).toHaveBeenCalledTimes(1);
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
      expect(loaded).toHaveBeenCalledTimes(
        choice === "file" || choice === "decline" ? 1 : 0
      );
      expect(
        JSON.parse(
          execFileSync(process.execPath, [runner], { encoding: "utf8" })
        )
      ).toEqual(
        choice === "file"
          ? ["bare", false, true, false, "blue", "blue"]
          : choice === "decline"
            ? ["bare", false, true, false, "child", "child"]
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

  async function publicScopeFixture(
    disk: string,
    installed = false,
    file = "scope.mjs"
  ) {
    const { root } = await fixture();
    const spec = "@vanilla-extract/css/fileScope";
    const filePath = join(root, "entry.js");
    const dir = await scopePackageDirectory(root, installed);
    const target = join(dir, file);
    await fs.writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "@vanilla-extract/css",
        exports: {
          "./fileScope": { import: "./" + file, require: "./scope.cjs" }
        }
      })
    );
    await fs.writeFile(
      join(dir, "scope.cjs"),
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

  it.each([
    [[], "node-addons", ""],
    [
      ["--no-addons"],
      process.features.require_module ? "module-sync" : "default",
      ""
    ],
    [
      ["--no_addons"],
      process.features.require_module ? "module-sync" : "default",
      ""
    ],
    [
      [],
      process.features.require_module ? "module-sync" : "default",
      "--no_addons"
    ],
    [["--addons"], "node-addons", "--no_addons"],
    [["--conditions=paint"], "paint", ""],
    [[], "paint", "--conditions=paint"],
    [[], "paint", '--conditions="paint"'],
    [["-C", "paint"], "paint", ""],
    [["--conditions=paint", '--title=my "build"'], "paint", ""],
    [[], "paint", String.raw`--conditions=paint --title="my \"build\""`],
    [[], "paint", String.raw`--cond"itions"=paint --title="my \"build\""`]
  ] as const)(
    "uses the launched Node conditions for public import and fresh require selection (CLI %j, expected %s, env %j)",
    async (flags, color, envFlags) => {
      const { options } = await publicScopeFixture("");
      const api = "@vanilla-extract/css/fileScope";
      const targets: Record<string, { import: string; require: string }> = {};
      for (const name of ["paint", "node-addons", "module-sync", "default"]) {
        targets[name] = {
          import: "./" + name + ".mjs",
          require: "./" + name + ".cjs"
        };
        await fs.writeFile(
          join(options.cwd, name + ".mjs"),
          "export let color=" +
            JSON.stringify(name) +
            ';export const paint=()=>{color="green"};'
        );
        await fs.writeFile(
          join(options.cwd, name + ".cjs"),
          "exports.token={color:" +
            JSON.stringify(name) +
            "};exports.hasFileScope=()=>false;exports.endFileScope=exports.setFileScope=()=>{};"
        );
      }
      await fs.writeFile(
        join(options.cwd, "package.json"),
        JSON.stringify({
          name: "@vanilla-extract/css",
          exports: { "./fileScope": targets }
        })
      );
      const runner = join(options.cwd, "verify-conditions.mjs");
      await fs.writeFile(
        runner,
        `
      import {createRequire} from "node:module";
      import {fileURLToPath} from "node:url";
      import {readFile} from "node:fs/promises";
      import * as direct from "${api}";
      const require=createRequire(import.meta.url), api=${JSON.stringify(api)};
      const {compile}=require(${JSON.stringify(join(process.cwd(), "dist/cjs/index.cjs"))});
      const filePath=${JSON.stringify(options.filePath)}, cwd=${JSON.stringify(options.cwd)};
      const request={filePath,originalPath:filePath,cwd,format:"esm",resolverCache:new Map()};
      const esm=fileURLToPath(import.meta.resolve(api)),cjs=require.resolve(api);
      const contents='import * as scope from "'+api+'";export {scope};export const load=()=>import("'+api+'");';
      const native={...request,resolvedImports:{[api]:esm},contents};
      let reads=0;
      const transformed={...request,resolvedImports:{[api]:cjs},contents:'export {token} from "'+api+'";',
        async readFile(p){if(p===cjs)reads++;return readFile(p,"utf8");}};
      const prelude='import {createRequire} from "node:module";const require=createRequire('+JSON.stringify(filePath)+');';
      const run=source=>import("data:text/javascript;base64,"+Buffer.from(prelude+source).toString("base64"));
      const opaque=${JSON.stringify(envFlags.includes("--title"))};
      let mapped;
      if(opaque){
        const {rejects,deepEqual,equal}=await import("node:assert/strict");
        const error=/cannot determine the active Node export conditions/;
        await rejects(compile(native),error);
        await rejects(compile(transformed),error);
        let supplies=0;
        const injected=supply=>({...transformed,contents:'export const entry="pink";',
          readFile:p=>readFile(p,"utf8"),plugins:[{name:"independent-inject",setup(b){
            b.initialOptions.inject=[cjs];
            if(supply) b.onLoad({filter:/[.]cjs$/},a=>{
              if(a.path!==cjs)return;
              supplies++;
              return {contents:'globalThis.injectedColor="blue";'};
            });
          }}]});
        await rejects(compile(injected(false)),error);
        const supplied=await compile(injected(true));
        equal((await run(supplied.source)).entry,"pink");
        equal(globalThis.injectedColor,"blue");
        equal(supplies,1);
        const url=import.meta.resolve(api)+"?instance=one", calls=[];
        mapped=await compile({...native,plugins:[{name:"host-native",setup(b){
          b.onResolve({filter:/fileScope$/},a=>{calls.push(a.kind);return {path:url,external:true}});
        }}]});
        deepEqual(calls.sort(),["dynamic-import","import-statement"]);
        const out=await run(mapped.source),host=await import(url);
        const before=host.color;
        host.paint();
        console.log(JSON.stringify([out.scope===host,await out.load()===host,host!==direct,before,out.scope.color,direct.color,reads]));
      }else{
        mapped=await compile(native);
        const output=await run(mapped.source);
        const child=await compile(transformed);
        const initial=direct.color;
        direct.paint();
        console.log(JSON.stringify([output.scope===direct,await output.load()===direct,initial,output.scope.color,(await run(child.source)).token.color,reads,child.cssScopeOrigins.some(o=>o.origin===cjs)]));
      }
    `
      );

      const { stdout } = await promisify(execFile)(
        process.execPath,
        [...flags, runner],
        {
          env: {
            ...process.env,
            NODE_OPTIONS: [process.env.NODE_OPTIONS, envFlags]
              .filter(Boolean)
              .join(" ")
          }
        }
      );
      expect(JSON.parse(stdout)).toEqual(
        envFlags.includes("--title")
          ? [true, true, true, color, "green", color, 0]
          : [true, true, color, "green", color, 1, false]
      );
    }
  );

  it.each([
    [
      "named CJS import",
      "commonjs",
      "tone.cjs",
      'import {tone as color} from "./tone.cjs"; import "./tone.cjs"; export {color};',
      false
    ],
    [
      "named CJS re-export",
      "commonjs",
      "tone.cjs",
      'import "./tone.cjs"; export {tone as color} from "./tone.cjs";',
      false
    ],
    [
      "named ESM re-export",
      "module",
      "tone.mjs",
      'export {tone as color} from "./tone.mjs";',
      true
    ],
    [
      "default CJS import",
      "commonjs",
      "tone.cjs",
      'import {default as palette} from "./tone.cjs"; export const color=palette.tone;',
      true
    ],
    [
      "namespace CJS import",
      "commonjs",
      "tone.cjs",
      'import * as palette from "./tone.cjs"; export const color=palette.tone;',
      false
    ],
    [
      "namespace ESM import",
      "module",
      "tone.mjs",
      'import * as palette from "./tone.mjs"; export {palette}; export const color=palette.tone;',
      true
    ],
    [
      "CJS namespace re-export",
      "commonjs",
      "tone.cjs",
      'export * as palette from "./tone.cjs"; import "./tone.cjs";',
      false,
      "scope.palette.tone"
    ],
    [
      "CJS star re-export",
      "commonjs",
      "tone.cjs",
      'import "./tone.cjs"; export * from "./tone.cjs";',
      false,
      "scope.tone"
    ],
    [
      "literal dynamic CJS import",
      "commonjs",
      "tone.cjs",
      'export const palette = import("./tone.cjs");',
      false,
      "scope.palette instanceof Promise ? (await scope.palette).tone : undefined"
    ],
    [
      "ESM namespace re-export",
      "module",
      "tone.mjs",
      'export * as palette from "./tone.mjs";',
      true,
      "scope.palette.tone"
    ],
    [
      "named package CommonJS",
      "commonjs",
      "tone.js",
      'export {tone as color} from "./tone.js";',
      false
    ],
    [
      "named package ESM",
      "module",
      "tone.js",
      'import {tone as color} from "./tone.js"; export {color};',
      true
    ]
  ] as const)(
    "renders CSS through an installed mapped scope with a %s",
    async (_, format, file, scopeSource, native, readColor?: string) => {
      const { options, target } = await publicScopeFixture(scopeSource, true);
      const dir = dirname(target),
        leaf = join(dir, file);
      const manifest = join(dir, "package.json");
      if (file === "tone.js") {
        const pkg = JSON.parse(await fs.readFile(manifest, "utf8"));
        await fs.writeFile(manifest, JSON.stringify({ ...pkg, type: format }));
      }
      await fs.writeFile(
        leaf,
        format === "module"
          ? 'export const tone="blue";'
          : 'const key=["to","ne"].join(""); exports[key]="blue";'
      );
      const contents = `import * as scope from "@vanilla-extract/css/fileScope"; export {scope}; const color = (${readColor ?? "scope.color"}) ?? "red"; export const css=".swatch { color: "+color+"; }";`;
      const stock = await esbuild.build({
        stdin: { contents, resolveDir: options.cwd },
        bundle: true,
        platform: "node",
        format: "esm",
        write: false
      });
      const print = "process.stdout.write(compiled.css)";
      expect(
        runMapped(stock.outputFiles[0].text, options.filePath, print)
      ).toBe(".swatch { color: blue; }");
      if (!native) {
        const child = await compile({
          ...options,
          contents,
          readFile: (p) => fs.readFile(p, "utf8")
        });
        expect(runMapped(child.source, options.filePath, print)).toBe(
          ".swatch { color: blue; }"
        );
      }
      useCacheFixtureCwd(options.cwd);
      const cache = new CompilationCache();
      cache.configure({ type: "memory" }, options.cwd, "mapped-namespace");
      const builds = countNativeBuilds();
      const url = pathToFileURL(target).href;
      for (const phase of ["initial", "reuse"]) {
        cache.begin();
        const result = await compile({ ...options, contents, cache });
        await cache.end();
        expect(runMapped(result.source, options.filePath, print), phase).toBe(
          ".swatch { color: blue; }"
        );
        expect(builds, phase).toHaveBeenCalledTimes(1);
        expect(result.watchFiles).toEqual(
          expect.arrayContaining([manifest, target, leaf])
        );
        expect(result.source.includes(url)).toBe(native);
        if (native) {
          expect(
            runMapped(
              result.source,
              options.filePath,
              `process.stdout.write(String(compiled.scope === await import(${JSON.stringify(url)})))`
            )
          ).toBe("true");
        }
      }
    }
  );

  it.each(["wrapper", "declared"] as const)(
    "renders CSS through an installed mapped scope with effective child transforms (%s)",
    async (host) => {
      const { options, target } = await publicScopeFixture(
        'let label="red", count=0; DEV: label="blue"; console.log(++count); export {label}; export const color=count?"blue":"red";',
        true
      );
      const contents =
        'import * as scope from "@vanilla-extract/css/fileScope"; export {scope}; export const css=".swatch { color: "+scope.color+"; background: "+scope.label+"; }";';
      const print = "process.stdout.write(compiled.css)";
      for (const [transform, foreground, background] of [
        [{ drop: [], dropLabels: [] }, "blue", "blue"],
        [{ drop: ["console"] }, "red", "blue"],
        [{ dropLabels: ["DEV"] }, "blue", "red"]
      ] satisfies [esbuild.BuildOptions, string, string][]) {
        const expected = `.swatch { color: ${foreground}; background: ${background}; }`;
        const configured: Pick<
          Parameters<typeof compile>[0],
          "esbuild" | "plugins"
        > =
          host === "declared"
            ? {
                plugins: [
                  {
                    name: "child-options",
                    setup(b: esbuild.PluginBuild) {
                      Object.assign(b.initialOptions, transform);
                    }
                  }
                ]
              }
            : {
                esbuild: {
                  ...esbuild,
                  build: (o) => esbuild.build(Object.assign({}, o, transform))
                }
              };
        const stock = await esbuild.build({
          stdin: { contents, resolveDir: options.cwd },
          bundle: true,
          platform: "node",
          format: "esm",
          write: false,
          ...transform
        });
        const css = (source: string) =>
          runMapped(source, options.filePath, print).trim().split("\n").at(-1);
        expect(css(stock.outputFiles[0].text)).toBe(expected);
        const child = await compile({
          ...options,
          ...configured,
          contents,
          readFile: (p) => fs.readFile(p, "utf8")
        });
        expect(css(child.source)).toBe(expected);
        const mapped = await compile({ ...options, ...configured, contents });
        expect
          .soft(css(mapped.source), JSON.stringify(transform))
          .toBe(expected);
        expect
          .soft(
            mapped.source.includes(pathToFileURL(target).href),
            JSON.stringify(transform)
          )
          .toBe(foreground === "blue" && background === "blue");
      }
    }
  );

  it.each([
    {
      name: "SDK pure call",
      file: "paint.mjs",
      disk: 'const palette = { color: "red" }; Object.assign(palette, { color: "blue" }); export const color = palette.color;',
      read: "scope.color",
      transform: { pure: ["Object.assign"] },
      ordinary: "blue",
      configured: "red"
    },
    {
      name: "mangled CommonJS property",
      file: "palette.cjs",
      disk: 'exports.tone_ = "blue";',
      read: "scope.tone_",
      transform: { mangleProps: /_$/ },
      ordinary: "blue",
      configured: "blue"
    },
    {
      name: "mangled ESM object property",
      file: "palette.mjs",
      disk: 'export const palette = { tone_: "blue" };',
      read: "scope.palette.tone_",
      transform: { mangleProps: /_$/ },
      ordinary: "blue",
      configured: "blue"
    },
    {
      name: "child banner binding",
      file: "paint.mjs",
      disk: 'export function paint(useTheme) { return useTheme ? THEME : "default-blue"; }',
      read: 'scope.paint(typeof THEME !== "undefined")',
      transform: { banner: { js: 'const THEME = "banner-blue";' } },
      ordinary: "default-blue",
      configured: "banner-blue"
    },
    {
      name: "child banner initialization effect",
      file: "tone.mjs",
      disk: `export const color = globalThis.__minchoTestMappedBannerTone ?? "default-blue";
        delete globalThis.__minchoTestMappedBannerTone;`,
      read: "scope.color",
      transform: {
        banner: {
          js: 'globalThis.__minchoTestMappedBannerTone = "banner-blue";'
        }
      },
      ordinary: "default-blue",
      configured: "banner-blue"
    }
  ])("shares a $name across the mapped script boundary", async (row) => {
    const contents = `import * as scope from "@vanilla-extract/css/fileScope";
      export const color = ${row.read};
      export const css = ".swatch { color: " + color + "; }";`;
    for (const enabled of [false, true]) {
      // Give each configuration a fresh native module initialization.
      const { options, target } = await publicScopeFixture(
        row.disk,
        false,
        row.file
      );
      const transform = enabled ? row.transform : {};
      const color = enabled ? row.configured : row.ordinary;
      const check = async (source: string, label: string) => {
        const output = join(options.cwd, label + ".mjs");
        await fs.writeFile(
          output,
          'import {createRequire} from "node:module"; const require = createRequire(import.meta.url);\n' +
            source
        );
        expect(createRequire(options.filePath)(output), label).toMatchObject({
          color,
          css: `.swatch { color: ${color}; }`
        });
      };
      const stock = await esbuild.build({
        stdin: { contents, resolveDir: options.cwd },
        platform: "node",
        format: "esm",
        bundle: true,
        write: false,
        ...transform
      });
      await check(stock.outputFiles[0].text, "stock-" + enabled);
      const selected = await compile({
        ...options,
        contents,
        plugins: [
          {
            name: "child-options",
            setup(build) {
              Object.assign(build.initialOptions, transform);
            }
          }
        ]
      });
      expect(selected.watchFiles).toContain(target);
      await check(selected.source, "mincho-" + enabled);
      expect(selected.source.includes(pathToFileURL(target).href)).toBe(
        !enabled
      );

      const observer = createCompileResolutionObserver(options);
      const sdk = await esbuild.build({
        ...compilationResolutionOptions(options),
        stdin: {
          contents,
          resolveDir: options.cwd,
          sourcefile: options.filePath
        },
        bundle: true,
        metafile: true,
        write: false,
        ...transform,
        plugins: [observer.plugin, ...resolvedImportPlugin(options)]
      });
      await check(sdk.outputFiles![0]!.text, "sdk-" + enabled);
      expect(!!observer.finish(sdk.metafile)).toBe(!enabled);
    }
  });

  it("leaves nested package externals with the physical ESM output issuer", async () => {
    const api = "@vanilla-extract/css/fileScope";
    const token = "fixture-tone";
    const source = `
      import {color} from "fixture-tone";
      export {color as reexport} from "fixture-tone";
      import required from "./require.cjs";
      export async function style(){
        return [color,(await import("fixture-tone")).color,required].join("/");
      }
      function inactive(){return false} function noop(){}
      export {inactive as hasFileScope,noop as setFileScope,noop as endFileScope};
    `;
    const { options, target } = await publicScopeFixture(source);
    const app = join(options.cwd, "app");
    await fs.writeFile(
      join(options.cwd, "require.cjs"),
      'module.exports=require("fixture-tone").color'
    );
    for (const [dir, color] of [
      [options.cwd, "tomato"],
      [app, "steelblue"]
    ]) {
      const pkg = join(dir, "node_modules", token);
      await fs.mkdir(pkg, { recursive: true });
      await fs.writeFile(
        join(pkg, "package.json"),
        JSON.stringify({
          name: token,
          exports: { import: "./import.mjs", require: "./require.cjs" }
        })
      );
      await fs.writeFile(
        join(pkg, "import.mjs"),
        `export const color="${color}-esm"`
      );
      await fs.writeFile(
        join(pkg, "require.cjs"),
        `exports.color="${color}-cjs"`
      );
    }
    const output = join(app, "out.mjs");
    const execute = async (code: string) => {
      await fs.writeFile(
        output,
        'import {createRequire} from "node:module";const require=createRequire(import.meta.url);\n' +
          code +
          "\n"
      );
      return execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const m=await import(${JSON.stringify(pathToFileURL(output).href)});console.log(m.reexport,await m.style())`
        ],
        { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } }
      ).trim();
    };
    const stock = await esbuild.build({
      entryPoints: [target],
      bundle: true,
      format: "esm",
      platform: "node",
      external: [token],
      write: false
    });
    const expected = "steelblue-esm steelblue-esm/steelblue-esm/steelblue-cjs";
    expect(await execute(stock.outputFiles[0].text)).toBe(expected);
    const cache = new CompilationCache();
    cache.configure({ type: "memory" }, options.cwd, "external-output");
    for (let i = 0; i < 2; i++) {
      const result = await compile({
        ...options,
        contents: `export {style,reexport} from "${api}";`,
        externals: [token],
        cache
      });
      expect(await execute(result.source)).toBe(expected);
      expect(result.source).not.toContain(pathToFileURL(target).href);
      expect(result.watchFiles).toContain(target);
    }
  });

  it.each(["conditional", "declared", "shared"] as const)(
    "preserves the selected bare package inside the mapped graph (%s)",
    async (mode) => {
      const { options, target } = await publicScopeFixture(
        'export {tone,token} from "theme-tokens";'
      );
      const pkg = join(options.cwd, "node_modules", "theme-tokens");
      await fs.mkdir(pkg, { recursive: true });
      for (const tone of ["library", "node", "redirect"])
        await fs.writeFile(
          join(pkg, tone + ".mjs"),
          `export const tone="${tone}", token={};`
        );
      const exports =
        mode === "shared"
          ? "./node.mjs"
          : { module: "./library.mjs", import: "./node.mjs" };
      await fs.writeFile(
        join(pkg, "package.json"),
        JSON.stringify({ name: "theme-tokens", exports })
      );
      const redirect = vi.fn(() => ({ path: join(pkg, "redirect.mjs") }));
      const plugin: esbuild.Plugin = {
        name: "choose-theme",
        setup(b) {
          b.onResolve({ filter: /^theme-tokens$/ }, redirect);
        }
      };
      const plugins = mode === "declared" ? [plugin] : [];
      const direct = pathToFileURL(target).href,
        check = "process.stdout.write(compiled.tone)";
      expect(
        runMapped(
          `export * from ${JSON.stringify(direct)};`,
          options.filePath,
          check
        )
      ).toBe("node");
      const stock = await esbuild.build({
        entryPoints: [target],
        platform: "node",
        bundle: true,
        format: "esm",
        write: false,
        plugins
      });
      const expected =
        mode === "shared"
          ? "node"
          : mode === "declared"
            ? "redirect"
            : "library";
      expect(
        runMapped(stock.outputFiles[0].text, options.filePath, check)
      ).toBe(expected);
      redirect.mockClear();
      const result = await compile({
        ...options,
        plugins,
        contents: 'export {tone,token} from "@vanilla-extract/css/fileScope";'
      });
      expect(runMapped(result.source, options.filePath, check)).toBe(expected);
      expect(
        runMapped(
          result.source,
          options.filePath,
          `process.stdout.write(String(compiled.token === (await import(${JSON.stringify(direct)})).token))`
        )
      ).toBe(String(mode === "shared"));
      expect(result.watchFiles).toContain(join(pkg, expected + ".mjs"));
      expect(redirect).toHaveBeenCalledTimes(mode === "declared" ? 1 : 0);
    }
  );

  it.each([true, false])(
    "respects leaf call annotations in mapped styles (ignore %s)",
    async (ignoreAnnotations) => {
      const { options } = await publicScopeFixture(
        'export { color } from "./palette.mjs";'
      );
      await fs.writeFile(
        join(options.cwd, "palette.mjs"),
        'const paint = { tone: "red" }; /* @__PURE__ */ Object.assign(paint, { tone: "blue" }); export const color = paint.tone;'
      );
      const contents =
        'export { color } from "@vanilla-extract/css/fileScope";';
      const stock = await esbuild.build({
        stdin: { contents, resolveDir: options.cwd },
        bundle: true,
        write: false,
        platform: "node",
        format: "esm",
        ignoreAnnotations
      });
      const selected = await compile({
        ...options,
        contents,
        esbuild: {
          ...esbuild,
          build: (o) => esbuild.build({ ...o, ignoreAnnotations })
        }
      });
      const color = ignoreAnnotations ? "blue" : "red";
      for (const [name, source] of [
        ["stock", stock.outputFiles[0].text],
        ["mapped", selected.source]
      ]) {
        const file = join(options.cwd, name + ".mjs");
        await fs.writeFile(
          file,
          'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);\n' +
            source
        );
        expect(createRequire(options.filePath)(file).color, name).toBe(color);
      }
    }
  );

  it("rechecks a kept or discarded CommonJS initializer in a mapped scope", async () => {
    const { options, target } = await publicScopeFixture(
      `module.exports = require("./palette.cjs");
       module.exports.hasFileScope = () => false;
       module.exports.setFileScope = module.exports.endFileScope = () => {};`,
      false,
      "scope.cjs"
    );
    const api = "@vanilla-extract/css/fileScope";
    expect(createRequire(options.filePath).resolve(api)).toBe(target);
    useCacheFixtureCwd(options.cwd);
    const cache = new CompilationCache(),
      leaf = join(options.cwd, "palette.cjs");
    cache.configure({ type: "memory" }, options.cwd, "mapped-call");
    const contents = `export {color} from "${api}";`;
    const output = join(options.cwd, "output.mjs");
    const builds = countNativeBuilds();
    async function read(source: string) {
      await fs.writeFile(
        output,
        'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);\n' +
          source
      );
      const { stdout } = await promisify(execFile)(process.execPath, [
        "-e",
        'require("node:fs").writeSync(1, require(process.argv[1]).color());',
        output
      ]);
      return stdout;
    }
    for (const kept of [true, false, true]) {
      await fs.writeFile(
        leaf,
        `const palette = { color: "red" };
        const painted = /*#__PURE__*/ Object.assign(palette, { color: "blue" });
        function readPainted() { return painted.color; }
        exports.color = ${kept ? "readPainted" : "() => palette.color"};`
      );
      const stock = await esbuild.build({
        stdin: { contents, resolveDir: options.cwd },
        platform: "node",
        format: "esm",
        bundle: true,
        write: false
      });
      const expected = kept ? "blue" : "red";
      expect(await read(stock.outputFiles[0].text)).toBe(expected);
      const before = builds.mock.calls.length;
      for (let i = 0; i < 2; i++) {
        cache.begin();
        const result = await compile({ ...options, contents, cache });
        await cache.end();
        expect(result.watchFiles).toContain(leaf);
        expect(result.source.includes(pathToFileURL(target).href)).toBe(kept);
        expect(await read(result.source)).toBe(expected);
      }
      expect(builds.mock.calls.length - before).toBe(1);
    }
  });

  it.each(["omit", "ignore", "effectful"] as const)(
    "honors selected leaf side effects in the mapped graph (%s)",
    async (mode) => {
      const { options, target } = await publicScopeFixture(
        'import "./leaf/effect.mjs"; export const value=7;'
      );
      const leaf = join(options.cwd, "leaf");
      await fs.mkdir(leaf);
      await fs.writeFile(
        join(leaf, "package.json"),
        JSON.stringify({ sideEffects: mode === "effectful" })
      );
      await fs.writeFile(
        join(leaf, "effect.mjs"),
        "globalThis.__paint=(globalThis.__paint??0)+1;"
      );
      const check =
        "process.stdout.write(JSON.stringify([compiled.value,globalThis.__paint??0]))";
      expect(
        runMapped(
          `export * from ${JSON.stringify(pathToFileURL(target).href)};`,
          options.filePath,
          check
        )
      ).toBe("[7,1]");
      const ignoreAnnotations = mode === "ignore";
      const stock = await esbuild.build({
        entryPoints: [target],
        platform: "node",
        bundle: true,
        format: "esm",
        write: false,
        ignoreAnnotations,
        logLevel: "silent"
      });
      const expected = mode === "omit" ? "[7,0]" : "[7,1]";
      expect(
        runMapped(stock.outputFiles[0].text, options.filePath, check)
      ).toBe(expected);
      const result = await compile({
        ...options,
        ...(ignoreAnnotations && {
          esbuild: {
            ...esbuild,
            build: (o) => esbuild.build({ ...o, ignoreAnnotations })
          }
        }),
        contents: 'export {value} from "@vanilla-extract/css/fileScope";'
      });
      expect(runMapped(result.source, options.filePath, check)).toBe(expected);
    }
  );

  it("preserves the selected source and loader when Babel ignores a mapped file", async () => {
    const scope = (color: string) =>
      `export const color=${JSON.stringify(color)};
       function active(){return false} function noop(){}
       export {active as hasFileScope,noop as setFileScope,noop as endFileScope};`;
    const { options, target } = await publicScopeFixture(scope("disk"));
    useCacheFixtureCwd(options.cwd);
    const config = join(options.cwd, "babel.config.cjs");
    const calls = join(options.cwd, "babel-calls.txt");
    const neighbor = join(options.cwd, "neighbor.js");
    await fs.writeFile(calls, "");
    await fs.writeFile(neighbor, 'export const color="before-babel";');
    await fs.writeFile(
      config,
      `module.exports={ignore:["./scope.mjs"], plugins:[()=>({visitor:{
        StringLiteral(p){if(p.node.value==="before-babel"){
          require("node:fs").appendFileSync(${JSON.stringify(calls)},"visit");
          p.node.value="blue"
        }}
      }})]};`
    );
    const readFile = vi.fn(async (f: string) =>
      f === target ? scope("reader") : fs.readFile(f, "utf8")
    );
    const contents = 'export {color} from "@vanilla-extract/css/fileScope";';
    for (const reader of [undefined, readFile]) {
      const result = await compile({ ...options, contents, readFile: reader });
      const expected = reader ? "reader" : "disk";
      const stock = await esbuild.transform(scope(expected), {
        loader: "js",
        format: "esm"
      });
      const printColor = "process.stdout.write(compiled.color)";
      expect(runMapped(stock.code, options.filePath, printColor)).toBe(
        expected
      );
      expect(runMapped(result.source, options.filePath, printColor)).toBe(
        expected
      );
      expect(result.watchFiles).toContain(config);
    }
    expect(
      readFile.mock.calls.filter(([file]) => file === target)
    ).toHaveLength(1);
    expect(await fs.readFile(calls, "utf8")).toBe("");
    const transformed = await compile({
      ...options,
      contents: 'export {color} from "./neighbor.js";'
    });
    expect(
      runMapped(
        transformed.source,
        options.filePath,
        "process.stdout.write(compiled.color)"
      )
    ).toBe("blue");
    expect(await fs.readFile(calls, "utf8")).toBe("visit");
    await fs.writeFile(target, "export const color=;");
    await expect(compile({ ...options, contents })).rejects.toThrow(
      /Unexpected ";"/
    );
  });

  it.each(
    [
      {
        flag: "--experimental-default-type=module",
        scope: 'import "./dep.js"; export const tone=globalThis.observedTone;',
        files: {
          "dep.js": 'globalThis.observedTone=require("./value.cjs");',
          "value.cjs": 'module.exports="green";'
        }
      },
      {
        flag: "--no-experimental-require-module",
        scope: 'import tone from "./bridge.cjs"; export {tone};',
        files: {
          "bridge.cjs": 'module.exports=require("./paint.mjs").default;',
          "paint.mjs": 'export default "green";'
        }
      },
      {
        flag: "--no-experimental-detect-module",
        scope: 'export {default as tone} from "./untyped.js";',
        files: { "untyped.js": 'export default "green";' }
      }
    ].filter((row) =>
      process.allowedNodeEnvironmentFlags.has(row.flag.split("=")[0])
    )
  )(
    "runs mapped modules under the active Node loader ($flag)",
    async ({ flag, scope, files }) => {
      const { options, target } = await publicScopeFixture(scope);
      for (const [name, contents] of Object.entries(files))
        await fs.writeFile(join(options.cwd, name), contents);
      const output = join(options.cwd, "compiled.mjs");
      const runner = join(options.cwd, "compile.cjs");
      await fs.writeFile(
        runner,
        `
        const {compile} = require(${JSON.stringify(join(process.cwd(), "dist/cjs/index.cjs"))});
        compile({...JSON.parse(process.argv[2]),resolverCache:new Map()}).then(result =>
          require("node:fs").writeFileSync(${JSON.stringify(output)}, 'import {createRequire} from "node:module";const require=createRequire(import.meta.url);\\n'+result.source)
        ).catch(e=>{console.error(e);process.exitCode=1;});
      `
      );
      await promisify(execFile)(process.execPath, [
        flag,
        runner,
        JSON.stringify({
          ...options,
          contents: 'export {tone} from "@vanilla-extract/css/fileScope";'
        })
      ]);
      // Execute the emitted module in a clean host with the same loader policy.
      const check = `import {strict as assert} from "node:assert";
        await assert.rejects(import(${JSON.stringify(pathToFileURL(target).href)}));
        assert.equal((await import(${JSON.stringify(pathToFileURL(output).href)})).tone, "green");`;
      await promisify(execFile)(
        process.execPath,
        [flag, "--input-type=module", "-e", check],
        {
          env: { ...process.env, NODE_OPTIONS: "" }
        }
      );
    }
  );
  it("checks launch authority again on a retained native mapping", async () => {
    const { options, target } = await publicScopeFixture(
      'export const color="pink";'
    );
    useCacheFixtureCwd(options.cwd);
    const builds = countNativeBuilds(),
      cache = new CompilationCache();
    cache.configure({ type: "memory" }, options.cwd, "launch-authority");
    const url = pathToFileURL(target).href;
    const request = async () => {
      cache.begin();
      const result = await compile({
        ...options,
        cache,
        contents: 'export {color} from "@vanilla-extract/css/fileScope";'
      });
      await cache.end();
      expect(result.source).toContain(url);
      expect(
        runMapped(
          result.source,
          options.filePath,
          "process.stdout.write(compiled.color)"
        )
      ).toBe("pink");
    };
    const before = process.env.NODE_OPTIONS;
    for (const extra of [
      String.raw`--title="my \"build\""`,
      "--conditions=changed-after-launch"
    ]) {
      await request();
      const buildsBeforeHit = builds.mock.calls.length;
      expect(buildsBeforeHit).toBeGreaterThan(0);
      await request();
      expect(builds.mock.calls.length).toBe(buildsBeforeHit);
      try {
        process.env.NODE_OPTIONS = [before, extra].filter(Boolean).join(" ");
        await expect(request()).rejects.toThrow(
          /cannot determine the active Node export conditions/
        );
      } finally {
        if (before === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = before;
      }
    }
    await request();
  });

  it("keeps a package format manifest's declared loader when the same file is imported", async () => {
    const { options } = await publicScopeFixture(
      'export * from "./nested/tone.js";'
    );
    const dir = join(options.cwd, "nested"),
      manifest = join(dir, "package.json");
    await fs.mkdir(dir);
    await fs.writeFile(manifest, '{"type":"module","color":"red"}');
    await fs.writeFile(
      join(dir, "tone.js"),
      'import meta from "./package.json" with {type:"json"};export const color=meta.color;'
    );
    const load = vi.fn(() => ({
      contents: '{"color":"blue"}',
      loader: "json" as const
    }));
    const result = await compile({
      ...options,
      contents: 'export {color} from "@vanilla-extract/css/fileScope";',
      plugins: [
        {
          name: "selected-json",
          setup(b) {
            b.onLoad({ filter: /package[.]json$/ }, (a) =>
              a.path === manifest ? load() : undefined
            );
          }
        }
      ]
    });
    expect(
      runMapped(
        result.source,
        options.filePath,
        "console.log(compiled.color)"
      ).trim()
    ).toBe("blue");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each(["commonjs", "module"])(
    "honors the nearest explicit %s format for a mapped local JS export",
    async (type) => {
      const { options, target } = await publicScopeFixture(
        'export * from "./nested/tone.js";'
      );
      const dir = join(options.cwd, "nested");
      await fs.mkdir(dir);
      const manifest = join(dir, "package.json"),
        tone = join(dir, "tone.js");
      await fs.writeFile(manifest, JSON.stringify({ type }));
      await fs.writeFile(
        tone,
        'export let color="blue"; export const paint=()=>{color="green"};'
      );
      const result = await compile({
        ...options,
        cache: new CompilationCache(),
        contents:
          'import * as scope from "@vanilla-extract/css/fileScope";export {scope};export const load=()=>import("@vanilla-extract/css/fileScope");'
      });
      const url = pathToFileURL(target).href;
      const check =
        type === "module"
          ? "const direct=await import(" +
            JSON.stringify(url) +
            ');const before=compiled.scope.color;direct.paint();console.log([before,direct===compiled.scope,direct===await compiled.load(),compiled.scope.color].join(","));'
          : "console.log(compiled.scope.color);";
      expect(runMapped(result.source, options.filePath, check).trim()).toBe(
        type === "module" ? "blue,true,true,green" : "blue"
      );
      expect(result.watchFiles).toEqual(
        expect.arrayContaining([tone, manifest])
      );
    }
  );

  it.each([
    "entry",
    "nested",
    "excluded",
    "redirect",
    "unused-config"
  ] as const)(
    "uses the selected Babel options in a mapped native graph (%s)",
    async (which) => {
      const { options, target } = await publicScopeFixture(
        which === "entry"
          ? 'export const color="red";'
          : 'export {color} from "./palette.mjs";'
      );
      await fs.writeFile(
        join(options.cwd, "palette.mjs"),
        which === "unused-config"
          ? 'import value from "./value.cjs";export const color=value;'
          : 'export const color="red";'
      );
      if (which === "unused-config") {
        const nested = join(options.cwd, "nested");
        await fs.mkdir(nested);
        await fs.writeFile(
          join(options.cwd, "value.cjs"),
          'if(false)require("./nested/unused.cjs");module.exports="red";'
        );
        await fs.writeFile(
          join(nested, "unused.cjs"),
          'module.exports="unused";'
        );
        await fs.writeFile(
          join(nested, ".babelrc.cjs"),
          "globalThis.nestedConfigLoads++;module.exports={};"
        );
      }
      const file =
        which === "entry"
          ? "scope.mjs"
          : which === "nested"
            ? "palette.mjs"
            : "unused.mjs";
      await fs.writeFile(
        join(options.cwd, "babel.config.cjs"),
        "globalThis.configLoads++;module.exports={overrides:[{test:" +
          JSON.stringify("./" + file) +
          ',plugins:[()=>({visitor:{StringLiteral(p){if(p.node.value==="red"){globalThis.transforms++;p.node.value="blue"}}}})]}]}'
      );
      const runner = join(options.cwd, "run.cjs");
      await fs.writeFile(
        runner,
        `
        const {compile,InternalCompilationCache:CompilationCache}=require(${JSON.stringify(join(process.cwd(), "dist/cjs/index.cjs"))});
        globalThis.transforms=0;globalThis.configLoads=0;globalThis.nestedConfigLoads=0;
        (async()=>{
          const plugins=${which === "redirect"} ? [{name:"host-native",setup(b){
            b.onResolve({filter:/fileScope$/},async a=>{
              if(a.pluginData)return;
              await b.resolve(a.path,{kind:a.kind,resolveDir:a.resolveDir,importer:a.importer,pluginData:{query:true}});
              return {path:${JSON.stringify(pathToFileURL(target).href)},external:true};
            });
          }}]:[];
          const cache=process.argv[2]==="plain"?undefined:new CompilationCache();
          if (${which === "nested"}) cache?.begin();
          const result=await compile({...${JSON.stringify(options)},cache,plugins,resolverCache:new Map(),
            contents:'import * as scope from "@vanilla-extract/css/fileScope";export {scope};'});
          if (process.argv[2]==="edit") {
            const config=require("node:path").join(__dirname,"babel.config.cjs");
            await require("node:fs/promises").appendFile(config," // changed");
            await require("node:assert/strict").rejects(cache.end(), e=>e.message.includes(config));
          } else if (${which === "nested"}) await cache?.end();
          const src='import {createRequire} from "node:module";const require=createRequire('+JSON.stringify(__filename)+');'+result.source;
          const {scope}=await import("data:text/javascript;base64,"+Buffer.from(src).toString("base64"));
          const direct=await import(${JSON.stringify(pathToFileURL(target).href)});
          if(globalThis.nestedConfigLoads!==0)throw Error("Unselected nested configuration executed");
          console.log(JSON.stringify([scope.color,scope===direct,globalThis.transforms,globalThis.configLoads,result.watchFiles.includes(require("node:path").join(__dirname,"babel.config.cjs"))]));
        })().catch(e=>{console.error(e);process.exitCode=1});
      `
      );
      const modes =
        which === "nested"
          ? ["plain", "managed", "edit"]
          : ["plain", "managed"];
      for (const mode of modes) {
        const { stdout } = await promisify(execFile)(
          process.execPath,
          [runner, mode],
          {
            cwd: options.cwd
          }
        );
        expect(JSON.parse(stdout)).toEqual(
          which === "redirect"
            ? ["red", true, 0, 0, false]
            : which === "excluded"
              ? ["red", true, 0, 1, true]
              : which === "unused-config"
                ? ["red", false, 0, 1, true]
                : ["blue", false, 1, 1, true]
        );
      }
    }
  );

  it.each([
    "inject",
    "unrelated",
    "enum",
    "erasable",
    "glob",
    "literal"
  ] as const)(
    "executes the child transform for a mapped script (%s)",
    async (mode) => {
      const injected = mode === "inject" || mode === "unrelated";
      const ts = mode === "enum" || mode === "erasable";
      const { options, target } = await publicScopeFixture(
        injected
          ? "export const color=" +
              (mode === "inject" ? "INJECTED" : '"red"') +
              ";"
          : ts
            ? 'export {color} from "./palette.ts";'
            : 'import color from "./local.cjs";export {color};'
      );
      const inject = join(options.cwd, "bindings.mjs");
      await fs.writeFile(inject, 'export const INJECTED="blue";');
      await fs.writeFile(
        join(options.cwd, "palette.ts"),
        mode === "enum"
          ? 'enum T { Purple="enum-purple" }; export const color=T.Purple;'
          : 'export const color:string="erasable-blue";'
      );
      await fs.mkdir(join(options.cwd, "colors"));
      await fs.writeFile(
        join(options.cwd, "colors", "blue.jsx"),
        "/** @jsx paint */ const paint=tag=>tag;module.exports=<blue/>;"
      );
      await fs.writeFile(
        join(options.cwd, "local.cjs"),
        mode === "glob"
          ? 'const name="blue";module.exports=require("./colors/"+name+".jsx");'
          : 'module.exports=require("./colors/blue.jsx");'
      );
      const decline = vi.fn(() => undefined),
        end = vi.fn(() => {});
      const result = await compile({
        ...options,
        contents:
          'import * as scope from "@vanilla-extract/css/fileScope";export {scope};',
        plugins: [
          {
            name: "child-inputs",
            setup(b) {
              if (injected) b.initialOptions.inject = [inject];
              b.onResolve({ filter: /fileScope$/ }, (a) =>
                a.importer === options.filePath ? decline() : undefined
              );
              b.onEnd(end);
            }
          }
        ]
      });
      expect(
        runMapped(
          result.source,
          options.filePath,
          "console.log(compiled.scope.color)"
        ).trim()
      ).toBe(
        mode === "enum"
          ? "enum-purple"
          : mode === "erasable"
            ? "erasable-blue"
            : mode === "unrelated"
              ? "red"
              : "blue"
      );
      expect(result.source).not.toContain(pathToFileURL(target).href);
      expect(end).toHaveBeenCalledTimes(1);
      expect(decline).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ["./tone", "tone.js"],
    ["./tone.js", "tone.js"],
    ["./folder", "folder/index.js"],
    ["./replacement.js", "replacement.ts"],
    ["./tone.txt", "tone.txt"],
    ["./tone.jsx", "tone.jsx"],
    ["./tone.tsx", "tone.tsx"]
  ] as const)(
    "uses the runtime-ready local ESM graph for %s",
    async (request, filename) => {
      const { options, target } = await publicScopeFixture(
        'export * from "./middle.mjs";'
      );
      const pkg = join(options.cwd, "package.json");
      await fs.writeFile(
        pkg,
        JSON.stringify({
          ...JSON.parse(await fs.readFile(pkg, "utf8")),
          type: "module"
        })
      );
      await fs.mkdir(join(options.cwd, "folder"));
      const tone = join(options.cwd, filename);
      const plainText = filename === "tone.txt";
      await fs.writeFile(
        join(options.cwd, "middle.mjs"),
        (plainText ? "export {default as color} from " : "export * from ") +
          JSON.stringify(request) +
          ";"
      );
      await fs.writeFile(
        tone,
        plainText
          ? "blue"
          : filename.endsWith("x")
            ? "/** @jsx paint */\nconst paint=(name)=>name; export const color=<blue/>;"
            : 'export let color="blue";export const change=()=>{color="green"};'
      );
      const contents =
        'import * as scope from "@vanilla-extract/css/fileScope";export {scope};export const dynamic=()=>import("@vanilla-extract/css/fileScope");';
      let meta: esbuild.Metafile | undefined;
      const result = await compile({
        ...options,
        contents,
        esbuild: {
          ...esbuild,
          async build(child) {
            const built = await esbuild.build({ ...child, metafile: true });
            meta = built.metafile;
            return built;
          }
        }
      });
      const bundled = request !== "./tone.js";
      const code = bundled
        ? "console.log(compiled.scope.color)"
        : "const direct=await import(" +
          JSON.stringify(pathToFileURL(target).href) +
          ');const before=compiled.scope.color;direct.change();console.log([before,compiled.scope===direct,(await compiled.dynamic())===direct,compiled.scope.color].join(","));';
      expect(runMapped(result.source, options.filePath, code).trim()).toBe(
        bundled ? "blue" : "blue,true,true,green"
      );
      expect(
        Object.values(meta!.outputs).some(
          (o) =>
            (o.inputs[relative(options.cwd, tone).split(sep).join("/")]
              ?.bytesInOutput ?? 0) > 0
        )
      ).toBe(bundled);
      expect(
        Object.values(meta!.outputs).some((o) =>
          o.imports.some(
            (i) => i.external && i.path === pathToFileURL(target).href
          )
        )
      ).toBe(!bundled);
      expect(result.watchFiles).toContain(tone);
    }
  );

  it.each([false, true])(
    "compares the actual extensionless CommonJS winner (installed %s)",
    async (installed) => {
      const { options, target } = await publicScopeFixture(
        'import color from "./entry.cjs";export {color};',
        installed
      );
      const dir = dirname(target),
        owner = join(dir, "entry.cjs");
      await fs.writeFile(owner, 'module.exports=require("./tone");');
      await fs.writeFile(join(dir, "tone.js"), 'module.exports="green";');
      await fs.writeFile(join(dir, "tone.ts"), 'module.exports="blue";');
      const api = "@vanilla-extract/css/fileScope";
      const direct = createRequire(owner).resolve("./tone");
      expect(direct).toBe(join(dir, "tone.js"));
      const stock = await esbuild.build({
        absWorkingDir: options.cwd,
        platform: "node",
        format: "esm",
        entryPoints: [target],
        bundle: true,
        write: false,
        resolveExtensions: [".ts", ".js"],
        metafile: true
      });
      const winner = join(dir, installed ? "tone.js" : "tone.ts");
      expect(
        Object.keys(stock.metafile.inputs).map((f) => resolve(options.cwd, f))
      ).toContain(winner);
      const end = vi.fn();
      const result = await compile({
        ...options,
        contents: 'import * as scope from "' + api + '";export {scope};',
        plugins: [
          {
            name: "preferred-extension",
            setup(b) {
              b.initialOptions.resolveExtensions = [".ts", ".js"];
              b.onEnd(end);
            }
          }
        ]
      });
      const color = installed ? "green" : "blue";
      expect(
        runMapped(
          stock.outputFiles[0].text,
          options.filePath,
          "console.log(compiled.color)"
        ).trim()
      ).toBe(color);
      expect(
        runMapped(
          result.source,
          options.filePath,
          "console.log(compiled.scope.color,compiled.scope===await import(" +
            JSON.stringify(pathToFileURL(target).href) +
            "))"
        ).trim()
      ).toBe(color + " " + installed);
      expect(result.watchFiles).toContain(winner);
      expect(end).toHaveBeenCalledTimes(1);
    }
  );

  it.each(["official", "host-resolve", "host-load", "mixed"] as const)(
    "requires the selected unqualified runtime load for an inject exemption (%s)",
    async (mode) => {
      const { options } = await publicScopeFixture(
        'export const color="unused";'
      );
      const api = "@vanilla-extract/css/fileScope",
        runtime = join(options.cwd, "scope.cjs");
      const bytes =
        'exports.token={color:"blue"};exports.hasFileScope=()=>false;exports.setFileScope=exports.endFileScope=()=>{};';
      await fs.writeFile(runtime, bytes);
      const other = join(options.cwd, "unrelated.mjs");
      await fs.writeFile(other, "export const ignored=1;");
      const redirect = vi.fn(() => ({ path: runtime })),
        supply = vi.fn(() => ({ contents: bytes, resolveDir: options.cwd }));
      const r = await compile({
        ...options,
        resolvedImports: { [api]: runtime },
        contents:
          'import * as scope from "@vanilla-extract/css/fileScope";export {scope};',
        plugins: [
          {
            name: "inject-runtime",
            setup(b) {
              b.initialOptions.inject =
                mode === "mixed" ? [runtime, other] : [runtime];
              if (mode === "host-resolve")
                b.onResolve({ filter: /scope[.]cjs$/ }, (a) =>
                  a.kind === "entry-point" ? redirect() : undefined
                );
              if (mode === "host-load")
                b.onLoad({ filter: /scope[.]cjs$/ }, supply);
            }
          }
        ]
      });
      const url = pathToFileURL(runtime).href;
      const check =
        "const native=await import(" +
        JSON.stringify(url) +
        ");console.log(JSON.stringify([compiled.scope===native,compiled.scope.default.token.color]));";
      expect(JSON.parse(runMapped(r.source, options.filePath, check))).toEqual([
        mode === "official",
        "blue"
      ]);
      expect(redirect).toHaveBeenCalledTimes(mode === "host-resolve" ? 1 : 0);
      expect(supply).toHaveBeenCalledTimes(mode === "host-load" ? 1 : 0);
    }
  );

  it.each(["normal", "main", "cli", "env", "link-free"] as const)(
    "keeps Node dependency symlink identity under the actual launch (%s)",
    async (mode) => {
      const { options, target } = await publicScopeFixture(
        'import {token as first} from "./link.mjs";import {token as second} from "./actual.mjs";export const same=first===second;'
      );
      await fs.writeFile(
        join(options.cwd, "actual.mjs"),
        'export const token={color:"blue"};'
      );
      if (mode === "link-free")
        await fs.writeFile(
          join(options.cwd, "link.mjs"),
          'export {token} from "./actual.mjs";'
        );
      else await fs.symlink("actual.mjs", join(options.cwd, "link.mjs"));
      const flags =
        mode === "main"
          ? ["--preserve-symlinks-main"]
          : mode === "cli" || mode === "link-free"
            ? ["--preserve-symlinks"]
            : [];
      const env = {
        ...process.env,
        NODE_OPTIONS: [
          process.env.NODE_OPTIONS,
          mode === "env" ? "--preserve-symlinks" : ""
        ]
          .filter(Boolean)
          .join(" ")
      };
      const runner = join(options.cwd, "compile.cjs"),
        out = join(options.cwd, "out.mjs");
      await fs.writeFile(
        runner,
        `
        const {compile}=require(${JSON.stringify(join(process.cwd(), "dist/cjs/index.cjs"))});
        (async()=>{const r=await compile({...${JSON.stringify(options)},resolverCache:new Map(),contents:'export {same} from "@vanilla-extract/css/fileScope";'});
          require("node:fs").writeFileSync(${JSON.stringify(out)},'import {createRequire} from "node:module";const require=createRequire(import.meta.url);'+r.source);
          console.log(r.source.includes(${JSON.stringify(pathToFileURL(target).href)}));
        })().catch(e=>{console.error(e);process.exitCode=1});`
      );
      const selected = await promisify(execFile)(
        process.execPath,
        [...flags, runner],
        { env }
      );
      const bundled = mode === "cli" || mode === "env";
      expect(selected.stdout.trim()).toBe(String(!bundled));
      const clean = {
        ...process.env,
        NODE_OPTIONS: mode === "env" ? "--preserve-symlinks" : ""
      };
      const code =
        "import {same} from " +
        JSON.stringify(pathToFileURL(out).href) +
        ";import {same as native} from " +
        JSON.stringify(pathToFileURL(target).href) +
        ";console.log(JSON.stringify([same,native]))";
      const executed = await promisify(execFile)(
        process.execPath,
        [...flags, "--input-type=module", "-e", code],
        { env: clean }
      );
      expect(JSON.parse(executed.stdout)).toEqual([true, !bundled]);
    }
  );

  it.each([false, true])(
    "counts pending scripts and package scope manifests in the native path budget (%s)",
    async (overflow) => {
      const { options, target } = await publicScopeFixture("");
      const entries = Array.from(
        { length: overflow ? 126 : 125 },
        (_, i) => "p" + i + ".mjs"
      );
      await Promise.all(
        entries.map((f) =>
          fs.writeFile(join(options.cwd, f), "export const present=true;")
        )
      );
      await fs.writeFile(
        join(options.cwd, "first.js"),
        'require("node:path");'
      );
      await fs.writeFile(
        target,
        'import "./first.js";' +
          entries.map((f) => 'import "./' + f + '";').join("") +
          'export const color="blue";'
      );
      const result = await compile({
        ...options,
        contents:
          'import {color} from "@vanilla-extract/css/fileScope";export {color};'
      });
      const output = join(options.cwd, "budget.mjs");
      await fs.writeFile(
        output,
        'import {createRequire} from "node:module";const require=createRequire(import.meta.url);' +
          result.source
      );
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--input-type=module",
        "-e",
        "import {color} from " +
          JSON.stringify(pathToFileURL(output).href) +
          ";console.log(color)"
      ]);
      expect(stdout.trim()).toBe("blue");
      expect(result.source.includes(pathToFileURL(target).href)).toBe(
        !overflow
      );
    }
  );

  it("keeps the declared nested loader in the real child graph", async () => {
    const { options, target } = await publicScopeFixture(
      'import color from "./entry.cjs";export {color};'
    );
    const dir = dirname(target);
    await fs.writeFile(
      join(dir, "entry.cjs"),
      'module.exports=require("./tone.js");'
    );
    await fs.writeFile(join(dir, "tone.js"), 'module.exports="green";');
    const load = vi.fn(() => ({
      loader: "js" as const,
      contents: 'module.exports="blue";'
    }));
    const result = await compile({
      ...options,
      contents: 'export {color} from "@vanilla-extract/css/fileScope";',
      plugins: [
        {
          name: "tone-loader",
          setup(b) {
            b.onLoad({ filter: /tone[.]js$/ }, load);
          }
        }
      ]
    });
    expect(
      runMapped(
        result.source,
        options.filePath,
        "console.log(compiled.color)"
      ).trim()
    ).toBe("blue");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each(["child", "parent"] as const)(
    "watches an absent exact CommonJS filename through the %s build",
    async (mode) => {
      const { options, target } = await publicScopeFixture(
        'import value from "./consumer.cjs"; export {value};'
      );
      const exact = join(options.cwd, "tone.js"),
        fallback = exact + ".js";
      await fs.writeFile(fallback, 'module.exports="green"');
      await fs.writeFile(
        join(options.cwd, "consumer.cjs"),
        'module.exports=require("./tone.js")'
      );
      const contents = 'export {value} from "@vanilla-extract/css/fileScope";';
      await fs.writeFile(options.filePath, contents);
      const values: string[] = [];
      const parent: esbuild.Plugin = {
        name: "forward-files",
        setup(build) {
          build.onLoad({ filter: /entry[.]js$/ }, async () => {
            const result = await compile({ ...options, contents });
            if (!values.length) {
              expect(result.watchFiles).toEqual(
                expect.arrayContaining([exact, fallback])
              );
              expect(result.source).toContain(pathToFileURL(target).href);
            }
            return {
              contents: result.source,
              watchFiles: result.watchFiles,
              watchDirs: result.watchDirs
            };
          });
        }
      };
      const context = await esbuild.context({
        absWorkingDir: options.cwd,
        entryPoints: [options.filePath],
        bundle: mode === "child",
        write: false,
        platform: "node",
        format: "esm",
        plugins: [
          ...(mode === "child" ? resolvedImportPlugin(options) : [parent]),
          {
            name: "read-output",
            setup(b) {
              b.onEnd((result) => {
                if (!result.errors.length)
                  values.push(
                    runMapped(
                      result.outputFiles![0].text,
                      options.filePath,
                      "process.stdout.write(compiled.value)"
                    )
                  );
              });
            }
          }
        ]
      });
      const seen = (...colors: string[]) =>
        vi.waitFor(() => expect(values).toEqual(colors), { timeout: 5000 });
      try {
        await context.watch();
        await seen("green");
        await fs.writeFile(exact, 'module.exports="blue"');
        await seen("green", "blue");
        await fs.unlink(exact);
        await seen("green", "blue", "green");
      } finally {
        await context.dispose();
      }
    }
  );

  it("watches a higher-priority bare CommonJS subpath in the mapped graph", async () => {
    const { options, target } = await publicScopeFixture(
      'import color from "./paint.cjs"; export {color};'
    );
    const pkg = join(options.cwd, "node_modules", "palette");
    await fs.mkdir(pkg, { recursive: true });
    await fs.writeFile(join(pkg, "package.json"), '{"name":"palette"}');
    await fs.writeFile(join(pkg, "tone.json"), '"red"');
    await fs.writeFile(
      join(options.cwd, "paint.cjs"),
      'module.exports=require("palette/tone")'
    );
    await fs.writeFile(
      options.filePath,
      'export {color} from "@vanilla-extract/css/fileScope";'
    );
    useCacheFixtureCwd(options.cwd);
    const cache = new CompilationCache();
    const counter = countNativeBuilds();
    const compileOptions = {
      ...options,
      cache,
      contents: await fs.readFile(options.filePath, "utf8")
    };
    const first = await compile(compileOptions);
    const watches = [...(first.watchDirs ?? [])];
    expect(watches).toContain(pkg);
    first.watchDirs!.length = 0;
    const warm = await compile(compileOptions);
    expect(counter).toHaveBeenCalledTimes(1);
    expect(warm.watchDirs).toEqual(watches);
    const emitted: string[] = [];
    const child = await esbuild.context({
      absWorkingDir: options.cwd,
      entryPoints: [options.filePath],
      platform: "node",
      format: "esm",
      bundle: true,
      write: false,
      plugins: [
        ...resolvedImportPlugin(options),
        {
          name: "observe-output",
          setup(build) {
            build.onEnd((result) => {
              if (!result.errors.length)
                emitted.push(result.outputFiles![0].text);
            });
          }
        }
      ]
    });
    const preferred = join(pkg, "tone.ts");
    try {
      await child.watch();
      await vi.waitFor(() =>
        expect(emitted.at(-1)).toContain(pathToFileURL(target).href)
      );
      await fs.writeFile(preferred, 'export = "blue";');
      await vi.waitFor(() => expect(emitted.at(-1)).toContain('"blue"'), {
        timeout: 3000
      });
      await fs.unlink(preferred);
      await vi.waitFor(
        () => expect(emitted.at(-1)).toContain(pathToFileURL(target).href),
        { timeout: 3000 }
      );
    } finally {
      await child.dispose();
    }
  });

  it("rebuilds the selected local CommonJS link and directory winner", async () => {
    const { options, target } = await publicScopeFixture(
      'import color from "./nested.cjs";export {color};'
    );
    const dir = dirname(target),
      owner = join(dir, "nested.cjs"),
      active = join(dir, "active.js"),
      green = join(dir, "green.cjs"),
      jsx = join(dir, "source.jsx"),
      ts = join(dir, "active.ts"),
      other = join(dir, "unrelated.txt");
    await fs.writeFile(owner, 'module.exports=require("./active");');
    await fs.writeFile(green, 'module.exports="green";');
    await fs.writeFile(
      jsx,
      "/** @jsx paint */ const paint=(tag)=>tag;module.exports=<blue/>;"
    );
    await fs.writeFile(other, "a");
    await fs.symlink(green, active);
    expect(createRequire(owner).resolve("./active")).toBe(green);
    const colors: string[] = [];
    const context = await esbuild.context({
      bundle: true,
      write: false,
      absWorkingDir: dir,
      entryPoints: ["watch.css"],
      plugins: [
        {
          name: "paint-watch",
          setup(b) {
            b.onResolve({ filter: /^watch[.]css$/ }, () => ({
              path: "paint.css",
              namespace: "paint"
            }));
            b.onLoad({ filter: /.*/, namespace: "paint" }, async () => {
              const res = await compile({
                ...options,
                contents:
                  'export {color} from "@vanilla-extract/css/fileScope";'
              });
              const color = runMapped(
                res.source,
                options.filePath,
                "console.log(compiled.color)"
              ).trim();
              if (colors.length === 0) {
                expect(res.watchFiles).toEqual(
                  expect.arrayContaining([green, active, owner])
                );
                expect(res.watchDirs).toContain(dir);
              }
              return {
                contents: ".paint{color:" + color + "}",
                loader: "css",
                watchFiles: res.watchFiles,
                watchDirs: res.watchDirs
              };
            });
            b.onEnd((out) => {
              if (!out.errors.length)
                colors.push(
                  out.outputFiles![0].text.match(/color: (\w+);/)![1]
                );
            });
          }
        }
      ]
    });
    const seen = (expected: string[]) =>
      vi.waitFor(() => expect(colors).toEqual(expected), { timeout: 5500 });
    try {
      await context.watch();
      await seen(["green"]);
      await fs.writeFile(other, "b");
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(colors).toEqual(["green"]);
      await fs.writeFile(green, 'module.exports="red";');
      await seen(["green", "red"]);
      const { root: staging } = await fixture();
      const staged = join(staging, "active.js");
      await fs.symlink(jsx, staged);
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(colors).toEqual(["green", "red"]);
      await fs.rename(staged, active);
      await seen(["green", "red", "blue"]);
      await fs.writeFile(
        ts,
        'const color:string="purple";module.exports=color;'
      );
      await seen(["green", "red", "blue", "purple"]);
    } finally {
      await context.dispose();
    }
  });

  it("observes the nearer package type of a side-effect-only .js with free require", async () => {
    const { options, target } = await publicScopeFixture(
      'import "./nested/side.js";export const color=globalThis.paint;'
    );
    const nested = join(dirname(target), "nested"),
      manifest = join(nested, "package.json");
    await fs.mkdir(nested);
    await fs.writeFile(
      join(nested, "side.js"),
      'globalThis.paint=require("./paint.cjs");'
    );
    await fs.writeFile(join(nested, "paint.cjs"), 'module.exports="blue";');
    const rows = [];
    for (const type of ["commonjs", "module"]) {
      await fs.writeFile(manifest, JSON.stringify({ type }));
      const result = await compile({
        ...options,
        contents:
          'import * as scope from "@vanilla-extract/css/fileScope";export {scope};'
      });
      const id = JSON.stringify(pathToFileURL(target).href);
      const run =
        type === "commonjs"
          ? "console.log(compiled.scope.color,compiled.scope===await import(" +
            id +
            "));"
          : "console.log(compiled.scope.color)";
      rows.push({
        value: runMapped(result.source, options.filePath, run).trim(),
        native: result.source.includes(pathToFileURL(target).href),
        watched: result.watchFiles.includes(manifest)
      });
    }
    expect(rows).toEqual([
      { value: "blue true", native: true, watched: true },
      { value: "blue", native: false, watched: true }
    ]);
  });

  it.each(["ts", "mts", "cts", "free", "bound"] as const)(
    "selects the executable local dependency for %s",
    async (mode) => {
      const typed = mode !== "free" && mode !== "bound";
      const { options, target } = await publicScopeFixture("", typed);
      const leaf = join(dirname(target), typed ? "tone." + mode : "tone.cjs");
      await fs.writeFile(
        leaf,
        mode === "cts"
          ? 'const color:string="blue";module.exports=color;'
          : typed
            ? 'const color:string="blue";export default color;'
            : 'module.exports="blue";'
      );
      await fs.writeFile(
        target,
        typed
          ? 'export {default as color} from "./tone.' + mode + '";'
          : (mode === "bound"
              ? 'import {createRequire} from "node:module";const require=createRequire(import.meta.url);'
              : "") + 'export const color=require("./tone.cjs");'
      );
      const result = await compile({
        ...options,
        readFileBytes: (file) => fs.readFile(file),
        contents:
          'import * as scope from "@vanilla-extract/css/fileScope"; export {scope};'
      });
      const native = mode === "bound";
      expect(
        runMapped(
          result.source,
          options.filePath,
          "console.log(compiled.scope.color" +
            (native
              ? ",compiled.scope===await import(" +
                JSON.stringify(pathToFileURL(target).href) +
                ")"
              : "") +
            ")"
        ).trim()
      ).toBe(native ? "blue true" : "blue");
      expect(result.source.includes(pathToFileURL(target).href)).toBe(native);
      if (!native) expect(result.watchFiles).toContain(leaf);
    }
  );

  it.each([false, true])(
    "isolates mapping lookup resolveDir from its actual import (alternate first %s)",
    async (alternateFirst) => {
      const api = "@vanilla-extract/css/fileScope";
      const { options, target } = await publicScopeFixture(
        'export let color="blue";export function paint(){color="green"}'
      );
      const other = await publicScopeFixture('export const color="red"');
      const lookups: string[] = [];
      const result = await compile({
        ...options,
        contents:
          'import * as scope from "@vanilla-extract/css/fileScope";export {scope};export const lazy=()=>import("@vanilla-extract/css/fileScope");',
        plugins: [
          {
            name: "lookup-directories",
            setup(b) {
              b.onStart(async () => {
                for (const dir of alternateFirst
                  ? [other.options.cwd, options.cwd]
                  : [options.cwd, other.options.cwd]) {
                  const found = await b.resolve(api, {
                    importer: options.filePath,
                    resolveDir: dir,
                    namespace: "file",
                    kind: "import-statement"
                  });
                  expect(found.errors).toEqual([]);
                  lookups.push(found.path);
                }
              });
            }
          }
        ]
      });
      const url = pathToFileURL(target).href;
      expect(lookups).toEqual(alternateFirst ? [target, url] : [url, target]);
      expect(
        runMapped(
          result.source,
          options.filePath,
          "const direct=await import(" +
            JSON.stringify(url) +
            ");const before=compiled.scope.color;direct.paint();console.log(before,direct===compiled.scope,direct===await compiled.lazy(),compiled.scope.color);"
        ).trim()
      ).toBe("blue true true green");
      expect(result.watchFiles).toContain(target);
      expect(result.watchFiles).toContain(join(options.cwd, "package.json"));
      expect(result.watchFiles).not.toContain(
        join(other.options.cwd, "package.json")
      );
      expect(result.watchFiles).not.toContain(other.target);
    }
  );

  it.each(["cjs", "js"] as const)(
    "follows executable local requires in a .%s mapped graph",
    async (ext) => {
      const { options, target } = await publicScopeFixture(
        'import paint from "./tone.' +
          ext +
          '"; export const color=paint.color;'
      );
      const dir = options.cwd,
        tone = join(dir, "tone." + ext),
        leaf = join(dir, "paint.jsx"),
        json = join(dir, "info.json");
      await fs.writeFile(json, '{"color":"blue"}');
      await fs.writeFile(
        join(dir, "plain.js"),
        'module.exports=require("./info.json")'
      );
      await fs.writeFile(
        leaf,
        "/** @jsx paint */\nconst paint=tag=>tag;module.exports=<blue/>;"
      );
      const api = "@vanilla-extract/css/fileScope";
      for (const bundled of [false, true]) {
        await fs.writeFile(
          tone,
          bundled
            ? 'exports.color=require("./paint.jsx");'
            : 'exports.color=require("./plain").color;'
        );
        const contents = 'import * as ns from "' + api + '";export {ns};';
        const result = await compile({ ...options, contents });
        const url = pathToFileURL(target).href;
        expect(
          runMapped(
            result.source,
            options.filePath,
            bundled
              ? "console.log(compiled.ns.color)"
              : "console.log(compiled.ns.color,compiled.ns===await import(" +
                  JSON.stringify(url) +
                  "));"
          ).trim()
        ).toBe(bundled ? "blue" : "blue true");
        expect(result.watchFiles).toContain(bundled ? leaf : json);
        expect(result.source.includes(url)).toBe(!bundled);
      }
    }
  );

  it.each([
    { target: "es2020" },
    { supported: { "import-attributes": false } },
    { target: "es2020", supported: { "import-attributes": true } }
  ])(
    "executes the emitted attributed public mapping (%j)",
    async (transform) => {
      const { options } = await publicScopeFixture(
        '{"color":"blue"}',
        false,
        "tone.json"
      );
      const contents =
        'import palette from "@vanilla-extract/css/fileScope" with {type:"json"}; export const css=".box { color: "+palette.color+"; }";';
      const result = await compile({
        ...options,
        contents,
        plugins: [
          {
            name: "output-syntax",
            setup(build) {
              Object.assign(build.initialOptions, transform);
            }
          }
        ]
      });
      const output = join(options.cwd, "compiled.mjs");
      await fs.writeFile(output, result.source);
      expect(createRequire(options.filePath)(output).css).toBe(
        ".box { color: blue; }"
      );
    }
  );

  it.each(["native", "mixed"] as const)(
    "interprets each local JSON edge in the %s graph",
    async (mode) => {
      const spec = "@vanilla-extract/css/fileScope";
      const { options, target } = await publicScopeFixture(
        'export * from "./middle.mjs"'
      );
      const leaf = join(options.cwd, "tone.json"),
        raw = '{"color":"blue"}';
      await fs.writeFile(leaf, raw);
      const source =
        mode === "native"
          ? 'export {default as value} from "./tone.json" with {type:"json"};'
          : 'export {default as value} from "./tone.json" with {type:"text"}; export const bytes=async()=>(await import("./tone.json",{with:{type:"bytes"}})).default;';
      await fs.writeFile(join(options.cwd, "middle.mjs"), source);
      const contents = 'import * as scope from "' + spec + '";export {scope};';
      const result = await compile({
        ...options,
        contents,
        esbuild: {
          ...esbuild,
          build: (o) => esbuild.build({ ...o, target: "es2020" })
        }
      });
      const code =
        mode === "native"
          ? "const direct=await import(" +
            JSON.stringify(pathToFileURL(target).href) +
            ");console.log(compiled.scope===direct,compiled.scope.value===direct.value,compiled.scope.value.color);"
          : "const b=await compiled.scope.bytes();console.log(JSON.stringify([compiled.scope.value,b instanceof Uint8Array,[...b]]));";
      expect(runMapped(result.source, options.filePath, code).trim()).toBe(
        mode === "native"
          ? "true true blue"
          : JSON.stringify([raw, true, [...Buffer.from(raw)]])
      );
      if (mode === "mixed") {
        const stock = await esbuild.build({
          target: "es2020",
          format: "esm",
          platform: "node",
          bundle: true,
          write: false,
          stdin: {
            contents: 'import * as scope from "./scope.mjs";export {scope};',
            resolveDir: options.cwd
          }
        });
        expect(
          runMapped(stock.outputFiles[0].text, options.filePath, code).trim()
        ).toBe(JSON.stringify([raw, true, [...Buffer.from(raw)]]));
      }
      expect(result.source.includes(pathToFileURL(target).href)).toBe(
        mode === "native"
      );
      expect(result.watchFiles).toContain(leaf);
    }
  );

  it("classifies repeated text and bytes edges in a Node launch with native text modules", async () => {
    const api = "@vanilla-extract/css/fileScope",
      flag = "--experimental-import-text";
    const { root } = await fixture(),
      runner = join(root, "check-text.cjs");
    await fs.writeFile(
      runner,
      `
      const fs=require("node:fs/promises"),{pathToFileURL}=require("node:url");
      const load=require("node:module").createRequire(${JSON.stringify(join(process.cwd(), "package.json"))});
      const {compile}=load("./dist/cjs/index.cjs"), esbuild=load("esbuild");
      const {globalStyle}=load("@vanilla-extract/css"), adapter=load("@vanilla-extract/css/adapter");
      const {setFileScope,endFileScope}=load("@vanilla-extract/css/fileScope");
      const {transformCss}=load("@vanilla-extract/css/transformCss");
      const rows=JSON.parse(process.argv[2]),flag="--experimental-import-text";
      if(process.allowedNodeEnvironmentFlags.has(flag)) {
        const opts=process.env.NODE_OPTIONS??"";
        process.env.NODE_OPTIONS=process.argv[3]==="native"?opts.replace(flag,""):opts+" "+flag;
      }
      (async()=>{
        const output=[];
        for(const {options,mode,entry,leaf} of rows){
          const direct=mode.startsWith("direct"),owned=mode==="direct"||mode==="owned";
          let reads=0;
          const {source,watchFiles}=await compile({...options,resolverCache:new Map(),
            ...(owned&&{async readFileBytes(file){if(file===leaf){reads++;return Buffer.from("reader-blue")}return fs.readFile(file)}}),
            contents:(direct?'import value from "${api}" with {type:"text"};':'import * as scope from "${api}";export {scope};const value=scope.value;')+
              'export {value};export const paint=style=>style(".swatch",{vars:{"--tone":value}});',
            esbuild:{...esbuild,build:o=>esbuild.build({...o,target:"es2020"})}});
          const header='import {createRequire} from "node:module";const require=createRequire('+JSON.stringify(entry)+');\\n';
          const compiled=await import("data:text/javascript;base64,"+Buffer.from(header+source).toString("base64"));
          const url=pathToFileURL(entry).href,external=source.includes(url),bytes=await compiled.scope?.bytes?.();
          const cssObjs=[];
          adapter.setAdapter({appendCss(c){cssObjs.push(c)},registerClassName(){},registerComposition(){},markCompositionUsed(){},onEndFileScope(){},getIdentOption(){return "short"}});
          setFileScope("swatch.css.ts","colors");
          try{compiled.paint(globalStyle)}finally{endFileScope();adapter.removeAdapter()}
          const css=transformCss({cssObjs,localClassNames:[],composedClassLists:[],usedCompositions:[]}).join("");
          output.push({mode,value:compiled.value,external,same:external?compiled.scope===await import(url):null,
            bytes:bytes?[bytes instanceof Uint8Array,Array.from(bytes)]:null,reads,watched:watchFiles.includes(leaf),css});
        }
        await fs.writeFile(process.argv[4], JSON.stringify(output));
      })().catch(error=>{console.error(error);process.exitCode=1});
    `
    );
    const launches = process.allowedNodeEnvironmentFlags.has(flag)
      ? [false, true]
      : [false];
    for (const native of launches) {
      const rows = [];
      for (const mode of [
        "text",
        "mixed",
        ...(native ? ["owned", "direct", "direct-unowned"] : [])
      ]) {
        const { options, target } = await publicScopeFixture("");
        const leaf = join(options.cwd, "tone.txt"),
          direct = mode.startsWith("direct");
        await fs.writeFile(leaf, "native-blue");
        await fs.writeFile(
          target,
          'export {default as value} from "./tone.txt" with {type:"text"};' +
            (mode === "mixed"
              ? 'export const bytes=async()=>(await import("./tone.txt",{with:{type:"bytes"}})).default;'
              : "")
        );
        if (direct)
          await fs.writeFile(
            join(options.cwd, "package.json"),
            JSON.stringify({
              name: "@vanilla-extract/css",
              exports: {
                "./fileScope": { import: "./tone.txt", require: "./scope.cjs" }
              }
            })
          );
        const entry = direct ? leaf : target;
        rows.push({
          mode,
          entry,
          leaf,
          options: { ...options, resolvedImports: { [api]: entry } }
        });
      }
      const env = { ...process.env };
      if (native)
        env.NODE_OPTIONS = [env.NODE_OPTIONS, flag].filter(Boolean).join(" ");
      const receipt = join(root, `result-${native}.json`);
      await promisify(execFile)(
        process.execPath,
        [runner, JSON.stringify(rows), native ? "native" : "ordinary", receipt],
        { env }
      );
      const results = JSON.parse(await fs.readFile(receipt, "utf8"));
      expect(results).toHaveLength(rows.length);
      for (const [i, { mode }] of rows.entries()) {
        const owned = mode === "owned" || mode === "direct",
          external = native && mode === "text",
          value = owned ? "reader-blue" : "native-blue";
        expect(results[i]).toEqual({
          mode,
          value,
          external,
          same: external ? true : null,
          bytes: mode === "mixed" ? [true, [...Buffer.from(value)]] : null,
          reads: owned ? 1 : 0,
          watched: true,
          css: expect.stringMatching(
            new RegExp("[.]swatch\\s*\\{[^}]*--tone:\\s*" + value + ";")
          )
        });
      }
    }
  });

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
    useCacheFixtureCwd(options.cwd);
    const cache = new CompilationCache();
    const builds = countNativeBuilds();
    cache.configure({ type: "memory" }, options.cwd, "mapped-session");
    const contents = 'export {color} from "@vanilla-extract/css/fileScope";';
    const requests = [
      { phase: "initial native mapping", value: undefined, reads: 0 },
      { phase: "cold pink reader", value: "pink", reads: 1 },
      { phase: "retained pink reader", value: "pink", reads: 1, newBuilds: 0 },
      // The rejected pink entry and its replacement own separate reads of blue.
      { phase: "changed blue reader", value: "blue", reads: 2, newBuilds: 1 },
      { phase: "restored native mapping", value: undefined, reads: 0 }
    ];
    for (const { phase, value, reads, newBuilds } of requests) {
      const before = builds.mock.calls.length;
      const reader = vi.fn(async (path: string) =>
        path === target
          ? Buffer.from(`export const color=${JSON.stringify(value)};`)
          : fs.readFile(path)
      );
      cache.begin(value ? reader : undefined);
      const result = await compile({ ...options, cache, contents });
      expect(result.source.includes(pathToFileURL(target).href), phase).toBe(
        value === undefined
      );
      expect(
        runMapped(
          result.source,
          options.filePath,
          "process.stdout.write(compiled.color)"
        ),
        phase
      ).toBe(value ?? "pink");
      expect(
        reader.mock.calls.filter(([path]) => path === target),
        phase
      ).toHaveLength(reads);
      if (newBuilds !== undefined)
        expect(builds.mock.calls.length - before, phase).toBe(newBuilds);
      if (value === "blue")
        await expect(cache.end(), phase).rejects.toThrow(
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

  it.each([
    "inject",
    "mapped-first",
    "local-first",
    "host-inject",
    "caller-load",
    "query-redirect"
  ] as const)("scopes the actual runtime on %s load", async (order) => {
    const workspace = join(process.cwd(), "package.json");
    const api = "@vanilla-extract/css/fileScope",
      runtime = createRequire(workspace).resolve(api);
    const cacheDir = join(process.cwd(), ".cache");
    await fs.mkdir(cacheDir, { recursive: true });
    const root = await fs.mkdtemp(join(cacheDir, "runtime-load-"));
    roots.push(root);
    const filePath = join(root, "entry.js");
    const read = vi.fn(async (path: string) => {
      const source = await fs.readFile(path, "utf8");
      if (path !== runtime) return source;
      return (
        source +
        '\nglobalThis.observedScopes.push(require("node:module").createRequire(' +
        JSON.stringify(workspace) +
        ')(["@vanilla-extract/css","fileScope"].join("/")).hasFileScope());'
      );
    });
    const end = vi.fn(() => {});
    const supplied = vi.fn(async () => ({
      contents: await read(runtime),
      resolveDir: dirname(runtime)
    }));
    const redirect = vi.fn(() => ({ path: runtime }));
    let querying = false;
    const imports = [
      'import {hasFileScope as mapped} from "' + api + '";',
      "import {hasFileScope as local} from " + JSON.stringify(runtime) + ";"
    ];
    const result = await compile({
      cwd: root,
      originalPath: filePath,
      filePath,
      format: "esm",
      resolvedImports: { [api]: runtime },
      resolverCache: new Map(),
      readFile: read,
      contents:
        (order === "local-first" ? imports.reverse() : imports).join("") +
        "export const same=mapped===local;export {local};",
      plugins: [
        {
          name: "runtime-initialization",
          setup(b) {
            b.initialOptions.define = { CHILD_RUNTIME: "true" };
            if (
              order === "inject" ||
              order === "host-inject" ||
              order === "caller-load" ||
              order === "query-redirect"
            )
              b.initialOptions.inject = [runtime];
            if (order === "host-inject")
              b.onResolve({ filter: /.*/ }, (args) =>
                args.kind === "entry-point" && args.path === runtime
                  ? redirect()
                  : undefined
              );
            if (order === "query-redirect")
              b.onResolve({ filter: /.*/ }, async (args) => {
                if (
                  args.kind !== "entry-point" ||
                  args.path !== runtime ||
                  querying
                )
                  return undefined;
                querying = true;
                try {
                  const query = await b.resolve(runtime, {
                    kind: args.kind,
                    resolveDir: args.resolveDir,
                    namespace: args.namespace
                  });
                  expect(query.path).toBe(runtime);
                } finally {
                  querying = false;
                }
                return redirect();
              });
            if (order === "caller-load")
              b.onLoad({ filter: /fileScope[.]cjs[.]js$/ }, (args) =>
                args.path === runtime ? supplied() : undefined
              );
            b.onResolve({ filter: /fileScope$/ }, () => undefined);
            b.onEnd(end);
          }
        }
      ]
    });
    const producer =
      order === "caller-load" ||
      order === "host-inject" ||
      order === "query-redirect";
    expect(
      JSON.parse(
        runMapped(
          result.source,
          filePath,
          "console.log(JSON.stringify([compiled.same,globalThis.observedScopes,compiled.local()]));",
          "globalThis.observedScopes=[];"
        )
      )
    ).toEqual([true, [producer], false]);
    expect(result.cssScopeOrigins.some((o) => o.origin === runtime)).toBe(
      producer
    );
    expect(read.mock.calls.filter(([p]) => p === runtime)).toHaveLength(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(supplied).toHaveBeenCalledTimes(order === "caller-load" ? 1 : 0);
    expect(redirect).toHaveBeenCalledTimes(
      order === "host-inject" || order === "query-redirect" ? 1 : 0
    );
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
      useCacheFixtureCwd(root);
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
    useCacheFixtureCwd(root);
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
    useCacheFixtureCwd(root);
    const filePath = join(root, "entry.ts");
    const target = join(root, "mapped-scope.cjs");
    await fs.writeFile(
      target,
      `exports.readVariant = () => "host";
       exports.hasFileScope = () => false;
       exports.setFileScope = exports.endFileScope = () => {};`
    );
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
    await fs.writeFile(
      target,
      `exports.readVariant = () => "updated";
       exports.hasFileScope = () => false;
       exports.setFileScope = exports.endFileScope = () => {};`
    );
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
      useCacheFixtureCwd(root);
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
    useCacheFixtureCwd(root);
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
        const preset = label => () => ({plugins:[() => ({name:label, visitor:{
          Program:{ enter(){ log("+"+label) }, exit(){ log("-"+label) } },
          StringLiteral(path){ if(path.node.value.startsWith("seed")) { log(label); path.node.value += label } }
        }})]});
        module.exports={overrides:[{test: filename=>filename?.endsWith("palette.js"),
          wrapPluginVisitorMethod(key,type,fn) {
            return function(...args) {
              const result=fn.apply(this,args);
              if((key==="A" || key==="B") && type==="exit" && args[0].isProgram()) {
                const entry=args[0].node.body.find(s=>s.declaration?.declarations?.[0]?.id.name==="visits");
                if(entry) entry.declaration.declarations[0].init.value+="|"+key;
              }
              return result;
            }
          },
          passPerPreset:${ownPass}, presets:[preset("A"),preset("B")]}]};
      `
        );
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
          expect(output.visits).toBe(ownPass ? "start|A|B" : "start|B|A");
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

  it("reports the scoped dependency for inherited parameter decorator syntax", async () => {
    const { root } = await fixture(),
      dep = join(root, "decorated.ts"),
      owner = join(root, "owner.ts");
    await fs.writeFile(
      dep,
      "function mark(t:unknown,k:unknown,i:number) {events.push(String(i));} export class Tool { use(@mark value:string){return value;} }"
    );
    const options = {
      cwd: root,
      filePath: owner,
      originalPath: owner,
      contents: 'export {Tool} from "./decorated.ts";',
      resolverCache: new Map<string, string>(),
      parserPlugins: ["decorators-legacy" as const]
    };
    await expect(compile(options)).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          location: expect.objectContaining({
            file: expect.stringMatching(/decorated[.]ts$/)
          }),
          text: expect.stringMatching(/[Pp]arameter decorators/),
          notes: expect.arrayContaining([
            expect.objectContaining({
              text: expect.stringContaining("experimentalDecorators")
            })
          ])
        })
      ]
    });
    await fs.writeFile(
      join(root, "tsconfig.json"),
      '{"compilerOptions":{"experimentalDecorators":true}}'
    );
    const ok = await compile({
      ...options,
      plugins: [
        {
          name: "child-tsconfig",
          setup(b) {
            b.initialOptions.tsconfig = join(root, "tsconfig.json");
          }
        }
      ]
    });
    expect(evaluate(ok.source).events).toContain("0");
  });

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
it("classifies a reader-owned mapped runtime after the issuer changes its require export", async () => {
  const { root } = await fixture(),
    filePath = join(root, "entry.js"),
    api = "@vanilla-extract/css/fileScope";
  const a = join(root, "a.cjs"),
    b = join(root, "b.cjs");
  for (const [path, color] of [
    [a, "pink"],
    [b, "blue"]
  ])
    await fs.writeFile(
      path,
      "exports.color=" +
        JSON.stringify(color) +
        ";exports.hasFileScope=()=>false;exports.endFileScope=exports.setFileScope=()=>{};"
    );
  await fs.writeFile(join(root, "public.mjs"), 'export const color="native";');
  const manifest = join(root, "package.json"),
    choose = (f: string) =>
      fs.writeFile(
        manifest,
        JSON.stringify({
          name: "@vanilla-extract/css",
          exports: { "./fileScope": { import: "./public.mjs", require: f } }
        })
      );
  await choose("./a.cjs");
  const native = createRequire(filePath);
  const first = native(api);
  for (const [choice, current] of [
    ["./a.cjs", a],
    ["./b.cjs", b],
    ["./a.cjs", a]
  ]) {
    await choose(choice);
    expect(native(api)).toBe(first);
    for (const path of [a, b]) {
      const read = vi.fn((f: string) => fs.readFile(f, "utf8"));
      const result = await compile({
        cwd: root,
        filePath,
        originalPath: filePath,
        format: "esm",
        contents: 'export {color} from "@vanilla-extract/css/fileScope";',
        readFile: read,
        resolvedImports: { [api]: path },
        resolverCache: new Map()
      });
      expect(read.mock.calls.filter(([f]) => f === path)).toHaveLength(1);
      await fs.writeFile(
        join(root, "out.mjs"),
        'import {createRequire} from "node:module";const require=createRequire(import.meta.url);\n' +
          result.source
      );
      const runner = join(root, "check.mjs");
      await fs.writeFile(
        runner,
        'import {color} from "./out.mjs";process.stdout.write(color);'
      );
      expect(
        execFileSync(process.execPath, [runner], { encoding: "utf8" })
      ).toBe(path === a ? "pink" : "blue");
      expect(
        result.cssScopeOrigins.some((x) => x.origin === path),
        choice + " / " + path
      ).toBe(path !== current);
    }
  }
});
