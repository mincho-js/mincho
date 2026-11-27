import { promises as fs } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import {
  build,
  context,
  type BuildOptions,
  type BuildResult,
  type Plugin
} from "esbuild";
import { expect, it } from "vitest";
import { buildWithMincho } from "./build.js";
import { minchoEsbuildPlugins } from "./plugin.js";

async function writePhaseGroup(root: string) {
  await Promise.all([
    fs.writeFile(
      join(root, "entry.ts"),
      `import { first, second, mutate, finish } from "./provider";

const left = first();
const right = second();
const changed = mutate(left, right);
export const output = finish(left, right, changed);
`
    ),
    fs.writeFile(
      join(root, "provider.ts"),
      `const singleton = { color: "red" };
const events: string[] = [];
let calls = 0;

export function first() {
  calls++;
  events.push("first");
  return singleton;
}

export function second() {
  calls++;
  events.push("second");
  return singleton;
}

export function mutate(left: typeof singleton, right: typeof singleton) {
  calls++;
  events.push(\`mutate:\${left === right}\`);
  left.color = "blue";
  return "changed";
}

export function finish(
  left: typeof singleton,
  right: typeof singleton,
  changed: string
) {
  calls++;
  events.push(
    \`finish:\${left === right}:\${left.color}:\${right.color}:\${changed}\`
  );
  return \`\${left === right}:\${left.color}:\${right.color}:\${changed}|\${calls}|\${events.join(",")}\`;
}
`
    )
  ]);
}

