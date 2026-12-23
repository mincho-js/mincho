import * as esbuild from "esbuild";
import { parse } from "@babel/parser";
import {
  internalLiteralData,
  internalEffectiveLoader as effectiveLoader,
  internalGetScriptLoader as getScriptLoader
} from "@mincho-js/integration";
import { dirname, isAbsolute, resolve as resolvePath } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  inputKey,
  type BuildInputSnapshot,
  type BuildPhase
} from "./buildInputSnapshot.js";
import { virtualCssFileFilter } from "@vanilla-extract/integration";
import { capturePhaseOptions } from "./phaseOptions.js";

// These native data loaders fall through Mincho's script handler. Their
// physical bytes are authoritative only after the host's loaders decline.
export function isDataFile(
  path: string,
  loaders: esbuild.BuildOptions["loader"],
  type?: string
) {
  const loader = type ?? effectiveLoader(path, loaders);
  return loader === "json" || loader === "text";
}

type Resolution = {
  args: esbuild.OnResolveArgs;
  result: esbuild.OnResolveResult;
  caller: boolean;
  nativeScript: boolean;
  nativePackage: boolean;
};

export function usesNativeScriptResolution(
  args: esbuild.OnResolveArgs,
  result: esbuild.OnResolveResult,
  loaders: esbuild.BuildOptions["loader"]
) {
  if (
    args.namespace !== "file" ||
    !result.path ||
    result.external ||
    result.namespace !== "file" ||
    result.suffix ||
    Object.keys(args.with).length
  )
    return false;
  const loader = getScriptLoader(result.path, loaders);
  return loader === "jsx" || loader === "tsx" || loader === "ts";
}
// Returning the result of resolve() as a plugin path discards the secondary
// package entry that esbuild may select at the end of the application scan.
export function usesNativePackageResolution(
  options: esbuild.BuildOptions,
  args: esbuild.ResolveOptions & { path: string },
  result: esbuild.OnResolveResult
) {
  return (
    (options.platform ?? "browser") === "browser" &&
    !options.mainFields &&
    (args.kind === "import-statement" || args.kind === "dynamic-import") &&
    args.namespace === "file" &&
    !!args.importer &&
    !!args.resolveDir &&
    !!result.path &&
    result.namespace === "file" &&
    !result.external &&
    result.pluginData == null &&
    // An ordinary direct file cannot be a package directory.
    !(
      resolvePath(args.resolveDir, args.path) === result.path &&
      (isAbsolute(args.path) || /^\.{1,2}[/\\]/.test(args.path))
    )
  );
}

type Load = {
  args: esbuild.OnLoadArgs;
  result: esbuild.OnLoadResult;
  caller: boolean;
};

const attributes = (value: Record<string, string>) =>
  Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const edgeKey = (a: esbuild.ResolveOptions & { path: string }) =>
  JSON.stringify([
    a.namespace ?? "",
    a.importer ?? "",
    a.resolveDir ?? "",
    a.path,
    a.kind,
    attributes(a.with ?? {})
  ]);

function targetKey({ args, result }: Resolution) {
  return inputKey({
    namespace: result.namespace || "file",
    path: result.path!,
    suffix: result.suffix ?? "",
    with: args.with,
    pluginData: result.pluginData
  });
}

export function staticImports(source: string) {
  try {
    const { body } = parse(source, {
      sourceType: "module",
      plugins: ["typescript", "jsx", "importAttributes"]
    }).program;
    return new Set(
      body.flatMap((node) =>
        (node.type === "ImportDeclaration" ||
          node.type === "ExportNamedDeclaration" ||
          node.type === "ExportAllDeclaration") &&
        node.source
          ? [node.source.value]
          : []
      )
    );
  } catch {
    return;
  }
}

