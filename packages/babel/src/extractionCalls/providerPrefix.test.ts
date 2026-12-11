import { createRequire } from "node:module";
import { join, posix } from "node:path";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  createModuleGraph,
  parseModuleProgram,
  type ModuleGraphFlow
} from "../moduleGraph.js";
import { babelTransform } from "../testUtils/plugin.js";
import { UnsupportedProviderOrder, ExtractCallsError } from "./types.js";
import { proveProviderPrefix } from "./providerPrefix.js";
import { analyzeExtractCalls } from "./analysis.js";
import { executeModule } from "../testUtils/executeModule.js";

const entry =
  'import {system as styles} from "preset"; import {touch as init} from "effects";';
const read = 'styles.css({display:"block"})';
const writes =
  'import {palette as shared} from "./cell.js"; export function touch(){shared.color="blue"}';
const reads =
  'import {palette} from "./cell.js"; import {css} from "@mincho-js/css"; export const system={css(rule){return css({...rule,color:palette.color})}}';
const cell = 'export const palette={color:"red"};';
function providerEnvironment(
  source: string,
  writer = writes,
  closed = true,
  separate = false,
  cellSource = cell,
  readerSource = reads,
  barrel = false,
  cjs = false,
  nativeInput = true,
  executable: { sdk?: string; reader?: string; workspace?: boolean } = {}
) {
  const filename = cjs ? "/app/entry.cjs" : "/app/entry.ts";
  const base = executable.workspace
    ? "/app/workspace"
    : "/app/node_modules/provider";
  const ext = executable.workspace ? ".ts" : cjs ? ".cjs" : ".js";
  const sdk = createRequire(join(process.cwd(), "package.json"))
    .resolve("@mincho-js/css")
    .replaceAll("\\", "/");
  const files: Record<string, string> = {
    preset: barrel ? 'export {actual as system} from "impl";' : readerSource,
    impl: readerSource.replace("const system", "const actual"),
    effects: writer,
    cell: cellSource,
    other: cell
  };
  function run<T>(flow: ModuleGraphFlow<T>): T {
    let step = flow.next();
    while (!step.done) {
      const request = step.value;
      if (request.kind === "resolve") {
        const name =
          request.source === "./cell.js"
            ? separate && request.importer.endsWith("/effects" + ext)
              ? "other"
              : "cell"
            : request.source;
        step = flow.next(
          request.mode !== (cjs ? "require" : "import")
            ? null
            : name === "@mincho-js/css"
              ? sdk
              : posix.join(base, name + ext)
        );
      } else if (request.kind === "load") {
        const source =
          request.id === sdk
            ? (executable.sdk ?? readFileSync(sdk, "utf8"))
            : request.bindingSlotsOnly &&
                request.id === posix.join(base, "preset" + ext) &&
                executable.reader !== undefined
              ? executable.reader
              : files[request.id.slice(base.length + 1, -ext.length)];
        step = flow.next(
          request.bindingSlotsOnly && source
            ? {
                source,
                sourceHash: createHash("sha256").update(source).digest("hex"),
                version: "fixture",
                watchFiles: [request.id],
                ...(nativeInput && { nativeProviderInput: true as const })
              }
            : (source ?? null)
        );
      } else throw Error("Unexpected token request");
    }
    return step.value;
  }
  return { source, filename, closed, run };
}

function prepare(...inputs: Parameters<typeof providerEnvironment>) {
  const { source, filename, closed, run } = providerEnvironment(...inputs);
  return run(
    proveProviderPrefix(
      { id: filename, program: parseModuleProgram(filename, source) },
      { preset: ["system.css"] },
      closed,
      createModuleGraph()
    )
  );
}

function prepareApplication(
  environment: ReturnType<typeof providerEnvironment>
) {
  return environment.run(
    analyzeExtractCalls({
      source: environment.source,
      filename: environment.filename,
      root: "/app",
      providerRoot: "closed",
      extractCalls: { preset: ["system.css"] }
    })
  );
}

