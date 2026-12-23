import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build, context, transform } from "esbuild";
import { build as viteBuild } from "vite";
import { minchoEsbuildPlugins } from "@mincho-js/esbuild";
import { minchoVitePlugin } from "@mincho-js/vite";

const root = await mkdtemp(join(process.cwd(), "ordered-palette-"));
const entry = join(root, "view.mjs");
const initializer = join(root, "initializer.mjs");
const mincho = {
  extractCalls: { "@mincho-js-proof/ordered-palette": ["chip", "helperChip"] }
};
const options = {
  absWorkingDir: root,
  entryPoints: [entry],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  outdir: "out",
  logLevel: "silent",
  plugins: minchoEsbuildPlugins(mincho)
};
async function writeColor(value) {
  await writeFile(
    initializer + ".next",
    `import {palette} from "@mincho-js-proof/ordered-palette/palette";palette.color=${value};`
  );
  await rename(initializer + ".next", initializer);
}
function check(token, css, color) {
  assert.match(token, /^[\w-]+$/);
  const cssColor = color === "blue" ? "(?:blue|#00f|#0000ff)" : color;
  assert.equal(
    [
      ...css.matchAll(
        new RegExp(
          "\\." + token + "\\s*\\{\\s*color:\\s*" + cssColor + "\\s*;?\\s*\\}",
          "g"
        )
      )
    ].length,
    1,
    JSON.stringify({ token, color, css })
  );
}
function checkEsbuild(js, css, color) {
  const app = { exports: {} };
  new Function("module", "exports", "require", js)(
    app,
    app.exports,
    createRequire(entry)
  );
  check(app.exports.banner, css, color);
}
async function emittedColor(color) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const [js, css] = await Promise.all(
        ["js", "css"].map((ext) =>
          readFile(join(root, "out", "view." + ext), "utf8")
        )
      );
      checkEsbuild(js, css, color);
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await setTimeout(100);
    }
  }
}
try {
  await writeFile(
    entry,
    'import "./initializer.mjs";import {chip} from "@mincho-js-proof/ordered-palette";export const banner=chip();'
  );
  await writeColor('"blue"');
  const helperEntry = join(root, "helper.mjs");
  await writeFile(
    helperEntry,
    'import "./initializer.mjs";import {helperChip} from "@mincho-js-proof/ordered-palette";export const banner=helperChip();'
  );
  for (const input of [entry, helperEntry]) {
    const result = await build({ ...options, entryPoints: [input] });
    checkEsbuild(
      result.outputFiles.find((f) => f.path.endsWith(".js")).text,
      result.outputFiles.find((f) => f.path.endsWith(".css")).text,
      "blue"
    );
  }
  const bundle = (entry) =>
    viteBuild({
      root,
      configFile: false,
      logLevel: "silent",
      build: {
        write: false,
        cssCodeSplit: true,
        lib: { entry, formats: ["es"] }
      },
      plugins: [minchoVitePlugin(mincho)]
    });
  const outputs = [await bundle(entry)].flat().flatMap((r) => r.output);
  const code = outputs.find((c) => c.type === "chunk" && c.isEntry).code;
  // Run the Vite entry with its emitted stylesheet supplied by the host.
  const js = await transform(code, { format: "cjs" });
  const module = { exports: {} };
  new Function("module", "exports", "require", js.code)(
    module,
    module.exports,
    (specifier) => {
      assert.ok(
        outputs.some(
          (asset) =>
            asset.type === "asset" &&
            "./" + asset.fileName === specifier &&
            specifier.endsWith(".css")
        )
      );
      return {};
    }
  );
  const app = module.exports;
  check(
    app.banner,
    outputs
      .filter((c) => c.fileName.endsWith(".css"))
      .map((c) => c.source)
      .join("\n"),
    "blue"
  );
  const other = join(root, "other.mjs");
  await writeFile(
    other,
    'export { palette } from "@mincho-js-proof/ordered-palette/palette";'
  );
  await assert.rejects(
    bundle({ view: entry, other }),
    /additional or unknown importer/
  );

  const ctx = await context({ ...options, write: true });
  try {
    await ctx.watch();
    await emittedColor("blue");
    await writeColor('"green"');
    await emittedColor("green");
    // The watcher can expose output files before it closes the generation.
    await ctx.rebuild();
    await writeColor("unsupportedPaletteRead()");
    // An explicit rebuild can join the preceding automatic build after its
    // files are visible on disk. Wait for the generation that sees the edit.
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        await ctx.rebuild();
      } catch (error) {
        assert.match(
          error.message,
          /unproven initialization order.*initializer\.mjs/
        );
        break;
      }
      assert.ok(Date.now() < deadline, "expected the initializer diagnostic");
      await setTimeout(100);
    }
    await writeColor('"blue"');
    await emittedColor("blue");
  } finally {
    await ctx.dispose();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
