import remappingImport, { type SourceMapInput } from "@ampproject/remapping";
import { parse } from "@babel/parser";
import {
  getDefineRulesPackageStyleSpecifiers,
  mergeDefineRulesPackageGraphs,
  type DefineRulesPackageGraph
} from "@mincho-js/integration";
import * as esbuild from "esbuild";
import {
  WrapperInputs,
  usesNativeScriptResolution,
  usesNativePackageResolution
} from "./wrapperInputs.js";
import MagicString from "magic-string";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BuildInputSnapshot,
  cssReplayResolutionKey,
  effectiveLoader,
  inputKey,
  observeLoad,
  setBuildTransaction,
  type BuildPhase,
  type BuildTransaction
} from "./buildInputSnapshot.js";
import {
  minchoEsbuildPlugins,
  type MinchoEsbuildPluginOptions
} from "./plugin.js";
import { publishOutputs } from "./publish.js";
import {
  emitSharedCss,
  staleCssSharingOutputs,
  type MinchoCssManifest
} from "./cssSharing.js";
import { appendInlineSourceMap } from "./inlineSourceMap.js";

type Remapper = (
  maps: SourceMapInput[],
  loader: () => null
) => { toString(): string };

// This package exports a callable CommonJS value. NodeNext's two declaration
// modes disagree on whether its default import is the function or a namespace.
function getRemapper(value: unknown): Remapper {
  if (typeof value === "function") return value as Remapper;
  if (
    value &&
    typeof value === "object" &&
    "default" in value &&
    typeof value.default === "function"
  )
    return value.default as Remapper;

  throw new Error("Invalid remapping module export");
}

const remapping = getRemapper(remappingImport);

export interface BuildWithMinchoOptions extends Omit<
  esbuild.BuildOptions,
  "plugins"
> {
  mincho?: MinchoEsbuildPluginOptions;

  /** Return fresh plugins. Analysis must have no publishing side effects. */
  plugins?: (phase: BuildPhase) => esbuild.Plugin[];
}

interface Pass {
  result: esbuild.BuildResult & {
    metafile: esbuild.Metafile;
    outputFiles: esbuild.OutputFile[];
  };
  transaction: BuildTransaction;
  cwd: string;
}

export interface BuildWithMinchoResult extends esbuild.BuildResult {
  /** Load each entry's CSS list in order instead of its fallback cssBundle. */
  minchoCssManifest?: MinchoCssManifest;
}

