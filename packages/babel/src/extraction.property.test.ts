import { executeModule } from "./testUtils/executeModule.js";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { setAdapter, removeAdapter } from "@vanilla-extract/css/adapter";
import { setFileScope, endFileScope } from "@vanilla-extract/css/fileScope";
import { serializeVanillaModule } from "@vanilla-extract/integration";
import { css as minchoCss } from "@mincho-js/css";
import { transformCss } from "@vanilla-extract/css/transformCss";
import { babelTransform } from "./testUtils/plugin.js";

const histories = [
  ["relative", true, true, "statement"],
  ["package", false, true, "statement"],
  ["package", true, true, "statement"],
  ["relative", true, false, "statement"],
  ["package", false, false, "statement"],
  ["package", true, false, "statement"],
  ["package", false, false, "declarator"],
  ["package", true, false, "declarator"],
  ["package", false, false, "argument"],
  ["package", true, false, "argument"],
  ["package", false, false, "module initializer"],
  ["package", true, false, "module initializer"],
  ["package", false, false, "IIFE"],
  ["package", true, false, "IIFE"],
  ["package", false, false, "helper argument"],
  ["package", true, false, "helper argument"],
  ["package", true, false, "published getter"],
  ["package", true, false, "after"]
] as const;

type ProviderCase = (typeof histories)[number];
function render(
  [resolution, touch, merge, position]: ProviderCase,
  mode: "native" | "extracted" | "application",
  { nested = false, buildOnly = !touch || position === "after" } = {}
) {
  const preset = resolution === "relative" ? "./preset.mjs" : "order-preset";
  const effects =
    resolution === "relative" ? "./effects.mjs" : "order-preset/effects";
  const names = merge ? ["css", "cx"] : ["css"];
  if (position === "published getter") names.push("getPalette");
  const cssCall = (nested ? "system.css" : "css") + '({ display: "block" })';
  const precedingValue = touch ? "touch()" : "0";
  const owner = {
    statement: `${touch ? "touch();" : ""} export const label = ${cssCall};`,
    declarator: `export const first = ${precedingValue}, label = ${cssCall};`,
    argument: `export const label = ((first, value) => value)(${precedingValue}, ${cssCall});`,
    "module initializer": `function makeLabel() { return ${cssCall}; }
          ${touch ? "touch();" : ""} export const label = makeLabel();`,
    IIFE: `${touch ? "touch();" : ""} export const label = (() => ${cssCall})();`,
    "helper argument": `function makeLabel(first) { return ${cssCall}; }
          export const label = makeLabel(${precedingValue});`,
    "published getter": `const colors = getPalette(); colors.current; export const label = ${cssCall};`,
    after: `export const label = ${cssCall}; touch();`
  }[position];
  const source = `import { ${(nested ? ["system"] : names).join(", ")} } from "${preset}";
        import { touch } from "${effects}";
        ${owner}
        export function view(other) { return ${merge ? "cx(label, other)" : 'label + " " + other'}; }`;
  // The temporary consumer uses the workspace's actual CSS implementation.
  const cssModule = pathToFileURL(
    createRequire(join(process.cwd(), "package.json")).resolve("@mincho-js/css")
  ).href;
  const files = {
    "cell.mjs": `export const palette = { color: "red" };
          export const events = [];`,
    "effects.mjs": `import { palette, events } from "./cell.mjs";
          export function touch() { events.push("touch"); palette.color = "blue"; }`,
    "preset.mjs": `import { palette, events } from "./cell.mjs";
          ${buildOnly ? "" : 'import { classes } from "./classes.mjs";'}
          import mincho from ${JSON.stringify(cssModule)};
          export function css(rule) {
            events.push("css " + palette.color);
            return ${buildOnly ? "mincho.css({ ...rule, color: palette.color })" : "classes[rule.display][palette.color]"};
          }
          export function cx(label, other) { return mincho.cx(label, other); }`
  };
  if (nested) files["preset.mjs"] += "export const system = { css };";
  if (position === "published getter") {
    files["preset.mjs"] += `
          import { touch } from "./effects.mjs";
          export function getPalette() {
            return { get current() { touch(); return palette.color; } };
          }`;
  }

  const root = mkdtempSync(
    join(realpathSync(tmpdir()), "mincho-provider-order-")
  );
  function phase(name: string) {
    const stage = join(root, name);
    const directory =
      resolution === "relative" ? stage : join(stage, "node_modules", preset);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({
        name: "order-preset",
        exports: { ".": "./preset.mjs", "./effects": "./effects.mjs" }
      })
    );
    for (const [file, contents] of Object.entries(files))
      writeFileSync(join(directory, file), contents);
    const filename = join(stage, "entry.mjs");
    const load = createRequire(filename);
    expect(load.resolve(preset)).toBe(join(directory, "preset.mjs"));
    expect(load.resolve(effects)).toBe(join(directory, "effects.mjs"));
    const cell: { events: string[]; palette: { color: string } } = load(
      join(directory, "cell.mjs")
    );
    return { stage, directory, filename, load, cell };
  }
  try {
    const build = phase("build");
    const app = phase("app");
    writeFileSync(app.filename, source);
    const rules: Parameters<typeof transformCss>[0]["cssObjs"] = [];
    setAdapter({
      appendCss(block) {
        if (block.type === "local") rules.push(block);
      },
      registerClassName() {},
      registerComposition() {},
      markCompositionUsed() {},
      onEndFileScope() {},
      getIdentOption: () => "short"
    });
    let native: { label: string; view: (other: string) => string } | undefined;
    setFileScope("owner.css.ts", "provider-order");
    try {
      // The runtime-capable provider selects classes emitted by its stylesheet.
      if (!buildOnly) {
        const block = Object.fromEntries(
          (["red", "blue"] as const).map((color) => [
            color,
            minchoCss({ display: "block", color })
          ])
        );
        const stylesheet = serializeVanillaModule(
          [],
          { classes: { block } },
          null
        );
        for (const { directory } of [build, app])
          writeFileSync(join(directory, "classes.mjs"), stylesheet);
      }
      if (mode === "native" && buildOnly) native = app.load(app.filename);
      if (mode === "extracted") {
        const { code, result } = babelTransform(
          source,
          { extractCalls: { [preset]: nested ? ["system.css"] : names } },
          { root: build.stage, filename: build.filename }
        );
        if (!touch || position === "after") expect(result[1]).toContain("css(");
        if (result[1]) {
          writeFileSync(build.filename, result[1]);
          writeFileSync(
            join(app.stage, "sheet.mjs"),
            serializeVanillaModule([], build.load(build.filename), null)
          );
        }
        writeFileSync(
          app.filename,
          result[1]
            ? code.replace(JSON.stringify(result[0]), '"./sheet.mjs"')
            : code
        );
      }
    } finally {
      endFileScope();
      removeAdapter();
    }
    // No stylesheet adapter or file scope is available to the application.
    const { label, view } = native ?? app.load(app.filename);
    const classes = view("extra").split(/\s+/);
    const css = transformCss({
      localClassNames: [label],
      composedClassLists: [],
      cssObjs: rules.filter(
        (rule) => rule.type === "local" && classes.includes(rule.selector)
      )
    }).join("\n");
    return {
      events: [...build.cell.events, ...app.cell.events],
      appColor: app.cell.palette.color,
      label,
      classes,
      css
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

oracleProperty({
  id: "provider-css-order",
  owns: [
    "src/extractionCalls/index.ts",
    "src/extractionCalls/sourceInvocationResult.ts",
    "src/transforms/extractionBindings.ts"
  ],
  law: {
    statement:
      "A published provider class has the same color, rendered tokens and initialization order as the native module.",
    authority:
      "ECMAScript module evaluation and the Mincho provider extraction contract.",
    limits:
      "Synchronous module initialization with a local package or relative ESM provider."
  },
  histories: {
    fixed: histories.map((history) => ({ name: history.join("/"), history })),
    arbitrary: fc.constantFrom(...histories),
    fixedSeeds: [478],
    runs: 3
  },
  model: (history) => {
    const native = render(history, "native");
    const before = history[1] && history[3] !== "after";
    const color = before ? "blue" : "red";
    expect(native.events).toEqual([
      ...(before ? ["touch"] : []),
      "css " + color,
      ...(history[3] === "after" ? ["touch"] : [])
    ]);
    expect(native.classes).toEqual([native.label, "extra"]);
    expect(native.css).toContain("." + native.label + " {");
    expect(native.css).toContain("color: " + color + ";");
    return native;
  },
  driver: (history, observe) => observe("render", render(history, "extracted")),
  check: (_history, trace, native) =>
    differs("render", "provider order", trace[0]?.value, native) ?? pass,
  calibrations: [
    {
      name: "css runs before the sibling initializer",
      history: { fixed: "package/true/false/declarator" },
      law: "provider order",
      corrupt: (trace) =>
        trace.map((event) => ({
          ...event,
          value: {
            ...(event.value as ReturnType<typeof render>),
            events: ["css red", "touch"]
          }
        }))
    }
  ]
});

it.each(["statement", "helper argument", "after"] as const)(
  "preserves nested provider order: %s",
  (position) => {
    const history = ["package", true, false, position] as const;
    const expected = render(history, "native", {
      nested: true,
      buildOnly: false
    });
    expect(expected.events).toEqual(
      position === "after" ? ["css red", "touch"] : ["touch", "css blue"]
    );
    expect(expected.css).toContain(
      "color: " + (position === "after" ? "red" : "blue") + ";"
    );
    expect(
      render(history, "extracted", { nested: true, buildOnly: false })
    ).toEqual(expected);
  }
);

it.each([false, true])(
  "runs build-only style creation inside the sidecar file scope (nested %s)",
  (nested) => {
    const after = render(["package", true, false, "after"], "extracted", {
      nested,
      buildOnly: true
    });
    expect(after.css).toContain("." + after.label + " {");
    expect(after.css).toContain("color: red;");
    expect(after.events).toEqual(["css red", "touch"]);
    // Leaving that same factory in the application must fail on the real SDK.
    expect(() =>
      render(["package", true, false, "statement"], "application", {
        nested,
        buildOnly: true
      })
    ).toThrow(/styles.*assigned to a file/i);
  }
);

const inputs = fc.record({
  esm: fc.boolean(),
  position: fc.constantFrom<Input["position"]>(
    "sibling",
    "statement",
    "declarator"
  ),
  readAlias: fc.boolean(),
  color: fc.constantFrom("blue", "olive", "teal")
});
type Input = {
  esm: boolean;
  position: "sibling" | "statement" | "declarator";
  readAlias: boolean;
  color: string;
};

function selectedBinding(
  { esm, position, readAlias, color }: Input,
  transformed: boolean
) {
  const imports = esm
    ? 'import * as sdk from "@mincho-js/css";'
    : 'const sdk=require("@mincho-js/css");';
  const setup =
    'const rule={color:"red"}, alias=rule' +
    { sibling: ", changed=", declarator: "; const changed=", statement: ";" }[
      position
    ] +
    "(alias.color=" +
    JSON.stringify(color) +
    ");";
  const source =
    imports +
    setup +
    (esm ? "export const label=" : "exports.label=") +
    "sdk.css(" +
    (readAlias ? "alias" : "rule") +
    ");" +
    (esm ? "export const shadow=" : "exports.shadow=") +
    '(function(sdk){return sdk.css({color:"local"})})({css:r=>"shadow-"+r.color});';
  const events: string[] = [];
  const modules: Record<string, unknown> = {
    "@mincho-js/css": {
      css(rule: { color: string }) {
        events.push(rule.color);
        return "class-" + rule.color;
      }
    }
  };
  let code = source;
  let published = 1;
  if (transformed) {
    const result = babelTransform(
      source,
      {},
      { sourceType: esm ? "module" : "script" }
    );
    modules[result.result[0]] = executeModule(result.result[1], modules);
    published = events.length;
    code = result.code;
  }
  const { label, shadow } = executeModule(code, modules);
  return { label, shadow, events, published };
}

oracleProperty({
  id: "selected-css-binding",
  owns: ["src/transforms/extractionBindings.ts"],
  histories: {
    arbitrary: inputs,
    fixedSeeds: [478],
    runs: 8,
    fixed: [
      {
        name: "ESM compound",
        history: {
          esm: true,
          position: "sibling",
          readAlias: false,
          color: "blue"
        }
      },
      {
        name: "ESM later declarator",
        history: {
          esm: true,
          position: "declarator",
          readAlias: true,
          color: "olive"
        }
      },
      {
        name: "CJS standalone",
        history: {
          esm: false,
          position: "statement",
          readAlias: true,
          color: "teal"
        }
      }
    ]
  },
  law: {
    statement:
      "Writing through a private alias changes the selected provider call; a shadow namespace keeps its own implementation.",
    authority:
      "JavaScript lexical binding and left-to-right initializer evaluation.",
    limits: "ESM namespace and CommonJS namespace with plain own data."
  },
  model: (h) => selectedBinding(h, false),
  driver: (h, observe) => observe("bindings", selectedBinding(h, true)),
  check: (_h, t, native) =>
    differs("bindings", "selected provider", t[0]?.value, native) ?? pass,
  calibrations: [
    {
      name: "initial color captured",
      history: { fixed: "ESM compound" },
      law: "selected provider",
      corrupt: (t) =>
        t.map((e) => ({
          ...e,
          value: { ...(e.value as object), label: "class-red" }
        }))
    }
  ]
});
