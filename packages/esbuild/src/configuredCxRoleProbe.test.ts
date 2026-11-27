import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import {
  build,
  context,
  type BuildOptions,
  type BuildResult,
  type Plugin
} from "esbuild";
import { expect, it } from "vitest";
import { minchoEsbuildPlugins } from "./plugin.js";

const variants = {
  "preset-no-cx":
    "import { defineRules } from '@mincho-js/css';\nexport const {css}=defineRules({properties:{color:{brand:'rebeccapurple',red:'red'}}});\n",
  "preset-unrelated-cx":
    "import { defineRules, rules } from '@mincho-js/css';\nexport const {css}=defineRules({properties:{color:{brand:'rebeccapurple',red:'red'}}});\nexport const cx=rules({base:{color:'purple'}});\n",
  "preset-real-cx":
    "import { defineRules } from '@mincho-js/css';\nexport const {css,cx}=defineRules({properties:{color:{brand:'rebeccapurple',red:'red'}}});\n"
} as const;
const pairEntry =
  "import { rules } from '@mincho-js/css';\nconst button=rules({variants:{tone:{red:{color:'red'}}}});\nexport const Pair=({tone})=><div css={[button({tone}),'manual']}/>;\nexport const Single=({tone})=><div css={button({tone})}/>;\n";

const reactWorkspace = resolve(process.cwd(), "../react");
const babelWorkspace = resolve(process.cwd(), "../babel");
const runtimeModule = resolve(
  process.cwd(),
  "../transform-runtime/dist/esm/index.mjs"
);

const explicitEntry = `import { cx as authored } from "test-preset";
export const Explicit = () => <div css={authored({tone:"red"})}/>;`;

function resultQueue() {
  const items: BuildResult[] = [];
  let listen: (() => void) | undefined;
  return {
    plugin: {
      name: "observe-native-watch",
      setup(host) {
        host.onEnd((value) => {
          items.push(value);
          listen?.();
        });
      }
    } satisfies Plugin,
    async next() {
      if (!items.length)
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Expected actual automatic watch result")),
            15000
          );
          listen = () => {
            clearTimeout(timer);
            listen = undefined;
            resolve();
          };
        });
      return items.shift()!;
    }
  };
}

function execute(result: BuildResult) {
  expect(result.errors.map((error) => error.text)).toEqual([]);
  const code = result.outputFiles?.find((file) =>
    file.path.endsWith(".cjs")
  )?.text;
  const css = result.outputFiles?.find((file) =>
    file.path.endsWith(".css")
  )?.text;
  expect(code).toBeTypeOf("string");
  expect(css).toBeTypeOf("string");
  const requireFromApp = createRequire(join(reactWorkspace, "package.json"));
  const react = requireFromApp("react");
  const { renderToStaticMarkup } = requireFromApp("react-dom/server");
  const module = {
    exports: {} as Record<string, (props: { tone: string }) => unknown>
  };
  new Function("module", "exports", "require", code!)(
    module,
    module.exports,
    requireFromApp
  );
  function links(exportName: string) {
    const element = module.exports[exportName]({ tone: "red" });
    expect(react.isValidElement(element)).toBe(true);
    const markup = renderToStaticMarkup(element);
    expect(markup).toMatch(/^<div\b/);
    const classes = /\bclass="([^"]*)"/.exec(markup)?.[1].split(/\s+/) ?? [];
    const colors = [...css!.matchAll(/([^{}]+)\{([^{}]+)\}/g)].flatMap(
      ([_, selector, rules]) =>
        classes.some((cssClass) =>
          [...selector.matchAll(/\.([\w-]+)/g)].some(
            (match) => cssClass === match[1]
          )
        )
          ? [...rules.matchAll(/(?:^|;)\s*color\s*:\s*([^;}]+)/g)].map(
              (match) => match[1].trim()
            )
          : []
    );
    return { classes, colors };
  }
  return { code: code!, css: css!, links };
}