/** One-shot native build with a second linking pass when ordered CSS requires it. */
export async function buildWithMincho(
  options: BuildWithMinchoOptions
): Promise<BuildWithMinchoResult> {
  const { mincho, plugins, ...nativeOptions } = options;
  const explicitSharing = mincho?.experimental?.cssChunkSharing;
  const sharingOptions = explicitSharing ?? false;

  if (
    nativeOptions.write !== false &&
    !nativeOptions.outdir &&
    !nativeOptions.outfile
  )
    throw new Error(
      "buildWithMincho requires outdir or outfile when write is enabled."
    );
  if (nativeOptions.bundle === false)
    throw new Error("buildWithMincho requires bundle: true.");

  const snapshot = new BuildInputSnapshot();
  const cwd = nativeOptions.absWorkingDir ?? process.cwd();

  if (nativeOptions.tsconfig)
    await snapshot.trackConfiguration(resolve(cwd, nativeOptions.tsconfig));

  const run = async (
    phase: BuildPhase,
    preludes: Map<string, string[]>
  ): Promise<Pass> => {
    const transaction: BuildTransaction = {
      ...(!plugins && { onlyMinchoPlugins: true as const }),
      ...(plugins && { wrapperInputs: new WrapperInputs(snapshot) }),
      phase,
      snapshot,
      graphs: new Map(),
      styles: new Map(),
      ...(phase === "emit" && sharingOptions
        ? { cssReplay: { inputs: new Map(), resolutions: new Map() } }
        : {})
    };

    const pairedPlugins = minchoEsbuildPlugins({
      ...mincho,
      optimizationMode: mincho?.optimizationMode ?? "production"
    });
    const observer = createObserver(
      transaction,
      preludes,
      nativeOptions,
      pairedPlugins[1]!
    );
    const result = await esbuild.build({
      ...structuredClone(nativeOptions),
      bundle: true,
      write: false,
      metafile: true,
      plugins: [
        {
          name: "mincho-transaction",

          setup(build) {
            setBuildTransaction(build.initialOptions, transaction);
            const inputs = transaction.wrapperInputs;
            if (inputs) {
              // esbuild awaits setup and validates options before dispatching
              // starts in registration order. Capture before any caller runs.
              build.onStart(() =>
                observer.start(inputs.capture(build.initialOptions))
              );
              build.onEnd(observer.finish);
            }
          }
        },
        ...(plugins?.(phase) ?? []).map((plugin) =>
          observer.wrap(plugin, false)
        ),
        ...pairedPlugins.map((plugin) => observer.wrap(plugin, true)),
        observer.fallback
      ]
    });

    return { result, transaction, cwd: observer.getWorkingDirectory() };
  };

  const analyzed = await run("analyze", new Map());
  const preludes = planPreludes(analyzed, analyzed.cwd);
  // Without ordered imports, sharing replay, or caller-owned phase hooks, the
  // analyzed native output is already final. Snapshot validation still runs.
  const reuseAnalysis =
    !plugins &&
    !sharingOptions &&
    [...preludes.values()].every((imports) => imports.length === 0);
  const emitted = reuseAnalysis ? analyzed : await run("emit", preludes);

  assertSameGraphs(analyzed.transaction.graphs, emitted.transaction.graphs);
  assertSameNativeInputs(analyzed.result.metafile, emitted.result.metafile);

  const emittedPlan = planPreludes(emitted, emitted.cwd);

  for (const [id, ordered] of preludes) {
    if (JSON.stringify(emittedPlan.get(id)) !== JSON.stringify(ordered))
      throw new Error(`Mincho CSS graph changed between passes: ${id}`);
  }

  const sharing = await emitSharedCss(
    emitted.result,
    emitted.transaction,
    nativeOptions,
    emitted.cwd,
    sharingOptions,
    explicitSharing !== undefined
  );

  await snapshot.validate(!reuseAnalysis);
  await emitted.transaction.cssSharingDiagnostics?.flush();

  if (nativeOptions.write !== false) {
    const obsolete = sharing
      ? []
      : await staleCssSharingOutputs(
          resolve(
            emitted.cwd,
            nativeOptions.outdir ?? dirname(nativeOptions.outfile!)
          ),
          emitted.result.outputFiles
        );

    if (!nativeOptions.allowOverwrite) {
      const inputs = new Set(
        Object.keys(emitted.result.metafile.inputs).map((input) =>
          fileIdentity(input, emitted.cwd)
        )
      );

      for (const path of [
        ...emitted.result.outputFiles.map(({ path }) => path),
        ...obsolete
      ]) {
        if (inputs.has(path))
          throw new Error(
            `Refusing to overwrite input file ${path}. Set allowOverwrite explicitly to permit this.`
          );
      }
    }

    await publishOutputs(emitted.result.outputFiles, obsolete);
  }

  return {
    ...emitted.result,
    ...(sharing ? { minchoCssManifest: sharing } : {}),
    ...(nativeOptions.metafile ? {} : { metafile: undefined }),
    ...(nativeOptions.write === false ? {} : { outputFiles: undefined })
  };
}