it.each([false, true])(
  "owns the exact ordered calls with separate cells %s",
  (separate) => {
    const source =
      entry +
      `export const first=${read}; init(); export const next=${read}; export const last=${read};`;
    const providerPrefix = prepare(source, writes, true, separate);
    expect(providerPrefix?.operations).toEqual([
      "publish",
      "write",
      "publish",
      "publish"
    ]);
    const { code, result } = babelTransform(source, {
      preparedExtractCalls: {
        imports: { preset: ["system.css"] },
        protectedFunctions: [],
        localBindings: [],
        fingerprint: "fixture",
        dependencies: [],
        providerPrefix
      }
    });
    const colors: string[] = [];
    const sheet = executeModule(result[1], {
      "@mincho-js/css": {
        css(rule: { color: string }) {
          colors.push(rule.color);
          return rule.color;
        }
      }
    });
    const app = executeModule(code, {
      preset: {},
      effects: {},
      [result[0]]: sheet
    });
    expect(colors).toEqual([
      "red",
      separate ? "red" : "blue",
      separate ? "red" : "blue"
    ]);
    expect([app.first, app.next, app.last]).toEqual(colors);
    expect(code).not.toMatch(/\binit\s*\(/);
    expect(result[1].match(/\binit\s*\(/g)).toHaveLength(1);
  }
);

it("rejects a visible build-only wrapper across an unowned effect", () => {
  const source = entry + `init(); export const cls=${read};`;
  for (const writer of [
    writes.replace('shared.color="blue"', 'report();shared.color="blue"'),
    writes.replace('shared.color="blue"', 'shared.other="blue"'),
    writes + "export {shared}"
  ]) {
    expect(() => prepare(source, writer)).toThrow(
      /closed, ordered initialization prefix/
    );
  }
  expect(() => prepare(source, writes, false)).toThrow(/closed, ordered/);
  expect(() => prepare(source + "export {styles};")).toThrow(/closed, ordered/);
  expect(() =>
    prepare(
      source,
      writes,
      true,
      false,
      'export const palette={get color(){return "red"}};'
    )
  ).toThrow(/closed, ordered/);
});

it("follows a named forwarding export and retains the trailing application's call", () => {
  const source = entry + `init(); init(); export const cls=${read}; init();`;
  const providerPrefix = prepare(
    source,
    writes,
    true,
    false,
    cell,
    reads,
    true
  );
  expect(providerPrefix?.operations).toEqual([
    "write",
    "write",
    "publish",
    "write"
  ]);
  const { code, result } = babelTransform(source, {
    preparedExtractCalls: {
      imports: { preset: ["system.css"] },
      protectedFunctions: [],
      localBindings: [],
      fingerprint: "fixture",
      dependencies: [],
      providerPrefix
    }
  });
  const sheet = executeModule(result[1], {
    "@mincho-js/css": { css: (rule: { color: string }) => rule.color }
  });
  let late = 0;
  const app = executeModule(code, {
    preset: {},
    effects: {
      touch: () => {
        late++;
      }
    },
    [result[0]]: sheet
  });
  expect(app.cls).toBe("blue");
  expect(late).toBe(1);
  expect(result[1].match(/\binit\s*\(/g)).toHaveLength(2);
});

it("rejects changed occurrence order, duplicate calls and missing calls at publication", () => {
  const source = entry + `init(); export const cls=${read};`;
  const providerPrefix = prepare(source);
  expect(providerPrefix).toBeDefined();
  for (const other of [
    entry + `export const cls=${read};init();`,
    source + "init();",
    source.replace("init();", "")
  ]) {
    expect(() =>
      babelTransform(other, {
        preparedExtractCalls: {
          imports: { preset: ["system.css"] },
          protectedFunctions: [],
          localBindings: [],
          fingerprint: "fixture",
          dependencies: [],
          providerPrefix
        }
      })
    ).toThrow(/changed before publication/);
  }
});

it("rejects unowned entry effects and observers of the selected modules", () => {
  for (const statement of [
    "export const observed=init();",
    "if (flag) init();",
    "init();report();",
    "import 'observer'; init();"
  ]) {
    expect(() =>
      prepare(entry + statement + `export const cls=${read};`)
    ).toThrow(/closed, ordered/);
  }
  const source = entry + `init(); export const cls=${read};`;
  for (const receiver of [
    reads + ";export {palette}",
    reads.replace("return css", "report();return css")
  ]) {
    expect(() => prepare(source, writes, true, false, cell, receiver)).toThrow(
      /preset.js contains an unowned/
    );
  }
  for (const code of [
    'throw Error("opaque")',
    'import("other")',
    "consume(shared)",
    "shared.color=global.value"
  ]) {
    expect(() =>
      prepare(source, writes.replace('shared.color="blue"', code))
    ).toThrow(/effects.js contains an unowned/);
  }
});

it("resolves literal CommonJS requests and own exports in their require condition", () => {
  const source =
    'const {system:styles}=require("preset"); const {touch:init}=require("effects"); init();exports.cls=' +
    read +
    ";";
  const writer =
    'const {palette:data}=require("./cell.js");exports.touch=function(){data.color="blue"};';
  const reader =
    'const {palette}=require("./cell.js");const {css}=require("@mincho-js/css");exports.system={css(rule){return css({...rule,color:palette.color})}};';
  const providerPrefix = prepare(
    source,
    writer,
    true,
    false,
    'exports.palette={color:"red"};',
    reader,
    false,
    true
  );
  expect(providerPrefix?.operations).toEqual(["write", "publish"]);
  expect(providerPrefix?.sdkMode).toBe("require");
});

it("requires native input ownership for every inspected module", () => {
  expect(() =>
    prepare(
      entry + `init();export const cls=${read};`,
      writes,
      true,
      false,
      cell,
      reads,
      false,
      false,
      false
    )
  ).toThrow(/no matching native JS input/);
});

it("reports an opaque getter that can invoke the stock build-time factory", () => {
  const getter = reads.replace(
    "css(rule){return css",
    "get css(){return rule=>css"
  );
  expect(() =>
    prepare(
      entry + `init();export const cls=${read};`,
      writes,
      true,
      false,
      cell,
      getter
    )
  ).toThrow(/opaque authoring receiver/);
});

it("follows a selected method's local helper to the file-scope factory", () => {
  const preset = reads
    .replace(
      "export const system",
      "const apply = rule => css(rule); export const system"
    )
    .replace("return css(", "return apply(");
  expect(() =>
    prepare(
      entry + `init();export const cls=${read};`,
      writes,
      true,
      false,
      cell,
      preset
    )
  ).toThrow(/opaque authoring receiver/);
});

it("requires the selected SDK loader to return its installed bytes", () => {
  expect(() =>
    prepare(
      entry + `init();export const cls=${read};`,
      writes,
      true,
      false,
      cell,
      reads,
      false,
      false,
      true,
      { sdk: 'export const css = () => "other";' }
    )
  ).toThrow(/Cannot verify the selected CSS endpoint/);
});

it("follows a callable installed on a captured object before the reader runs", () => {
  const preset = reads
    .replace(
      "export const system",
      "const box = {}; box.apply = css; export const system"
    )
    .replace("return css(", "return box.apply(");
  expect(() =>
    prepare(
      entry + `init();export const cls=${read};`,
      writes,
      true,
      false,
      cell,
      preset
    )
  ).toThrow(/opaque authoring receiver/);
});

it("classifies the method selected by the loader at the same provider path", () => {
  const ordinary = 'export const system={css(){return "application"}}';
  const getter = reads.replace(
    "css(rule){return css",
    "get css(){return rule=>css"
  );
  const classify = (authored: string, reader: string) =>
    prepare(
      entry + `init();export const cls=${read};`,
      writes,
      true,
      false,
      cell,
      authored,
      false,
      false,
      true,
      { reader }
    );
  expect(classify(getter, ordinary)).toBeUndefined();
  expect(() => classify(ordinary, getter)).toThrow(/opaque authoring receiver/);
});

it("leaves a runtime-capable receiver to its existing extraction policy", () => {
  const preset =
    'import {palette} from "./cell.js";export const system={css(){return palette.color}};';
  expect(
    prepare(
      entry + `init();export const cls=${read};`,
      writes,
      true,
      false,
      cell,
      preset
    )
  ).toBeUndefined();
});

it("checks effects inside an earlier registered publication's arguments", () => {
  const source =
    entry +
    `export const first=styles.css({color:init()}); export const second=${read};`;
  expect(() => prepare(source)).toThrow(/closed, ordered/);
});

it("classifies the final direct CommonJS publication of the receiver", () => {
  const source =
    'const {system:styles}=require("preset"); const {touch:init}=require("effects"); init();exports.cls=' +
    read +
    ";";
  const imports =
    'const {palette}=require("./cell.js");const {css}=require("@mincho-js/css");';
  const stock =
    "exports.system={css(rule){return css({...rule,color:palette.color})}};";
  const ordinary = 'exports.system={css(){return "app-blue"}};';
  const classify = (reader: string) =>
    prepare(
      source,
      'const {palette}=require("./cell.js");exports.touch=function(){palette.color="blue"};',
      true,
      false,
      'exports.palette={color:"red"};',
      imports + reader,
      false,
      true
    );
  expect(classify(stock + ordinary)).toBeUndefined();
  expect(() => classify(ordinary + stock)).toThrow(UnsupportedProviderOrder);
  expect(classify(stock)?.operations).toEqual(["write", "publish"]);
});

it("preserves workspace method receiver, return and exception identity after init", () => {
  const source = entry + `init();export const cls=${read};`;
  const reader =
    'import {palette} from "./cell.js";export const system={css(){return palette.color}};';
  const preparedExtractCalls = prepareApplication(
    providerEnvironment(
      source,
      writes,
      true,
      false,
      cell,
      reader,
      false,
      false,
      false,
      { workspace: true }
    )
  );
  expect(preparedExtractCalls.providerPrefix).toBeUndefined();
  const { code, result } = babelTransform(source, { preparedExtractCalls });
  for (const throws of [false, true]) {
    const events: string[] = [];
    const token = {};
    const system = {
      css() {
        expect(this).toBe(system);
        events.push("method");
        if (throws) throw token;
        return "app-blue";
      }
    };
    const modules = {
      preset: { system },
      effects: { touch: () => events.push("init") }
    };
    const sheet = executeModule(result[1], modules);
    expect(events).toEqual([]);
    const run = () =>
      executeModule(code, { ...modules, [result[0]]: sheet }).cls;
    if (throws) {
      let thrown;
      try {
        run();
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBe(token);
    } else expect(run()).toBe("app-blue");
    expect(events).toEqual(["init", "method"]);
  }
});

it("retains a refresh diagnostic for a stock provider with an unowned writer", () => {
  const source = entry + `init();export const cls=${read};`;
  const environment = providerEnvironment(
    source,
    writes.replace('shared.color="blue"', 'report();shared.color="blue"')
  );
  let thrown;
  try {
    prepareApplication(environment);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ExtractCallsError);
  if (!(thrown instanceof ExtractCallsError))
    throw Error("Expected analysis diagnostic");
  expect(thrown.cause).toBeInstanceOf(UnsupportedProviderOrder);
  expect(thrown.requiresDiagnostic).toBe(true);
  expect(thrown.dependencies).toEqual(
    expect.arrayContaining([
      "/app/node_modules/provider/preset.js",
      "/app/node_modules/provider/effects.js"
    ])
  );
});
