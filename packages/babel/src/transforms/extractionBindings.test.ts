import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { css, defineRules, globalCss, rules as recipe } from "@mincho-js/css";
import {
  mockAdapter,
  setAdapter,
  removeAdapter
} from "@vanilla-extract/css/adapter";
import { setFileScope, endFileScope } from "@vanilla-extract/css/fileScope";
import { transformCss } from "@vanilla-extract/css/transformCss";
import { transformSync, types as t } from "@babel/core";
import type { PluginObj } from "@babel/core";
import { transformSync as compileModule } from "esbuild";
import { typescriptPresetPath } from "../testUtils/babel.js";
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
  function run(
    source: string,
    transform: boolean | "default",
    ident: "short" | "debug" = "short",
    mark = vi.fn(() => "red"),
    root?: string
  ) {
    const rules = new Map<string, object>();
    const registrations: string[] = [];
    const blocks: Parameters<typeof transformCss>[0]["cssObjs"] = [];
    let buildMarks = 0;
    const modules = new Map<string, unknown>([
      ["@mincho-js/css", { css, defineRules, globalCss, rules: recipe }],
      ["./palette.js", { tone: "teal" }]
    ]);
    const provider = root && createRequire(join(root, "owner.js"));
    const imports: unknown[] = [];
    const execute = (code: string) => {
      const js = transformSync(code, {
        filename: "owner.ts",
        configFile: false,
        babelrc: false,
        presets: [typescriptPresetPath]
      })?.code;
      if (js == null) throw new Error("Failed to compile TypeScript fixture");

      const app = {
        exports: {} as {
          color: string;
          host?: string;
          cls: string;
          first?: string;
          trace?: string;
          current?: () => string;
        }
      };
      new Function(
        "module",
        "exports",
        "require",
        "mark",
        compileModule(js, { format: "cjs" }).code
      )(
        app,
        app.exports,
        (id: string) => {
          if (provider && id === "./palette.mjs") {
            const value = provider(id);
            imports.push(value);
            return value;
          }
          return modules.get(id);
        },
        mark
      );
      return app.exports;
    };
    setAdapter({
      appendCss(block) {
        blocks.push(block);
        if (block.type === "local")
          rules.set(block.selector, { ...block.rule });
      },
      registerClassName(name) {
        registrations.push(name);
      },
      registerComposition() {},
      markCompositionUsed() {},
      onEndFileScope() {},
      getIdentOption: () => ident
    });
    setFileScope("rule.css.ts", "esm-data-writes");
    let code = source;
    let native: ReturnType<typeof execute> | undefined;
    try {
      if (transform) {
        const transformed = babelTransform(
          source,
          // Override babelTransform's characterization default of false.
          {
            optimize: {
              pureFunctions: transform === "default" ? undefined : false
            }
          },
          root ? { root, filename: join(root, "owner.ts") } : {}
        );
        modules.set(transformed.result[0], execute(transformed.result[1]));
        buildMarks = mark.mock.calls.length;
        code = transformed.code;
      } else native = execute(source);
    } finally {
      endFileScope();
      removeAdapter();
    }
    const app = native ?? execute(code);
    if (provider) {
      expect(imports).toHaveLength(transform ? 2 : 1);
      expect(new Set(imports).size).toBe(1);
    }
    return {
      host: app.host,
      buildMarks,
      sheet: transformCss({
        localClassNames: registrations,
        composedClassLists: [],
        cssObjs: blocks
      })
        .join(" ")
        .replace(/\s+/g, " "),
      color: app.color,
      className: app.cls,
      firstClass: app.first,
      trace: app.trace,
      current: app.current?.(),
      cls: rules.get(app.cls),
      first: app.first && rules.get(app.first),
      ruleCount: rules.size,
      registrations,
      marks: mark.mock.calls.length
    };
  }

  it.each([
    [
      "named array",
      'const palette=[{color:"red"}]; const [rule]=palette; rule.color="blue";',
      "rule",
      "rule.color",
      "blue"
    ],
    [
      "literal array",
      'const [rule]=[{color:"red"}]; rule.color="blue";',
      "rule",
      "rule.color",
      "blue"
    ],
    [
      "unused sibling",
      'const palette=[{color:"red"}]; const [rule,unused]=palette; rule.color="blue";',
      "rule",
      "rule.color",
      "blue"
    ],
    [
      "unused rest",
      'const {tone,...rest}={tone:"red"};',
      "{color:tone}",
      "tone",
      "red"
    ],
    [
      "prior write through an alias",
      'const base={color:"red"};const alias=base;alias.color="blue";const palette=[base];const [rule]=palette;',
      "rule",
      "rule.color",
      "blue"
    ],
    [
      "named scalar",
      'const palette={tone:"red"}; const {tone}=palette;',
      "{color:tone}",
      "tone",
      "red"
    ],
    [
      "literal scalar",
      'const {tone}={tone:"red"};',
      "{color:tone}",
      "tone",
      "red"
    ],
    [
      "member scalar",
      'const palette={tone:"red"}; const tone=palette.tone;',
      "{color:tone}",
      "tone",
      "red"
    ],
    [
      "raw projection",
      'const palette=css.raw({color:"red"}); const {color:tone}=palette;',
      "{color:tone}",
      "tone",
      "red"
    ],
    [
      "raw snapshot",
      'const palette={tone:"red"}; palette.tone="green"; const rule=css.raw({color:palette.tone}); palette.tone="blue";',
      "rule",
      "rule.color",
      "green"
    ],
    [
      "raw shared identity",
      'const base={color:"red"}; const rule=css.raw(base); base.color="blue";',
      "rule",
      "rule.color",
      "blue"
    ],
    [
      "scalar alias",
      'const palette={tone:"red"}; const alias=palette; alias.tone="green"; const {tone}=alias; const saved=tone; palette.tone="blue";',
      "{color:saved}",
      "saved",
      "green"
    ],
    [
      "nested selection",
      'const palette={box:[{color:"red"}]}; const {box:[rule]}=palette; rule.color="blue";',
      "rule",
      "rule.color",
      "blue"
    ],
    [
      "selected branch",
      'const palette=[{color:"red"}]; const [rule]=true ? palette : mark(); if(false) mark(rule); rule.color="blue";',
      "rule",
      "rule.color",
      "blue"
    ],
    [
      "skipped default",
      'const palette={tone:"red"}; const {tone=mark()}=palette;',
      "{color:tone}",
      "tone",
      "red"
    ],
    [
      "absent slot",
      'const palette=[]; const [rule={color:"red"}]=palette; rule.color="blue";',
      "rule",
      "rule.color",
      "blue"
    ]
  ])(
    "publishes the exact exported color for a %s",
    (_, setup, input, marker, color) => {
      const source = `import {css} from "@mincho-js/css"; ${setup}
      export const cls=css(${input}); export const host=${marker};`;
      const native = run(source, false);
      expect(native.host).toBe(color);
      expect(native.sheet).toBe(`.${native.className} { color: ${color}; }`);
      expect(native.marks).toBe(0);
      expect(run(source, true)).toEqual(native);
    }
  );

  it.each([
    [
      "CommonJS pattern",
      'const {css}=require("@mincho-js/css");const {style:rule}={style:{color:"red"}};rule.color="green";exports.host=rule.color;exports.cls=css(rule);'
    ],
    [
      "CommonJS raw",
      'const {css}=require("@mincho-js/css");const palette={tone:"red"};palette.tone="green";const rule=css.raw({color:palette.tone});palette.tone="blue";exports.host=rule.color;exports.cls=css(rule);'
    ],
    [
      "rules.with snapshot",
      'import {rules} from "@mincho-js/css";const palette={tone:"red"};palette.tone="green";const {tone}=palette;palette.tone="blue";const make=rules.with(s=>({base:s}));export const cls=make({color:tone})();export const host=tone;'
    ],
    [
      "shadowed local",
      'import {css} from "@mincho-js/css";const palette=[{color:"blue"}];function view(){const palette=[{color:"red"}];const [rule]=palette;rule.color="green";return [rule.color,css(rule)]} export const [host,cls]=view();'
    ]
  ])("orders the projected value for %s", (_, source) => {
    const native = run(source, false);
    expect(native.host).toBe("green");
    expect(native.sheet).toBe(`.${native.className} { color: green; }`);
    expect(run(source, true)).toEqual(native);
  });

  it("leaves a later observable write in the application", () => {
    const source = `import {css} from "@mincho-js/css";
      const palette={tone:"green"};const {tone}=palette;palette.tone=mark();
      export const cls=css({color:tone});export const host=palette.tone;`;
    const native = run(source, false);
    expect(native.host).toBe("red");
    expect(native.marks).toBe(1);
    expect(native.sheet).toBe(`.${native.className} { color: green; }`);
    expect(run(source, true)).toEqual(native);
  });

  it.each([
    'import {style} from "./palette.js";const palette=[style];const [rule]=palette;',
    "const rule=absent;",
    "let holder;const rule=holder;"
  ])("does not infer an empty write history for %s", (setup) => {
    expect(() =>
      babelTransform(`import {css} from "@mincho-js/css";
      ${setup} rule.color="blue";export const cls=css(rule);`)
    ).toThrow(/captures runtime binding/);
  });

  it("checks a projected callable before moving its invocation", () => {
    const source = `import {css} from "@mincho-js/css";
      const palette=[()=>mark()];const [get]=palette;
      export const cls=css({color:get()});`;
    expect(run(source, false).marks).toBe(1);
    const mark = vi.fn(() => "red");
    expect(() => run(source, true, "short", mark)).toThrow(
      /captures runtime binding/
    );
    expect(mark).not.toHaveBeenCalled();
  });

  it("keeps each publication on its side of a replacement and an aliased write", () => {
    const source = `import {css} from "@mincho-js/css";
      const palette=[{color:"red"}]; const [rule]=palette;
      export const first=css(rule);
      palette[0]={color:"green"}; rule.color="blue";
      export const host=rule.color;
      export const cls=css({color:rule.color,backgroundColor:palette[0].color});`;
    const native = run(source, false);
    expect(native.host).toBe("blue");
    expect(native.sheet).toBe(
      `.${native.firstClass} { color: red; } .${native.className} { color: blue; background-color: green; }`
    );
    expect(run(source, true)).toEqual(native);
  });

  it.each([
    "function paint(x){x.color='blue'} paint(rule);",
    "function paint(){rule.color='blue'} paint();",
    "if (mark()) rule.color='blue';",
    "Object.assign(rule,{color:'blue'});",
    "const alias=rule; Object.defineProperty(alias,'color',{value:'blue'});"
  ])("declines an unproved write to a projected rule through %s", (step) => {
    const source = `import {css} from "@mincho-js/css";
      const palette=[{color:"red"}]; const [rule]=palette; ${step}
      export const cls=css(rule); export const host=rule.color;`;
    const native = run(source, false);
    expect(native.host).toBe("blue");
    expect(native.sheet).toBe(`.${native.className} { color: blue; }`);
    expect(() => babelTransform(source)).toThrow(/captures runtime binding/);
  });

  it.each([
    "const palette={get tone(){return mark()}}; const {tone}=palette;",
    'const palette={tone:"red"}; const {tone,missing=mark()}=palette;',
    'const palette={tone:"red"}; const {[mark()]:tone}=palette;',
    'const palette=["red"]; palette[Symbol.iterator]=custom; const [tone]=palette;',
    'const palette=["red"]; const alias=palette; alias.reverse(); const [tone]=palette;',
    "const alias=unknownPalette; const {tone}=alias;",
    'const palette=[["red"]]; const [colors]=palette; colors.fill("blue"); const [tone]=colors;',
    'const palette={tone:"red"}; const {[unknownKey]:tone}=palette;'
  ])("requires a closed pattern and receiver for %s", (setup) => {
    const source = `import {css} from "@mincho-js/css";
      ${setup} export const cls=css({color:tone});`;
    const mark = vi.fn(() => "tone");
    expect(() => run(source, true, "short", mark)).toThrow(
      /captures runtime binding/
    );
    expect(mark).not.toHaveBeenCalled();
  });

  const projections = fc.record({
    array: fc.boolean(),
    writeThroughPattern: fc.boolean(),
    snapshot: fc.boolean(),
    color: fc.constantFrom("blue", "teal", "olive")
  });
  function projectedSource({
    array,
    writeThroughPattern,
    snapshot,
    color
  }: {
    array: boolean;
    writeThroughPattern: boolean;
    snapshot: boolean;
    color: string;
  }) {
    const slot = array ? "palette[0]" : "palette.style";
    const target = writeThroughPattern ? "rule" : slot;
    const live = writeThroughPattern ? slot : "rule";
    return `import {css} from "@mincho-js/css";
      const palette=${array ? '[{color:"red"}]' : '{style:{color:"red"}}'};
      const alias=palette; const ${array ? "[rule]" : "{style:rule}"}=alias;
      ${target}.color="green";
      const {color:saved}=rule;
      ${target}.color="${color}";
      export const host=${snapshot ? "saved" : live + ".color"};
      export const cls=css(${snapshot ? "{color:saved}" : live});`;
  }
  oracleProperty({
    id: "closed-rule-projection",
    owns: ["src/transforms/extractionBindings.ts"],
    histories: {
      arbitrary: projections,
      fixedSeeds: [496],
      runs: 12,
      fixed: [
        {
          name: "array write",
          history: {
            array: true,
            writeThroughPattern: true,
            snapshot: false,
            color: "blue"
          }
        },
        {
          name: "saved field",
          history: {
            array: false,
            writeThroughPattern: false,
            snapshot: true,
            color: "teal"
          }
        }
      ]
    },
    law: {
      statement:
        "The exported class observes shared stores and preserves earlier scalar reads.",
      authority:
        "Native JavaScript execution with Mincho CSS and vanilla-extract serialization.",
      limits: "Closed local data with ordered own-field assignments."
    },
    model(history) {
      const native = run(projectedSource(history), false);
      const color = history.snapshot ? "green" : history.color;
      expect(native.host).toBe(color);
      expect(native.sheet).toBe(`.${native.className} { color: ${color}; }`);
      return native;
    },
    driver: (history, observe) =>
      observe("projection", run(projectedSource(history), true)),
    check: (_, trace, native) =>
      differs("projection", "published color", trace[0]?.value, native) ?? pass,
    calibrations: [
      {
        name: "stale store",
        history: { fixed: "array write" },
        law: "published color",
        corrupt: (trace) =>
          trace.map((event) => ({
            ...event,
            value: {
              ...(event.value as object),
              sheet: (event.value as ReturnType<typeof run>).sheet.replace(
                "blue",
                "red"
              )
            }
          }))
      },
      {
        name: "wrong selector",
        history: { fixed: "saved field" },
        law: "published color",
        corrupt: (trace) =>
          trace.map((event) => ({
            ...event,
            value: { ...(event.value as object), className: "unlinked" }
          }))
      }
    ]
  });

  it.each([
    [
      "css.raw",
      `import {css} from "@mincho-js/css";
      const baseStyles=css.raw({color:"blue",backgroundColor:"#EEEEEE"});
      const button=css([baseStyles,{padding:16}]);
      export const host=baseStyles.color,cls=button;`
    ],
    [
      "renamed raw import",
      `import {css as style} from "@mincho-js/css";
      const base=style.raw({color:"blue"});
      export const host=base.color,cls=style([base,{padding:16}]);`
    ],
    [
      "local raw",
      `import {css} from "@mincho-js/css";
      function view(){const base=css.raw({color:"blue"});
      return [base.color,css([base,{padding:16}])]}
      export const [host,cls]=view();`
    ],
    [
      "raw alias",
      `import {css} from "@mincho-js/css";
      const raw=css.raw; const base=raw({color:"blue"});
      export const host=base.color,cls=css([base,{padding:16}]);`
    ],
    [
      "named raw operand",
      `import {css} from "@mincho-js/css";
      const rule={color:"blue"}; const base=css.raw(rule);
      export const host=base.color,cls=css([base,{padding:16}]);`
    ],
    [
      "CommonJS array alias",
      `const {css}=require("@mincho-js/css");
      const styles=[{color:"red"}];const alias=styles;
      alias[0]={color:"blue"}; exports.host=alias[0].color;exports.cls=css(alias[0]);`
    ],
    [
      "function object alias",
      `import {css} from "@mincho-js/css";
      function view(){const rule={color:"red"};const alias=rule;
      alias.color="blue"; return [alias.color,css(alias)]}
      export const [host,cls]=view();`
    ],
    [
      "write before assembly",
      `import {css} from "@mincho-js/css";
      const rule={color:"red"};rule.color="blue";const list=[rule];
      export const host=rule.color,cls=css(list);`
    ]
  ])("links public capture %s", (mode, source) => {
    const native = run(source, false);
    expect(native.host).toBe("blue");
    expect(native.sheet).toContain(`.${native.className} { color: blue;`);
    if (mode.includes("raw")) expect(native.sheet).toContain("padding: 16px;");
    expect(run(source, true)).toEqual(native);
  });

  it("declines public capture through a replaced raw method", () => {
    const source = `import {css} from "@mincho-js/css";
      css.raw = () => ({color: mark()});
      const rule=css.raw({color:"blue"}); export const cls=css(rule);`;
    expect(() => babelTransform(source, {})).toThrow(
      /captures runtime binding|Cannot safely extract/
    );
  });

  it("checks live recipe imports for writes even when Traverse marks them nonconstant", () => {
    function compile(padding: string, before = "") {
      const options: PluginOptions = { result: ["", ""] };
      transformSync(
        `import { rules as recipe } from "@mincho-js/css";
        ${before}
        const options = recipe.raw({base: {padding: ${padding}}});
        const button = recipe(options);
        export const cls = button();`,
        {
          filename: "button.tsx",
          configFile: false,
          babelrc: false,
          plugins: [
            (): PluginObj => ({
              visitor: {
                Program(path) {
                  const binding = path.scope.getBinding("recipe")!;
                  expect(binding.constantViolations).toHaveLength(0);
                  binding.constant = false;
                }
              }
            }),
            [minchoBabelPlugin(), options]
          ]
        }
      );
      return options.result[1];
    }
    expect(compile("12")).toContain("padding: 12");
    expect(() => compile("effect()")).toThrow(/captures runtime binding/);
    expect(() => compile("12", "recipe.raw = effect;")).toThrow(
      /captures runtime binding|Cannot safely extract/
    );
  });

  it("links public capture rules.raw", () => {
    const source = `import {rules} from "@mincho-js/css";
      const buttonOptions=rules.raw({base:{padding:12},variants:{size:{small:{padding:8},large:{padding:16}}}});
      const button=rules(buttonOptions);
      export const host=buttonOptions.base.padding,cls=button({size:"large"});`;
    const native = run(source, false);
    expect(native.host).toBe(12);
    const [base, large] = native.className.split(" ");
    expect(native.sheet).toContain(`.${base} { padding: 12px; }`);
    expect(native.sheet).toContain(`.${large} { padding: 16px; }`);
    expect(run(source, true)).toEqual(native);
  });

  it.each([
    'export const {css: presetCss, preset}=defineRules({debugId:"vite-build-smoke",properties:{color:true}}); export const cls=css([presetCss({color:"red"})]);',
    'const owner=defineRules({properties:{color:true}}); export const cls=css([owner.css({color:"red"})]);',
    'const owner={card(tone){return {color:tone}}}; export const cls=css(owner.card("red"));'
  ])("links the exact class of a scoped rule factory %s", (body) => {
    const source = 'import {css, defineRules} from "@mincho-js/css";' + body;
    const native = run(source, false);
    expect(
      native.className
        .split(" ")
        .some((name) => native.sheet.includes(`.${name} { color: red; }`))
    ).toBe(true);
    expect(run(source, true)).toEqual(native);
  });

  it("links the exact class of a rule factory with an imported preset", () => {
    const root = mkdtempSync(join(tmpdir(), "babel-preset-"));
    try {
      setAdapter(mockAdapter);
      setFileScope("preset.css.ts", "producer");
      try {
        const { preset } = defineRules({ properties: { padding: true } });
        writeFileSync(
          join(root, "palette.mjs"),
          `export const base = ${JSON.stringify(preset)};`
        );
      } finally {
        endFileScope();
        removeAdapter();
      }
      const source = `import {css,defineRules} from "@mincho-js/css";
        import {base as preset} from "./palette.mjs";
        const owner=defineRules({presets:preset,properties:{margin:true}});
        export const cls=css([owner.css({margin:2})]);`;
      const native = run(source, false, "short", undefined, root);
      expect(
        native.className
          .split(" ")
          .some((name) => native.sheet.includes(`.${name} { margin: 2px; }`))
      ).toBe(true);
      expect(run(source, true, "short", undefined, root)).toEqual(native);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    "mutate(base);",
    "base.nodes.length=0;",
    'import { base as other } from "styles/preset"; mutate(other);',
    'import * as styles from "styles/preset"; mutate(styles.base);'
  ])("does not defer a preset with another runtime use (%s)", (use) => {
    const options: PluginOptions = { result: ["", ""], ruleInputs: [] };
    expect(() =>
      transformSync(
        `import {css,defineRules} from "@mincho-js/css";
        import {base} from "styles/preset"; ${use}
        const owner=defineRules({presets:base,properties:{margin:true}});
        export const cls=css([owner.css({margin:2})]);`,
        {
          filename: "owner.js",
          configFile: false,
          babelrc: false,
          plugins: [[minchoBabelPlugin(), options]]
        }
      )
    ).toThrow(/captures runtime binding owner/);
  });

  it.each([
    'export const base = {"schema":"mincho.defineRulesPreset","version":5};',
    "export const other = {};",
    "export const base = {get nodes(){return []}};",
    "export const base = read();"
  ])("declines an unverified imported preset from %s", (producer) => {
    const root = mkdtempSync(join(tmpdir(), "babel-preset-"));
    try {
      writeFileSync(join(root, "palette.mjs"), producer);
      expect(() =>
        babelTransform(
          `import {css,defineRules} from "@mincho-js/css";
          import {base} from "./palette.mjs";
          const owner=defineRules({presets:base,properties:{margin:true}});
          export const cls=css([owner.css({margin:2})]);`,
          {},
          { root, filename: join(root, "owner.js") }
        )
      ).toThrow(/captures runtime binding owner/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    "const {css: paint}=defineRules({properties:{color:(mark(),true)}});",
    "const {css: paint,[mark()]: other}=defineRules({properties:{color:true}});"
  ])("declines observable destructured rule factory %s", (setup) => {
    const source = `import {css,defineRules} from "@mincho-js/css";${setup}
      export const cls=css([paint({color:"red"})]);`;
    const native = run(source, false);
    expect(native.marks).toBe(1);
    const mark = vi.fn(() => "red");
    expect(() => run(source, true, "short", mark)).toThrow(
      /captures runtime binding|cannot be safely repeated|Cannot extract/
    );
    expect(mark).not.toHaveBeenCalled();
  });

  it.each([
    "const owner={card(){return {color:mark()}}};",
    "const owner={get card(){mark();return s=>({color:s})}};",
    "const owner={card(color){return {color}}};owner.card=()=>({color:mark()});"
  ])("declines observable rule method capture %s", (setup) => {
    const source = `import {css} from "@mincho-js/css";${setup}
      export const cls=css(owner.card("red"));`;
    const native = run(source, false);
    expect(native.marks).toBe(1);
    expect(native.sheet).toContain(`.${native.className} { color: red; }`);
    const mark = vi.fn(() => "red");
    expect(() => run(source, true, "short", mark)).toThrow(
      /captures runtime binding/
    );
    expect(mark).not.toHaveBeenCalled();
  });

  it.each([
    "const owner=defineRules({properties:{color:(mark(),true)}});",
    "const owner=defineRules({properties:{color:true}}); mark(owner);"
  ])(
    "does not authorize an effectful or previously escaped owner %s",
    (setup) => {
      const source = `import {css,defineRules} from "@mincho-js/css";${setup}
      export const cls=css([owner.css({color:"red"})]);`;
      const native = run(source, false);
      expect(native.marks).toBe(1);
      const mark = vi.fn(() => "red");
      expect(() => run(source, true, "short", mark)).toThrow(
        /captures runtime binding/
      );
      expect(mark).not.toHaveBeenCalled();
    }
  );

  it("links public capture array length", () => {
    const source = `import {css} from "@mincho-js/css";const levels=[1,2,3];
      export const host=levels.length,cls=css({zIndex:levels.length});`;
    const native = run(source, false);
    expect(native.host).toBe(3);
    expect(native.sheet).toContain(`.${native.className} { z-index: 3; }`);
    expect(run(source, true)).toEqual(native);
  });

  it.each([
    [
      "CommonJS scalar",
      `const {css}=require("@mincho-js/css");const tone=mark();
      exports.host=tone;exports.cls=css({color:tone});`
    ],
    [
      "local scalar",
      `import {css} from "@mincho-js/css";
      function view(){const tone=mark();return [tone,css({color:tone})]}
      export const [host,cls]=view();`
    ],
    [
      "shadowed raw",
      `import {css as style, css} from "@mincho-js/css";
      function view(){const css={raw(){return {color:mark()}}};
      const rule=css.raw({color:"blue"});return [rule.color,style(rule)]}
      export const [host,cls]=view();`
    ],
    [
      "arbitrary raw",
      `import {css} from "@mincho-js/css";
      const other={raw(){return {color:mark()}}};
      const rule=other.raw({color:"blue"});export const host=rule.color,cls=css(rule);`
    ],
    [
      "raw getter",
      `import {css} from "@mincho-js/css";
      const rule=css.raw({get color(){return mark()}});export const host="red",cls=css(rule);`
    ],
    [
      "raw effect",
      `import {css} from "@mincho-js/css";
      const rule=css.raw({color:mark()});export const host=rule.color,cls=css(rule);`
    ]
  ])("rejects unsafe public capture %s", (_mode, source) => {
    const native = run(source, false);
    expect(native).toMatchObject({
      host: "red",
      marks: 1
    });
    expect(native.sheet).toContain(`.${native.className} { color: red; }`);
    const mark = vi.fn(() => "blue").mockReturnValueOnce("red");
    expect(() => run(source, true, "short", mark)).toThrow(
      /initializer cannot be safely repeated|captures runtime binding/
    );
    expect(mark).not.toHaveBeenCalled();
  });

  function expectLinkedRed(source: string, name: string, root?: string) {
    for (const ident of ["debug", "short"] as const) {
      const native = run(source, false, ident, undefined, root);
      expect(native).toMatchObject({
        host: "red",
        cls: { color: "red" },
        ruleCount: 1,
        registrations: [native.className],
        marks: 0
      });
      if (ident === "debug") expect(native.className).toContain(name);
      expect(native.sheet).toBe(`.${native.className} { color: red; }`);
      for (const mode of [true, "default"] as const)
        expect(run(source, mode, ident, undefined, root)).toEqual(native);
    }
  }

  it.each([
    "palette.pick()",
    "(palette.pick as () => string)()",
    "(palette.pick satisfies () => string)()",
    "palette.pick!()",
    "(palette as typeof palette).pick()",
    "(palette.pick as () => string)?.()",
    "palette.ink as typeof palette.ink"
  ])("links a closed palette expression %s", (expression) => {
    for (const capture of [false, true]) {
      expectLinkedRed(
        `import {css} from "@mincho-js/css";
        const palette = { ink: "red", pick: () => "red" };
        ${capture ? `const tone = ${expression};` : ""}
        export const cls = css({ color: ${capture ? "tone" : expression} }, "chip");
        export const host = palette.ink;`,
        "chip"
      );
    }
  });

  it("links a plain palette read without executing a dormant method", () => {
    expectLinkedRed(
      `import {css} from "@mincho-js/css";
      const palette = { ink: "red", pick() { return mark(); } };
      export const cls = css({color: palette.ink}, "chip");
      export const host = palette.ink;`,
      "chip"
    );
  });

  it.each([
    [
      'pick() { this.ink = "blue"; return this.ink }',
      "(palette.pick as () => string)()",
      "blue"
    ],
    [
      'pick: () => "red"',
      "(palette.pick as (s: string) => string)(mark())",
      "red"
    ]
  ])(
    "declines an effectful closed palette call %s",
    (method, expression, color) => {
      const source = `import {css} from "@mincho-js/css";
      const palette = { ink: "red", ${method} };
      export const cls = css({color: ${expression}}, "chip");
      export const host = palette.ink;`;
      const native = run(source, false);
      expect(native.host).toBe(color);
      expect(native.sheet).toBe(`.${native.className} { color: ${color}; }`);
      expect(native.marks).toBe(color === "red" ? 1 : 0);
      for (const pureFunctions of [false, true])
        expect(() =>
          babelTransform(source, { optimize: { pureFunctions } })
        ).toThrow(/captures runtime binding/);
    }
  );

  describe.each(["named", "inline"])("%s rule", (kind) => {
    it.each([
      "palette.valueOf()",
      "(palette.valueOf as () => { tone: string })()",
      "(palette.valueOf satisfies () => object)()",
      "palette.valueOf!()",
      "(palette.valueOf as () => { tone: string })?.()"
    ])("declines an imported receiver call through %s", (call) => {
      const root = mkdtempSync(join(tmpdir(), "mincho-receiver-"));
      try {
        writeFileSync(
          join(root, "palette.mjs"),
          'export const palette={tone:"red"};'
        );
        const named = kind === "named";
        // Babel reaches css before erasing the later function's annotations.
        const source = `import {css} from "@mincho-js/css";
          import {palette} from "./palette.mjs";
          change();
          ${named ? "const rule = {color: palette.tone};" : ""}
          export const cls = css(${named ? "rule" : "{color:palette.tone}"}, "ink");
          export const host = palette.tone;
          function change() {
            const receiver = ${call};
            if (receiver) Object.assign(receiver, {tone:"blue"});
          }`;
        const native = run(source, false, "debug", undefined, root);
        expect(native.host).toBe("blue");
        expect(native.sheet).toBe(`.${native.className} { color: blue; }`);
        for (const pureFunctions of [false, true])
          expect(() =>
            babelTransform(
              source,
              { optimize: { pureFunctions } },
              { root, filename: join(root, "owner.ts") }
            )
          ).toThrow(/captures runtime binding/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it("links a plain imported read through a type assertion", () => {
    const root = mkdtempSync(join(tmpdir(), "mincho-receiver-"));
    try {
      writeFileSync(
        join(root, "palette.mjs"),
        'export const palette={tone:"red"};'
      );
      const source = `import {css} from "@mincho-js/css";
        import {palette} from "./palette.mjs";
        const rule = {color:palette.tone};
        export const cls = css(rule,"ink");
        export const host = read();
        function read() {return (palette.tone as string)}`;
      expectLinkedRed(source, "ink", root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    "named",
    "inline",
    "scalar",
    "late import",
    "nested",
    "nested inline"
  ])("links a plain imported token (%s)", (mode) => {
    const read =
      mode === "scalar"
        ? "tone"
        : mode.startsWith("nested")
          ? "palette.colors.ink"
          : "palette.tone";
    const request = 'import {palette,tone} from "./palette.mjs";';
    const source = `import {css} from "@mincho-js/css";
      ${mode === "late import" ? "" : request}
      ${mode.endsWith("inline") ? "" : "const rule={color:" + read + "};"}
      export const host=${read};
      export const cls=css(${mode.endsWith("inline") ? "{color:" + read + "}" : "rule"});
      ${mode === "late import" ? request : ""}`;
    const attempt = (extract: boolean) => {
      const root = mkdtempSync(join(tmpdir(), "babel-palette-"));
      try {
        writeFileSync(
          join(root, "palette.mjs"),
          'export const tone="teal"; export const palette={tone:"teal",colors:{ink:"teal"}};'
        );
        return run(source, extract, "short", undefined, root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const native = attempt(false);
    expect(native.host).toBe("teal");
    expect(native.sheet).toContain(`.${native.className} { color: teal; }`);
    expect(attempt(true)).toEqual(native);
  });

  it.each([
    ["reassignment", "-4"],
    ["reassignment", "+4"],
    ["reassignment", "4"],
    ["imported field", "-4"],
    ["imported field", "+4"],
    ["imported field", "4"]
  ])("links a numeric %s to the native margin (%s)", (kind, literal) => {
    const root =
      kind === "imported field"
        ? mkdtempSync(join(tmpdir(), "babel-spacing-"))
        : undefined;
    try {
      if (root)
        writeFileSync(
          join(root, "palette.mjs"),
          `export const spacing = { shift: ${literal} };`
        );
      const setup = root
        ? 'import { spacing } from "./palette.mjs"; const shift = spacing.shift;'
        : `let shift = 0; shift = ${literal};`;
      const source = `import { css } from "@mincho-js/css";
        ${setup}
        export const host = shift;
        export const cls = css({ marginLeft: shift }, "card");`;
      const native = run(source, false, "short", undefined, root);
      expect(native.host).toBe(Number(literal));
      expect(native.sheet).toBe(
        `.${native.className} { margin-left: ${native.host}px; }`
      );
      expect(run(source, true, "short", undefined, root)).toEqual(native);
    } finally {
      if (root) rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["named rule", "named scalar"])(
    "does not repeat an imported accessor through a %s",
    (kind) => {
      const root = mkdtempSync(join(tmpdir(), "babel-getter-"));
      try {
        const path = join(root, "palette.mjs");
        writeFileSync(
          path,
          'export let reads=0; export const palette={get tone(){reads++;return "teal"}};'
        );
        const source =
          'import {css} from "@mincho-js/css";import {palette} from "./palette.mjs";' +
          (kind === "named rule"
            ? "const rule={color:palette.tone};export const cls=css(rule);"
            : "const tone=palette.tone;export const host=tone;export const cls=css({color:tone});");
        const load = createRequire(join(root, "owner.js"));
        expect(() => run(source, true, "short", undefined, root)).toThrow(
          /initializer cannot be safely repeated/
        );
        expect(load(path).reads).toBe(0);
        expect(run(source, false, "short", undefined, root).cls).toEqual({
          color: "teal"
        });
        expect(load(path).reads).toBe(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it.each([
    [
      "copied scalar",
      'let tone="red"; tone="blue"; const saved=tone; const indirect=saved; tone="green";',
      "indirect",
      "{color:indirect}"
    ],
    ["late scalar", 'let tone; tone="blue";', "tone", "{color:tone}"],
    [
      "named scalar snapshot",
      'let tone="red"; tone="blue"; const rule={color:tone}; tone="green";',
      "rule.color",
      "rule"
    ],
    ["selected default", 'const {tone="blue"}={};', "tone", "{color:tone}"],
    [
      "skipped default",
      'const {tone=mark()}={tone:"blue"};',
      "tone",
      "{color:tone}"
    ],
    [
      "object destructuring",
      'const {style:rule}={style:{color:"red"}}; rule.color="blue";',
      "rule.color",
      "rule"
    ],
    ["CommonJS scalar", 'let tone="red"; tone="blue";', "tone", "{color:tone}"],
    [
      "array destructuring",
      'const [rule]=[{color:"red"}]; rule.color="blue";',
      "rule.color",
      "rule"
    ],
    [
      "scalar reassignment",
      'let tone="red"; tone="blue";',
      "tone",
      "{color:tone}"
    ],
    [
      "function body",
      'const rule={color:"red"}; rule.color="blue";',
      "rule.color",
      "rule"
    ],
    [
      "CommonJS array",
      'const rules=[{color:"red"}]; rules[0]={color:"blue"};',
      "rules[0].color",
      "rules[0]"
    ]
  ])("links runtime-visible writes in %s", (kind, setup, read, input) => {
    const source = kind.startsWith("CommonJS")
      ? `const {css}=require("@mincho-js/css");${setup} exports.host=${read};exports.cls=css(${input});`
      : 'import {css} from "@mincho-js/css";' +
        (kind === "function body"
          ? `function view(){${setup} return [${read},css(${input})]} export const [host,cls]=view();`
          : `${setup} export const host=${read};export const cls=css(${input});`);
    const native = run(source, false);
    expect(native.host).toBe("blue");
    expect(native.sheet).toContain(`.${native.className} { color: blue; }`);
    expect(run(source, true)).toEqual(native);
  });

  it.each([
    [
      "deep own data",
      'const theme = { colors: { brand: "red" } };',
      "theme.colors.brand",
      "css({ color: theme.colors.brand })",
      "red"
    ],
    [
      "computed nested data",
      'const theme = { colors: { brand: "red" } }; const key = "brand";',
      "theme.colors[key]",
      'css({ color: theme?.["colors"][key] ?? "gray" })',
      "red"
    ],
    [
      "local spread with an imported value",
      'import { tone } from "./palette.js"; const base = { padding: 4 };',
      "tone",
      'css({ ...base, color: tone }, "card")',
      "teal"
    ],
    [
      "skipped initializer effect",
      'const rule = { color: true ? "blue" : mark() };',
      "rule.color",
      "css(rule)",
      "blue"
    ]
  ])("publishes known data for %s", (_, setup, read, call, color) => {
    const source = `import { css } from "@mincho-js/css";
      ${setup} export const host = ${read}; export const cls = ${call};`;
    const native = run(source, false);
    expect(native).toMatchObject({ host: color, cls: { color }, marks: 0 });
    expect(native.sheet).toContain(`.${native.className} {`);
    expect(native.sheet).toContain(`color: ${color};`);
    if (read === "tone") expect(native.sheet).toContain("padding: 4px;");
    expect(run(source, true)).toEqual(native);
  });

  it.each([
    [
      "named array slot",
      'const rules = [{ color: "red" }];',
      'rules[0] = { color: "blue" };',
      "rules[0].color",
      "rules",
      "",
      "blue"
    ],
    [
      "destructured object retained by another rule",
      'const { nested: rule } = { nested: { color: "red" } }; const copy = { style: rule };',
      'rule.color = "blue";',
      "copy.style.color",
      "copy.style",
      "",
      "blue"
    ],
    [
      "destructured array entry retained by another rule",
      'const [rule] = [{ color: "red" }]; const copy = { style: rule };',
      'rule.color = "blue";',
      "copy.style.color",
      "copy.style",
      "",
      "blue"
    ],
    [
      "shared nested allocation",
      'const rule = { _hover: { color: "red" } }; const copy = { ...rule };',
      'copy._hover.color = "blue";',
      "copy._hover.color",
      "rule",
      ":hover",
      "blue"
    ],
    [
      "write through the original after a shallow copy",
      'const rule = { _hover: { color: "red" } }; const copy = { ...rule };',
      'rule._hover.color = "blue";',
      "copy._hover.color",
      "copy",
      ":hover",
      "blue"
    ],
    [
      "detached nested allocation",
      'const rule = { _hover: { color: "red" } }; const copy = { ...rule };',
      'copy._hover = { color: "green" }; copy._hover.color = "blue";',
      "copy._hover.color",
      "rule",
      ":hover",
      "red"
    ]
  ])(
    "orders publications across a %s",
    (_, setup, write, read, input, pseudo, color) => {
      const source = `import { css } from "@mincho-js/css";
      ${setup} export const first = css(${input});
      ${write} export const host = ${read};
      export const cls = css(${input}, "card");`;
      const native = run(source, false);
      expect(native.host).toBe("blue");
      expect(native.registrations).toEqual([
        native.firstClass,
        native.className
      ]);
      expect(native.sheet).toContain(
        `.${native.firstClass}${pseudo} { color: red; }`
      );
      expect(native.sheet).toContain(
        `.${native.className}${pseudo} { color: ${color}; }`
      );
      expect(run(source, true)).toEqual(native);
    }
  );

  it("follows the returned allocation after replacing a rule", () => {
    const source = `import {css} from "@mincho-js/css";
      const rules=[{color:"red"}];
      const live=(rules[0]={color:"green"});
      live.color="blue";
      export const host=rules[0].color;
      export const cls=css(rules,"card");`;
    const native = run(source, false);
    expect(native.host).toBe("blue");
    expect(native.sheet).toContain(`.${native.className} { color: blue; }`);
    expect(run(source, true)).toEqual(native);
  });

  it.each([true, false])(
    "checks active CommonJS initializers before replay (%s)",
    (active) => {
      const source = `const {css}=require("@mincho-js/css");
      const rule={color:${active ? "mark()" : 'false ? mark() : "red"'}};
      exports.cls=css(rule);exports.host=rule.color;`;
      const native = run(source, false);
      expect(native).toMatchObject({ host: "red", marks: active ? 1 : 0 });
      expect(native.sheet).toContain(`.${native.className} { color: red; }`);
      const mark = vi.fn(() => "red");
      if (active)
        expect(() => run(source, true, "short", mark)).toThrow(
          /initializer cannot be safely repeated/
        );
      else expect(run(source, true, "short", mark)).toEqual(native);
      expect(mark).not.toHaveBeenCalled();
    }
  );

  it.each([
    "const {rule={color:mark()}}={};",
    "const [rule={color:mark()}]=[];",
    "const rule = { color: readTone() };",
    "const rule = { color: mark() };",
    'const rule = true ? { color: mark() } : { color: "blue" };',
    'const rule = { color: (mark(), "red") };',
    "const tone = mark(); const rule = { color: tone };",
    "const [rule] = [{ color: mark() }];",
    "const rule = [{ color: mark() }];"
  ])(
    "diagnoses a repeated eager initializer before execution for %s",
    (setup) => {
      const source = `import { css } from "@mincho-js/css";
      function readTone() { mark(); return "red"; }
      ${setup} export const cls = css(rule);`;
      expect(run(source, false)).toMatchObject({
        cls: { color: "red" },
        marks: 1
      });
      const mark = vi.fn(() => "red");
      expect(() => run(source, true, "short", mark)).toThrow(
        /captures runtime binding (rule|tone)\. Its initializer cannot be safely repeated/
      );
      expect(mark).not.toHaveBeenCalled();
    }
  );

  it.each(["with", "extends"])(
    "links a mutable style through rules.%s",
    (operation) => {
      const source = `import {rules} from "@mincho-js/css";
      ${operation === "with" ? "const make=rules.with(style=>({base:style}));" : "const parent=rules({padding:4});"}
      const style={color:"red"};
      style.color="blue";
      export const host=style.color;
      const button=${operation === "with" ? "make(style)" : "rules.extends(parent, style)"};
      export const cls=button();`;
      const native = run(source, false);
      expect(native.host).toBe("blue");
      expect(
        native.className
          .split(/\s+/)
          .some((token) =>
            new RegExp("\\." + token + "\\s*\\{[^}]*color: blue;").test(
              native.sheet
            )
          )
      ).toBe(true);
      expect(run(source, true)).toEqual(native);
    }
  );

  it.each(["rules", "globalCss"])(
    "links a private write through %s",
    (owner) => {
      const source = `import {${owner}} from "@mincho-js/css";
      const base={color:"red"}; base.color="blue"; export const host=base.color;
      ${owner === "rules" ? "const button=rules({base}); export const cls=button();" : 'globalCss(".card",base); export const cls="card";'}`;
      const native = run(source, false);
      expect(native.host).toBe("blue");
      expect(native.sheet).toContain(`.${native.className} { color: blue; }`);
      expect(run(source, true)).toEqual(native);
    }
  );

  it("declines an unknown scalar assignment in a named rule", () => {
    const mark = vi.fn(() => "red");
    expect(() =>
      run(
        'import {css} from "@mincho-js/css"; let tone="blue"; tone=mark(); const rule={color:tone}; export const cls=css(rule);',
        true,
        "short",
        mark
      )
    ).toThrow(/captures runtime binding/);
    expect(mark).not.toHaveBeenCalled();
  });

  it("requires a known target to replay a write to a selected array", () => {
    const setup = `import { css } from "@mincho-js/css";
      import { tone } from "./palette.js";
      const rules = tone ? [{ color: "red" }] : [{ color: "green" }];`;
    const immutable = setup + "export const cls = css(rules);";
    expect(run(immutable, true)).toEqual(run(immutable, false));
    const mutated =
      setup +
      `rules[0] = { color: "blue" };
      export const host = rules[0].color;
      export const cls = css(rules);`;
    expect(run(mutated, false)).toMatchObject({
      host: "blue",
      cls: { color: "blue" }
    });
    expect(() => babelTransform(mutated)).toThrow(
      /captures runtime binding rules/
    );
  });

  it("withdraws a scalar proof when a store introduces a shared object", () => {
    const source = `import { css } from "@mincho-js/css";
      const rule = { _hover: null };
      rule._hover = { color: "red" };
      const copy = { ...rule };
      copy._hover.color = "blue";
      export const host = copy._hover.color;
      export const cls = css(rule);`;
    const native = run(source, false);
    expect(native.host).toBe("blue");
    expect(native.sheet).toContain(
      `.${native.className}:hover { color: blue; }`
    );
    expect(() => babelTransform(source)).toThrow(
      /captures runtime binding rule/
    );
  });

  it("keeps scalar snapshots distinct from live array entries", () => {
    const source = `import { css } from "@mincho-js/css";
      const rules = [{ color: "red" }], alias = rules;
      const saved = rules[0].color;
      alias[0] = { color: "blue" };
      export const host = rules[0].color;
      export const cls = css([...rules, { backgroundColor: saved }]);`;
    const native = run(source, false);
    expect(native).toMatchObject({
      host: "blue",
      cls: { color: "blue", backgroundColor: "red" }
    });
    expect(run(source, true)).toEqual(native);
  });

  it.each([
    'rules[index] = { color: "blue" };',
    "rules[0] = readRule();",
    "change(rules);",
    "const copy = [...rules]; change(copy[0]);"
  ])("declines an unproved array history: %s", (step) => {
    expect(() =>
      babelTransform(`import { css } from "@mincho-js/css";
      const rules = [{ color: "red" }]; ${step}
      export const cls = css(rules);`)
    ).toThrow(/captures runtime binding rules/);
  });

  it("evaluates a lazy array entry only at CSS consumption", () => {
    const source = `import { css } from "@mincho-js/css";
      const rules = [() => ({ color: mark() })];
      export const cls = css(rules);`;
    const native = run(source, false);
    expect(native).toMatchObject({ cls: { color: "red" }, marks: 1 });
    expect(run(source, true)).toEqual({ ...native, buildMarks: 1 });
  });

  it.each([
    ["direct", "css(rule)"],
    ["label", 'css(rule, "card")'],
    ["array", "css([rule])"],
    ["labeled spread", 'css({ ...rule }, "card")'],
    ["nested member", 'css({ color: rule.color ?? "gray" })'],
    ["conditional", 'css(rule.color === "blue" ? [rule] : { color: "gray" })'],
    ["computed member", 'css([{ color: rule["color"] || "gray" }], "card")'],
    ["unreachable effect", 'css([true ? rule : other()], "card")']
  ])("reads the current rule through %s", (_name, expression) => {
    const source = `import { css } from "@mincho-js/css";
      const rule = { color: "red" };
      rule.color = "blue";
      export const color = rule.color;
      export const cls = ${expression};`;
    const expected = run(source, false);
    expect(expected).toMatchObject({
      color: "blue",
      cls: { color: "blue" },
      ruleCount: 1
    });
    expect(expected.registrations).toEqual([expected.className]);
    expect(run(source, true)).toEqual(expected);
  });

  it.each([
    ["function label(s) {return s}", 'label("card")', "card"],
    ['const label = s => "chip-" + s;', 'label("link")', "chip-link"],
    ["const label = (s: string) => `chip-${s}`;", 'label("link")', "chip-link"],
    ['function label() {return "ca" + "rd"}', "label()", "card"],
    ["function label() {return rule.color}", "label()", "red"]
  ])("links a computed css label without folding %s", (setup, label, name) => {
    const source = `import { css } from "@mincho-js/css";
      const rule = {color:"red"};
      ${setup}
      export const cls = css(rule, ${label});
      export const host = rule.color;`;
    expectLinkedRed(source, name);
  });

  it.each([
    [
      'const alias=rule; function label(){alias.color="green";return "card"}',
      "label()"
    ],
    [
      'const labels={get name(){rule.color="green";return "card"}};',
      "labels.name"
    ],
    ['function label(f){f(rule);return "card"}', 'label(r=>r.color="green")'],
    [
      'function label(s){return "chip-"+s}',
      'label({toString(){rule.color="green";return "card"}})'
    ],
    [
      'function label(s){return "chip-"+s}',
      'label((rule.color="green","card"))'
    ]
  ])(
    "rejects a computed css label that mutates the rule through %s",
    (setup, label) => {
      for (const write of ["", 'rule.color="blue";']) {
        const source = `import { css } from "@mincho-js/css";
        const rule = {color:"red"};
        ${write}
        ${setup}
        export const cls = css(rule, ${label});
        export const host = rule.color;`;
        const native = run(source, false, "debug");
        expect(native.host).toBe("green");
        expect(native.sheet).toBe(`.${native.className} { color: green; }`);
        for (const pureFunctions of [false, true])
          expect(() =>
            babelTransform(source, { optimize: { pureFunctions } })
          ).toThrow(/captures runtime binding/);
      }
    }
  );

  it("rejects a computed css label that exposes the rule to the app", () => {
    const source = `import { css } from "@mincho-js/css";
      const rule = {color:"red"};
      let exposed;
      function label() { exposed = rule; return "card"; }
      export const cls = css(rule, label());
      export const host = exposed?.color;`;
    const native = run(source, false, "debug");
    expect(native.host).toBe("red");
    expect(native.sheet).toBe(`.${native.className} { color: red; }`);
    for (const pureFunctions of [false, true])
      expect(() =>
        babelTransform(source, { optimize: { pureFunctions } })
      ).toThrow(/captures runtime binding/);
  });

  it("keeps the ordered write proof for a computed css label", () => {
    expect(() =>
      babelTransform(`import { css } from "@mincho-js/css";
      const rule = {color:"red"};
      rule.color="blue";
      function label(s){return s}
      export const cls = css(rule,label("card"));`)
    ).toThrow(/captures runtime binding/);
  });

  it("reads a label from a separate unmodified binding", () => {
    const source = `import { css } from "@mincho-js/css";
      const label = { name: "card" };
      export const cls = css({ color: "red" }, label.name);`;
    const native = run(source, false, "debug");
    expect(native.className).toContain("card");
    expect(native.cls).toEqual({ color: "red" });
    expect(run(source, true, "debug")).toEqual(native);
  });

  it("shares the first argument's private rule with a debug label", () => {
    const source = `import { css } from "@mincho-js/css";
      const rule = { color: "red" }, alias = rule;
      rule.color = "blue";
      export const color = rule.color;
      export const cls = css([alias], rule.color);`;
    const expected = run(source, false, "debug");
    expect(expected).toMatchObject({
      color: "blue",
      className: expect.stringContaining("blue"),
      cls: { color: "blue" },
      ruleCount: 1
    });
    expect(run(source, true, "debug")).toEqual(expected);
  });

  it("leaves a css.with callback and its caller in their original scope", () => {
    const source = `import { css } from "@mincho-js/css";
      const rule = { color: "red" };
      const custom = css.with((style) => { mark(); return style; });
      rule.color = "blue";
      export const cls = custom(rule, "card");`;
    const transformed = babelTransform(source);
    expect(transformed.result[1]).not.toContain("mark()");
    expect(transformed.code).toContain("mark()");
    expect(transformed.code).toContain('custom(rule, "card")');
  });

  it("orders aliased writes, scalar snapshots and labeled array publications", () => {
    const source = `import { css as style } from "@mincho-js/css";
      const rule = { color: "red" }, alias = rule;
      alias.color = "green";
      const saved = rule.color ?? "gray";
      export const first = style([alias], "before");
      mark();
      rule.color = "blue";
      export const color = alias.color;
      export const cls = style([{ backgroundColor: saved, ...alias }], "after");`;
    const expected = run(source, false);
    expect(expected).toMatchObject({
      color: "blue",
      first: { color: "green" },
      cls: { backgroundColor: "green", color: "blue" },
      ruleCount: 2,
      marks: 1
    });
    expect(expected.registrations).toEqual([
      expected.firstClass,
      expected.className
    ]);
    expect(run(source, true)).toEqual(expected);
  });

  it("retains a scalar captured before the first published write", () => {
    const source = `import { css } from "@mincho-js/css";
      const rule = { color: "red" };
      const saved = rule.color;
      const changed = (rule.color = "green");
      const label = "before";
      export const first = css([rule], label);
      rule.color = "blue";
      export const color = rule.color;
      export const cls = css({ color: rule.color, backgroundColor: saved }, "after");`;
    const expected = run(source, false);
    expect(expected).toMatchObject({
      color: "blue",
      first: { color: "green" },
      cls: { color: "blue", backgroundColor: "red" },
      ruleCount: 2
    });
    expect(run(source, true)).toEqual(expected);
  });

  it("keeps a projected getter between different rule consumers", () => {
    const source = `import { css } from "@mincho-js/css";
      const rule = { color: "red" };
      const holder = { get change() { rule.color = "blue"; return 0; } };
      export const first = css({ ...rule }, "before");
      holder.change;
      export const color = rule.color;
      export const cls = css([{ color: rule?.color ?? "gray" }], "after");`;
    const expected = run(source, false);
    expect(expected).toMatchObject({
      color: "blue",
      first: { color: "red" },
      cls: { color: "blue" },
      ruleCount: 2
    });
    expect(babelTransform(source).result[1]).not.toContain("holder");
    expect(run(source, true)).toEqual(expected);
  });

  it.each([
    ["unknown store", "rule.color = readColor();", 'css([rule], "card")'],
    ["handoff", "change(rule);", 'css({ ...rule }, "card")'],
    ["conditional store", 'if (flag) rule.color = "blue";', "css([rule])"],
    ["indirect read", 'rule.color = "blue";', "css(wrap(rule))"],
    ["indirect initial read", "", "css(wrap(rule))"],
    ["initial label call", "", "css(rule, makeLabel())"],
    [
      "indirect scalar",
      'rule.color = "blue";',
      "css({ color: wrap(rule.color) })"
    ],
    ["label", 'rule.color = "blue";', 'css({ color: "red" }, rule.color)'],
    ["deferred read", 'rule.color = "blue";', "css(() => rule.color)"],
    ["unknown label", 'rule.color = "blue";', "css(rule, makeLabel())"],
    [
      "label snapshot",
      'rule.color = "blue"; const label = rule.color;',
      'css({color:"red"}, label)'
    ],
    ["sibling call", 'rule.color = "blue";', "css([rule, other()])"],
    [
      "sibling getter",
      'rule.color = "blue";',
      "css([rule, { get color(){ return mark(); } }])"
    ],
    [
      "prototype override",
      'rule.color = "blue";',
      "css({ ...rule, __proto__: proto })"
    ],
    [
      "inherited read",
      'rule.color = "blue";',
      'css({color: rule.other ?? "gray"})'
    ],
    [
      "prototype getter",
      'Object.defineProperty(Object.prototype, "other", {get: mark});',
      "css({ color: rule.other })"
    ]
  ])("declines an unproved %s", (_name, setup, expression) => {
    expect(() =>
      babelTransform(`import { css } from "@mincho-js/css";
        const rule = { color: "red" };
        ${setup} export const cls = ${expression};`)
    ).toThrow(/captures runtime binding rule/);
  });

  const getter = `const rule = {color:"red"}, alias = rule;
    let events = "";
    const holder = { get label(){events += "G"; alias.color = "blue"; return 0}, data:0 };
    const style = holder;
    function input(x){events += "D"; return x}
    function choose(){events += "K"; return "notThere"}`;
  it.each([
    ["direct read", "style.label;", "G"],
    ["optional read", "style?.label;", "G"],
    [
      "nested default",
      "function read([{label}=input(style)]){} read([]);",
      "DG"
    ],
    [
      "supplied slot",
      "function read([{label}=input(style)]){} read([{label:0}]);",
      ""
    ],
    [
      "known missing",
      "function read({['notThere']:{label}=input(style)}){} read({});",
      "DG"
    ],
    [
      "computed missing",
      "function read({[choose()]:{label}=input(style)}){} read({});",
      "KDG"
    ],
    [
      "computed supplied",
      "function read({[choose()]:{label}=input(style)}){} read({notThere:{label:0}});",
      "K"
    ],
    ["called", "function read(){style.label} read();", "G"],
    ["dormant", "function read(){style.label}", ""],
    ["skipped", "false && style.label;", ""],
    [
      "unrelated getter write",
      'const other={color:"red"}, observer={get label(){events+="U";other.color="blue";return 0}}; observer.label;',
      "U"
    ],
    ["data property", "style.data;", ""],
    ["nullish receiver", "null?.[style.label];", ""]
  ])(
    "preserves getter activation and linked CSS for %s",
    (_name, statement, trace) => {
      const source = `import {css} from "@mincho-js/css";
      ${getter} export const first = css(rule); ${statement}
      export const color = rule.color, trace = events;
      export const cls = css(alias);`;
      const expected = run(source, false);
      const color = trace.includes("G") ? "blue" : "red";
      expect(expected).toMatchObject({
        color,
        trace,
        first: { color: "red" },
        cls: { color },
        ruleCount: 2
      });
      expect(expected.registrations).toEqual([
        expected.firstClass,
        expected.className
      ]);
      const emitted = babelTransform(source).result[1];
      expect(emitted).not.toMatch(
        /get label|\bevents\b|function (?:input|choose)/
      );
      expect(run(source, true)).toEqual(expected);
    }
  );

  it.each(["let", "var"])(
    "projects a getter on a stable %s rule alias",
    (kind) => {
      const source = `import {css} from "@mincho-js/css";
      ${kind} rule={color:"red"}, alias=rule;
      const style={get label(){alias.color="blue";return 0}};
      export const first=css(rule); style.label;
      export const color=rule.color, cls=css(alias);`;
      const native = run(source, false);
      expect(native).toMatchObject({
        first: { color: "red" },
        cls: { color: "blue" }
      });
      expect(run(source, true)).toEqual(native);
    }
  );

  it.each([
    'export const rule={color:"red"}; const alias=rule;',
    'const rule={color:"red"}; export const alias=rule;',
    'const rule={color:"red"}, alias=rule; export {rule};'
  ])(
    "requires a private write target through an exported binding: %s",
    (setup) => {
      const source = `import {css} from "@mincho-js/css"; ${setup}
      const style={get label(){rule.color="blue";return 0}};
      style.label; export const cls=css(alias);`;
      expect(() => babelTransform(source)).toThrow(/captures runtime binding/);
      const immutable = `import {css} from "@mincho-js/css"; ${setup}
      export const color=rule.color, cls=css(alias);`;
      expect(run(immutable, true)).toEqual(run(immutable, false));
    }
  );

  it("declines a reassigned getter target", () => {
    expect(() =>
      babelTransform(`import {css} from "@mincho-js/css";
      let rule={color:"red"}; rule={color:"green"};
      const style={get label(){rule.color="blue";return 0}};
      style.label; export const cls=css(rule);`)
    ).toThrow(/captures runtime binding/);
  });

  it("orders distinct getter stores and repeated Gets within the same activation", () => {
    const source = `import {css} from "@mincho-js/css";
      const rule={color:"red"}; let events="";
      const blue={get label(){events+="B";rule.color="blue";return 0}};
      const green={get label(){events+="G";rule.color="green";return 0}};
      export const first=css(rule);
      function read(){green.label;blue.label;green.label}
      read(); export const color=rule.color, trace=events, cls=css(rule);`;
    const expected = run(source, false);
    expect(expected).toMatchObject({
      trace: "GBG",
      cls: { color: "green" },
      first: { color: "red" }
    });
    expect(run(source, true)).toEqual(expected);
  });

  it.each([
    "function read({[runtimeKey()]:{label}=input(style)}){} read({found:{label:0}});",
    "consume(style);",
    "Object.defineProperty(style,'label',{value:0}); style.label;",
    "if (condition) style.label;",
    "consume(rule); style.label;",
    "function read([{label}=input(style)]){} Array.prototype[Symbol.iterator]=custom; read([{label:0}]);",
    "Object.defineProperty(Object.prototype,'notThere',{value:{label:0}}); function read({notThere:{label}=input(style)}){} read({});"
  ])("declines an unproved getter snapshot at publication: %s", (step) => {
    expect(() =>
      babelTransform(`import {css} from "@mincho-js/css";
      ${getter} ${step} export const cls = css(rule);`)
    ).toThrow(/captures runtime binding/);
  });
  it.each([
    [
      "spread argument",
      'const rule = { color: "red" }; rule.color = "blue";',
      0,
      "{ ...rule }"
    ],
    [
      "member argument",
      'const rule = { color: "red" }; rule.color = "blue";',
      0,
      "{ color: rule.color }"
    ],
    [
      "deferred field read",
      'const rule = { color: "red" }; rule.color = "blue";',
      0,
      "rule"
    ],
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
      0,
      "rule",
      "red"
    ],
    [
      "spread then member snapshots",
      'const rule = { color: "red" }; export const first = css({ ...rule }); rule.color = "blue";',
      0,
      "{ color: rule.color }",
      "red"
    ],
    [
      "successive writes",
      'const rule = { color: "red" }, changed = (rule.color = "green"); rule.color = "blue";',
      0
    ]
  ] as const)(
    "links the exported class to the authored rule for %s",
    (label, setup, marks, argument = "rule", firstColor?: string) => {
      const source = `import { css } from "@mincho-js/css";
      ${setup}
      export const color = rule.color;
      export const cls = css(${argument});
      ${label === "deferred field read" ? "export function current() { return rule.color; }" : ""}`;
      const authored = run(source, false);
      expect(authored).toMatchObject({
        color: "blue",
        current: label === "deferred field read" ? "blue" : undefined,
        cls: { color: "blue" },
        first: firstColor && { color: firstColor },
        ruleCount: firstColor ? 2 : 1,
        marks
      });
      expect(run(source, true)).toEqual(authored);
    }
  );

  it.each([
    [
      "before the write",
      'const snapshot = rule.color; rule.color = "blue";',
      "red",
      true
    ],
    [
      "between writes",
      'rule.color = "blue"; const snapshot = rule.color;',
      "blue",
      true
    ],
    [
      "without a later member read",
      'rule.color = "blue"; const snapshot = rule.color;',
      "blue",
      false
    ],
    [
      "in an exported declaration",
      'rule.color = "blue"; export const snapshot = rule.color;',
      "blue",
      false
    ]
  ] as const)(
    "publishes the scalar captured %s",
    (_label, capture, color, liveRead) => {
      const source = `import {css} from "@mincho-js/css";
      const rule = {color: "red"};
      ${capture}
      rule.color = "green";
      export {snapshot as color};
      export const cls = css({backgroundColor: snapshot${liveRead ? ", color: rule.color" : ""}});`;
      const authored = run(source, false);
      expect(authored).toMatchObject({
        color,
        cls: liveRead
          ? { backgroundColor: color, color: "green" }
          : { backgroundColor: color },
        ruleCount: 1
      });
      expect(run(source, true)).toEqual(authored);
    }
  );

  it("declines a scalar snapshot that depends on an unproved write", () => {
    expect(() =>
      babelTransform(`import {css} from "@mincho-js/css";
        const rule = {color: "red"};
        rule.color = readColor();
        const snapshot = rule.color;
        export const cls = css({color: snapshot});`)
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
