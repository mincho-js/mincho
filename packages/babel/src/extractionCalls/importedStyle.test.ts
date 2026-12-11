import { executeModule } from "../testUtils/executeModule.js";
import { babelTransform } from "../testUtils/plugin.js";
import { expect, it } from "vitest";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  createModuleGraph,
  parseModuleProgram,
  type ModuleGraphFlow
} from "../moduleGraph.js";
import { projectImportedStyle } from "./importedStyle.js";
import { prepareFlatProviderOrder } from "./flatProviderOrder.js";
import { UnsupportedProviderOrder } from "./types.js";

function* fixtureResult<T>(value: T): ModuleGraphFlow<T> {
  return yield* {
    [Symbol.iterator](): Iterator<never, T> {
      return { next: () => ({ done: true, value }) };
    }
  };
}

it.each([
  ["", 'export const palette={color:"red"}'],
  [
    'import type {T} from "types"; export type {U} from "other-types";',
    'export const palette={color:"red"}'
  ],
  ["", 'export {palette};const palette={color:"red"};'],
  ["", 'const palette={color:"red"};export {palette};']
])(
  "projects the initialized live palette after its writer (%s %s)",
  (types, palette) => {
    const owner = {
      id: "owner",
      program: parseModuleProgram(
        "owner.ts",
        types +
          'import "writer";import {swatch} from "provider";export const cls=swatch();'
      )
    };
    const provider = {
      id: "provider",
      program: parseModuleProgram(
        "provider.ts",
        types +
          'import {palette} from "palette";import {style} from "sdk";export function swatch(){return style({color:palette.color})}'
      )
    };
    const programs = new Map([
      ["provider", provider.program],
      ["palette", parseModuleProgram("palette.ts", palette)],
      [
        "writer",
        parseModuleProgram(
          "writer.ts",
          'import {palette} from "palette";palette.color="blue";'
        )
      ]
    ]);
    const decl = provider.program.get("body").at(-1);
    const factory = decl?.isExportNamedDeclaration() && decl.get("declaration");
    if (!factory || !factory.isFunctionDeclaration())
      throw Error("missing factory");
    const ret = factory.get("body").get("body")[0];
    const call = ret?.isReturnStatement() && ret.get("argument");
    if (!call || !call.isCallExpression()) throw Error("missing publication");
    const requests: string[] = [];
    const output = projectImportedStyle(
      owner,
      provider,
      "provider",
      "swatch",
      factory,
      call,
      { source: "sdk", id: "sdk" },
      (_id, source) => {
        requests.push(source);
        return fixtureResult(source);
      },
      (id) => fixtureResult(programs.get(id)),
      false
    ).next();
    expect(output.done).toBe(true);
    if (!output.done) throw Error("unexpected request");
    expect(output.value?.inputs.sort()).toEqual([
      "palette",
      "provider",
      "writer"
    ]);
    expect(output.value?.rule.properties).toMatchObject([
      { key: { name: "color" }, value: { value: "blue" } }
    ]);
    expect(requests).not.toContain("types");
    expect(requests).not.toContain("other-types");
  }
);

it.each([
  ["palette", "color:current(),zIndex:palette.length"],
  ["palette", "fontFamily:palette.name,color:current()"],
  ["current", "zIndex:palette.length,color:current()"]
])("rejects a shadowed %s in a mixed style rule (%s)", (name, fields) => {
  const owner = {
    id: "owner",
    program: parseModuleProgram(
      "owner.js",
      'import "data";import {chip} from "provider";export const cls=chip();'
    )
  };
  const provider = {
    id: "provider",
    program: parseModuleProgram(
      "provider.js",
      `import {style} from "sdk";import {palette,current} from "data";
       export const chip=function ${name}(){return style({${fields}})};`
    )
  };
  const data = parseModuleProgram(
    "data.js",
    'export const palette={length:7,name:"serif"};export const current=()=>"blue";'
  );
  const chip = provider.program.scope.getOwnBinding("chip")?.path;
  const factory = chip?.isVariableDeclarator() && chip.get("init");
  if (!factory || !factory.isFunctionExpression()) throw Error("missing chip");
  const ret = factory.get("body").get("body")[0];
  const call = ret?.isReturnStatement() && ret.get("argument");
  if (!call || !call.isCallExpression()) throw Error("missing style call");
  const projection = projectImportedStyle(
    owner,
    provider,
    "provider",
    "chip",
    factory,
    call,
    { source: "sdk", id: "sdk" },
    (_id, source) => fixtureResult(source),
    (id) => fixtureResult(id === "provider" ? provider.program : data),
    false
  );
  expect(() => projection.next()).toThrow(
    expect.objectContaining({
      constructor: UnsupportedProviderOrder,
      message: expect.stringContaining("unproven own-data read of " + name)
    })
  );
});

it.each([
  ["/provider.ts", "build-only"],
  ["/replacement.ts", "ordinary"],
  [null, "build-only"]
])(
  "classifies a selected provider ID without executable bytes (%s)",
  (runtimeId, expected) => {
    const sourceOwner =
      'import {make} from "./provider";import {init} from "writer"; init();export const cls=make({color:"red"});';
    const owner = {
      id: "/owner.ts",
      program: parseModuleProgram("/owner.ts", sourceOwner)
    };
    const authoring = createModuleGraph();
    const consumer = createModuleGraph({ loadPurpose: "consumer-runtime" });
    const source =
      'import {style} from "@vanilla-extract/css";export function make(rule){return style(rule)}';
    authoring.modules.set("/provider.ts", {
      id: "/provider.ts",
      source,
      program: parseModuleProgram("/provider.ts", source)
    });
    const sdk = createRequire(join(process.cwd(), "package.json"))
      .resolve("@vanilla-extract/css")
      .replaceAll("\\", "/");
    const flow = prepareFlatProviderOrder(
      owner,
      new Map([["./provider", new Set(["make"])]]),
      new Map(),
      new Set(),
      false,
      "open",
      authoring,
      consumer,
      parseModuleProgram
    );
    let step = flow.next();
    while (!step.done) {
      const req = step.value;
      step = flow.next(
        req.kind !== "resolve"
          ? null
          : req.source === "@vanilla-extract/css"
            ? sdk
            : req.purpose === "consumer-runtime"
              ? runtimeId
              : "/provider.ts"
      );
    }
    expect(step.value?.providers["./provider"]?.make).toBe(expected);
    if (runtimeId === "/replacement.ts") {
      const { code, result } = babelTransform(sourceOwner, {
        preparedExtractCalls: {
          imports: { "./provider": ["make"] },
          protectedFunctions: [],
          localBindings: [],
          dependencies: [],
          resolvedSources: {
            import: { "./provider": runtimeId, writer: "/writer.ts" },
            require: {}
          },
          fingerprint: "selected-provider",
          flatProviderOrder: step.value
        }
      });
      const events: string[] = [];
      let color = "red";
      const modules = {
        writer: {
          init() {
            events.push("init");
            color = "blue";
          }
        },
        "./provider": {
          make() {
            events.push("replacement");
            return "cls-" + color;
          }
        }
      };
      const sheet = executeModule(result[1], modules);
      expect(events).toEqual([]);
      expect(executeModule(code, { ...modules, [result[0]]: sheet }).cls).toBe(
        "cls-blue"
      );
      expect(events).toEqual(["init", "replacement"]);
    }
  }
);
