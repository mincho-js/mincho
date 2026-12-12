import { describe, it, expect, vi } from "vitest";
import { css } from "@mincho-js/css";
import { setAdapter, removeAdapter } from "@vanilla-extract/css/adapter";
import { setFileScope, endFileScope } from "@vanilla-extract/css/fileScope";
import { transformSync, types as t } from "@babel/core";
import type { PluginObj } from "@babel/core";
import { transformSync as compileModule } from "esbuild";
import { babelTransform } from "../testUtils/plugin.js";
import { minchoBabelPlugin } from "../index.js";
import type { PluginOptions } from "../types.js";

function extract<T>(
  source: string,
  cssStub: (rule: T) => unknown = (rule) => rule
) {
  const options: PluginOptions = {
    result: ["", ""],
    optimize: { pureFunctions: false }
  };

  const result = transformSync(source, {
    filename: "extraction.ts",
    configFile: false,
    babelrc: false,
    plugins: [[minchoBabelPlugin(), options]]
  });

  const exports: string[] = [];
  const executable = transformSync(options.result[1], {
    configFile: false,
    babelrc: false,
    plugins: [
      (): PluginObj => ({
        visitor: {
          ImportDeclaration(path) {
            path.replaceWith(
              t.variableDeclaration(
                "const",
                path.node.specifiers.map((specifier) =>
                  t.variableDeclarator(specifier.local, t.identifier("cssStub"))
                )
              )
            );
          },

          ExportNamedDeclaration(path) {
            const declaration = path.node.declaration;
            if (!declaration)
              throw new Error("Expected an extracted declaration");

            exports.push(...Object.keys(t.getBindingIdentifiers(declaration)));
            path.replaceWith(declaration);
          }
        }
      })
    ]
  });

  const run = new Function(
    "cssStub",
    `${executable?.code}\nreturn [${exports.join(",")}];`
  );

  return {
    source: result?.code,
    sidecar: options.result[1],
    artifact: options.result[0],
    exports,
    values: run(cssStub) as unknown[]
  };
}