function planPreludes(pass: Pass, cwd: string): Map<string, string[]> {
  const { metafile } = pass.result;
  const result = new Map<string, string[]>();

  for (const output of Object.values(metafile.outputs)) {
    if (!output.entryPoint || !output.cssBundle) continue;

    const cssOutput = metafile.outputs[output.cssBundle];
    if (!cssOutput)
      throw new Error(
        `Mincho analysis is missing CSS output ${output.cssBundle}`
      );

    const reachable = new Set<string>();
    const pending = [output.entryPoint];

    while (pending.length) {
      const id = pending.pop()!;
      if (reachable.has(id)) continue;

      reachable.add(id);

      // esbuild includes dynamic descendants in the entry CSS bundle as well.
      for (const dependency of [
        ...(metafile.inputs[id]?.imports ?? [])
      ].reverse())
        if (!dependency.external) pending.push(dependency.path);
    }

    const graphs: DefineRulesPackageGraph[] = [];

    for (const input of reachable) {
      const graph = pass.transaction.graphs.get(fileIdentity(input, cwd));

      if (graph) graphs.push(graph);
    }

    if (!graphs.length) continue;

    const ordered = getDefineRulesPackageStyleSpecifiers(
      mergeDefineRulesPackageGraphs(graphs)
    );

    // Every prelude import must already belong to this native CSS output. This
    // deliberately rejects unresolved/opaque ownership instead of adding CSS.
    const cssInputs = new Set(
      Object.keys(cssOutput.inputs).map((input) => fileIdentity(input, cwd))
    );

    const managedCss = new Map<string, string>();

    for (const specifier of ordered) {
      const identities = pass.transaction.styles.get(specifier);
      const owned = [...(identities ?? [])].filter((identity) =>
        cssInputs.has(identity)
      );
      if (owned.length !== 1) {
        throw new Error(
          `Mincho cannot establish CSS ownership of ${specifier} in ${output.cssBundle}`
        );
      }

      managedCss.set(owned[0]!, specifier);
    }

    assertPackageLocalCss(metafile, managedCss, cwd);

    if (ordered.length)
      result.set(fileIdentity(output.entryPoint, cwd), ordered);
  }

  return result;
}

function assertPackageLocalCss(
  metafile: esbuild.Metafile,
  managedCss: Map<string, string>,
  cwd: string
): void {
  const inputs = new Map(
    Object.entries(metafile.inputs).map(([id, input]) => [
      fileIdentity(id, cwd),
      input
    ])
  );

  for (const [origin, specifier] of managedCss) {
    const pending = [origin];
    const visited = new Set<string>();

    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;

      visited.add(id);

      for (const dependency of inputs.get(id)?.imports ?? []) {
        if (dependency.external || dependency.kind !== "import-rule") continue;

        const target = fileIdentity(dependency.path, cwd);
        const targetSpecifier = managedCss.get(target);
        if (target !== origin && targetSpecifier)
          throw new Error(
            `Mincho package CSS must contain local styles only: ${specifier} imports ${targetSpecifier} through CSS @import. Connect ancestor styles through JavaScript imports instead.`
          );

        pending.push(target);
      }
    }
  }
}

function fileIdentity(input: string, cwd: string): string {
  return isAbsolute(input) ? input : resolve(cwd, input);
}

function assertSameGraphs(
  left: Map<string, DefineRulesPackageGraph>,
  right: Map<string, DefineRulesPackageGraph>
): void {
  if (left.size !== right.size)
    throw new Error("Mincho registry inputs changed between passes.");

  for (const [id, graph] of left)
    if (JSON.stringify(graph) !== JSON.stringify(right.get(id)))
      throw new Error(`Mincho package graph changed between passes: ${id}`);
}

function assertSameNativeInputs(
  left: esbuild.Metafile,
  right: esbuild.Metafile
): void {
  const leftInputs = Object.keys(left.inputs).sort();
  const rightInputs = Object.keys(right.inputs).sort();
  if (JSON.stringify(leftInputs) !== JSON.stringify(rightInputs))
    throw new Error(
      "Mincho resolved inputs changed between passes. Rebuild with stable inputs."
    );
}

