import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { transformSync } from "esbuild";
import type { BabelOptions } from "../babel.js";

const issuer = createRequire(join(process.cwd(), "package.json"));
const stylePackage = "@vanilla-extract/css";
const sdkFile = issuer.resolve(stylePackage);
const sdk = createRequire(sdkFile);
const {
  setFileScope,
  endFileScope
}: typeof import("@vanilla-extract/css/fileScope") = sdk(
  stylePackage + "/fileScope"
);
const adapter: typeof import("@vanilla-extract/css/adapter") = sdk(
  stylePackage + "/adapter"
);
const { transformCss }: typeof import("@vanilla-extract/css/transformCss") =
  sdk(stylePackage + "/transformCss");

export function registrationFixture(files: Record<string, string>) {
  const id = (specifier: string) =>
    specifier.startsWith("./") ? "/virtual/" + specifier.slice(2) : specifier;
  const provider: NonNullable<BabelOptions["staticCssEvalSourceProvider"]> = {
    resolve(_importer, source) {
      if (source === stylePackage) return { id: sdkFile };
      return Object.hasOwn(files, id(source)) ? { id: id(source) } : null;
    },
    load(file) {
      return Object.hasOwn(files, file) ? { source: files[file]! } : null;
    }
  };
  const runtime: NonNullable<BabelOptions["consumerRuntimeSource"]> = (
    file
  ) => {
    const source =
      files[file] ??
      (file === sdkFile
        ? (files[stylePackage] ?? readFileSync(file, "utf8"))
        : undefined);
    if (source === undefined) return undefined;
    const sourceHash = createHash("sha256").update(source).digest("hex");
    return { source, sourceHash, version: sourceHash, watchFiles: [file] };
  };
  // Build and application each link their own module instances. Share only
  // the serialized sidecar exports with the application.
  function graph(
    events: string[],
    modules: Record<string, unknown> = {},
    sealed?: () => void
  ) {
    const instances = new Map(Object.entries(modules));
    function load(source: string): unknown {
      const file = id(source);
      if (instances.has(file)) return instances.get(file);
      if (!Object.hasOwn(files, file)) return issuer(source);
      events.push(file);
      const module = { exports: {} };
      instances.set(file, module.exports);
      execute(files[file]!, module);
      instances.set(file, module.exports);
      return module.exports;
    }
    function execute(
      source: string,
      module: { exports: Record<string, unknown> } = { exports: {} }
    ) {
      // This fixture executes TSX through esbuild in both module graphs.
      const loader = "tsx";
      const { code } = transformSync(source, {
        loader,
        target: "es2020",
        format: "cjs",
        tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
        jsxFactory: "React.createElement"
      });
      new Function(
        "require",
        "module",
        "exports",
        "React",
        "events",
        "sealed",
        code
      )(load, module, module.exports, issuer("react"), events, sealed);
      return module.exports;
    }
    return execute;
  }
  function sheet(source: string, events: string[]) {
    const cssObjs: Parameters<typeof transformCss>[0]["cssObjs"] = [];
    const localClassNames: string[] = [];
    adapter.setAdapter({
      appendCss(rule) {
        cssObjs.push(rule);
      },
      registerClassName(name) {
        localClassNames.push(name);
      },
      registerComposition() {},
      markCompositionUsed() {},
      onEndFileScope() {},
      getIdentOption: () => "short"
    });
    try {
      setFileScope("order.css.ts", "fixture");
      try {
        const values = graph(events)(source);
        const css = transformCss({
          cssObjs,
          localClassNames,
          composedClassLists: []
        }).join("\n");
        return { values, css };
      } finally {
        endFileScope();
      }
    } finally {
      adapter.removeAdapter();
    }
  }
  return { provider, runtime, graph, sheet };
}