describe("selected compound CommonJS declarators", () => {
  const loadCss = '{css} = require("@mincho-js/css")';
  const palette = 'palette = {color: "red"}';
  const current = "exports.result = css({color: palette.color});";
  const useClass = "exports.result = css({animationName: first});";
  it.each([
    [
      "array-valued sibling slot",
      `const ${loadCss}, palette={color:"red", shades:["red"]}, updated=(palette.color="green"); ${current}`,
      ["class-green"],
      { result: "class-green" }
    ],
    [
      "local alias store",
      `const ${loadCss}, ${palette}, alias=palette, updated=(alias.color="blue"); exports.result=css(palette);`,
      ["class-blue"],
      { result: "class-blue" }
    ],
    [
      "standalone alias write and alias read",
      `const ${loadCss}; const ${palette}; const alias=palette; alias.color="blue"; exports.result=css({color:alias.color});`,
      ["class-blue"],
      { result: "class-blue" }
    ],
    ...[
      `const ${loadCss}, ${palette}, updated = Object.assign(palette,{color:"green"});`,
      `const ${loadCss}; const ${palette}; Object.assign(palette,{color:"green"});`
    ].map(
      (source) =>
        [
          "own data copy",
          source + current,
          ["class-green"],
          { result: "class-green" }
        ] as const
    ),
    [
      "return identity of a private data copy",
      `const ${loadCss}, ${palette}, same=Object.assign(palette, {color:"green"}); same.color="blue"; exports.result=css({color:same.color});`,
      ["class-blue"],
      { result: "class-blue" }
    ],
    [
      "postfix update",
      `const ${loadCss}, palette={padding:4}, previous=palette.padding++; exports.result=css({padding:palette.padding});`,
      ["class-5"],
      { result: "class-5" }
    ],
    [
      "new slot on whole object",
      `const ${loadCss}, ${palette}, updated = (palette.padding = 4); exports.result = css(palette);`,
      ["class-red-4"],
      { result: "class-red-4" }
    ],
    [
      "quoted own slot",
      `const ${loadCss}, palette = {"color":"red"}, updated = (palette.color = "green"); ${current}`,
      ["class-green"],
      { result: "class-green" }
    ],
    ...[
      `const ${loadCss}, palette = {padding:4}, updated = (palette.padding += 2);`,
      `const ${loadCss}; const palette = {padding:4}; palette.padding += 2;`
    ].map(
      (declaration) =>
        [
          "compound write",
          declaration + "exports.result = css({padding:palette.padding});",
          ["class-6"],
          { result: "class-6" }
        ] as const
    ),
    [
      "write inside intervening initializer",
      `const ${loadCss}, ${palette}, updated = (()=>{palette.color="green";})(); ${current}`,
      ["class-green"],
      { result: "class-green" }
    ],
    [
      "whole rule consumed before and after a standalone write",
      `const ${loadCss}; const ${palette}; exports.before = css(palette);
       palette.padding = 4; exports.after = css(palette);`,
      ["class-red", "class-red-4"],
      { before: "class-red", after: "class-red-4" }
    ],
    [
      "standalone snapshots around an update",
      `const ${loadCss}; const palette = {padding:4}; const prior = palette.padding;
       palette.padding += 2; exports.current = css({padding:palette.padding}); exports.prior = css({padding:prior});`,
      ["class-6", "class-4"],
      { current: "class-6", prior: "class-4" }
    ],
    [
      "disjoint write before a relevant update",
      `const ${loadCss}, palette = {color:"red", padding:4}, other = (palette.padding = 8), updated = (palette.color="green"); ${current}`,
      ["class-green"],
      { result: "class-green" }
    ],
    [
      "literal computed write",
      `const ${palette}, gap = 2, updated = (palette["color"] = "green"), ${loadCss}; ${current}`,
      ["class-green"],
      { result: "class-green" }
    ],
    [
      "different computed slot",
      `const palette = {color: "red", size: 2}, updated = (palette["size"] = 4), ${loadCss}; ${current}`,
      ["class-red"],
      { result: "class-red" }
    ],
    [
      "snapshot before a write",
      `const ${loadCss}, ${palette}, prior = palette.color, updated = (palette.color = "green");
       exports.original = css({color: prior}); exports.current = css({color: palette.color});`,
      ["class-red", "class-green"],
      { original: "class-red", current: "class-green" }
    ],
    [
      "uncalled writer does not change a captured slot",
      `const ${loadCss}, ${palette}, dormant = () => { palette.color = "green"; }; ${current}`,
      ["class-red"],
      { result: "class-red" }
    ],
    [
      "published compound initializer",
      `const ${loadCss}, ${palette}, first = css(palette), dormant = () => observe(); ${useClass}`,
      ["class-red", "animation-class-red"],
      { result: "animation-class-red" }
    ],
    [
      "separate published initializer",
      `const ${loadCss}; const ${palette}; const first = css(palette); ${useClass}`,
      ["class-red", "animation-class-red"],
      { result: "animation-class-red" }
    ]
  ] as const)("%s", (_label, source, classes, expected) => {
    const calls: string[] = [];
    const css = (rule: {
      color?: string;
      padding?: number;
      animationName?: string;
    }) => {
      const name =
        "animationName" in rule
          ? "animation-" + rule.animationName
          : "class-" +
            [rule.color, rule.padding]
              .filter((value) => value !== undefined)
              .join("-");
      calls.push(name);
      return name;
    };
    const native = {};
    new Function("require", "exports", source)(() => ({ css }), native);
    expect(native).toEqual(expected);
    expect(calls).toEqual(classes);

    calls.length = 0;
    const {
      code,
      result: [artifact, sidecar]
    } = babelTransform(source, {}, { sourceType: "script" });
    const published = { exports: {} };
    new Function(
      "module",
      "exports",
      "require",
      compileModule(sidecar, { format: "cjs" }).code
    )(published, published.exports, (name: string) => {
      expect(name).toBe("@mincho-js/css");
      return { css };
    });
    expect(calls).toEqual(classes);
    expect(sidecar).not.toMatch(/\b(?:gap|dormant|observe)\b/);
    const runtime = {};
    new Function("require", "exports", code)((name: string) => {
      expect(name).toBe(artifact);
      return published.exports;
    }, runtime);
    expect(runtime).toEqual(native);
  });

  it.each([
    ["direct", "", "base", false],
    ["split declaration", "; const copy = base", "copy", false],
    ["same declaration", ", copy = base", "copy", false],
    ["alias chain", ", copy = base, again = copy", "again", false],
    [
      "two published classes",
      ", copy = base, padded = css([copy, { margin: 8 }]), again = padded",
      "again",
      true
    ],
    [
      "both earlier publications",
      ", copy = base, padded = css([copy, { margin: 8 }]), both = [padded, copy]",
      "...both",
      true
    ]
  ] as const)(
    "composes an initialized CommonJS class (%s)",
    (_variant, siblings, selected, hasMargin) => {
      const source = `const ${loadCss}, base = css({color: "red"}), untouched = mark()${siblings};
      exports.button = css([${selected}, {padding: 4}]);`;
      const {
        code,
        result: [artifact, sidecar]
      } = babelTransform(source, {}, { sourceType: "script" });
      const local = new Map<string, object>();
      setAdapter({
        appendCss(block) {
          if (block.type === "local") local.set(block.selector, block.rule);
        },
        registerClassName() {},
        registerComposition() {},
        markCompositionUsed() {},
        onEndFileScope() {},
        getIdentOption: () => "short"
      });
      setFileScope("composition.css.ts", "cjs-init-order");
      try {
        const published = { exports: {} };
        new Function(
          "module",
          "exports",
          "require",
          compileModule(sidecar, { format: "cjs" }).code
        )(published, published.exports, (id: string) => {
          expect(id).toBe("@mincho-js/css");
          return { css };
        });
        const runtime = { button: "" };
        const mark = vi.fn();
        new Function("exports", "require", "mark", code)(
          runtime,
          (id: string) => {
            expect(id).toBe(artifact);
            return published.exports;
          },
          mark
        );
        expect(mark).toHaveBeenCalledOnce();
        const applied = runtime.button
          .split(/\s+/)
          .map((token) => local.get(token));
        expect(applied).toContainEqual({ color: "red" });
        expect(applied).toContainEqual({ padding: 4 });
        if (hasMargin) expect(applied).toContainEqual({ margin: 8 });
      } finally {
        endFileScope();
        removeAdapter();
      }
    }
  );

  it.each([
    ["binary", 'base = css(rule), button = base + " active"'],
    ["inline", 'button = css(rule) + " active"'],
    ["template", "base = css(rule), button = `${base} active`"],
    ["parenthesized template", "button = `${(css(rule))} active`"]
  ])("keeps the %s class decoration at its consumer", (_name, declaration) => {
    for (const compose of [false, true]) {
      const use = compose ? "css([button, { padding: 4 }])" : "button";
      const {
        code,
        result: [artifact, sidecar]
      } = babelTransform(
        `const { css } = require("@mincho-js/css");
         const rule = {color:"red"}, ${declaration}; exports.button = ${use};`,
        {},
        { sourceType: "script" }
      );
      const css = vi.fn(
        (rule: { color: string } | [string, { padding: number }]) =>
          Array.isArray(rule)
            ? `padding-${rule[1].padding} ${rule[0]}`
            : rule.color
      );
      const published = { exports: {} };
      new Function(
        "module",
        "exports",
        "require",
        compileModule(sidecar, { format: "cjs" }).code
      )(published, published.exports, (id: string) => {
        expect(id).toBe("@mincho-js/css");
        return { css };
      });
      expect(css.mock.calls.map(([rule]) => rule)).toEqual(
        compose
          ? [{ color: "red" }, ["red active", { padding: 4 }]]
          : [{ color: "red" }]
      );
      expect(sidecar.includes(" active")).toBe(compose);
      const runtime = { button: "" };
      new Function("require", "exports", code)((id: string) => {
        expect(id).toBe(artifact);
        return published.exports;
      }, runtime);
      expect(runtime.button).toBe(
        compose ? "padding-4 red active" : "red active"
      );
      expect(css).toHaveBeenCalledTimes(compose ? 2 : 1);
    }
  });

  it("requires own data before treating another field as disjoint", () => {
    const source = `const ${loadCss}, palette={color:"red", set padding(value) {this.color="green";}};
      palette.padding=4; ${current}`;
    const native = {};
    new Function("require", "exports", source)(
      () => ({ css: (rule: { color: string }) => rule.color }),
      native
    );
    expect(native).toEqual({ result: "green" });
    expect(() => babelTransform(source, {}, { sourceType: "script" })).toThrow(
      /captures runtime binding palette/
    );
  });

  it.each([
    "const alias=palette; change(alias);",
    "change(palette);",
    "const Object={assign: change}; Object.assign(palette,{color:'green'});"
  ])("refuses an unproved object handoff before its read: %s", (effect) => {
    expect(() =>
      babelTransform(
        `const ${loadCss}, ${palette}; ${effect} ${current}`,
        {},
        { sourceType: "script" }
      )
    ).toThrow(/captures runtime binding palette/);
  });

  it.each(["observer.color", "change(palette)"])(
    "declines a write across an unproved initializer %s",
    (gap) => {
      const source = `const observer = {get color() {return "red";}};
        const ${loadCss}, ${palette}, prior = ${gap}, updated = (palette.color = "green");
        ${current}`;
      expect(() =>
        babelTransform(source, {}, { sourceType: "script" })
      ).toThrow(/captures runtime binding palette/);
    }
  );
});

