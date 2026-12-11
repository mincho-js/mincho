import { transformSync } from "esbuild";
import { expect, it } from "vitest";
import { executeModule } from "../testUtils/executeModule.js";
import { prepareModuleSourceFixture } from "../testUtils/moduleSourceFixture.js";
import { babelTransform } from "../testUtils/plugin.js";

function transformView(
  tokens: string,
  read = "theme",
  beforeFactory = "",
  observeRuntime = true
) {
  const source = `import { system, systemClass as theme, createComponents } from "preset";
    const panels = { system: system.components({}) };
    const classes = { system: ${read} };
    export function View(name) {
      const { Box } = panels[name];
      return <Box data-theme={classes.system} css={{p: 2, mx: -1}} />;
    }
    ${beforeFactory}
    export const custom = createComponents({});`;
  const extractCalls = {
    preset: ["system.components", "css", "createComponents"]
  };
  const preparedExtractCalls = prepareModuleSourceFixture(
    source,
    { preset: 'export { label as systemClass } from "tokens";', tokens },
    extractCalls,
    observeRuntime
  );
  return babelTransform(source, {
    jsxCssProp: { importSource: "preset" },
    preparedExtractCalls
  });
}

it("publishes same-provider factories and JSX CSS across a forwarded class read", () => {
  const { code, result } = transformView('export var label = "system-theme";');
  const events: string[] = [];
  const preset = {
    systemClass: "system-theme",
    system: {
      components() {
        events.push("system");
        return { Box: "div" };
      }
    },
    css(rule: unknown) {
      expect(rule).toEqual({ p: 2, mx: -1 });
      events.push("css");
      return "spacing";
    },
    createComponents() {
      events.push("custom");
      return {};
    }
  };
  const sheet = executeModule(result[1], { preset });
  expect(events).toEqual(["system", "css", "custom"]);
  const app = executeModule(
    transformSync(code, { loader: "jsx", jsx: "automatic" }).code,
    {
      preset,
      [result[0]]: sheet,
      "react/jsx-runtime": { jsx: (tag: string, props: object) => [tag, props] }
    }
  );
  expect((app.View as (name: string) => unknown)("system")).toEqual([
    "div",
    { "data-theme": "system-theme", className: "spacing" }
  ]);
  expect(events).toEqual(["system", "css", "custom"]);
});

it.each([
  [
    "mutable export",
    'export let label = "first"; export function set(x) { label = x; }',
    "theme",
    "",
    true
  ],
  [
    "getter on a stable binding",
    "export const label = { get value() { return observe(); } };",
    "theme.value",
    "const bare = theme;",
    true
  ],
  [
    "observable initializer",
    'observe(); export var label = "theme";',
    "theme",
    "",
    true
  ],
  [
    "application effect",
    'export const label = "theme";',
    "theme",
    "touch();",
    true
  ],
  [
    "unavailable runtime source",
    'export const label = "theme";',
    "theme",
    "",
    false
  ]
] as const)(
  "keeps the provider order check for %s",
  (_, tokens, read, before, runtime) => {
    expect(() => transformView(tokens, read, before, runtime)).toThrow(
      /Cannot safely extract compiler-owned build-time call/
    );
  }
);

it("requests only named data reads before an eager provider invocation", () => {
  const source = `import { make } from "preset";
    import defaults, { a as first, b, late, deferred, written } from "tokens";
    import * as ns from "tokens";
    const nested = { rows: [first, { b }] } as const;
    const fromDefault = defaults.a, fromNamespace = ns.unused;
    const callback = () => deferred;
    const changed = written; written = "changed";
    (0, make)({});
    const later = late;
    /* mincho-js-ignore */ make({});
  `;
  const prepared = prepareModuleSourceFixture(
    source,
    {
      preset: "export function make() {}",
      tokens:
        'export const a="a", b="b", late="c", deferred="d", written="e", unused="f"; export default { a };'
    },
    { preset: ["make"] },
    true
  );
  const issuer = prepared.resolvedSources!.import.tokens!;
  expect(prepared.exportOrigins?.[issuer]?.stableNamedBindings).toEqual([
    "a",
    "b"
  ]);
});

it("invalidates the owner prefix when the selected class starts coercing at runtime", () => {
  const source =
    'import {theme,css} from "preset";export const label="panel "+theme;export const cls=css({color:"red"});';
  const extractCalls = { preset: ["css"] };
  const results = ['"light"', '{toString(){return "dark"}}'].map((theme) => {
    const prepared = prepareModuleSourceFixture(
      source,
      { preset: `export const theme=${theme};export const css=r=>r.color;` },
      extractCalls,
      true
    );
    const { code, result } = babelTransform(source, {
      preparedExtractCalls: prepared
    });
    const events: string[] = [];
    const preset = {
      theme:
        theme === '"light"'
          ? "light"
          : {
              toString() {
                events.push("coerce");
                return "dark";
              }
            },
      css: (rule: { color: string }) => {
        events.push("css");
        return rule.color;
      }
    };
    const sheet = executeModule(result[1], { preset });
    const build = [...events];
    events.length = 0;
    const app = executeModule(code, { preset, [result[0]]: sheet });
    expect(app.cls).toBe("red");
    return {
      build,
      app: events,
      label: app.label,
      fingerprint: prepared.fingerprint
    };
  });
  expect(results[0]).toMatchObject({
    build: ["css"],
    app: [],
    label: "panel light"
  });
  expect(results[1]).toMatchObject({
    build: [],
    app: ["coerce", "css"],
    label: "panel dark"
  });
  expect(results[0]!.fingerprint).not.toBe(results[1]!.fingerprint);
});