it("serializes only the final primitive of a shared-provider authoring group", async () => {
  const parent = resolve(process.cwd(), ".test-build-api");
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(join(parent, "phase-group-"));

  try {
    await writePhaseGroup(root);
    const options = {
      absWorkingDir: root,
      entryPoints: ["entry.ts"],
      outdir: "out",
      write: false,
      bundle: true,
      format: "cjs" as const
    };
    const original = await build(options);
    const extracted = await buildWithMincho({
      ...options,
      mincho: {
        extractCalls: {
          "./provider": ["first", "second", "mutate", "finish"]
        }
      }
    });
    const execute = (code: string) => {
      const module = { exports: {} as { output: string } };
      runInNewContext(code, {
        module,
        exports: module.exports,
        process: { env: { NODE_ENV: "production" } }
      });
      expect(Object.keys(module.exports)).toEqual(["output"]);
      return module.exports.output;
    };
    const originalCode = original.outputFiles!.find((file) =>
      file.path.endsWith("/entry.js")
    )!.text;
    const extractedCode = extracted.outputFiles!.find((file) =>
      file.path.endsWith("/entry.js")
    )!.text;
    const expected =
      "true:blue:blue:changed|4|first,second,mutate:true,finish:true:blue:blue:changed";

    expect(execute(originalCode)).toBe(expected);
    expect(execute(extractedCode)).toBe(expected);
    // Running provider calls at runtime could also reproduce the value. Require
    // the actual serialized primitive, not a retained provider implementation.
    expect(extractedCode).toContain(expected);
    expect(extractedCode).not.toMatch(
      /function (?:first|second|mutate|finish)\b/
    );
    expect(extractedCode).not.toContain("singleton");
    expect(extractedCode).not.toContain("events.push");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("rejects an unserializable terminal closure instead of retaining the authoring group at runtime", async () => {
  const parent = resolve(process.cwd(), ".test-build-api");
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(join(parent, "phase-group-closure-"));

  try {
    await writePhaseGroup(root);
    await fs.appendFile(
      join(root, "provider.ts"),
      `
export function finishClosure(
  left: typeof singleton,
  right: typeof singleton,
  changed: string
) {
  const output = finish(left, right, changed);
  return () => output;
}
`
    );
    await fs.writeFile(
      join(root, "entry.ts"),
      `import { first, second, mutate, finishClosure } from "./provider";
const left = first();
const right = second();
const changed = mutate(left, right);
export const output = finishClosure(left, right, changed);
`
    );

    await expect(
      buildWithMincho({
        absWorkingDir: root,
        entryPoints: ["entry.ts"],
        outdir: "out",
        write: false,
        bundle: true,
        format: "cjs",
        mincho: {
          extractCalls: {
            "./provider": ["first", "second", "mutate", "finishClosure"]
          }
        }
      })
    ).rejects.toThrow(
      /Invalid exports\.[\s\S]*You can only export plain objects, arrays, strings, numbers and null\/undefined/
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 30_000);

const workspace = process.cwd();
const requireFromFixture = createRequire(join(workspace, "package.json"));

const owner = (next: string) => `
import { css, rules } from "@mincho-js/css";
export let cell = "red";
export function setCell() { return cell = ${JSON.stringify(next)}; }
export function readCell(value) { return value; }
const first = setCell();
const second = readCell(cell);
export const observed = [first, second, cell];
export const label = css({ color: "red" });
export const button = rules({
  base: { padding: 8 },
  variants: { size: { large: { marginTop: 8 }, small: { marginTop: 4 } } }
});
`;

function options(root: string, plugins: BuildOptions["plugins"]): BuildOptions {
  return {
    absWorkingDir: root,
    entryPoints: ["app.mjs"],
    outfile: "out.cjs",
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    metafile: true,
    logLevel: "silent",
    plugins
  };
}

function execute<T>(result: BuildResult) {
  expect(result.errors.map(({ text }) => text)).toEqual([]);
  const js = result.outputFiles?.find(({ path }) => path.endsWith(".cjs"));
  const css = result.outputFiles?.find(({ path }) => path.endsWith(".css"));
  if (!js || !css) throw new Error("Expected bundled JavaScript and CSS");
  const module = { exports: {} as T };
  runInNewContext(js.text, {
    module,
    exports: module.exports,
    require: requireFromFixture,
    process,
    setTimeout,
    clearTimeout
  });
  return { code: js.text, css: css.text, app: module.exports };
}

function expectRule(sheet: string, classList: string, declaration: RegExp) {
  const classes = classList.split(/\s+/);
  const rules = [...sheet.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
  expect(
    rules.some(
      ([, selector, body]) =>
        [...selector.matchAll(/\.([\w-]+)/g)].some(([, name]) =>
          classes.includes(name)
        ) && declaration.test(body)
    )
  ).toBe(true);
}

function watchResults() {
  const results: BuildResult[] = [];
  let notify: (() => void) | undefined;
  return {
    plugin: {
      name: "observe-native-watch",
      setup(host) {
        host.onEnd((result) => {
          results.push(result);
          notify?.();
        });
      }
    } satisfies Plugin,
    async next() {
      if (!results.length) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            notify = undefined;
            reject(new Error("Expected an automatic esbuild watch build"));
          }, 15_000);
          notify = () => {
            clearTimeout(timer);
            notify = undefined;
            resolve();
          };
        });
      }
      return results.shift()!;
    }
  };
}

it.each([{ configured: false as const }, { configured: true as const }])(
  "keeps resident state and folded CSS, configured preset=$configured",
  async ({ configured }) => {
    const root = await mkdtemp(join(workspace, ".native-resident-"));
    try {
      const provider = join(root, "owner.mjs");
      const preset = join(root, "preset.css.ts");
      await Promise.all([
        writeFile(provider, owner("blue")),
        writeFile(preset, 'export { css } from "@mincho-js/css";'),
        writeFile(
          join(root, "ordinary.mjs"),
          `
        import { rules } from "@mincho-js/css";
        export let unrelated = "ordinary module state";
        export function identity(value) { return value; }
        export const ordinary = rules({
          variants: { size: { large: { padding: 12 }, small: { padding: 3 } } }
        });
      `
        ),
        writeFile(
          join(root, "app.mjs"),
          `
        import { observed, label, button } from "./owner.mjs";
        import { ordinary } from "./ordinary.mjs";
        export { observed, label };
        export const buttonClass = button({ size: "large" });
        export const ordinaryClass = ordinary({ size: "large" });
      `
        )
      ]);
      const result = await build({
        ...options(
          root,
          minchoEsbuildPlugins({
            jsxCssProp: configured ? { importSource: "test-preset" } : true,
            cache: false,
            extractCalls: {
              "./owner.mjs": ["setCell", "readCell"],
              "./ordinary.mjs": ["identity"]
            },
            optimize: { staticRecipes: true },
            diagnostics: { json: "diagnostics.json" }
          })
        ),
        ...(configured ? { alias: { "test-preset": preset } } : {})
      });
      const { code, css, app } = execute<{
        observed: string[];
        label: string;
        buttonClass: string;
        ordinaryClass: string;
      }>(result);
      expect(app.observed).toEqual(["blue", "blue", "blue"]);
      expectRule(css, app.label, /color:\s*red/);
      expectRule(css, app.buttonClass, /padding:\s*8px/);
      expectRule(css, app.buttonClass, /margin-top:\s*8px/);
      expectRule(css, app.ordinaryClass, /padding:\s*12px/);
      expect(code).toMatch(/\b(?:var|let|const) ordinaryClass = ["']/);

      // A speculative and a native compile can produce the same final CSS.
      // Count the real evaluation of the owner's linked sidecar, not its hash.
      const ownerImport = result.metafile?.inputs["owner.mjs"]?.imports.find(
        ({ path }) => path.startsWith("extracted-css:")
      );
      expect(ownerImport).toBeDefined();
      const sidecar = ownerImport?.path.slice("extracted-css:".length);
      const report: {
        builds: { events: { phase: string; file: string; status: string }[] }[];
      } = JSON.parse(await readFile(join(root, "diagnostics.json"), "utf8"));
      const evaluations = report.builds
        .flatMap(({ events }) => events)
        .filter(
          ({ phase, file }) => phase === "css-evaluation" && file === sidecar
        );
      expect(evaluations.map(({ status }) => status)).toEqual(["ok"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000
);

it("keeps attributed and plain resident instances separate across native watch", async () => {
  const root = await mkdtemp(join(workspace, ".native-resident-watch-"));
  try {
    const provider = join(root, "owner.mjs");
    await Promise.all([
      writeFile(provider, owner("blue")),
      writeFile(
        join(root, "app.mjs"),
        `
        import { observed as plain, label as plainLabel, setCell as plainSet } from "./owner.mjs";
        import { observed as attributed, label as attributedLabel, setCell as attributedSet } from "./owner.mjs" with { mode: "attributed" };
        export const values = [plain, attributed];
        export const labels = [plainLabel, attributedLabel];
        export const separate = plainSet !== attributedSet;
      `
      )
    ]);
    const watch = watchResults();
    const ctx = await context(
      options(root, [
        ...minchoEsbuildPlugins({
          cache: { type: "memory" },
          extractCalls: { "./owner.mjs": ["setCell", "readCell"] }
        }),
        watch.plugin
      ])
    );
    function check(result: BuildResult, color: string) {
      const { css, app } = execute<{
        values: string[][];
        labels: string[];
        separate: boolean;
      }>(result);
      const expected = [color, color, color];
      expect(app.values).toEqual([expected, expected]);
      expect(app.separate).toBe(true);
      expect(app.labels).toHaveLength(2);
      for (const label of app.labels) expectRule(css, label, /color:\s*red/);
      expect(
        Object.keys(result.metafile?.inputs ?? {}).filter((path) =>
          path.startsWith("extracted-css:")
        )
      ).toHaveLength(2);
    }
    try {
      await ctx.watch();
      check(await watch.next(), "blue");
      await writeFile(provider, owner("purple"));
      check(await watch.next(), "purple");
    } finally {
      await ctx.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);