// These leaves have the same exported values in the application's loader and
// the isolated CSS evaluator. Arbitrary executable modules can observe the
// child environment or run application initialization a second time.
export function dataModule({ loader = "js", contents }: esbuild.OnLoadResult) {
  if (loader === "json" || loader === "text") return "leaf";
  if (
    loader !== "js" &&
    loader !== "ts" &&
    loader !== "jsx" &&
    loader !== "tsx"
  )
    return false;
  const source =
    typeof contents === "string"
      ? contents
      : new TextDecoder().decode(contents);
  let body;
  try {
    body = parse(source, {
      sourceType: "module",
      plugins: [
        "importAttributes",
        ...(loader === "ts" || loader === "tsx" ? ["typescript" as const] : [])
      ]
    }).program.body;
  } catch {
    return false;
  }
  let barrel = false;
  const imports = new Set<string>();
  const forwarded = new Set<string>();
  const data = body.every((node) => {
    if (node.type === "ImportDeclaration") {
      if (!node.specifiers.length || node.importKind === "type") return false;
      for (const spec of node.specifiers) imports.add(spec.local.name);
      return true;
    }
    if (
      node.type === "ExportNamedDeclaration" &&
      !node.source &&
      !node.declaration
    ) {
      barrel = true;
      return node.specifiers.every((spec) => {
        if (spec.type !== "ExportSpecifier") return false;
        forwarded.add(spec.local.name);
        return true;
      });
    }
    if (
      node.type === "ExportAllDeclaration" ||
      (node.type === "ExportNamedDeclaration" && node.source)
    ) {
      barrel = true;
      return true;
    }
    if (node.type !== "ExportNamedDeclaration") return false;
    const decl = node.declaration;
    return (
      decl?.type === "VariableDeclaration" &&
      decl.kind === "const" &&
      decl.declarations.every(
        ({ id, init }) =>
          id.type === "Identifier" && internalLiteralData(init, true)
      )
    );
  });
  // Only a closed import/export forwarding list is a transparent barrel.
  if (
    imports.size !== forwarded.size ||
    [...imports].some((name) => !forwarded.has(name))
  )
    return false;
  return data && (barrel ? "barrel" : "leaf");
}

/** One native wrapper phase. Never manufacture a load or call a caller hook. */
export class WrapperInputs {
  constructor(private readonly snapshot: BuildInputSnapshot) {}

  private captured?: ReturnType<typeof capturePhaseOptions>;

  capture(host: esbuild.BuildOptions) {
    if (this.captured) throw new Error("Already captured Mincho phase options");
    return (this.captured = capturePhaseOptions(host));
  }

  get options() {
    if (!this.captured) throw new Error("Missing Mincho phase options");
    return this.captured;
  }

  private compiledSidecar = false;
  readonly analysisProbe = Object.freeze({});
  private readonly loads = new Map<string, Load>();
  private readonly edges = new Map<string, Map<unknown, Resolution | null>>();
  private readonly owners = new Map<string, Set<unknown>>();
  private readonly retainedEdges = new Map<string, Resolution[]>();
  private readonly callerDispatch = new Map<string, (() => void)[] | null>();
  private readonly inlineInputs = new Map<string, Set<string>>();
  private readonly queries = new Set<{ key: string; data: unknown }>();
  readonly shell: esbuild.OnLoadResult = {
    contents: "module.exports = {};",
    loader: "js"
  };
  private readonly deferred = new Map<
    string,
    { args: esbuild.OnLoadArgs; compile: () => Promise<esbuild.OnLoadResult> }
  >();
  private scanning = true;
  finalizing = false;
  readonly nativeDataUrls = new Set<string>();
  readonly loadFilters: esbuild.OnLoadOptions[] = [];
  readonly resolveFilters: esbuild.OnResolveOptions[] = [];