it("keeps the same allocator and only drops a proved unrelated implicit merger", async () => {
  const requireFromFixture = createRequire(
    join(reactWorkspace, "package.json")
  );
  expect(requireFromFixture("@mincho-js/css").mincho$.length).toBe(1);
  const dir = await mkdtemp(join(reactWorkspace, ".mincho-cx-provenance-"));
  const explicitDir = await mkdtemp(
    join(babelWorkspace, ".mincho-cx-explicit-")
  );
  const entry = join(dir, "entry.tsx");
  const preset = join(dir, "preset.css.ts");
  const opts = (
    extra: Plugin[] = [],
    location = dir,
    sourceEntry = entry,
    provider = preset
  ): BuildOptions => ({
    absWorkingDir: location,
    entryPoints: [sourceEntry],
    outfile: "out.cjs",
    bundle: true,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    jsxImportSource: "react",
    write: false,
    logLevel: "silent",
    metafile: true,
    external: [
      "react",
      "react/*",
      "@mincho-js/react",
      "@mincho-js/react/*",
      "@mincho-js/css"
    ],
    alias: {
      "test-preset": provider,
      "@mincho-js/transform-runtime": runtimeModule
    },
    plugins: [
      ...minchoEsbuildPlugins({
        jsxCssProp: { importSource: "test-preset" }
      }),
      ...extra
    ]
  });
  function positive(result: ReturnType<typeof execute>) {
    const pair = result.links("Pair");
    const single = result.links("Single");
    expect(pair.classes).toContain("manual");
    expect(pair.colors).toContain("red");
    expect(single.colors).toContain("red");
    expect(single.classes).not.toContain("manual");
    expect(pair.colors).not.toContain("purple");
  }
  try {
    await writeFile(
      join(dir, "package.json"),
      '{"name":"cx-alias-fixture","type":"module"}'
    );
    await writeFile(
      join(explicitDir, "package.json"),
      '{"name":"cx-explicit-fixture","type":"module"}'
    );
    await writeFile(entry, pairEntry);
    for (const [variant, providerSource] of Object.entries(variants)) {
      await writeFile(preset, providerSource);
      const audited = execute(await build(opts()));
      positive(audited);
      if (variant === "preset-real-cx")
        expect(audited.code).toContain("createCompiledDefineRulesCxRuntime");
    }

    // Explicit authorship keeps its normal choice of the unrelated recipe.
    const explicitOwner = join(explicitDir, "entry.tsx");
    const explicitPreset = join(explicitDir, "preset.css.ts");
    await writeFile(explicitPreset, variants["preset-unrelated-cx"]);
    await writeFile(explicitOwner, explicitEntry);
    expect(
      execute(
        await build(opts([], explicitDir, explicitOwner, explicitPreset))
      ).links("Explicit").colors
    ).toContain("purple");

    // The actual same direct variant recipe through a relay is still not a merger.
    await writeFile(entry, pairEntry);
    await writeFile(join(dir, "relay.css.ts"), variants["preset-unrelated-cx"]);
    await writeFile(preset, 'export { css, cx } from "./relay.css.ts";');
    positive(execute(await build(opts())));

    // A custom wrapper is not branded; its previously serializable path stays intact.
    await writeFile(
      preset,
      `
      import { defineRules, rules } from '@mincho-js/css';
      export const { css } = defineRules({properties:{color:{red:'red'}}});
      const recipe = rules({base:{color:'purple'}});
      export const cx = new Proxy(recipe, {});
    `
    );
    expect(execute(await build(opts())).links("Pair").colors).toContain(
      "purple"
    );

    // Vanilla prefers a deliberately installed alternate serializer.
    for (const override of [
      'Object.defineProperty(cx, "__function_serializer__", { value: serializer() })',
      'Object.defineProperty(cx, "__function_serializer__", { get: serializer })',
      "Object.setPrototypeOf(cx, Object.create(Function.prototype, { __function_serializer__: { get: serializer } }))"
    ]) {
      await writeFile(
        preset,
        `
        import { defineRules, rules } from '@mincho-js/css';
        const genuine = defineRules({properties:{color:{red:'red'}}});
        export const { css } = genuine;
        export const cx = rules({base:{color:'purple'}});
        const serializer = () => Object.getOwnPropertyDescriptor(genuine.cx, "__recipe__").value;
        ${override};
      `
      );
      const audited = execute(await build(opts()));
      positive(audited);
      expect(audited.code).toContain("createCompiledDefineRulesCxRuntime");
    }

    // Real watch moves from an unrelated factory to the same allocator.
    await writeFile(preset, variants["preset-unrelated-cx"]);
    const queue = resultQueue();
    const ctx = await context(opts([queue.plugin]));
    try {
      await ctx.watch();
      const first = execute(await queue.next());
      positive(first);
      expect(first.code).not.toContain("createCompiledDefineRulesCxRuntime");
      await writeFile(preset, variants["preset-real-cx"]);
      const second = execute(await queue.next());
      positive(second);
      expect(second.code).toContain("createCompiledDefineRulesCxRuntime");
    } finally {
      await ctx.dispose();
    }
  } finally {
    await Promise.all([
      rm(dir, { recursive: true, force: true }),
      rm(explicitDir, { recursive: true, force: true })
    ]);
  }
}, 55000);