describe("ESM own data writes before css", () => {
  function run(source: string, transform: boolean, debug = false) {
    const rules = new Map<string, object>();
    const mark = vi.fn();
    const modules = new Map<string, unknown>([["@mincho-js/css", { css }]]);
    const execute = (code: string) => {
      const app = { exports: {} as Record<string, string> };
      new Function(
        "module",
        "exports",
        "require",
        "mark",
        compileModule(code, { format: "cjs" }).code
      )(app, app.exports, (id: string) => modules.get(id), mark);
      return app.exports;
    };
    setAdapter({
      appendCss(block) {
        if (block.type === "local")
          rules.set(block.selector, { ...block.rule });
      },
      registerClassName() {},
      registerComposition() {},
      markCompositionUsed() {},
      onEndFileScope() {},
      getIdentOption: () => (debug ? "debug" : "short")
    });
    setFileScope("rule.css.ts", "esm-data-writes");
    try {
      let code = source;
      if (transform) {
        const transformed = babelTransform(source);
        modules.set(transformed.result[0], execute(transformed.result[1]));
        code = transformed.code;
      }
      const app = execute(code);
      return {
        color: app.color,
        cls: rules.get(app.cls!),
        first: rules.get(app.first!),
        ruleCount: rules.size,
        marks: mark.mock.calls.length,
        ...(debug && {
          firstLabeled: app.first?.includes("button") ?? false,
          lastLabeled: app.cls?.includes("button")
        })
      };
    } finally {
      endFileScope();
      removeAdapter();
    }
  }

  it.each([
    ["direct literal", 'const rule = { color: "blue" };', 0],
    [
      "derived literal",
      'const base = { color: "red" }, rule = { ...base, color: "blue" };',
      0
    ],
    ["standalone effect", 'mark(); const rule = { color: "blue" };', 1],
    [
      "compound initializer",
      'const rule = { color: "red" }, changed = (rule.color = "blue"); mark();',
      1
    ],
    [
      "standalone write",
      'const rule = { color: "red" }; mark(); rule.color = "blue";',
      1
    ],
    [
      "two snapshots",
      'const rule = { color: "red" }; export const first = css(rule); rule.color = "blue";',
      0
    ],
    [
      "successive writes",
      'const rule = { color: "red" }, changed = (rule.color = "green"); rule.color = "blue";',
      0
    ]
  ] as const)(
    "links the exported class to the authored rule for %s",
    (label, setup, marks) => {
      const source = `import { css } from "@mincho-js/css";
      ${setup}
      export const color = rule.color;
      export const cls = css(rule);`;
      const authored = run(source, false);
      expect(authored).toEqual({
        color: "blue",
        cls: { color: "blue" },
        first: label === "two snapshots" ? { color: "red" } : undefined,
        ruleCount: label === "two snapshots" ? 2 : 1,
        marks
      });
      expect(run(source, true)).toEqual(authored);
    }
  );

  it.each([
    ["single label", "", 'paint(rule, "button")'],
    ["first label", 'paint(rule, "button")', "paint(rule)"],
    ["second label", "paint(rule)", 'paint(rule, "button")'],
    ["both labels", 'paint(rule, "button")', 'paint(rule, "button")']
  ])("links the class at each write boundary with %s", (_, first, last) => {
    const source = `import { css as paint } from "@mincho-js/css";
      const rule = { color: "red" };
      ${first ? `export const first = ${first};` : ""}
      rule.color = "blue";
      export const color = rule.color;
      export const cls = ${last};`;
    const authored = run(source, false, true);
    expect(authored).toEqual({
      color: "blue",
      first: first ? { color: "red" } : undefined,
      cls: { color: "blue" },
      ruleCount: first ? 2 : 1,
      marks: 0,
      firstLabeled: first.includes("button"),
      lastLabeled: last.includes("button")
    });
    expect(run(source, true, true)).toEqual(authored);
  });

  it("allows a later labeled sibling when replaying an earlier write", () => {
    const source = `import { css } from "@mincho-js/css";
      const rule = { color: "red" };
      rule.color = "green";
      export const first = css(rule);
      rule.color = "blue";
      export const cls = css(rule, "button");`;
    expect(run(source, true)).toMatchObject({
      first: { color: "green" },
      cls: { color: "blue" },
      ruleCount: 2
    });
  });

  it("evaluates a mutating debug argument exactly once", () => {
    const source = `import { css } from "@mincho-js/css";
      const rule = { color: "red" };
      rule.color = "blue";
      function label() { mark(); rule.color = "green"; return "button"; }
      export const cls = css(rule, label());`;
    const authored = run(source, false);
    expect(authored).toMatchObject({ cls: { color: "green" }, marks: 1 });
    expect(run(source, true)).toEqual(authored);
  });

  it.each([
    'import { css } from "foreign"; css(rule, "button");',
    'function css(value) { value.color = "green"; } css(rule, "button");',
    "paint(rule, mark());",
    'paint(rule, ...["button"]);',
    'paint(rule, "button", mark());'
  ])("declines a rule exposed to an unproved sibling: %s", (sibling) => {
    expect(() =>
      babelTransform(`import { css as paint } from "@mincho-js/css";
        const rule = { color: "red" };
        rule.color = "blue";
        ${sibling}
        export const cls = paint(rule, "button");`)
    ).toThrow(/captures runtime binding rule/);
  });

  it.each([
    [
      '{ get color() { return "red"; }, set color(value) {} }',
      "",
      'rule.color = "blue"'
    ],
    ['{ other: "red" }', "", 'rule.color = "blue"'],
    ["{ __proto__: { set color(value) {} } }", "", 'rule.color = "blue"'],
    ['{ color: "red" }', "", 'rule[key] = "blue"'],
    ['{ color: "red" }', "", "rule.color = getColor()"],
    ['{ color: "red" }', "saved = keep(rule),", 'rule.color = "blue"'],
    ['{ color: "red" }', "alias = rule,", 'rule.color = "blue"']
  ])(
    "declines an unproved compound write for %s %s %s",
    (initial, gap, write) => {
      expect(() =>
        babelTransform(`import { css } from "@mincho-js/css";
          const key = "color";
          function getColor() { return "blue"; }
          function keep(value) { return value; }
          const rule = ${initial}, ${gap} changed = (${write});
          export const cls = css(rule);`)
      ).toThrow(/Cannot extract/);
    }
  );
});