  // A resolver can probe another import with the owner's opaque data and
  // discard the answer. Such a lookup schedules no native onLoad to wait for.
  resolveForCaller(
    resolve: esbuild.PluginBuild["resolve"],
    path: string,
    options?: esbuild.ResolveOptions
  ) {
    const result = resolve(path, options);
    if (
      !options?.importer ||
      !this.owners.get(options.importer)?.has(options.pluginData)
    )
      return result;
    const query = {
      key: edgeKey({
        ...options,
        path,
        // esbuild cleans resolveDir before dispatching its resolver hooks.
        resolveDir: options.resolveDir && resolvePath(options.resolveDir)
      }),
      data: options.pluginData
    };
    this.queries.add(query);
    return result.finally(() => {
      this.queries.delete(query);
    });
  }

  // A sidecar and a retained application import can load concurrently. Only
  // native dispatch can tell us that all earlier loaders declined this file.
  endCallerDispatch(key: string) {
    const waiting = this.callerDispatch.get(key);
    if (waiting === null) return;
    this.callerDispatch.set(key, null);
    for (const resume of waiting ?? []) resume();
  }

  private waitForCallerDispatch(edge: Resolution) {
    const key = targetKey(edge);
    const waiting = this.callerDispatch.get(key);
    if (waiting === null) return;
    return new Promise<void>((resume) => {
      if (waiting) waiting.push(resume);
      else this.callerDispatch.set(key, [resume]);
    });
  }

  load(
    args: esbuild.OnLoadArgs,
    result: esbuild.OnLoadResult,
    caller: boolean
  ) {
    if (result.contents === undefined || result.errors?.length) return;
    this.loads.set(inputKey(args), {
      args,
      result: {
        ...result,
        watchFiles: result.watchFiles?.slice(),
        watchDirs: result.watchDirs?.slice(),
        contents:
          typeof result.contents === "string"
            ? result.contents
            : new Uint8Array(result.contents)
      },
      caller
    });
    if (!caller && result.pluginData?.mainFilePath === args.path) {
      const origins = this.owners.get(args.path) ?? new Set<unknown>();
      origins.add(result.pluginData);
      this.owners.set(args.path, origins);
    }
  }

  resolve(
    args: esbuild.OnResolveArgs,
    result: esbuild.OnResolveResult,
    caller: boolean,
    options: esbuild.BuildOptions
  ) {
    if ((!result.external && !result.path) || result.errors?.length) return;
    const key = edgeKey(args);
    if (
      this.queries.size &&
      Array.from(this.queries).some(
        (q) => q.key === key && q.data === args.pluginData
      )
    )
      return;
    const group = this.edges.get(key) ?? new Map<unknown, Resolution | null>();
    const edge = {
      args,
      caller,
      nativeScript:
        !caller && usesNativeScriptResolution(args, result, options.loader),
      nativePackage:
        !caller && usesNativePackageResolution(options, args, result),
      result: {
        ...result,
        watchFiles: result.watchFiles?.slice(),
        watchDirs: result.watchDirs?.slice()
      }
    };
    const previous = group.get(args.pluginData);
    // A lookup made by a plugin may share the outer arguments. Only reuse an
    // unambiguous result, keeping application data opaque and by identity.
    const stable =
      previous === undefined ||
      (previous !== null &&
        previous.result.path === result.path &&
        previous.result.namespace === result.namespace &&
        previous.result.suffix === result.suffix &&
        previous.result.external === result.external &&
        previous.result.sideEffects === result.sideEffects &&
        Object.is(previous.result.pluginData, result.pluginData));
    group.set(args.pluginData, stable ? edge : null);
    this.edges.set(key, group);
    if (
      !result.external &&
      this.owners.get(args.importer)?.has(args.pluginData) &&
      (caller ||
        (args.namespace === "file" &&
          args.kind === "import-statement" &&
          (result.namespace || "file") === "file" &&
          isAbsolute(result.path!) &&
          (getScriptLoader(result.path!, options.loader) ||
            isDataFile(result.path!, options.loader, args.with.type))))
    ) {
      const edges = this.retainedEdges.get(args.importer) ?? [];
      edges.push(edge);
      this.retainedEdges.set(args.importer, edges);
    }
  }