it("preserves late and customized serializers when picking an implicit merger", async () => {
  const dir = await mkdtemp(join(reactWorkspace, ".mincho-cx-retrospective-"));
  const entry = join(dir, "entry.tsx");
  const preset = join(dir, "preset.css.ts");
  const prepare = (change: string) =>
    [
      "import {defineRules, rules} from '@mincho-js/css';",
      "import {style} from '@vanilla-extract/css';",
      "const genuine = defineRules({properties:{color:{red:'red'}}});",
      "export const { css } = genuine;",
      "export const cx = rules({base:{color:'purple'}});",
      "const serialize = () => Object.getOwnPropertyDescriptor(genuine.cx, '__recipe__').value;",
      "const replace = () => Object.defineProperty(cx, '__function_serializer__', {value: serialize()});",
      change
    ].join("\n");
  try {
    await writeFile(
      join(dir, "package.json"),
      '{"name":"cx-timing-fixture","type":"module"}'
    );
    await writeFile(entry, pairEntry);
    for (const [name, change] of Object.entries({
      synchronous: "replace()",
      microtask: "Promise.resolve().then(replace)",
      inPlaceArgs:
        "Object.getOwnPropertyDescriptor(cx, '__recipe__').value.args[0].defaultClassName = style({color:'teal'})"
    })) {
      await writeFile(preset, prepare(change));
      const result = execute(
        await build({
          absWorkingDir: dir,
          entryPoints: [entry],
          outfile: "out.cjs",
          bundle: true,
          platform: "node",
          format: "cjs",
          jsx: "automatic",
          jsxImportSource: "react",
          write: false,
          logLevel: "silent",
          metafile: true,
          external: [
            "react",
            "react/*",
            "@mincho-js/react",
            "@mincho-js/react/*",
            "@mincho-js/css"
          ],
          alias: {
            "test-preset": preset,
            "@mincho-js/transform-runtime": runtimeModule
          },
          plugins: minchoEsbuildPlugins({
            jsxCssProp: { importSource: "test-preset" }
          })
        })
      );
      const pair = result.links("Pair"),
        single = result.links("Single");
      const genuineCx = result.code.includes(
        "createCompiledDefineRulesCxRuntime"
      );
      expect(single.colors).toContain("red");
      if (name === "inPlaceArgs") {
        expect(pair.colors).toContain("teal");
        expect(pair.classes).not.toContain("manual");
      } else {
        expect(pair.classes).toContain("manual");
        expect(pair.colors).toContain("red");
        expect(genuineCx).toBe(true);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 45000);

it.each([true, false])(
  "keeps real recipe classes and the manual class across package conditions, watch cache=%s",
  async (cache) => {
    const dir = await mkdtemp(join(reactWorkspace, ".mincho-cx-mixed-"));
    const entry = join(dir, "entry.tsx");
    const preset = join(dir, "preset.css.ts");
    // Resolve the ESM export from this consumer, including its PnP peer instance.
    const esm = join(dir, "rules.mjs");
    const actualPreset = (unrelated: string) =>
      [
        "const {rules} = require(" + JSON.stringify(esm) + ");",
        "import {defineRules} from '@mincho-js/css';",
        "export const {css}=defineRules({properties:{color:{red:'red'}}});",
        "export const cx=rules({base:{color:" +
          JSON.stringify(unrelated) +
          "}});"
      ].join("\n");
    const opts = (cache: boolean, extra: Plugin[] = []): BuildOptions => ({
      absWorkingDir: dir,
      entryPoints: [entry],
      outfile: "out.cjs",
      bundle: true,
      platform: "node",
      format: "cjs",
      jsx: "automatic",
      jsxImportSource: "react",
      write: false,
      logLevel: "silent",
      metafile: true,
      external: [
        "react",
        "react/*",
        "@mincho-js/react",
        "@mincho-js/react/*",
        "@mincho-js/css",
        esm
      ],
      alias: {
        "test-preset": preset,
        "@mincho-js/transform-runtime": runtimeModule
      },
      plugins: [
        ...minchoEsbuildPlugins({
          jsxCssProp: { importSource: "test-preset" },
          ...(cache ? {} : { cache: false })
        }),
        ...extra
      ]
    });
    function verify(result: BuildResult, providerColor: string) {
      const { links, css } = execute(result);
      const pair = links("Pair");
      expect(links("Single").colors).toEqual(["red"]);
      expect(pair.colors).toEqual(["red"]);
      expect(pair.classes).toContain("manual");
      expect(css).toContain("color: " + providerColor);
    }
    try {
      await writeFile(
        join(dir, "package.json"),
        '{"name":"cx-mixed-fixture","type":"module"}'
      );
      await writeFile(esm, 'export { rules } from "@mincho-js/css";');
      await writeFile(entry, pairEntry);
      await writeFile(preset, actualPreset("purple"));
      verify(await build(opts(cache)), "purple");
      const queue = resultQueue();
      const ctx = await context(opts(cache, [queue.plugin]));
      try {
        await ctx.watch();
        verify(await queue.next(), "purple");
        await writeFile(preset, actualPreset("teal"));
        verify(await queue.next(), "teal");
      } finally {
        await ctx.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  50_000
);
