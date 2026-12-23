import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { expect, it } from "vitest";
import { babelTransformSource } from "./babel.js";
import { registrationFixture } from "./test/registeredOrder.js";

function projectedOwner(body: string) {
  const fixture = registrationFixture({
    preset: 'export {make as chip, current} from "./factory.js";',
    "/virtual/factory.js": `import {style} from "@vanilla-extract/css";
      import {current} from "./reader.js";
      export {current};
      export function make(){return style({color:current()})}`,
    "/virtual/reader.js":
      'import {palette} from "./cell.js";export function current(){return palette.color}',
    "/virtual/cell.js": 'export const palette={color:"red"};',
    "/virtual/init.js":
      'import {palette} from "./cell.js";palette.color="blue";'
  });
  const source = `import "./init.js";
    import {chip,current as selected} from "preset";
    import {palette} from "./cell.js";
    ${body}
    export {selected as current};
    export {current as original} from "./reader.js";`;
  return {
    fixture,
    source,
    transform: () =>
      babelTransformSource({
        filename: "/virtual/view.mjs",
        root: "/virtual",
        source,
        babel: {
          extractCalls: { preset: ["chip"] },
          staticCssEvalSourceProvider: fixture.provider,
          consumerRuntimeSource: fixture.runtime
        }
      })
  };
}

it("keeps the projected class, snapshots and their aliases in the application", async () => {
  const { fixture, source, transform } = projectedOwner(`
    export {cls as again, observed as seen};
    export const cls=chip();
    export const observed=palette.color, copy=observed;
    export const mirror=cls;
    export const next=mirror;
    export {next as last, copy as color};
    export default next;
  `);
  function check(app: Record<string, unknown>, css: string, events: string[]) {
    const rule = /^\.([\w-]+)\s*\{\s*color: blue;\s*\}$/.exec(css.trim());
    expect(typeof app.cls).toBe("string");
    expect(rule?.[1]).toBe(app.cls);
    for (const name of ["again", "mirror", "next", "last", "default"])
      expect(app[name]).toBe(app.cls);
    for (const name of ["observed", "seen", "copy", "color"])
      expect(app[name]).toBe("blue");
    expect(app.current).toBe(app.original);
    expect((app.current as () => string)()).toBe("blue");
    expect(events.filter((id) => id === "/virtual/init.js")).toHaveLength(1);
  }
  const original: string[] = [];
  const stock = fixture.sheet(source, original);
  check(stock.values, stock.css, original);
  const { code, result } = await transform();
  const build: string[] = [],
    runtime: string[] = [];
  const sheet = fixture.sheet(result[1], build);
  const app = fixture.graph(runtime, { [result[0]]: sheet.values })(code);
  check(app, sheet.css, runtime);
  expect(runtime).toEqual(original);
  expect(build).toEqual([]);
  expect(result[1]).not.toMatch(/palette|observed|mirror|current|selected/);
});

it.each([
  "export const early=cls;export const cls=chip();",
  "export const cls=chip();export const size=cls.length;",
  "export const cls=chip();export const again=selected();",
  "export const cls=chip();export {palette as observed};",
  "export const cls=chip();export const copy=palette;",
  "export const cls=chip();export let again=cls;",
  "export const cls=chip();report(cls);",
  'export const cls=chip();palette.color="green";'
])("rejects an unverified application read or effect (%s)", async (body) => {
  await expect(projectedOwner(body).transform()).rejects.toThrow(
    /unproven initialization order.*unowned/
  );
});