  private ownerEdge(args: esbuild.OnResolveArgs) {
    const origins = this.owners.get(args.importer);
    const selections = this.edges.get(edgeKey(args));
    if (!origins || !selections) return;
    if (origins.size !== 1)
      throw new Error("Ambiguous wrapper input from " + args.importer);
    const [data] = origins;
    const edge = selections.get(data);
    if (edge === null)
      throw new Error("Ambiguous wrapper resolution for " + args.path);
    return edge;
  }

  selection(args: esbuild.OnResolveArgs) {
    if (this.owners.get(args.importer)?.size !== 1) return;
    const edge = this.ownerEdge(args);
    if (!edge) return;
    const result = edge.result;
    return {
      path: result.path ?? args.path,
      namespace: result.namespace || "file",
      suffix: result.suffix ?? "",
      pluginData: result.pluginData,
      external: result.external ?? false,
      sideEffects: result.sideEffects,
      nativeJsx: edge.nativeScript,
      nativePackage: edge.nativePackage,
      errors: []
    };
  }

  async collect(
    args: esbuild.OnLoadArgs,
    owner: string,
    source: string,
    compile: () => Promise<esbuild.OnLoadResult>
  ) {
    const edges = this.retainedEdges.get(owner);
    if (!edges?.length || !this.loadFilters.length || !this.scanning)
      return compile();
    // Restrict staging to a real retained import used by this generated
    // sidecar. All other extraction stays on the ordinary native path.
    const requested = staticImports(source);
    if (!requested) return compile();
    const matching = edges.filter((edge) => requested.has(edge.args.path));
    if (!matching.length) return compile();
    if (!matching.some((edge) => edge.caller)) {
      await Promise.all(
        matching.map((edge) => this.waitForCallerDispatch(edge))
      );
      const accepted = matching.filter(
        (edge) => this.loads.get(targetKey(edge))?.caller
      );
      // Caller dispatch can finish before the physical script load. Its
      // snapshot only decides whether to wait for the graph. The child uses
      // the completed native load and its own outgoing resolution records.
      let barrel = false;
      for (const edge of matching) {
        const load = this.loads.get(targetKey(edge));
        if (load?.caller) continue;
        const path = edge.result.path!;
        const result = load?.result ?? {
          contents: await this.snapshot.readFile(path),
          loader: effectiveLoader(path)
        };
        if (dataModule(result) === "barrel") {
          barrel = true;
          break;
        }
      }
      if (!barrel && !accepted.length) return compile();
      // Literal leaves need no child edge from a later native scan. Compile
      // in place so the application sees its normal generated CSS callbacks.
      if (
        !barrel &&
        accepted.every(
          (edge) =>
            dataModule(this.loads.get(targetKey(edge))!.result) === "leaf"
        )
      ) {
        this.inlineInputs.set(
          args.path,
          new Set(accepted.map((edge) => edgeKey(edge.args)))
        );
        return compile();
      }
    }
    if (this.deferred.has(args.path) || this.owners.get(owner)?.size !== 1)
      throw new Error("Ambiguous extracted module for " + owner);
    this.deferred.set(args.path, { args, compile });
    return this.shell;
  }

  preparing(path: string) {
    return this.scanning && this.deferred.has(path);
  }