function observeBuildOptions(
  transaction: BuildTransaction,
  initialOptions: esbuild.BuildOptions
) {
  const {
    plugins: _plugins,
    mangleCache: supplied,
    ...options
  } = initialOptions;
  const pattern = (re?: RegExp) => re && [re.source, re.flags];
  transaction.snapshot.observe(
    transaction.phase,
    "build-options",
    JSON.stringify([
      options,
      pattern(options.mangleProps),
      pattern(options.reserveProps),
      supplied &&
        Object.keys(supplied)
          .sort()
          .map((key) => [key, supplied[key]])
    ])
  );
}

function createObserver(
  transaction: BuildTransaction,
  preludes: Map<string, string[]>,
  options: esbuild.BuildOptions,
  nativeCss: esbuild.Plugin
) {
  let resolvedOptions = options;
  const injectedImports = new Set<string>();
  const nativeResolution = Symbol("mincho-native-resolution");
  const nativeRequests = new WeakSet<object>();
  const precedingLoads: {
    namespace?: string;
    callback: Parameters<esbuild.PluginBuild["onLoad"]>[1];
  }[] = [];

  const load = async (
    args: esbuild.OnLoadArgs,
    result: esbuild.OnLoadResult | null | undefined,
    replayable: boolean
  ): Promise<esbuild.OnLoadResult | null | undefined> => {
    if (
      !result ||
      result === transaction.wrapperInputs?.shell ||
      result.contents === undefined
    )
      return result;

    for (const path of result.watchFiles ?? [])
      await transaction.snapshot.trackConfiguration(path);

    if (args.namespace === "file") {
      await transaction.snapshot.trackConfiguration(args.path);
      await transaction.snapshot.trackConfigurationAncestors(args.path);
    }

    observeLoad(transaction, args, result);

    const loader = result.loader ?? "js";

    if (
      transaction.cssReplay &&
      [
        "css",
        "file",
        "copy",
        "dataurl",
        "binary",
        "base64",
        "text",
        "empty"
      ].includes(loader)
    ) {
      const identity = fileIdentity(
        `${args.namespace !== "file" ? `${args.namespace}:` : ""}${args.path}${args.suffix}`,
        resolvedOptions.absWorkingDir ?? process.cwd()
      );

      const previous = transaction.cssReplay.inputs.get(identity);
      transaction.cssReplay.inputs.set(identity, {
        args,
        result: {
          ...result,
          contents:
            typeof result.contents === "string"
              ? result.contents
              : new Uint8Array(result.contents)
        },

        // Import attributes can create multiple native modules for one path.
        // The CSS metafile alone cannot distinguish those load identities.
        replayable:
          replayable &&
          previous?.replayable !== false &&
          Object.keys(args.with).length === 0
      });
    }

    const prelude = preludes.get(
      fileIdentity(
        `${args.namespace !== "file" ? `${args.namespace}:` : ""}${args.path}${args.suffix}`,
        resolvedOptions.absWorkingDir ?? process.cwd()
      )
    );

    for (const specifier of prelude ?? [])
      injectedImports.add(
        JSON.stringify([args.namespace, args.path, specifier])
      );

    if (!["js", "jsx", "ts", "tsx"].includes(loader)) {
      if (!prelude?.length) return result;

      throw new Error(
        `Mincho CSS prelude needs a JavaScript entry: ${args.path}`
      );
    }

    const source =
      typeof result.contents === "string"
        ? result.contents
        : new TextDecoder().decode(result.contents);
    if (
      !prelude?.length &&
      (!resolvedOptions.sourcemap || !source.includes("sourceMappingURL"))
    )
      return result;

    let ast: ReturnType<typeof parse>;

    try {
      ast = parse(source, {
        sourceType: "unambiguous",
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        plugins: [
          "decorators-legacy",
          "decoratorAutoAccessors",
          ...(loader === "ts" || loader === "tsx"
            ? ["typescript" as const]
            : []),
          ...(loader === "jsx" || loader === "tsx" ? ["jsx" as const] : [])
        ]
      });
    } catch (error) {
      if (!prelude?.length) return result;

      throw error;
    }

    let originalMapInput: SourceMapInput | undefined;
    const sourceMapComment = (ast.comments ?? [])
      .map(
        (comment) =>
          /^\s*[#@]\s*sourceMappingURL=(\S+)\s*$/.exec(comment.value)?.[1]
      )
      .filter((value): value is string => value !== undefined)
      .at(-1);

    if (sourceMapComment) {
      let originalMap: string | undefined;
      let mapDirectory = result.resolveDir ?? dirname(args.path);

      if (sourceMapComment.startsWith("data:")) {
        if (!prelude?.length) return result;

        const comma = sourceMapComment.indexOf(",");
        if (comma < 0)
          throw new Error(`Invalid inline source map in ${args.path}`);

        originalMap = sourceMapComment.slice(0, comma).endsWith(";base64")
          ? Buffer.from(sourceMapComment.slice(comma + 1), "base64").toString(
              "utf8"
            )
          : decodeURIComponent(sourceMapComment.slice(comma + 1));
      } else if (
        sourceMapComment.startsWith("file:") ||
        isAbsolute(sourceMapComment) ||
        !/^[a-z][a-z\d+.-]*:/i.test(sourceMapComment)
      ) {
        const mapPath = sourceMapComment.startsWith("file:")
          ? fileURLToPath(sourceMapComment)
          : resolve(
              result.resolveDir ?? dirname(args.path),
              decodeURIComponent(sourceMapComment)
            );

        mapDirectory = dirname(mapPath);
        originalMap = (
          await transaction.snapshot.readOptionalFile(mapPath)
        )?.toString("utf8");
      }

      if (prelude?.length && originalMap !== undefined) {
        const parsed = JSON.parse(originalMap) as SourceMapInput & {
          sourceRoot?: string;
        };

        if (!parsed.sourceRoot || !/^[a-z]+:\/\//i.test(parsed.sourceRoot))
          parsed.sourceRoot = resolve(mapDirectory, parsed.sourceRoot ?? "");

        originalMapInput = parsed;
      }
    }

    if (!prelude?.length) return result;

    const insertion =
      ast.program.directives.at(-1)?.end ??
      ast.program.interpreter?.end ??
      (source.charCodeAt(0) === 0xfeff ? 1 : 0);

    const edited = new MagicString(source);
    edited.appendLeft(
      insertion,
      `\n${prelude.map((specifier) => `import ${JSON.stringify(specifier)};`).join("\n")}\n`
    );

    const generatedMap = edited.generateMap({
      hires: true,
      source: args.path,
      includeContent: true
    });

    const map = originalMapInput
      ? remapping(
          [
            JSON.parse(generatedMap.toString()) as SourceMapInput,
            originalMapInput
          ],
          () => null
        ).toString()
      : generatedMap.toString();

    return {
      ...result,
      contents: appendInlineSourceMap(edited.toString(), map) + "\n"
    };
  };

  const observeResolution = async (
    args: esbuild.OnResolveArgs,
    result: esbuild.OnResolveResult | null | undefined
  ): Promise<void> => {
    if (!result?.path && !result?.external) return;
    for (const path of result.watchFiles ?? [])
      await transaction.snapshot.trackConfiguration(
        fileIdentity(path, resolvedOptions.absWorkingDir ?? process.cwd())
      );
    if (args.kind === "import-rule" || args.kind === "url-token")
      transaction.cssReplay?.resolutions.set(
        cssReplayResolutionKey(
          args.namespace,
          args.importer,
          args.path,
          args.kind
        ),
        result
      );

    if (args.path.endsWith("/style.css") && result.path && !result.external) {
      const identities = transaction.styles.get(args.path) ?? new Set<string>();
      const namespace = result.namespace ?? "file";
      identities.add(
        fileIdentity(
          `${namespace && namespace !== "file" ? `${namespace}:` : ""}${result.path}${result.suffix ?? ""}`,
          resolvedOptions.absWorkingDir ?? process.cwd()
        )
      );
      transaction.styles.set(args.path, identities);
    }

    const key = JSON.stringify([
      args.namespace,
      args.importer,
      args.path,
      args.kind,
      args.resolveDir,
      args.with
    ]);
    if (
      injectedImports.has(
        JSON.stringify([args.namespace, args.importer, args.path])
      ) &&
      !transaction.snapshot.hasObservation(`resolve:${key}`)
    )
      return;

    transaction.snapshot.observe(
      transaction.phase,
      `resolve:${key}`,
      JSON.stringify([
        result.path,
        result.namespace ?? "file",
        result.suffix ?? "",
        result.external ?? false,
        result.sideEffects,
        [...(result.watchFiles ?? [])].sort(),
        [...(result.watchDirs ?? [])].sort()
      ])
    );
  };

  const wrap = (
    plugin: esbuild.Plugin,
    replayable: boolean
  ): esbuild.Plugin => ({
    name: plugin.name,

    setup(build) {
      const inputs = transaction.wrapperInputs;
      return plugin.setup({
        ...build,
        ...(!replayable &&
          inputs && {
            resolve: (path: string, options?: esbuild.ResolveOptions) =>
              inputs.resolveForCaller(build.resolve, path, options)
          }),

        onLoad(filter, callback) {
          const hostLoad = async (args: esbuild.OnLoadArgs, native = false) => {
            const input =
              !replayable && inputs
                ? { ...args, with: { ...args.with } }
                : args;
            let result = await callback(args);
            // The replay namespace uses an opaque key. Resolve "default" while
            // the physical name and host loader overrides are still available.
            if (result?.loader === "default" && input.namespace === "file") {
              const loader = effectiveLoader(
                input.path,
                resolvedOptions.loader
              );
              if (loader) result = { ...result, loader };
            }
            if (!replayable && inputs && result?.contents !== undefined) {
              // Hand the scanner and the sidecar the same snapshot of mutable bytes.
              result = {
                ...result,
                contents:
                  typeof result.contents === "string"
                    ? result.contents
                    : new Uint8Array(result.contents),
                watchFiles: result.watchFiles?.slice(),
                watchDirs: result.watchDirs?.slice()
              };
            }
            const loaded = await load(input, result, replayable);
            if (native && loaded && loaded !== inputs?.shell)
              inputs?.load(input, loaded, !replayable);
            return loaded;
          };
          (transaction.loaders ??= new Map()).set(callback, {
            preceding: [...precedingLoads],
            load: hostLoad,
            // Only the controlled Mincho plugin pair has this tail. Caller
            // plugins can be followed by other, opaque onLoad handlers.
            ...(replayable ? { nativeFileFallback: true as const } : {})
          });
          precedingLoads.push({ namespace: filter.namespace, callback });
          if (!replayable)
            inputs?.loadFilters.push({
              ...filter,
              filter: new RegExp(filter.filter)
            });
          build.onLoad(filter, async (args) => {
            if (!inputs?.loadFilters.length || args.namespace !== "file")
              return hostLoad(args, true);
            const key = inputKey(args);
            if (replayable) {
              inputs.endCallerDispatch(key);
              return hostLoad(args, true);
            }
            try {
              const result = await hostLoad(args, true);
              if (result?.contents !== undefined || result?.errors?.length)
                inputs.endCallerDispatch(key);
              return result;
            } catch (error) {
              inputs.endCallerDispatch(key);
              throw error;
            }
          });
        },

        onResolve(filter, callback) {
          if (!replayable)
            transaction.wrapperInputs?.resolveFilters.push({
              ...filter,
              filter: new RegExp(filter.filter)
            });
          build.onResolve(filter, async (args) => {
            // All application resolvers already declined this edge before our
            // fallback requested esbuild's native resolution.
            if (
              !replayable &&
              transaction.wrapperInputs &&
              nativeRequests.has(args.pluginData)
            )
              return;
            if (!replayable && transaction.wrapperInputs?.finalizing)
              throw new Error(
                "Cannot call an application resolver while linking " + args.path
              );
            if (
              !replayable &&
              transaction.wrapperInputs &&
              args.pluginData === transaction.wrapperInputs.analysisProbe
            )
              return {
                errors: [
                  {
                    text: "Caller resolution requires a native application edge"
                  }
                ]
              };
            const input =
              !replayable && transaction.wrapperInputs
                ? { ...args, with: { ...args.with } }
                : args;
            const result = await callback(args);
            await observeResolution(input, result);
            if (result)
              inputs?.resolve(input, result, !replayable, resolvedOptions);

            return result;
          });
        }
      });
    }
  });

  const fallback: esbuild.Plugin = {
    name: "mincho-input-snapshot",

    async setup(build) {
      resolvedOptions = build.initialOptions;

      if (resolvedOptions.tsconfig)
        await transaction.snapshot.trackConfiguration(
          resolve(
            resolvedOptions.absWorkingDir ?? process.cwd(),
            resolvedOptions.tsconfig
          )
        );

      if (
        build.initialOptions.write !== false ||
        build.initialOptions.metafile !== true ||
        build.initialOptions.bundle !== true
      ) {
        throw new Error(
          "buildWithMincho plugins must preserve write:false, metafile:true and bundle:true."
        );
      }

      if (!transaction.wrapperInputs)
        observeBuildOptions(transaction, build.initialOptions);
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData?.[nativeResolution]) return;
        const pluginData = { ...args.pluginData, [nativeResolution]: true };
        if (transaction.wrapperInputs) nativeRequests.add(pluginData);
        const result = await build.resolve(args.path, {
          kind: args.kind,
          importer: args.importer,
          namespace: args.namespace,
          resolveDir: args.resolveDir,
          pluginData,
          with: args.with
        });

        if (result.errors.length) return;

        await observeResolution(args, result);
        transaction.wrapperInputs?.resolve(
          args,
          result,
          false,
          resolvedOptions
        );

        // Native results carry parser settings and secondary package paths
        // that a plugin-returned file cannot express.
        if (
          usesNativeScriptResolution(args, result, resolvedOptions.loader) ||
          usesNativePackageResolution(resolvedOptions, args, result)
        )
          return;
        return result;
      });

      // The native data URL loader runs only after all caller hooks declined.
      const inputs = transaction.wrapperInputs;
      if (inputs)
        build.onLoad({ filter: /.*/, namespace: "dataurl" }, (args) => {
          inputs.nativeDataUrls.add(inputKey(args));
          return undefined;
        });

      build.onLoad({ filter: /.*/, namespace: "file" }, async (args) => {
        let loader = effectiveLoader(args.path, resolvedOptions.loader);
        // esbuild preserves import attributes on copied files for the runtime.
        if (loader !== "copy") {
          const { type } = args.with;
          if (type === "json" || type === "text") loader = type;
          else if (type === "bytes") loader = "binary";
        }
        if (!loader)
          throw new Error(
            `Mincho cannot snapshot the native loader for ${args.path}. Configure a loader or a plugin.`
          );

        const result = await load(
          args,
          {
            contents: await transaction.snapshot.readFile(args.path),
            loader,
            resolveDir: dirname(args.path)
          },
          true
        );
        if (result) transaction.wrapperInputs?.load(args, result, false);
        return result;
      });
    }
  };

  return {
    wrap,
    fallback,
    start(options: WrapperInputs["options"]) {
      resolvedOptions = options;
      observeBuildOptions(transaction, options);
      if (options.tsconfig)
        return transaction.snapshot.trackConfiguration(
          resolve(options.absWorkingDir ?? process.cwd(), options.tsconfig)
        );
    },
    finish: (result: esbuild.BuildResult) =>
      transaction.wrapperInputs?.finish(
        result,
        transaction.phase,
        // Deferred sidecars first produce their virtual CSS during linking.
        // Capture those native loads for replay without calling caller hooks.
        wrap(nativeCss, true),
        (args, loaded) => load(args, loaded, true)
      ),

    getWorkingDirectory: () => resolvedOptions.absWorkingDir ?? process.cwd()
  };
}