it("links a forwarded local reader and its published class across export clauses", async () => {
  const files = {
    preset: 'export {reader as system} from "impl";',
    impl: `import {palette} from "cell";
      import {css} from "@mincho-js/css";
      export {actual as reader};
      const actual={css(rule){return css({...rule,color:palette.color})}};`,
    cell: 'export const palette={color:"red"};',
    effects:
      'import {palette as shared} from "cell";export function touch(){shared.color="blue"}'
  };
  const source = `import {system as styles} from "preset";
    import {touch as init} from "effects";
    init();
    export {cls as again};
    export const cls=styles.css({display:"block"});
    export {cls as last};`;
  const fixture = registrationFixture(files);
  function check(app: Record<string, unknown>, css: string) {
    const rule = /^\.([\w-]+)\s*\{\s*display: block;\s*color: blue;\s*\}$/.exec(
      css.trim()
    );
    expect(typeof app.cls).toBe("string");
    expect(rule?.[1]).toBe(app.cls);
    expect(app.again).toBe(app.cls);
    expect(app.last).toBe(app.cls);
  }
  const original: string[] = [];
  const stock = fixture.sheet(source, original);
  check(stock.values, stock.css);

  // Supply the same module bytes as installed JS to both analysis graphs.
  const root = process.cwd();
  const issuer = createRequire(join(root, "package.json"));
  const sdk = issuer.resolve("@mincho-js/css");
  const searchDir = issuer.resolve.paths("preset")?.[0];
  if (!searchDir) throw new Error("Fixture has no lookup directory for preset");
  const id = (name: string) =>
    name === "@mincho-js/css" ? sdk : join(searchDir, name + ".js");
  const installed = registrationFixture({
    ...Object.fromEntries(
      Object.entries(files).map(([name, source]) => [id(name), source])
    ),
    [sdk]: readFileSync(sdk, "utf8")
  });
  const { code, result } = await babelTransformSource({
    filename: join(root, "view.mjs"),
    root,
    source,
    babel: {
      providerRoot: "closed",
      extractCalls: { preset: ["system.css"] },
      staticCssEvalSourceProvider: {
        resolve: (from, name) => installed.provider.resolve(from, id(name)),
        load: installed.provider.load
      },
      async consumerRuntimeSource(file) {
        const input = await installed.runtime(file);
        if (input?.source) return { ...input, nativeProviderInput: true };
      }
    }
  });
  const build: string[] = [],
    runtime: string[] = [];
  const sheet = fixture.sheet(result[1], build);
  const execute = fixture.graph(runtime, { [result[0]]: sheet.values });
  check(execute(code), sheet.css);
  expect(build).toEqual([]);
  expect(runtime).toEqual(original);
  expect(result[1].match(/\binit\s*\(/g)).toHaveLength(1);
  expect(code).not.toMatch(/\binit\s*\(/);
  const surface = execute(`export {system} from "preset";
    export {reader} from "impl";export {palette} from "cell";`);
  expect(surface.system).toBe(surface.reader);
  expect(surface.reader).toMatchObject({ css: expect.any(Function) });
  expect(surface.palette).toEqual({ color: "red" });
});

const reexports = ["named", "star"] as const;
const history = fc.record({
  forwarding: fc.constantFrom("direct" as const, ...reexports),
  relative: fc.boolean(),
  named: fc.boolean(),
  shared: fc.boolean(),
  writes: fc.array(fc.constantFrom("blue", "green", "teal"), {
    minLength: 1,
    maxLength: 3
  }),
  calls: fc.integer({ min: 1, max: 3 })
});
type History = {
  forwarding: "direct" | (typeof reexports)[number];
  relative: boolean;
  named: boolean;
  shared: boolean;
  writes: string[];
  calls: number;
};

async function scenario(
  input: History,
  transformed: boolean,
  operation?: string,
  modules: Record<string, string> = {}
) {
  const imports: string[] = [];
  const preset = input.relative ? "./preset.js" : "palette-preset";
  const presetId = input.relative ? "/virtual/preset.js" : preset;
  const core =
    'import {style} from "@vanilla-extract/css"; import {palette} from "./palette.js";export function chip(){return style({color:palette.color})}';
  const files: Record<string, string> = {
    [presetId]:
      input.forwarding === "direct"
        ? core
        : `export ${input.forwarding === "named" ? "{chip}" : "*"} from "./core.js";`,
    "/virtual/core.js": core,
    "/virtual/palette.js": 'export const palette={color:"red"}',
    "/virtual/other.js": 'export const palette={color:"red"}',
    ...modules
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
    `import "./init0.js";import {chip} from "${preset}";` +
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
        extractCalls: { [preset]: ["chip"] },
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
    const matches = [
      ...css.matchAll(
        new RegExp("\\." + token + "\\s*\\{\\s*color: (\\w+);", "g")
      )
    ];
    expect(matches).toHaveLength(1);
    return matches[0]![1];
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

const witness: History = {
  forwarding: "direct",
  relative: false,
  named: false,
  shared: true,
  writes: ["blue"],
  calls: 1
};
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
      ...reexports.flatMap((forwarding) =>
        [false, true].map((relative) => ({
          name: `${relative ? "relative" : "package"} ${forwarding} re-export`,
          history: { ...witness, relative, forwarding }
        }))
      ),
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
    "explicit after star",
    'export * from "./other-chip.js";export {chip} from "./core.js";'
  ],
  [
    "explicit before star",
    'export {chip} from "./core.js";export * from "./other-chip.js";'
  ],
  [
    "namespace sibling",
    'export * as ns from "./other-chip.js";export * from "./core.js";'
  ],
  [
    "same binding through two paths",
    'export * from "./alias.js";export * from "./core.js";'
  ]
])("links the selected chip through %s", async (_label, barrel) => {
  const modules = {
    "palette-preset": barrel,
    "/virtual/other-chip.js": 'export function chip(){return "other"}',
    "/virtual/alias.js":
      'import {chip as local} from "./core.js";export {local as chip};'
  };
  const native = await scenario(witness, false, undefined, modules);
  expect(native.colors).toEqual(["blue"]);
  expect(await scenario(witness, true, undefined, modules)).toEqual(native);
});

it("observes the eager writer on another star branch", async () => {
  const modules = {
    "palette-preset": 'export * from "./core.js";export * from "./writer.js";',
    "/virtual/writer.js":
      'import {palette} from "./palette.js";palette.color="green";'
  };
  const native = await scenario(witness, false, undefined, modules);
  expect(native.colors).toEqual(["green"]);
  expect(await scenario(witness, true, undefined, modules)).toEqual(native);
  await expect(
    scenario(witness, true, undefined, {
      ...modules,
      "/virtual/writer.js":
        'import {palette} from "./palette.js";palette.color=unknownColor();'
    })
  ).rejects.toThrow(/unproven initialization order.*writer\.js/);
});

it("rejects distinct chip bindings behind competing stars", async () => {
  await expect(
    scenario(witness, true, undefined, {
      "palette-preset":
        'export * from "./core.js";export * from "./other-chip.js";',
      "/virtual/other-chip.js": 'export function chip(){return "other"}'
    })
  ).rejects.toThrow(/ambiguous export chip/i);
});

it.each([
  ["shade", /ambiguous export shade/],
  ["default", /unavailable export default/]
] as const)(
  "checks the requested %s on a sibling star barrel",
  async (name, error) => {
    const shade = 'export const shade="red";export {shade as default};';
    await expect(
      scenario(witness, true, undefined, {
        "palette-preset": `export * from "./core.js";export {${name} as unused} from "./shades.js";`,
        "/virtual/shades.js": 'export * from "./a.js";export * from "./b.js";',
        "/virtual/a.js": shade,
        "/virtual/b.js": shade
      })
    ).rejects.toThrow(error);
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

it.each([
  ["direct field", "palette.color", "shared", "blue"],
  ["imported reader", "current()", "shared", "blue"],
  ["delegating reader", "current()", "delegated", "blue"],
  ["named factory", "current()", "shared", "blue", "make"],
  ["named factory with delegation", "current()", "delegated", "blue", "make"],
  ["shadowed palette", "current()", "delegated", "blue", "palette"],
  ["reader through a barrel", "current()", "barrel", "blue"],
  ["absent initializer", "current()", "absent", "red"],
  ["independent allocation", "current()", "other", "red"]
])(
  "links the registered class to its initialized color via %s",
  async (_label, expression, mode, color, factoryName?: string) => {
    // The fixture may rename a function, but its zero arity is stable.
    const zIndex =
      factoryName === "palette" ? "0" : factoryName ? "7" : undefined;
    const factory = factoryName
      ? `export const chip=function ${factoryName}(){return css({color:${expression},zIndex:palette.length})};`
      : `export function chip(){return css({color:${expression}})}`;
    const provider = `import {style as css} from "@vanilla-extract/css";
      ${expression === "palette.color" || factoryName ? 'import {palette} from "./palette.js";' : ""}
      import {current} from "./current.js";
      export {current, sibling} from "./current.js";
      ${factory}`;
    const fixture = registrationFixture({
      preset: mode === "barrel" ? 'export * from "./core.js";' : provider,
      "/virtual/core.js": provider,
      "/virtual/current.js": `import {palette} from "./palette.js";
      ${mode === "delegated" ? "const read=()=>palette.color;" : ""}
      export function current(){return ${mode === "delegated" ? "read()" : "palette.color"}}
      export function sibling(){return "sibling"}`,
      "/virtual/palette.js": 'export const palette={color:"red",length:7};',
      "/virtual/other.js": 'export const palette={color:"red"};',
      "/virtual/init.js": `import {palette} from "./${mode === "other" ? "other" : "palette"}.js";palette.color="blue";`
    });
    const source =
      (mode === "absent" ? "" : 'import "./init.js";') +
      'import {chip} from "preset";export const cls=chip();' +
      'import {palette} from "./palette.js";export const observed=palette.color;' +
      'export {current,sibling} from "preset";export {current as original} from "./current.js";';
    const expectedInits = mode === "absent" ? [] : ["/virtual/init.js"];
    function check(
      app: Record<string, unknown>,
      css: string,
      events: string[]
    ) {
      expect(app.observed).toBe(color);
      const rule =
        /^\.([\w-]+)\s*\{\s*color: (\w+);\s*(?:z-index: (\d+);\s*)?\}$/.exec(
          css.trim()
        );
      expect(rule?.slice(1)).toEqual([app.cls, color, zIndex]);
      expect(app.current).toBe(app.original);
      expect((app.current as () => string)()).toBe(color);
      expect((app.sibling as () => string)()).toBe("sibling");
      expect(events.filter((id) => id.endsWith("/init.js"))).toEqual(
        expectedInits
      );
    }
    const original: string[] = [];
    const native = fixture.sheet(source, original);
    check(native.values, native.css, original);
    const output = babelTransformSource({
      filename: "/virtual/view.mjs",
      root: "/virtual",
      source,
      babel: {
        extractCalls: { preset: ["chip"] },
        staticCssEvalSourceProvider: fixture.provider,
        consumerRuntimeSource: fixture.runtime
      }
    });
    if (factoryName === "palette") {
      await expect(output).rejects.toThrow(/unproven own-data read of palette/);
      return;
    }
    const result = await output;
    const build: string[] = [],
      runtime: string[] = [];
    const sheet = fixture.sheet(result.result[1], build);
    const app = fixture.graph(runtime, { [result.result[0]]: sheet.values })(
      result.code
    );
    check(app, sheet.css, runtime);
    expect(build).toEqual([]);
    expect(runtime).toEqual(original);
  }
);

it.each(['events.push("read");return palette.color', "return current()"])(
  "requires a provable reader before publishing its class (%s)",
  async (body) => {
    await expect(
      scenario(witness, true, undefined, {
        "palette-preset":
          'import {style} from "@vanilla-extract/css";import {current} from "./reader.js";export function chip(){return style({color:current()})}',
        "/virtual/reader.js": `import {palette} from "./palette.js";export function current(){${body}}`
      })
    ).rejects.toThrow(/unproven own-data read/);
  }
);