  /** Feed the child's scanner the accepted input, with its own selected children. */
  child(owner: string, sidecar: string): esbuild.Plugin | undefined {
    this.compiledSidecar = true;
    const edges = this.retainedEdges.get(owner);
    const inline = this.inlineInputs.get(sidecar);
    if (
      !edges?.length ||
      (!inline && (this.scanning || !this.deferred.has(sidecar)))
    )
      return;
    const ns = "mincho-wrapper-input";
    const instances = new Map<string, Load>();
    const barrels = new Map<string, Load>();
    const select = (edge: Resolution) => {
      if (edge.result.external)
        throw new Error(
          "Cannot evaluate external wrapper dependency " + edge.args.path
        );
      if (edge.result.path === owner || this.deferred.has(edge.result.path!))
        throw new Error(
          "Circular wrapper CSS dependency from " +
            edge.args.importer +
            " to " +
            edge.result.path
        );
      const key = targetKey(edge);
      const loaded = this.loads.get(key);
      if (!loaded)
        throw new Error(
          "Missing accepted wrapper input for " +
            edge.args.path +
            " from " +
            edge.args.importer
        );
      if (!instances.has(key) && !dataModule(loaded.result))
        throw new Error(
          "Cannot evaluate executable wrapper dependency " + edge.result.path
        );
      instances.set(key, loaded);
      return {
        path: key,
        namespace: ns,
        sideEffects: edge.result.sideEffects,
        watchFiles: edge.result.watchFiles,
        watchDirs: edge.result.watchDirs
      };
    };
    return {
      name: "mincho:accepted-wrapper-input",
      setup: (build) => {
        build.onResolve({ filter: /.*/, namespace: "file" }, (args) => {
          const barrel = barrels.get(args.importer);
          if (args.importer !== sidecar && !barrel) return;
          const edge = barrel
            ? this.edges.get(edgeKey(args))?.get(barrel.result.pluginData)
            : this.ownerEdge({ ...args, importer: owner });
          if (edge === null)
            throw new Error("Ambiguous wrapper resolution for " + args.path);
          if (!edge || edge.result.external) return;
          if (inline && !inline.has(edgeKey(edge.args))) return;
          // Another spelling can point to the very same module, including a
          // native edge without pluginData. Reuse the one actual winning load.
          const load = this.loads.get(targetKey(edge));
          if (load?.caller) return select(edge);
          // Keep native barrels in the file namespace. Only a caller-supplied
          // descendant must pass the isolated data-module check.
          if (load && dataModule(load.result) === "barrel") {
            const previous = barrels.get(load.args.path);
            if (previous && previous !== load)
              throw new Error("Ambiguous wrapper input from " + load.args.path);
            barrels.set(load.args.path, load);
          }
          return;
        });
        build.onLoad({ filter: /.*/, namespace: "file" }, (args) => {
          if (!inline && this.loads.get(inputKey(args))?.caller)
            throw new Error("Missing accepted wrapper edge for " + args.path);
          return undefined;
        });
        build.onLoad({ filter: /.*/, namespace: ns }, (args) => {
          const { result } = instances.get(args.path)!;
          const loader = result.loader ?? "js";

          return {
            contents: result.contents,
            loader,
            resolveDir: result.resolveDir,
            watchFiles: result.watchFiles,
            watchDirs: result.watchDirs
          };
        });
        build.onResolve({ filter: /.*/, namespace: ns }, (args) => {
          const input = instances.get(args.importer)!;
          const key = edgeKey({
            ...args,
            namespace: input.args.namespace,
            importer: input.args.path,
            resolveDir:
              input.result.resolveDir ||
              (input.args.namespace === "file" ? dirname(input.args.path) : "")
          });
          const edge = this.edges.get(key)?.get(input.result.pluginData);
          if (!edge)
            throw new Error(
              "Missing accepted wrapper edge for " +
                args.path +
                " from " +
                input.args.path
            );
          return select(edge);
        });
      }
    };
  }

