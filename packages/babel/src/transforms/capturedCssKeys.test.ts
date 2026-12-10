import { transformSync } from "@babel/core";
import { transformSync as compile } from "esbuild";
import { expect, it } from "vitest";
import { minchoBabelPlugin } from "../index.js";
import type { PluginOptions } from "../types.js";

function sidecar(source: string) {
  const options: PluginOptions = {
    result: ["", ""],
    preserveCssKeys: true,
    optimize: { pureFunctions: false }
  };
  transformSync('import { css } from "@mincho-js/css";' + source, {
    filename: "rule.js",
    configFile: false,
    babelrc: false,
    plugins: [[minchoBabelPlugin(), options]]
  });
  return options.result[1];
}

function evaluate(source: string, mangleQuoted: boolean) {
  const { code } = compile(sidecar(source), {
    format: "cjs",
    mangleProps: /^color$/,
    mangleCache: { color: "zzdecl" },
    mangleQuoted
  });
  const rules: unknown[] = [];
  new Function("module", "require", code)({ exports: {} }, () => ({
    css: (rule: unknown) => rules.push(structuredClone(rule))
  }));
  return rules;
}

it.each([false, true])(
  "keeps CSS snapshots separate from JS selection (mangleQuoted: %s)",
  (mangleQuoted) => {
    const source = `
      const nested = { _hover: { color: "red" } };
      export const hovered = css(nested);
      const rule = { color: "red" }, alias = rule;
      export const first = css(rule);
      alias.color = "blue";
      export const last = css(rule);
      const shared = { color: "red" };
      export const direct = css(shared);
      export const selected = css({ backgroundColor: shared["color"] ?? "blue" });
    `;
    expect(evaluate(source, mangleQuoted)).toEqual([
      { _hover: { color: "red" } },
      { color: "red" },
      { color: "blue" },
      { color: "red" },
      { backgroundColor: mangleQuoted ? "red" : "blue" }
    ]);
  }
);

it.each([false, true])(
  "reads each alias at the CSS call (mangleQuoted: %s)",
  (mangleQuoted) => {
    const source = `
      const base = { color: "red" }, copy = base, chain = copy;
      export const prior = css(chain);
      const rule = { color: "red" }, alias = rule;
      const sibling = rule;
      sibling.color = "blue";
      export const current = css(alias);
      const quoted = { "color": "red" }, other = quoted;
      other["color"] = "blue";
      export const fromQuoted = css(other);
      const item = { color: "red" }, ref = item;
      export const list = css([ref]);
      export const spread = css({ color: "blue", ...item });
      export const combined = css([{ ...ref }]);
      export const override = css({ ...ref, color: "blue" });
    `;
    expect(evaluate(source, mangleQuoted)).toEqual([
      { color: "red" },
      { color: "blue" },
      { color: "blue" },
      [{ color: "red" }],
      { color: "red" },
      [{ color: "red" }],
      { color: "blue" }
    ]);
  }
);

it.each([
  'change(rule); rule.color = "blue"',
  "rule.color = readColor()",
  'rule[getKey()] = "blue"'
])("keeps declining an unproved effect with key preservation: %s", (effect) => {
  expect(() =>
    sidecar(`const rule = { color: "red" };
        ${effect};
        export const cls = css(rule);`)
  ).toThrow(/captures runtime binding rule/);
});

it.each([
  'change(alias); alias.color = "blue"',
  "alias.color = readColor()",
  'alias[getKey()] = "blue"'
])("keeps declining an unproved alias effect: %s", (effect) => {
  expect(() =>
    sidecar(`const rule = { color: "red" }, alias = rule;
        ${effect};
        export const cls = css(alias);`)
  ).toThrow(/captures runtime binding alias/);
});
