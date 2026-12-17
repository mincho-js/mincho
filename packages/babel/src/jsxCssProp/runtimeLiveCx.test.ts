import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { setAdapter, removeAdapter } from "@vanilla-extract/css/adapter";
import { setFileScope, endFileScope } from "@vanilla-extract/css/fileScope";
import { serializeVanillaModule } from "@vanilla-extract/integration";
import { expect } from "vitest";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { prepareModuleSourceFixture } from "../testUtils/moduleSourceFixture.js";
import { babelTransform } from "../testUtils/plugin.js";

const source = `
  import { cx } from "custom-preset";
  import { rules } from "@mincho-js/css";
  const recipe = rules({base: {color: "red"}});
  export const Box = (extra, label = "label") =>
    <div className={cx(recipe(), extra())}><i css={label} /></div>;
`;

const stock = `
  import { defineRules } from "@mincho-js/css";
  const preset = defineRules({properties: {padding: [4]}});
  export const css = preset.css;
  export const cx = preset.cx;
`;

const mutable = `
  export { css } from "@mincho-js/css";
  import { cx as merge } from "@mincho-js/css/classname";
  import { addFunctionSerializer } from "@vanilla-extract/css/functionSerializer";
  export function merger(marker) {
    return addFunctionSerializer(function (...args) {
      if (this !== undefined) throw Error("Unexpected cx receiver");
      return merge(marker, ...args);
    }, {importPath: "./preset.mjs", importName: "merger", args: [marker]});
  }
  export let cx = merger("first");
  export function change() { cx = merger("second"); }
`;

oracleProperty({
  id: "live-recipe-merger",
  owns: ["src/jsxCssProp.ts"],
  histories: ["mutable", "stock"] as const,
  label: (h) => h,
  law: {
    statement:
      "Rendering after a provider rebind calls the current merger with the linked recipe class and exactly one extra argument evaluation.",
    authority:
      "ECMAScript live import bindings and Mincho JSX class composition.",
    limits:
      "Synchronous native ESM with a serialized recipe and a stock or mutable merger."
  },
  model: (kind) =>
    [1, 2].map((call) => ({
      calls: call,
      tokens: [
        ...(kind === "mutable" ? [call === 1 ? "first" : "second"] : []),
        "recipe",
        "extra-" + call
      ]
    })),
  driver: (kind, observe) => {
    const preset = kind === "mutable" ? mutable : stock;
    const extractCalls = { "custom-preset": ["css", "cx"] };
    const { code, result } = babelTransform(source, {
      jsxCssProp: { importSource: "custom-preset" },
      optimize: { pureFunctions: true },
      preparedExtractCalls: prepareModuleSourceFixture(
        source,
        { "custom-preset": preset },
        extractCalls,
        true
      )
    });

    // The fixture inherits the Babel workspace's installed SDK and serializer.
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore import.meta is available in source tests, including for CJS declarations.
    const cache = new URL("../../.cache/", import.meta.url);
    mkdirSync(cache, { recursive: true });
    const root = mkdtempSync(fileURLToPath(new URL("live-cx-", cache)));
    try {
      const write = (name: string, contents: string) =>
        writeFileSync(join(root, name), contents);
      const esm = (input: string) =>
        transformSync(input, {
          format: "esm",
          loader: "tsx",
          jsxFactory: "jsx"
        }).code.replaceAll('"custom-preset"', '"./preset.mjs"');
      write("preset.mjs", preset);
      write("build.mjs", esm(result[1]));
      write(
        "consumer.mjs",
        "const jsx = (_, props) => props;\n" +
          esm(code).replace(JSON.stringify(result[0]), '"./sidecar.mjs"')
      );
      // Node loads these .mjs files as native modules with shared live bindings.
      const load = createRequire(join(root, "render.cjs"));
      const reds: string[] = [];
      setAdapter({
        appendCss(row) {
          if (row.type === "local" && row.rule.color === "red")
            reds.push(row.selector);
        },
        registerClassName() {},
        registerComposition() {},
        markCompositionUsed() {},
        onEndFileScope() {},
        getIdentOption: () => "short"
      });
      try {
        setFileScope("live-cx.css.ts", "fixture");
        try {
          write(
            "sidecar.mjs",
            serializeVanillaModule([], load("./build.mjs"), null)
          );
        } finally {
          endFileScope();
        }
        const { Box } = load("./consumer.mjs") as {
          Box(extra: () => string): { className: string };
        };
        const provider = load("./preset.mjs") as { change?: () => void };
        let calls = 0;
        const extra = () => "extra-" + ++calls;
        expect(reds).toHaveLength(1);
        const render = () => {
          const tokens = Box(extra)
            .className.split(/\s+/)
            .map((token) => (token === reds[0] ? "recipe" : token));
          observe("render", { calls, tokens });
        };
        render();
        provider.change?.();
        render();
        if (kind === "stock") expect(code).not.toContain("custom-preset");
        else expect(code).toContain('from "custom-preset"');
      } finally {
        removeAdapter();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  check: (_h, trace, expected) =>
    differs(
      "render",
      "live merger",
      trace.map((e) => e.value),
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "snapshotted first merger",
      law: "live merger",
      history: { enumerated: "mutable" },
      corrupt: (trace) =>
        trace.map((e, i) =>
          i === 1
            ? {
                ...e,
                value: { calls: 2, tokens: ["first", "recipe", "extra-2"] }
              }
            : e
        )
    }
  ]
});