  async finish(
    result: esbuild.BuildResult,
    phase: BuildPhase,
    css: esbuild.Plugin,
    finishLoad: (
      args: esbuild.OnLoadArgs,
      result: esbuild.OnLoadResult
    ) => Promise<esbuild.OnLoadResult | null | undefined>
  ) {
    // Never expose the collection outputs, even to a caller observing a
    // failed build. esbuild invokes onEnd callbacks in registration order.
    if (this.deferred.size) {
      result.outputFiles = undefined;
      result.metafile = undefined;
      this.scanning = false;
    }
    if (result.errors.length) return;
    const options = this.options;
    // Native results also contain generated names. Only the supplied subset
    // can be checked, before relinking replaces the collection result.
    if ((this.compiledSidecar || this.deferred.size) && options.mangleProps) {
      const native = result.mangleCache;
      for (const key in options.mangleCache) {
        if (
          native &&
          Object.hasOwn(native, key) &&
          native[key] === options.mangleCache[key]
        )
          continue;
        result.outputFiles = undefined;
        result.metafile = undefined;
        throw new Error(
          `Mincho ${phase} mangleCache conflicts with native collection for ${JSON.stringify(key)}`
        );
      }
    }
    if (!this.deferred.size) return;
    this.finalizing = true;
    try {
      for (const { args, compile } of this.deferred.values()) {
        const loaded = await finishLoad(args, await compile());
        if (!loaded || loaded.contents === undefined || loaded.errors?.length) {
          if (loaded?.errors?.length) return { errors: loaded.errors };
          throw new Error("Missing extracted CSS module " + args.path);
        }
        this.load(args, loaded, false);
      }
      const unknown = (path: string) => {
        throw new Error("Cannot link an unobserved wrapper input: " + path);
      };
      const inputs: esbuild.Plugin = {
        name: "mincho:wrapper-link",
        setup: (build) => {
          const resolution = (args: esbuild.OnResolveArgs) =>
            this.edges.get(edgeKey(args))?.get(args.pluginData);
          const native = (edge: Resolution | null | undefined) =>
            edge?.nativeScript || edge?.nativePackage;
          build.onResolve({ filter: /.*/ }, (args) => {
            const edge = resolution(args);
            if (edge === null) return unknown(args.path);
            if (native(edge)) return;
            return edge?.result;
          });
          build.onLoad(
            { filter: /.*/ },
            (args) => this.loads.get(inputKey(args))?.result
          );
          // Let esbuild match the actual registered filters. A newly introduced
          // edge may not bypass (or re-invoke) an application callback.
          for (const filter of this.resolveFilters)
            build.onResolve(filter, (args) =>
              native(resolution(args)) ? undefined : unknown(args.path)
            );
          for (const filter of this.loadFilters)
            build.onLoad(filter, (args) =>
              this.nativeDataUrls.has(inputKey(args))
                ? undefined
                : unknown(args.path)
            );
          build.onResolve({ filter: /.*/ }, (args) => {
            if (native(resolution(args))) return;
            if (
              args.namespace === "extracted-css" &&
              (args.path.startsWith("mincho-css-import:") ||
                virtualCssFileFilter.test(args.path))
            )
              return;
            return unknown(args.path);
          });
          build.onLoad({ filter: /.*/, namespace: "file" }, (args) =>
            unknown(args.path)
          );
        }
      };
      const linked = await esbuild.build({
        ...options,
        plugins: [inputs, css],
        write: false,
        metafile: true
      });
      result.outputFiles = linked.outputFiles;
      result.metafile = linked.metafile;
      result.mangleCache = linked.mangleCache;
      // Preserve the multiplicity of warnings while merging the two native scans.
      const originalWarnings = [...result.warnings];
      for (const warning of linked.warnings) {
        const prior = originalWarnings.findIndex(
          (w) =>
            w.text === warning.text &&
            w.id === warning.id &&
            w.pluginName === warning.pluginName &&
            isDeepStrictEqual(w.location, warning.location) &&
            isDeepStrictEqual(w.notes, warning.notes) &&
            Object.is(w.detail, warning.detail)
        );
        if (prior < 0) result.warnings.push(warning);
        else originalWarnings.splice(prior, 1);
      }
    } finally {
      this.finalizing = false;
    }
  }
}
