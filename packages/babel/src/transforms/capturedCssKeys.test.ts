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

function evaluate(
  source: string,
  mangleQuoted?: boolean,
  mangleProps = /^color$/,
  reserveProps?: RegExp
) {
  const { code } = compile(source, {
    format: "cjs",
    ...(mangleQuoted !== undefined && {
      mangleProps,
      reserveProps,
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

it.each([undefined, false, true])(
  "reads the current array entry with its own key spelling (mangleQuoted: %s)",
  (mangleQuoted) => {
    const source = sidecar(
      `
      const list = [{ "color": "red" }], alias = list, sibling = list;
      export const first = css(alias[0]);
      sibling["0"] = { color: "blue" };
      export const second = css(alias["0"]);
      list[0].color = "green";
      export const updated = css(alias[0]);
      sibling[0]["color"] = "orange";
      list[0] = { "color": "purple" };
      export const replaced = css(sibling["0"]);
    `,
      mangleQuoted === undefined ? false : { ...policy, mangleQuoted }
    );
    expect(evaluate(source, mangleQuoted)).toEqual([
      { color: "red" },
      { color: "blue" },
      { color: "green" },
      { color: "purple" }
    ]);
  }
);

it.each([
  ["color", '"color"'],
  ['"color"', "color"]
])("keeps the selected %s replacement after scalar reads", (initial, key) => {
  const source = sidecar(
    `
    const list = [{ ${initial}: "red" }], alias = list;
    const len = list.length;
    alias[0] = { ${key}: "blue" };
    export const cls = css(list[0]);
    export const size = css({ zIndex: len });`,
    policy
  );
  expect(evaluate(source, false)).toEqual([{ color: "blue" }, { zIndex: 1 }]);
});

it("leaves nested selection to JS before, during and after publication", () => {
  const source = sidecar(
    `
    const list = [{ "_hover": { color: "red" } }];
    const hover = list[0]._hover;
    export const before = css({ color: hover ? "red" : "blue" });
    export const current = css([list[0], { color: list[0]._hover ? "red" : "blue" }]);
    export const later = css({ color: list[0]._hover?.color ?? "blue" });
    export const last = css(list[0]);`,
    { ...policy, mangleProps: ["^_hover$", ""] }
  );
  const rule = { _hover: { color: "red" } };
  expect(evaluate(source, false, /^_hover$/)).toEqual([
    { color: "blue" },
    [rule, { color: "blue" }],
    { color: "blue" },
    rule
  ]);
});

it("tracks saved entries and nested aliases up to each publication", () => {
  const source = sidecar(
    `
    const list = [{ _hover: { color: "red" } }];
    const hover = list[0]._hover;
    const saved = hover.color;
    hover.color = "green";
    export const first = css(list[0]);
    list[0]._hover = { "color": "blue" };
    export const last = css(list[0]);
    export const prior = css({color: saved});`,
    policy
  );
  expect(evaluate(source, false)).toEqual([
    { _hover: { color: "green" } },
    { _hover: { color: "blue" } },
    { color: "red" }
  ]);
});

it("publishes the original entry through a saved alias after replacement", () => {
  const source = sidecar(
    `
    const list = [{ color: "red" }], saved = list[0];
    const before = saved.color;
    list[0] = { color: "blue" };
    saved.color = "green";
    export const current = css(list[0]);
    export const original = css(saved);
    export const prior = css({ color: before });`,
    policy
  );
  expect(evaluate(source, false)).toEqual([
    { color: "blue" },
    { color: "green" },
    { color: "red" }
  ]);
});

it("follows shared allocations only while a slot refers to them", () => {
  const source = sidecar(
    `
    const rule = { color: "red" }, list = [rule, rule], sibling = list;
    sibling[1].color = "green";
    export const shared = css(list[0]);
    list[1] = { "color": "blue" };
    sibling[1].color = "purple";
    export const independent = css(list[0]);`,
    policy
  );
  expect(evaluate(source, false)).toEqual([
    { color: "green" },
    { color: "green" }
  ]);
});

it.each([
  'const saved = list[0]; saved["color"] = "blue"',
  'list[1]["color"] = "blue"'
])("checks writes to the selected allocation through %s", (effect) => {
  const source = `
    const rule = { color: "red" }, list = [rule, rule];
    ${effect};
    export const current = css(list[0]);`;
  expect(() => sidecar(source, policy)).toThrow(
    /Cannot preserve CSS key "color"/
  );
  expect(
    evaluate(sidecar(source, { ...policy, mangleQuoted: true }), true)
  ).toEqual([{ color: "blue" }]);
});

it.each([
  "change(list[0])",
  'list[key()] = { color: "blue" }',
  'if (flag) list[0] = { color: "blue" }'
])("declines an unproved array effect before projection: %s", (effect) => {
  expect(() =>
    sidecar(
      `const list = [{ color: "red" }];
      ${effect};
      export const cls = css(list[0]);`,
      policy
    )
  ).toThrow(/captures runtime binding list/);
});

it.each([
  [false, undefined],
  [true, undefined],
  [true, /^0$/]
] as const)(
  "uses native index identity with mangleQuoted %s and reserveProps %s",
  (mangleQuoted, reserveProps) => {
    const source = sidecar(
      `
    const list = [{ margin: "1px", marginLeft: "2px" }];
    export const spread = css({ ...list["0"], color: "blue" });
    list["0"] = { marginLeft: "3px", margin: "4px" };
    export const numeric = css(list[0]);
    export const quoted = css(list["0"]);
    export const whole = css(list);`,
      {
        ...policy,
        mangleProps: ["^(0|margin|marginLeft)$", ""],
        mangleQuoted,
        reserveProps: reserveProps && [reserveProps.source, ""]
      }
    );
    const [spread, numeric, quoted, whole] = evaluate(
      source,
      mangleQuoted,
      /^(0|margin|marginLeft)$/,
      reserveProps
    );
    const separate = mangleQuoted && !reserveProps;
    const initial = { margin: "1px", marginLeft: "2px" };
    const replacement = { marginLeft: "3px", margin: "4px" };
    expect(spread).toEqual(
      separate ? { color: "blue" } : { ...initial, color: "blue" }
    );
    expect(Object.entries(numeric as object)).toEqual(
      Object.entries(separate ? initial : replacement)
    );
    expect(quoted).toEqual(replacement);
    expect(whole).toHaveLength(1);
    expect(Object.entries((whole as object[])[0]!)).toEqual(
      Object.entries(separate ? initial : replacement)
    );
  }
);

it.each([
  ["color", '["color"]'],
  ['"color"', ".color"]
])(
  "rejects a write to the selected key only if mangling separates %s and %s",
  (key, write) => {
    const source = `
      const list = [{ color: "red" }], alias = list;
      list[0] = { ${key}: "blue" };
      alias[0]${write} = "green";
      export const current = css(alias[0]);`;
    expect(() => sidecar(source, policy)).toThrow(
      /Cannot preserve CSS key "color" on alias/
    );
    expect(
      evaluate(sidecar(source, { ...policy, unmangled: ["color"] }))
    ).toEqual([{ color: "green" }]);
    expect(
      evaluate(sidecar(source, { ...policy, mangleQuoted: true }), true)
    ).toEqual([{ color: "green" }]);
  }
);

it("declines an affected replacement shared by an assignment result", () => {
  const source = `
    const list = [{ color: "red" }], alias = list;
    const saved = alias[0] = { color: "blue" };
    saved.color = "green";
    export const current = css(list["0"]);`;
  expect(() => sidecar(source, policy)).toThrow(
    /Cannot preserve CSS key "color" on list/
  );
  expect(
    evaluate(sidecar(source, { ...policy, mangleProps: ["^tone_$", ""] }))
  ).toEqual([{ color: "green" }]);
});

it.each([
  ['"color"', "color"],
  ['"color"', '"color"'],
  ["color", '"color"'],
  ["color", "color"]
])(
  "publishes the whole array before and after replacing %s with %s",
  (from, to) => {
    const source = `
      const list = [{ ${from}: "red" }];
      export const first = css(list);
      list[0] = { ${to}: "blue" };
      export const current = css(list);`;
    const expected = [[{ color: "red" }], [{ color: "blue" }]];
    expect(evaluate(sidecar(source, policy), false)).toEqual(expected);
    expect(
      evaluate(sidecar(source, { ...policy, mangleProps: ["tone_", ""] }))
    ).toEqual(expected);
  }
);

it("keeps array order and tracks each live entry through aliases", () => {
  const source = sidecar(
    `
    const list = [{ color: "red" }, { _hover: { "color": "pink" } }], alias = list;
    alias["0"] = { "color": "blue" };
    list[1]._hover = { color: "green" };
    export const current = css(alias);
    list[0]["color"] = "purple";
    export const updated = css(list);`,
    policy
  );
  const nested = { _hover: { color: "green" } };
  expect(evaluate(source, false)).toEqual([
    [{ color: "blue" }, nested],
    [{ color: "purple" }, nested]
  ]);
});

it("keeps the original diagnostic for an unprojected earlier selection", () => {
  const source = `
    const list = [{ _hover: { color: "red" } }];
    export const first = css(list[0]._hover);
    list[0] = { _hover: { "color": "blue" } };
    export const current = css(list);`;
  expect(() => sidecar(source, policy)).toThrow(
    /Cannot preserve CSS key "color" on list/
  );
});

it("leaves an unaffected initializer on the original path for split writes", () => {
  const source = `
    const list = [{ "color": "red" }];
    list[0] = { "color": "blue" };
    list[0].color = "green";
    export const current = css(list);`;
  expect(evaluate(sidecar(source, policy), false)).toEqual(
    evaluate(sidecar(source, false), false)
  );
});

it("keeps the quoted index diagnostic without a host rename policy", () => {
  const source = `
    const list = [{ margin: "1px", marginLeft: "2px" }];
    list["0"] = { marginLeft: "3px", margin: "4px" };
    export const whole = css(list);`;
  expect(() => sidecar(source, true)).toThrow(
    /Cannot preserve CSS key "margin" on list/
  );
});

it.each(["g", "y"])(
  "keeps the split write diagnostic with mangleProps flag %s",
  (flag) => {
    const source = `
      const list = [{ color: "red" }];
      list[0] = { color: "blue" };
      list[0]["color"] = "green";
      export const current = css(list);`;
    expect(() =>
      sidecar(source, { ...policy, mangleProps: ["^color$", flag] })
    ).toThrow(/Cannot preserve CSS key "color" on list/);
  }
);

it.each(["g", "y"])(
  "keeps the original sidecar with reserveProps flag %s",
  (flag) => {
    // The numeric key prevents a snapshot after the split write is checked.
    const source = `
      const list = [{ 0: "x", color: "red" }];
      list[0] = { 0: "x", color: "blue" };
      list[0]["color"] = "green";
      export const current = css(list);`;
    expect(
      sidecar(source, { ...policy, reserveProps: ["^color$", flag] })
    ).toBe(sidecar(source, false));
  }
);
