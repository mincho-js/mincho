import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { expect, it } from "vitest";
import { babelTransformSource } from "./babel.js";
import { registrationFixture } from "./test/registeredOrder.js";

const history = fc.record({
  named: fc.boolean(),
  shared: fc.boolean(),
  writes: fc.array(fc.constantFrom("blue", "green", "teal"), {
    minLength: 1,
    maxLength: 3
  }),
  calls: fc.integer({ min: 1, max: 3 })
});
type History = {
  named: boolean;
  shared: boolean;
  writes: string[];
  calls: number;
};

async function scenario(
  input: History,
  transformed: boolean,
  operation?: string
) {
  const imports: string[] = [];
  const files: Record<string, string> = {
    "palette-preset":
      'import {style} from "@vanilla-extract/css"; import {palette} from "./palette.js";export function chip(){return style({color:palette.color})}',
    "/virtual/palette.js": 'export const palette={color:"red"}',
    "/virtual/other.js": 'export const palette={color:"red"}'
  };
  input.writes.forEach((color, index) => {
    const name = "./init" + index + ".js";
    files["/virtual/" + name.slice(2)] =
      `import {palette} from "./${input.shared ? "palette" : "other"}.js"; ${operation ?? `palette.color="${color}"`};export const ready=true;`;
    imports.push(
      input.named
        ? `import {ready as ready${index}} from "${name}";`
        : `import "${name}";`
    );
  });
  const source =
    imports.join("\n") +
    'import "./init0.js";import {chip} from "palette-preset";' +
    Array.from(
      { length: input.calls },
      (_, i) => `export const chip${i}=chip();`
    ).join("") +
    'import {palette} from "./palette.js";export const observed=palette.color;';
  const fixture = registrationFixture(files);
  const events: string[] = [],
    build: string[] = [];
  let app: Record<string, unknown>, css: string;
  if (transformed) {
    const result = await babelTransformSource({
      filename: "/virtual/view.mjs",
      root: "/virtual",
      source,
      babel: {
        extractCalls: { "palette-preset": ["chip"] },
        staticCssEvalSourceProvider: fixture.provider,
        consumerRuntimeSource: fixture.runtime
      }
    });
    const sheet = fixture.sheet(result.result[1], build);
    app = fixture.graph(events, { [result.result[0]]: sheet.values })(
      result.code
    );
    css = sheet.css;
  } else {
    const sheet = fixture.sheet(source, events);
    app = sheet.values;
    css = sheet.css;
  }
  const { observed, ...classes } = app;
  const colors = Object.values(classes).map((token) => {
    expect(typeof token).toBe("string");
    return new RegExp("\\." + token + "\\s*\\{\\s*color: (\\w+);").exec(
      css
    )?.[1];
  });
  const initializers = [...build, ...events].filter((e) =>
    /\/init\d+\.js$/.test(e)
  );
  return {
    colors,
    observed,
    rules: [...css.matchAll(/color:/g)].length,
    initializers,
    buildInitializers: build.filter((e) => e.includes("/init"))
  };
}

const witness = { named: false, shared: true, writes: ["blue"], calls: 1 };
oracleProperty({
  id: "imported-provider-initialization",
  owns: [
    "../babel/src/extractionCalls/flatProviderOrder.ts",
    "../babel/src/extractionCalls/importedStyle.ts"
  ],
  histories: {
    arbitrary: history,
    fixedSeeds: [478],
    runs: 8,
    fixed: [
      { name: "native palette", history: witness },
      {
        name: "two writers and two publications",
        history: {
          ...witness,
          named: true,
          writes: ["teal", "green"],
          calls: 2
        }
      },
      { name: "different allocation", history: { ...witness, shared: false } }
    ]
  },
  law: {
    statement:
      "The exported classes observe each eager module initialization once, in ESM order.",
    authority: "Native module evaluation and vanilla-extract file-scope CSS.",
    limits: "Acyclic literal ESM writes and zero-argument style forwarders."
  },
  model: (h) => ({
    colors: Array(h.calls).fill(h.shared ? h.writes.at(-1) : "red"),
    observed: h.shared ? h.writes.at(-1) : "red",
    rules: h.calls,
    initializers: h.writes.map((_, i) => "/virtual/init" + i + ".js"),
    buildInitializers: []
  }),
  driver: async (h, observe) => {
    observe("original", await scenario(h, false));
    observe("publications", await scenario(h, true));
  },
  check: (_h, t, native) =>
    differs("original", "initialized color and count", t[0]?.value, native) ??
    differs(
      "publications",
      "initialized color and count",
      t[1]?.value,
      native
    ) ??
    pass,
  calibrations: [
    {
      name: "stale color",
      history: { fixed: "native palette" },
      law: "initialized color and count",
      corrupt: (t) =>
        t.map((e) => ({
          ...e,
          value: { ...(e.value as object), colors: ["red"] }
        }))
    },
    {
      name: "duplicated initializer",
      history: { fixed: "native palette" },
      law: "initialized color and count",
      corrupt: (t) =>
        t.map((e) => ({
          ...e,
          value: {
            ...(e.value as object),
            buildInitializers: ["/virtual/init0.js"]
          }
        }))
    }
  ]
});

