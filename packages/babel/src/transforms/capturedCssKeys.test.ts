import { transformSync } from "@babel/core";
import { transformSync as compile } from "esbuild";
import { expect, it } from "vitest";
import { minchoBabelPlugin } from "../index.js";
import type { PluginOptions } from "../types.js";

function sidecar(
  source: string,
  preserveCssKeys: PluginOptions["preserveCssKeys"] = true
) {
  const options: PluginOptions = {
    result: ["", ""],
    preserveCssKeys,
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

function evaluate(source: string, mangleQuoted?: boolean) {
  const { code } = compile(source, {
    format: "cjs",
    ...(mangleQuoted !== undefined && {
      mangleProps: /^color$/,
      mangleCache: { color: "zzdecl" },
      mangleQuoted
    })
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
    const source = sidecar(`
      const nested = { _hover: { color: "red" } };
      export const hovered = css(nested);
      const rule = { color: "red" }, alias = rule;
      export const first = css(rule);
      alias.color = "blue";
      export const last = css(rule);
      const shared = { color: "red" };
      export const direct = css(shared);
      export const selected = css({ backgroundColor: shared["color"] ?? "blue" });
    `);
    expect(evaluate(source, mangleQuoted)).toEqual([
      { _hover: { color: "red" } },
      { color: "red" },
      { color: "blue" },
      { color: "red" },
      { backgroundColor: mangleQuoted ? "red" : "blue" }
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

const policy = { mangleProps: ["^color$", ""] as const, unmangled: [] };

it.each([undefined, false, true])(
  "reads each alias at its CSS use, including spreads (mangleQuoted: %s)",
  (mangleQuoted) => {
    const source = sidecar(
      `
      const rule = { color: "red" }, alias = rule, chain = alias, sibling = rule;
      export const direct = css(rule);
      export const throughAlias = css(alias);
      export const list = css([chain]);
      export const expanded = css([...[alias]]);
      sibling.color = "green";
      const saved = alias.color;
      export const spread = css({ color: "red", ...chain });
      rule.color = "blue";
      export const combo = css([{ backgroundColor: saved, ...alias }]);
      export const override = css({ ...alias, color: "green" });
      export const last = css(chain);
      const quoted = { "color": "red" }, copy = quoted;
      export const fromQuoted = css(copy);
      const nested = { _hover: { color: "red" } }, other = nested;
      other._hover.color = "blue";
      export const hovered = css(other);
    `,
      mangleQuoted === undefined ? false : { ...policy, mangleQuoted }
    );
    expect(evaluate(source, mangleQuoted)).toEqual([
      { color: "red" },
      { color: "red" },
      [{ color: "red" }],
      [{ color: "red" }],
      { color: "green" },
      [{ backgroundColor: "green", color: "blue" }],
      { color: "green" },
      { color: "blue" },
      { color: "red" },
      { _hover: { color: "blue" } }
    ]);
  }
);

it("does not project a displaced nested slot or reject unaffected keys", () => {
  const source = `
    const rule = { _hover: { color: "red" } }, alias = rule, sibling = rule;
    export const first = css(alias);
    sibling._hover = { color: "blue" };
    export const last = css(alias);`;
  expect(() => sidecar(source, policy)).toThrow(
    /Cannot preserve CSS key "color" on alias/
  );
  expect(() =>
    sidecar(source, { ...policy, mangleProps: ["^COLOR$", "i"] })
  ).toThrow(/Cannot preserve CSS key "color"/);
  for (const options of [
    false,
    { ...policy, mangleProps: ["^tone_$", ""] as const },
    { ...policy, reserveProps: ["^COLOR$", "i"] as const },
    { ...policy, unmangled: ["color"] }
  ]) {
    expect(evaluate(sidecar(source, options))).toEqual([
      { _hover: { color: "red" } },
      { _hover: { color: "blue" } }
    ]);
  }
});

it("keeps a later ambiguous store out of an earlier snapshot", () => {
  const source = sidecar(
    `
    const rule = { color: "red" }, alias = rule;
    export const first = css(alias);
    rule["color"] = "blue";
    export const second = css({ backgroundColor: rule["color"] });
  `,
    policy
  );
  expect(evaluate(source, false)).toEqual([
    { color: "red" },
    { backgroundColor: "blue" }
  ]);
});

it.each(["change(alias)", 'alias[key()] = "blue"'])(
  "declines an unproved use through an alias: %s",
  (effect) => {
    expect(() =>
      sidecar(
        `
      const rule = { color: "red" }, alias = rule;
      ${effect};
      export const cls = css(alias);
    `,
        policy
      )
    ).toThrow(/captures runtime binding alias/);
  }
);

it("requires an unambiguous slot for a differently quoted write", () => {
  const source = `
    const rule = { color: "red" }, alias = rule;
    rule["color"] = "blue";
    export const after = css(alias);`;
  expect(() => sidecar(source, policy)).toThrow(
    /Cannot preserve CSS key "color"/
  );
  expect(
    evaluate(sidecar(source, { ...policy, mangleQuoted: true }), true)
  ).toEqual([{ color: "blue" }]);
});

it("keeps ordinary shallow copies at their original observation", () => {
  const source = sidecar(
    `
    const rule = { color: "red" }, alias = rule;
    const saved = { ...alias };
    rule.color = "blue";
    export const live = css(alias);
    export const prior = css({ backgroundColor: saved.color });
  `,
    policy
  );
  expect(evaluate(source, false)).toEqual([
    { color: "blue" },
    { backgroundColor: "red" }
  ]);
});

it("distinguishes a saved scalar spread from an array retaining an alias", () => {
  const source = sidecar(
    `
    const rule = { color: "red" }, alias = rule;
    const list = [alias];
    const saved = { ...alias };
    export const first = css(list);
    rule.color = "blue";
    export const prior = css(saved);
    export const current = css(list);
  `,
    policy
  );
  expect(evaluate(source, false)).toEqual([
    [{ color: "red" }],
    { color: "red" },
    [{ color: "blue" }]
  ]);
});

it("rejects a replaced array entry only when its key is affected", () => {
  const source = `
    const list = [{ color: "red" }];
    export const first = css(list);
    list[0] = { color: "blue" };
    export const current = css(list);`;
  expect(() => sidecar(source, policy)).toThrow(
    /Cannot preserve CSS key "color" on list/
  );
  expect(
    evaluate(sidecar(source, { ...policy, mangleProps: ["tone_", ""] }))
  ).toEqual([[{ color: "red" }], [{ color: "blue" }]]);
});