describe("closed try initializers consumed by finally", () => {
  it("extracts the actual guaranteed preceding native var value", () => {
    const code =
      'import {css} from "@mincho-js/css";export function Box(){try {var rule={color:"red"};} finally {return css(rule);}}';
    const outcome = extract(code);
    expect(outcome.values).toEqual([{ color: "red" }]);
    expect(outcome.source).not.toContain("return css(");
    expect(outcome.sidecar).toContain('color: "red"');
  });

  it.each(['observe(); var rule={color:"red"};', "var rule=readRule();"])(
    "does not presume a possibly abrupt initializer ran before finally: %s",
    (body) => {
      expect(() =>
        extract(
          'import {css} from "@mincho-js/css";export function Box(){try {' +
            body +
            "} finally {return css(rule);}}"
        )
      ).toThrow(/captures runtime binding rule/);
    }
  );
});

describe("extracted lexical bindings", () => {
  it.each([
    [
      "intervening write",
      "",
      'second = css({color: (rule.color = "green")}), copy = [first, rule.color]',
      "copy[1]",
      "",
      ["red", "green", "green"]
    ],
    [
      "inert intervening call",
      "",
      'second = css({color: "green"}), copy = [first, rule.color]',
      "copy[1]",
      "",
      ["red", "green", "red"]
    ],
    [
      "write after the snapshot",
      "",
      'copy = [first, rule.color], second = css({color: (rule.color = "green")})',
      "copy[1]",
      "",
      ["red", "green", "red"]
    ],
    ["adjacent alias", "", "copy = first", "copy", "", ["red", "class-red"]],
    [
      "an inert call before a plain-data pattern",
      "",
      'second = css({color: "green"}), snapshot = rule.color, {copy} = {copy: snapshot}',
      "copy",
      "",
      ["red", "green", "red"]
    ],
    [
      "early capture of a later local",
      "function deferred() { return css(late); }",
      "copy = first",
      "copy",
      'const late = {color: "purple"}, unused = () => null;',
      ["red", "class-red"]
    ]
  ] as const)(
    "orders the published alias and snapshot with %s",
    (_label, before, siblings, read, after, colors) => {
      const source = `import {css} from "@mincho-js/css";
      ${before}
      const rule = {color: "red"}, first = css(rule), ${siblings};
      ${after}
      export const result = css({color: ${read}});`;
      const calls: string[] = [];
      const css = ({ color }: { color: string }) => {
        calls.push(color);
        return "class-" + color;
      };
      const execute = (source: string, load: (name: string) => unknown) => {
        const app = { exports: {} };
        new Function(
          "module",
          "exports",
          "require",
          compileModule(source, { format: "cjs" }).code
        )(app, app.exports, load);
        return app.exports;
      };
      const native = execute(source, () => ({ css }));
      expect(calls).toEqual(colors);
      expect(native).toMatchObject({ result: "class-" + colors.at(-1) });
      calls.length = 0;
      const actual = extract(source, css);
      expect(calls).toEqual(before ? ["purple", ...colors] : colors);
      calls.length = 0;
      const published = Object.fromEntries(
        actual.exports.map((name, i) => [name, actual.values[i]])
      );
      expect(
        execute(actual.source!, (name) =>
          name === actual.artifact ? published : { css }
        )
      ).toEqual(native);
      expect(calls).toEqual([]);
      expect(actual.sidecar).not.toContain("unused");
    }
  );

  it.each([
    { reverse: false, leading: true },
    { reverse: false, leading: false },
    { reverse: true, leading: true },
    { reverse: true, leading: false }
  ])(
    "keeps authored effects sharing an extraction destination (reverse=$reverse, leading=$leading)",
    ({ reverse, leading }) => {
      const source = `
        const palette = { color: "red" };
        ${
          reverse
            ? 'const next = (palette.color = "blue"); const prior = palette.color;'
            : 'const prior = palette.color; const next = (palette.color = "blue");'
        }
        ${leading ? 'css({color: "green"});' : ""}
        css({color: next});
        css({color: prior});
      `;
      const native: unknown[] = [];
      new Function("css", source)((rule: unknown) => native.push(rule));
      const actual = extract('import {css} from "@mincho-js/css";' + source);
      expect(actual.values).toEqual(native);
      expect(native).toEqual([
        ...(leading ? [{ color: "green" }] : []),
        { color: "blue" },
        { color: reverse ? "blue" : "red" }
      ]);
    }
  );

  it("keeps a captured value after its class dependency", () => {
    const result = extract(`
      import { css } from '@mincho-js/css';
      class Palette { static red = 'red'; }
      const captured = Palette.red;
      css({ color: 'blue' });
      css({ color: captured });
    `);

    expect(result.values).toEqual([{ color: "blue" }, { color: "red" }]);
  });

  it.each([
    "function Component() { return css(styles); }",
    "const Component = () => css(styles);",
    "const Component = { render() { return css(styles); } };"
  ])(
    "captures later module constants from deferred bodies: %s",
    (component) => {
      const result = extract(`
      import { css } from '@mincho-js/css';
      ${component}
      const styles = { color: 'red' };
    `);

      expect(result.values).toEqual([{ color: "red" }]);
      expect(result.source).not.toContain("css(styles)");
    }
  );

  it.each([
    "css(styles); const styles = { color: 'red' };",
    "function Component() { css(styles); const styles = { color: 'red' }; }"
  ])("rejects a later declaration in the same frame: %s", (source) => {
    expect(() =>
      extract(`import { css } from '@mincho-js/css'; ${source}`)
    ).toThrow(/captures runtime binding styles/);
  });

  it("preserves an earlier primitive read before a mutating extracted call", () => {
    const result = extract(`
      import { css } from '@mincho-js/css';
      const state = { color: 'red' };
      const captured = state.color;
      css({ color: state.color = 'blue' });
      css({ color: captured });
    `);

    expect(result.values).toEqual([{ color: "blue" }, { color: "red" }]);
    expect(result.sidecar.match(/const captured =/g)).toHaveLength(1);
  });

  it("keeps an extracted result declaration after its own call", () => {
    const result = extract(`
      import { css } from '@mincho-js/css';
      const first = css({ color: 'red' });
      const second = css({ color: 'blue' });
      css({ first, second });
    `);

    expect(result.values).toEqual([
      { color: "red" },
      { color: "blue" },
      { first: { color: "red" }, second: { color: "blue" } }
    ]);
  });

  it.each([
    [
      "const Math = { min: () => 0 };",
      'Math.min(1, 2) ? "red" : "blue"',
      "blue"
    ],
    ["const Math = { max: () => 0 };", 'Math.max(1, 2) || "blue"', "blue"],
    [
      "const Number = { isFinite: () => false };",
      'Number.isFinite(1) ? "red" : "blue"',
      "blue"
    ],
    [
      'const String = { fromCharCode: () => "" };',
      'String.fromCharCode(65) || "blue"',
      "blue"
    ],
    [
      "const Math = { min: () => 0 }; const selected = Math.min(1, 2);",
      'selected ? "red" : "blue"',
      "blue"
    ],
    [
      "const Math = { min: () => 0 }; const first = Math.min(1, 2); const selected = first ? 1 : 0;",
      'selected ? "red" : "blue"',
      "blue"
    ],
    ["", 'Math.min(1, 2) ? "red" : "blue"', "red"],
    ["", 'Number.isFinite(1) && "red"', "red"],
    ["const selected = 0;", 'selected || "blue"', "blue"]
  ])(
    "respects lexical bindings in branch proofs: %s / %s",
    (setup, value, expected) => {
      const result = extract(`
      import { css } from '@mincho-js/css';
      ${setup}
      export const cls = css({ color: ${value} });
    `);

      expect(result.values).toEqual([{ color: expected }]);
    }
  );

  it.each([
    "(false && Math.min(1, 2)) ? size : 4",
    "(true || Math.min(1, 2)) ? 4 : size",
    "(true ? false : Math.min(1, 2)) ? size : 4",
    "(Math.min(1, 2), false) ? size : 4"
  ])("preserves known branch values with shadowed calls: %s", (value) => {
    const result = extract(`
      import { css } from '@mincho-js/css';
      const Math = { min: () => 0 };
      function Component(size) { return css({ padding: ${value} }); }
    `);

    expect(result.values).toEqual([{ padding: 4 }]);
    expect(result.sidecar).not.toMatch(/\bsize\b/);
    if (value.includes(", false"))
      expect(result.sidecar).toContain("Math.min(1, 2)");
  });

  it("does not hide reachable runtime bindings behind shadowed branch proofs", () => {
    expect(() =>
      extract(`
      import { css } from '@mincho-js/css';
      const Math = { min: () => 1 };
      function Component(size) {
        return css({ padding: Math.min(0, 0) ? size : 4 });
      }
    `)
    ).toThrow(/captures runtime binding size/);
  });

  it.each([
    "false ? size : 4",
    "true ? 4 : size",
    "4 || size",
    "4 ?? size",
    "(false && size) || 4",
    "({ value: false ? size : 4 }).value"
  ])("prunes unreachable parameter references from sidecars: %s", (value) => {
    const result = extract(`
      import { css } from '@mincho-js/css';
      function Component(size) { return css({ padding: ${value} }); }
    `);

    expect(result.values).toEqual([{ padding: 4 }]);
    expect(result.sidecar).not.toMatch(/\bsize\b/);
    expect(result.source).toContain("function Component(size)");
  });

  it("prunes only sidecar clones of shared declarations", () => {
    const result = extract(`
      import { css } from '@mincho-js/css';
      function Component(size) {
        const rule = { padding: false ? size : 4 };
        return { rule, className: css(rule) };
      }
    `);

    expect(result.values).toEqual([{ padding: 4 }]);
    expect(result.sidecar).not.toMatch(/\bsize\b/);
    expect(result.source).toContain("padding: false ? size : 4");
  });

  it("preserves logical expression values instead of returning references", () => {
    const result = extract(`
      import { css } from '@mincho-js/css';
      function Component(size) {
        const width = 4;
        return css({ padding: +(delete (width || size)) });
      }
    `);

    expect(result.values).toEqual([{ padding: 1 }]);
    expect(result.sidecar).not.toMatch(/\bsize\b/);
  });

  it.each([
    "true ? size : 4",
    "false ? 4 : size",
    "false || size",
    "null ?? size",
    "true && size",
    "size ? 4 : 8"
  ])("still rejects reachable parameter references: %s", (value) => {
    expect(() =>
      extract(`
        import { css } from '@mincho-js/css';
        function Component(size) { return css({ padding: ${value} }); }
      `)
    ).toThrow(/captures runtime binding size/);
  });

  it("preserves independently shadowed constants in source and sidecar", () => {
    const result = extract(`
      import { css } from '@mincho-js/css';
      const color = 'red';
      const red = css({ color });
      function Component() {
        const color = 'blue';
        return css({ color });
      }
      { const color = 'green'; css({ color }); }
    `);

    expect(result.values).toEqual([
      { color: "red" },
      { color: "blue" },
      { color: "green" }
    ]);
    expect(result.source?.match(/const color =/g)).toHaveLength(3);
  });

  it("keeps parameters and nested helper locals inside their function", () => {
    const result = extract(`
      import { css as makeCss } from '@mincho-js/css';
      function makeRule(color) {
        function read() { const suffix = ''; return color + suffix; }
        return { color: read() };
      }
      const red = makeCss(makeRule('red'));
    `);

    expect(result.values).toEqual([{ color: "red" }]);
    expect(result.sidecar.match(/function read/g)).toHaveLength(1);
    expect(result.sidecar.match(/const suffix/g)).toHaveLength(1);
  });

  it("extracts mutually recursive helpers once and permits finite calls", () => {
    const result = extract(`
      import { css } from '@mincho-js/css';
      function getColor() { return other(false); }
      function other(recurse) { return recurse ? getColor() : 'red'; }
      const first = css({ color: getColor() });
      const second = css({ color: other(false) });
    `);

    expect(result.values).toEqual([{ color: "red" }, { color: "red" }]);
    expect(result.sidecar.match(/function getColor/g)).toHaveLength(1);
    expect(result.sidecar.match(/function other/g)).toHaveLength(1);
  });

  it("renames conflicting helper declarations and their recursive references", () => {
    const result = extract(`
      import { css } from '@mincho-js/css';
      function getColor(n) { return n ? getColor(n - 1) : 'red'; }
      css({ color: getColor(1) });
      function Component() {
        function getColor(n) { return n ? getColor(n - 1) : 'blue'; }
        return css({ color: getColor(1) });
      }
    `);

    expect(result.values).toEqual([{ color: "red" }, { color: "blue" }]);
  });
});

