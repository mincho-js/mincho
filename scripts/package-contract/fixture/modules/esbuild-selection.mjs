import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build, context } from "esbuild";
import { buildWithMincho, minchoEsbuildPlugins } from "@mincho-js/esbuild";

const root = await mkdtemp(join(process.cwd(), "esbuild-selection-"));
const write = (file, source) => writeFile(join(root, file), source);
const options = {
  absWorkingDir: root,
  bundle: true,
  entryPoints: ["app.js"],
  platform: "browser",
  target: "es2022",
  format: "esm",
  write: false,
  outdir: "dist"
};
const observer = {
  name: "palette-observer",
  setup(host) {
    host.onResolve({ filter: /^\.\/palette(?:\/value\.ts)?$/ }, (args) => {
      seen.push(args.kind);
    });
  }
};
const seen = [];

async function evaluate(code, css, expected) {
  const app = await import(
    "data:text/javascript;base64," + Buffer.from(code).toString("base64")
  );
  if (css !== undefined) {
    const classes = app.card.split(/\s+/);
    const linked = Array.from(css.matchAll(/\.([\w-]+)\s*\{([^{}]*)\}/g))
      .filter((match) => classes.includes(match[1]))
      .flatMap((match) =>
        Array.from(match[2].matchAll(/\bcolor:\s*([a-z]+)/g), (item) => item[1])
      );
    assert.deepEqual(linked, [expected], css);
  }
  return app.observed;
}

function check(result, color) {
  const file = (ext) =>
    result.outputFiles.find((f) => f.path.endsWith(ext)).text;
  return evaluate(file(".js"), color && file(".css"), color);
}

const mixed =
  'const other = require("./palette"); export const observed = [palette.tone, other.palette.tone, palette === other.palette];';
const single = "export const observed = [palette.tone];";
const source = (body) => 'import {palette} from "./palette";' + body;
const style =
  'import {css} from "@mincho-js/css"; export const card = css({color:palette.tone}, "card");';
const fields = { mainFields: ["browser", "module", "main"] };
const modern = (color) =>
  write("palette/modern.mjs", 'export const palette = {tone:"' + color + '"};');
const legacy = (color) =>
  write(
    "palette/legacy.cjs",
    'module.exports.palette = {tone:"' + color + '"};'
  );

try {
  await mkdir(join(root, "palette"));
  await write("package.json", '{"name":"esbuild-selection","private":true}');
  await write(
    "palette/package.json",
    '{"name":"palette","module":"./modern.mjs","main":"./legacy.cjs"}'
  );
  await modern("blue");
  await legacy("red");
  // A different issuer can also visit the same secondary file.
  await write(
    "sibling.js",
    'export const retained = require("./palette").palette;'
  );
  const sibling = single + 'export {retained} from "./sibling.js";';
  for (const [body, extra, tone] of [
    [mixed, {}, "red"],
    [mixed, fields, "blue"],
    [single, {}, "blue"],
    [sibling, {}, "red"]
  ]) {
    const config = { ...options, ...extra };
    await write("app.js", source(body));
    const stock = await check(await build(config));
    assert.deepEqual(stock, body === mixed ? [tone, tone, true] : [tone]);
    await write("app.js", source(body) + style);
    assert.deepEqual(
      await check(
        await build({ ...config, plugins: minchoEsbuildPlugins() }),
        tone
      ),
      stock
    );
    assert.deepEqual(await check(await buildWithMincho(config), tone), stock);
    seen.length = 0;
    assert.deepEqual(
      await check(
        await build({
          ...config,
          plugins: [...minchoEsbuildPlugins(), observer]
        }),
        tone
      ),
      stock
    );
    assert.deepEqual(
      seen,
      body !== single
        ? ["import-statement", "require-call"]
        : ["import-statement"]
    );
  }

  // Keep the entry identity stable while both the winning edge and its
  // contents change. Check disk bytes from each completed native watch build.
  await write("app.js", source(mixed) + style);
  let complete;
  const ctx = await context({
    ...options,
    write: true,
    plugins: [
      ...minchoEsbuildPlugins(),
      {
        name: "watch-results",
        setup(host) {
          host.onEnd((result) => {
            complete(result);
          });
        }
      }
    ]
  });
  async function next(action, values) {
    let timeout;
    const buildDone = new Promise((resolve, reject) => {
      complete = resolve;
      timeout = setTimeout(
        () => reject(new Error("Missing esbuild watch result")),
        15000
      );
    });
    try {
      await action();
      const { errors } = await buildDone;
      assert.deepEqual(errors, []);
      const output = (ext) =>
        readFile(join(root, "dist", "app." + ext), "utf8");
      assert.deepEqual(
        await evaluate(await output("js"), await output("css"), values[0]),
        values
      );
    } finally {
      clearTimeout(timeout);
    }
  }
  try {
    await next(() => ctx.watch(), ["red", "red", true]);
    await next(() => write("app.js", source(single) + style), ["blue"]);
    await next(() => modern("purple"), ["purple"]);
    await next(
      () => write("app.js", source(mixed) + style),
      ["red", "red", true]
    );
    await next(() => legacy("orange"), ["orange", "orange", true]);
  } finally {
    await ctx.dispose();
  }

  await write("tsconfig.json", '{"compilerOptions":{"target":"ES2022"}}');
  await write(
    "palette/value.ts",
    'const events:string[]=[]; class Base { set field(v:string){ events.push(v); } } class Child extends Base { field="setter-hit"; } new Child(); export const observed=events[0] ?? "define"; export const palette={tone:"teal"};'
  );
  const ts =
    'import {observed,palette} from "./palette/value.ts";export {observed};';
  for (const [target, setting, expected] of [
    ["ES2021", {}, "setter-hit"],
    ["ES2022", { useDefineForClassFields: false }, "setter-hit"],
    ["ES2022", {}, "define"]
  ]) {
    await write(
      "palette/tsconfig.json",
      JSON.stringify({ compilerOptions: { target, ...setting } })
    );
    await write("app.js", ts);
    assert.equal(
      await check(await build({ ...options, plugins: [observer] })),
      expected
    );
    await write("app.js", ts + style);
    seen.length = 0;
    assert.equal(
      await check(
        await build({
          ...options,
          plugins: [...minchoEsbuildPlugins(), observer]
        }),
        "teal"
      ),
      expected
    );
    assert.deepEqual(seen, ["import-statement"]);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