it.each([
  'if (flag) palette.color="green"',
  "palette.color=observe()",
  'throw new Error("initializer executed")'
])(
  "diagnoses the unsupported initializer before CSS evaluation: %s",
  async (operation) => {
    await expect(scenario(witness, true, operation)).rejects.toThrow(
      /unproven initialization order.*init0\.js/
    );
  }
);

it.each([
  [
    "explicit local file",
    "./factory.js",
    "chip",
    "export function chip(){return style({color:palette.color})}",
    "import {chip as make} from './factory.js';",
    "make()"
  ],
  [
    "package default",
    "preset",
    "default",
    "export default function(){return style({color:palette.color})}",
    "import make from 'preset';",
    "make()"
  ],
  [
    "namespace alias",
    "preset",
    "chip",
    "export function chip(){return style({color:palette.color})}",
    "import * as api from 'preset';",
    "api.chip()"
  ],
  [
    "method",
    "preset",
    "system.chip",
    "export const system={chip(){return style({color:palette.color})}};",
    "import {system as api} from 'preset';",
    "api.chip()"
  ],
  [
    "forwarding export",
    "preset",
    "chip",
    "export function original(){return style({color:palette.color})}",
    "import {chip} from 'preset';",
    "chip()"
  ]
])(
  "links the initialized class via %s",
  async (form, source, name, definition, request, call) => {
    const provider =
      'import {style} from "@vanilla-extract/css";import {palette} from "./palette.js";' +
      definition;
    const fixture = registrationFixture({
      [source === "./factory.js" ? "/virtual/factory.js" : source]:
        form === "forwarding export"
          ? 'export {original as chip} from "./factory.js";'
          : provider,
      "/virtual/factory.js": provider,
      "/virtual/init.js":
        'import {palette} from "./palette.js";palette.color="blue";',
      "/virtual/palette.js": 'export const palette={color:"red"}'
    });
    const out = await babelTransformSource({
      filename: "/virtual/view.mjs",
      root: "/virtual",
      source:
        'import "./init.js";' + request + "export const banner=" + call + ";",
      babel: {
        extractCalls: { [source]: [name] },
        staticCssEvalSourceProvider: fixture.provider,
        consumerRuntimeSource: fixture.runtime
      }
    });
    const build: string[] = [],
      runtime: string[] = [];
    const sheet = fixture.sheet(out.result[1], build);
    const app = fixture.graph(runtime, { [out.result[0]]: sheet.values })(
      out.code
    );
    expect(sheet.css).toMatch(
      new RegExp("\\." + app.banner + "\\s*\\{\\s*color: blue;")
    );
    expect(build.filter((id) => id.includes("init.js"))).toEqual([]);
    expect(runtime.filter((id) => id.endsWith("init.js"))).toEqual([
      "/virtual/init.js"
    ]);
  }
);

it("keeps a non-CSS default's return and invocation order at runtime", async () => {
  const fixture = registrationFixture({
    preset:
      'import {palette} from "./palette.js";export default function make(){events.push("read:"+palette.color);return palette.color;}',
    "/virtual/init.js":
      'import {palette} from "./palette.js";events.push("init");palette.color="blue";export const ready=true;',
    "/virtual/palette.js": 'export const palette={color:"red"};'
  });
  const source =
    'import {ready} from "./init.js";import make from "preset";export const banner=make();';
  const out = await babelTransformSource({
    filename: "/virtual/view.mjs",
    root: "/virtual",
    source,
    babel: {
      extractCalls: { preset: ["default"] },
      staticCssEvalSourceProvider: fixture.provider,
      consumerRuntimeSource: fixture.runtime
    }
  });
  const native: string[] = [],
    runtime: string[] = [];
  expect(fixture.graph(native)(source).banner).toBe("blue");
  const sheet = fixture.sheet(out.result[1], []);
  expect(
    fixture.graph(runtime, { [out.result[0]]: sheet.values })(out.code).banner
  ).toBe("blue");
  expect(runtime).toEqual(native);
  expect(runtime.filter((e) => e === "init" || e.startsWith("read:"))).toEqual([
    "init",
    "read:blue"
  ]);
});
