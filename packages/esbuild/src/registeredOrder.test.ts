import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { build, context, type BuildOptions, type BuildResult } from "esbuild";
import { expect, it } from "vitest";
import { buildWithMincho, minchoEsbuildPlugins } from "./index.js";
import { classDeclarationValues } from "./fixtureCss.testUtils.js";

it.each(["{ chip }", "*"])(
  "links a local export %s to its initialized palette",
  async (forward) => {
    const parent = resolve(".cache");
    await mkdir(parent, { recursive: true });
    const root = await mkdtemp(join(parent, "palette-barrel-"));
    try {
      const files = {
        "entry.js":
          'import "./init.js";import {chip} from "./barrel.js";export const cls=chip();',
        "barrel.js": `export ${forward} from "./core.js";`,
        "core.js":
          'import {palette} from "./palette.js";import {style} from "@vanilla-extract/css";export function chip(){return style({color:palette.color})}',
        "init.js": 'import {palette} from "./palette.js";palette.color="blue";',
        "palette.js": 'export const palette={color:"red"};'
      };
      await Promise.all(
        Object.entries(files).map(([file, source]) =>
          writeFile(join(root, file), source)
        )
      );
      const result = await build({
        absWorkingDir: root,
        entryPoints: ["entry.js"],
        outdir: "out",
        bundle: true,
        format: "cjs",
        platform: "node",
        write: false,
        logLevel: "silent",
        plugins: minchoEsbuildPlugins({
          extractCalls: { "./barrel.js": ["chip"] }
        })
      });
      const module = { exports: { cls: "" } };
      runInNewContext(
        result.outputFiles.find((f) => f.path.endsWith(".js"))!.text,
        { module }
      );
      expect(module.exports.cls).toMatch(/^[\w-]+$/);
      const css = result.outputFiles.find((f) => f.path.endsWith(".css"))!.text;
      const rule = new RegExp(
        "\\." + module.exports.cls + "\\s*\\{\\s*color: (\\w+);\\s*\\}",
        "g"
      );
      expect([...css.matchAll(rule)].map((match) => match[1])).toEqual([
        "blue"
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it("preserves the selected application method, receiver and exception after initialization", async () => {
  const root = await mkdtemp(join(tmpdir(), "mincho-ordinary-provider-"));
  const modules = join(root, "node_modules");
  const provider = join(modules, "palette-preset");
  const app = join(modules, "app-css");
  try {
    await Promise.all(
      [provider, app].map((dir) => mkdir(dir, { recursive: true }))
    );
    const use = createRequire(resolve("package.json"));
    await writeFile(
      join(app, "package.json"),
      JSON.stringify({ name: "app-css", exports: "./index.mjs" })
    );
    await writeFile(
      join(app, "index.mjs"),
      'export const css = rule => "app-" + rule.color;'
    );
    await writeFile(
      join(provider, "package.json"),
      JSON.stringify({
        name: "palette-preset",
        exports: { ".": "./index.mjs", "./effects": "./effects.mjs" }
      })
    );
    await writeFile(
      join(provider, "effects.mjs"),
      `
      export const palette={color:"red"}; export let visits=0;
      export function init(){visits++; trace.push("init"); palette.color="blue"}
    `
    );
    await writeFile(
      join(root, "entry.mjs"),
      `
      import {system} from "palette-preset"; import {init,visits} from "palette-preset/effects";
      init(); export const chip=system.css({display:"block"}); export {visits};
    `
    );
    for (const mode of ["plain", "sibling", "alias"]) {
      await writeFile(
        join(provider, "index.mjs"),
        `
        import {palette} from "./effects.mjs";
        ${mode === "plain" ? "" : 'import {css} from "@mincho-js/css";'}
        ${mode === "sibling" ? 'export const unused=()=>css({color:"red"});' : ""}
        export const system={tag:"method",css(rule){
          trace.push(this.tag); if (failure) throw failure;
          return ${mode === "alias" ? "css({...rule,color:palette.color})" : '"app-"+palette.color'};
        }};
      `
      );
      const result = await build({
        absWorkingDir: root,
        entryPoints: ["entry.mjs"],
        outdir: "out",
        bundle: true,
        format: "cjs",
        platform: "node",
        write: false,
        logLevel: "silent",
        // The temporary application uses the workspace's installed SDK.
        ...(mode === "sibling" && { external: ["@mincho-js/css"] }),
        ...(mode === "alias" && { alias: { "@mincho-js/css": "app-css" } }),
        plugins: minchoEsbuildPlugins({
          extractCalls: { "palette-preset": ["system.css"] }
        })
      });
      const js = result.outputFiles.find((f) => f.path.endsWith(".js"))!.text;
      const trace: string[] = [];
      const module = { exports: {} };
      runInNewContext(js, {
        module,
        require: use,
        trace,
        failure: null,
        process: { env: {} }
      });
      expect(module.exports).toMatchObject({ chip: "app-blue", visits: 1 });
      expect(trace).toEqual(["init", "method"]);
      trace.length = 0;
      const failure = new Error("application method");
      let thrown: unknown;
      try {
        runInNewContext(js, {
          module: { exports: {} },
          require: use,
          trace,
          failure,
          process: { env: {} }
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBe(failure);
      expect(trace).toEqual(["init", "method"]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

it("publishes registered and JSX classes across a literal palette in direct builds and watch", async () => {
  const parent = resolve(".cache");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "registered-order-"));
  const palette = join(root, "palette.cjs");
  const data = (color: string) => `exports.button={color:"${color}"};`;
  const mincho = {
    extractCalls: { "./factory.js": ["make"] },
    jsxCssProp: true
  };
  const options = {
    absWorkingDir: root,
    entryPoints: ["entry.jsx"],
    outdir: "out",
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    logLevel: "silent",
    jsxFactory: "element"
  } satisfies BuildOptions;
  const verify = (js: string, css: string, color: string) => {
    const module = {
      exports: {} as { chip: string; Box: () => { className: string } }
    };
    runInNewContext(js, {
      module,
      exports: module.exports,
      process: { env: { NODE_ENV: "production" } }
    });
    expect(css).toMatch(
      new RegExp("\\." + module.exports.chip + "\\s*\\{\\s*color: green;")
    );
    const boxClass = module.exports.Box().className;
    expect(css).toMatch(
      new RegExp("\\." + boxClass + "\\s*\\{\\s*color: " + color + ";")
    );
    expect(classDeclarationValues(module.exports.chip, css, "color")).toEqual([
      "green"
    ]);
    expect(classDeclarationValues(boxClass, css, "color")).toEqual([color]);
  };
  const output = (r: BuildResult, ext: string) =>
    r.outputFiles!.find((f) => f.path.endsWith(ext))!.text;
  try {
    await Promise.all([
      writeFile(palette, data("red")),
      writeFile(
        join(root, "factory.js"),
        'import {style} from "@vanilla-extract/css"; export const make=rule=>style(rule);'
      ),
      writeFile(
        join(root, "entry.jsx"),
        `import {make} from "./factory.js";
        const styles=require("./palette.cjs");
        export const chip=make({color:"green"});
        function element(tag, props){return props;}
        export const Box=()=> <div css={styles.button}/>;`
      )
    ]);
    for (const result of [
      await build({ ...options, plugins: minchoEsbuildPlugins(mincho) }),
      await buildWithMincho({ ...options, mincho })
    ])
      verify(output(result, ".js"), output(result, ".css"), "red");
    await expect(
      build({
        ...options,
        plugins: [
          {
            name: "application-palette",
            setup(host) {
              host.onLoad({ filter: /palette\.cjs$/ }, () => ({
                contents: 'throw new Error("application palette");',
                loader: "js"
              }));
            }
          },
          ...minchoEsbuildPlugins(mincho)
        ]
      })
    ).rejects.toThrow(/unproven initialization order/i);
    const ctx = await context({
      ...options,
      write: true,
      plugins: minchoEsbuildPlugins(mincho)
    });
    try {
      await ctx.watch();
      await ctx.rebuild();
      await writeFile(
        palette,
        'throw new Error("palette executed prematurely");' + data("red")
      );
      await expect(ctx.rebuild()).rejects.toThrow(
        /unproven initialization order/i
      );
      await writeFile(palette, data("blue"));
      const readPair = () =>
        Promise.all([
          readFile(join(root, "out/entry.js")),
          readFile(join(root, "out/entry.css"))
        ]);
      await expect
        .poll(
          async () => {
            const [js, css] = await readPair();
            verify(js.toString("utf8"), css.toString("utf8"), "blue");
            const [currentJs, currentCss] = await readPair();
            return js.equals(currentJs) && css.equals(currentCss);
          },
          { timeout: 15000, interval: 100 }
        )
        .toBe(true);
    } finally {
      await ctx.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