describe("normal module var capture at a known initializer", () => {
  const declaration = 'var rule = { color: "red" };';
  const input = 'import { css } from "@mincho-js/css";';
  const use = "export const cls = css(rule);";
  it.each([
    ["direct", declaration],
    ["selected consequent", `if (true) { ${declaration} }`],
    ["selected alternate", `if (false) {} else { ${declaration} }`]
  ])("extracts red CSS from the %s module initializer", (_name, init) => {
    const result = extract(`${input} ${init} ${use}`);
    expect(result.values).toEqual([{ color: "red" }]);
    expect(result.source).not.toContain("cls = css(");
  });

  it("preserves initializer order and unrelated runtime effects", () => {
    const result = extract(`
      ${input}
      const trace = [];
      trace.push("before");
      const leading = { color: "red" };
      if (true) { var rule = { ...leading, padding: 4 }; }
      trace.push("after");
      const selected = { ...rule, margin: 8 };
      export const cls = css(selected);
      export { trace };
    `);
    expect(result.values).toEqual([{ color: "red", padding: 4, margin: 8 }]);
    expect(result.sidecar).not.toContain("trace");
    const artifact = Object.fromEntries(
      result.exports.map((name, i) => [name, result.values[i]])
    );
    const app = { exports: {} };
    new Function(
      "module",
      "exports",
      "require",
      compileModule(result.source!, { format: "cjs" }).code
    )(app, app.exports, (specifier: string) => {
      expect(specifier).toBe(result.artifact);
      return artifact;
    });
    expect(app.exports).toMatchObject({
      trace: ["before", "after"],
      cls: { color: "red", padding: 4, margin: 8 }
    });
  });

  it.each([
    ["unknown condition", `if (active) { ${declaration} } ${use}`],
    ["dead condition", `if (false) { ${declaration} } ${use}`],
    ["effectful test", `if ((observe(), true)) { ${declaration} } ${use}`],
    ["preceding statement", `if (true) { observe(); ${declaration} } ${use}`],
    [
      "compound declaration",
      `if (true) { var rule = { color: "red" }, sibling = observe(); } ${use}`
    ],
    ["use before initialization", `${use} if (true) { ${declaration} }`]
  ])("does not capture an unproved %s", (_name, source) => {
    expect(() => extract(`${input} ${source}`)).toThrow(
      /captures runtime binding rule/
    );
  });
});
