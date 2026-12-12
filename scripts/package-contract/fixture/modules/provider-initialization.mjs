import assert from "node:assert/strict";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build, context } from "esbuild";
import { buildWithMincho, minchoEsbuildPlugins } from "@mincho-js/esbuild";

const [action, root] = process.argv.slice(2);
const use = createRequire(import.meta.url);

const mincho = { extractCalls: { "palette-preset": ["system.css"] } };
const options = {
  absWorkingDir: root,
  bundle: true,
  platform: "node",
  format: "cjs"
};

function check(sheet, token, color) {
  assert.match(token, /^[\w-]+$/);
  assert.match(
    sheet,
    new RegExp(
      `\\.${token}\\s*\\{(?:[^{}]*;)?\\s*color:\\s*${color}\\s*(?:;[^{}]*)?\\}`
    )
  );
}

if (action === "build") {
  const pkg = join(root, "node_modules", "palette-preset");
  await mkdir(pkg, { recursive: true });
  await writeFile(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "palette-preset",
      type: "module",
      exports: {
        ".": { import: "./preset.mjs", require: "./preset.cjs" },
        "./effects": { import: "./effects.mjs", require: "./effects.cjs" }
      }
    })
  );
  // The same requests select different physical state in each condition.
  // Within each selected graph both subpaths refer to one cell.
  const files = {
    "cell.mjs": 'export const palette={color:"red"};',
    "effects.mjs":
      'import {palette as data} from "./cell.mjs";export function touch(){data.color="blue"}',
    "preset.mjs":
      'import {palette} from "./cell.mjs";import {css} from "@mincho-js/css";export const system={css(rule){return css({...rule,color:palette.color})}};',
    "cell.cjs": 'exports.palette={color:"purple"};',
    "effects.cjs":
      'const {palette:data}=require("./cell.cjs");exports.touch=function(){data.color="orange"};',
    "preset.cjs":
      'const {palette}=require("./cell.cjs");const {css}=require("@mincho-js/css");exports.system={css(rule){return css({...rule,color:palette.color})}};'
  };
  for (const [name, source] of Object.entries(files))
    await writeFile(join(pkg, name), source);
  const style = 'styles.css({display:"block"})';
  const inputs = {
    esm: [
      "entry.ts",
      `import {system as styles} from "palette-preset";import {touch as initialize} from "palette-preset/effects";
        export const first=${style}; initialize(); export const second=${style}; export const third=${style};`
    ],
    commonjs: [
      "entry.cjs",
      `const {system:styles}=require("palette-preset");const {touch:initialize}=require("palette-preset/effects");
        exports.first=${style}; initialize(); exports.second=${style}; exports.third=${style};`
    ]
  };
  for (const [mode, [file, source]] of Object.entries(inputs)) {
    await writeFile(join(root, file), source);
    await build({
      ...options,
      entryPoints: [file],
      outfile: mode + ".cjs",
      plugins: minchoEsbuildPlugins(mincho)
    });
  }
  await writeFile(
    join(root, "observer.ts"),
    'export {touch} from "palette-preset/effects";'
  );
  await assert.rejects(
    build({
      ...options,
      entryPoints: ["entry.ts", "observer.ts"],
      outdir: "multiple",
      write: false,
      logLevel: "silent",
      plugins: minchoEsbuildPlugins(mincho)
    }),
    /cannot close all roots and loaders/
  );
  await buildWithMincho({
    ...options,
    entryPoints: ["entry.ts"],
    outfile: "api.cjs",
    mincho
  });
} else if (["client", "ssr-bundled", "ssr-external"].includes(action)) {
  const { build: viteBuild } = await import("vite");
  const { minchoVitePlugin } = await import("@mincho-js/vite");
  const assemble = (input) =>
    viteBuild({
      root,
      configFile: false,
      logLevel: "silent",
      ssr:
        action === "ssr-bundled"
          ? { noExternal: ["palette-preset", "@mincho-js/css"] }
          : {},
      build: {
        ssr: action !== "client",
        write: false,
        rollupOptions: { input }
      },
      plugins: [minchoVitePlugin(mincho)]
    });
  await assert.rejects(
    assemble(join(root, "entry.ts")),
    action === "ssr-external"
      ? /no selected installed provider source/
      : /cannot close all roots and loaders/
  );
  if (action === "ssr-external") {
    const after = join(root, "after.ts");
    await writeFile(
      after,
      'import {system} from "palette-preset"; import {touch} from "palette-preset/effects"; export const cls=system.css({display:"block"});touch();'
    );
    await assert.rejects(
      assemble(after),
      /no selected installed provider source/
    );
  }
} else if (action === "watch") {
  const writer = join(root, "node_modules/palette-preset/effects.mjs");
  const original = await readFile(writer, "utf8");
  const app = join(root, "watch.cjs");
  const sheet = join(root, "watch.css");
  const ctx = await context({
    ...options,
    entryPoints: ["entry.ts"],
    outfile: app,
    logLevel: "silent",
    plugins: minchoEsbuildPlugins(mincho)
  });
  async function replaceWriter(source) {
    const staged = writer + ".new";
    await writeFile(staged, source);
    await rename(staged, writer);
  }
  async function rejectOpaqueWriter() {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        await ctx.rebuild();
      } catch (error) {
        // A watch build already in flight can discard its snapshot. Only
        // the stable writer diagnostic satisfies this assertion.
        if (
          error.errors?.some((issue) =>
            issue.text.includes("Mincho inputs changed during compilation")
          )
        )
          continue;
        assert.match(error.message, /unowned write or initializer/);
        return;
      }
      await delay(75);
    }
    throw new Error("Timed out waiting for the opaque writer diagnostic");
  }
  async function observe(color) {
    const deadline = Date.now() + 20_000;
    const readPair = () => Promise.all([readFile(app), readFile(sheet)]);
    let cause;
    while (Date.now() < deadline) {
      try {
        const [js, css] = await readPair();
        const id = use.resolve(app);
        delete use.cache[id];
        const token = use(id).second;
        const [currentJs, currentCss] = await readPair();
        assert.ok(
          js.equals(currentJs) && css.equals(currentCss),
          "Watch outputs changed during require"
        );
        check(css.toString("utf8"), token, color);
        console.log("watch", color);
        return;
      } catch (error) {
        if (
          error.code &&
          !["ENOENT", "MODULE_NOT_FOUND", "ERR_ASSERTION"].includes(error.code)
        )
          throw error;
        cause = error;
      }
      await delay(75);
    }
    throw new Error("Timed out waiting for the linked " + color + " class", {
      cause
    });
  }
  try {
    await ctx.watch();
    await observe("blue");
    await replaceWriter(original.replace('"blue"', '"green"'));
    await observe("green");
    await replaceWriter(
      original.replace("data.color=", "report();data.color=")
    );
    await rejectOpaqueWriter();
    await replaceWriter(original);
    await observe("blue");
  } finally {
    await ctx.dispose();
    await replaceWriter(original);
  }
} else {
  assert.ok(["esm", "api", "commonjs"].includes(action));
  const app = use(join(root, action + ".cjs"));
  const sheet = await readFile(join(root, action + ".css"), "utf8");
  const expected =
    action !== "commonjs"
      ? ["red", "blue", "blue"]
      : ["purple", "orange", "orange"];
  for (const [i, key] of ["first", "second", "third"].entries()) {
    const token = app[key];
    check(sheet, token, expected[i]);
    console.log(action, key, token, expected[i]);
  }
}
