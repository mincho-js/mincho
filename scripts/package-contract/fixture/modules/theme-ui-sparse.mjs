import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

for (const load of [(name) => import(name), require]) {
  const { themeSpec, normalizeTheme } = await load("@mincho-js/theme-ui");
  const { defineRules } = await load("@mincho-js/css");
  const { mockAdapter, setAdapter, removeAdapter } = await load(
    "@vanilla-extract/css/adapter"
  );
  const { setFileScope, endFileScope } = await load(
    "@vanilla-extract/css/fileScope"
  );
  const { transformCss } = await load("@vanilla-extract/css/transformCss");
  const points = ["40em", undefined, "64em"];
  const media = "screen and (min-width: 64em)";
  const spec = themeSpec({}, points);
  assert.deepEqual(normalizeTheme({ space: [0, undefined, 8] }).tokens.space, {
    0: "0px",
    2: "8px"
  });
  assert.deepEqual(spec.conditions, {
    sm: { "@media": "screen and (min-width: 40em)" },
    lg: { "@media": media }
  });

  const emitted = [];
  setAdapter({ ...mockAdapter, appendCss: (rule) => emitted.push(rule) });
  setFileScope("sparse.css.ts", "installed-consumer");
  try {
    const selected = defineRules(spec)
      .css({ _lg: { width: 12 } })
      .split(/\s+/);
    assert.ok(
      emitted.some((rule) => {
        if (rule.type !== "local" || !selected.includes(rule.selector))
          return false;
        const css = transformCss({
          localClassNames: selected,
          composedClassLists: [],
          cssObjs: [rule]
        })
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        return css === `@media ${media} { .${rule.selector} { width: 12px; } }`;
      }),
      "The selected class must apply width: 12px in the 64em media rule"
    );
  } finally {
    endFileScope();
    removeAdapter();
  }
}
