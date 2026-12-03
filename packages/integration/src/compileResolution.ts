import { effectiveLoader } from "./scriptLoaders.js";
import Module, { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import defaultEsbuild, {
  type BuildOptions,
  type Metafile,
  type OnResolveArgs,
  type OnResolveResult,
  type Plugin,
  type ResolveResult
} from "esbuild";
import type { CompileOptions } from "./compile.js";
import { canonicalFilePath } from "./canonicalPath.js";
import {
  measureCompilationPhase,
  recordCompilationDiagnostic
} from "./diagnostics.js";
import { internalStripStaticCssEvalRequestQuery } from "./staticCssEvalUtils.js";

// Foundation and activation share the same native receipt; only activation
// exposes the optional host alias and resolved-import inputs.
type ResolverOptions = Pick<
  CompileOptions,
  | "cwd"
  | "esbuild"
  | "externals"
  | "filePath"
  | "format"
  | "loader"
  | "readFile"
> & {
  alias?: BuildOptions["alias"];
  resolvedImports?: Readonly<Record<string, string>>;
};

interface ResolutionRequest {
  specifier: string;
  importer: string;
  namespace: string;
  resolveDir: string;
  kind: OnResolveArgs["kind"];
  with: Record<string, string>;
}

interface ResolutionIdentity {
  path: string;
  namespace: string;
  suffix: string;
  external: boolean;
  sideEffects: boolean;
  physicalPath: string | null;
}

export interface CompileResolutionManifest {
  readonly version: 1;
  readonly format?: "esm";
  readonly fileScopeRuntime?: string;
  readonly records: readonly {
    readonly request: ResolutionRequest;
    readonly result: ResolutionIdentity;
  }[];
}

/** An injected build or context may change output, call hooks or resolve differently. */
export function isNativeChildCompiler({ esbuild }: ResolverOptions): boolean {
  return (
    !esbuild ||
    (esbuild.build === defaultEsbuild.build &&
      esbuild.context === defaultEsbuild.context)
  );
}

/** Compilation and proof replay must use the same native resolver settings. */
export function compilationResolutionOptions(
  options: ResolverOptions
): BuildOptions {
  return {
    absWorkingDir: options.cwd ?? process.cwd(),
    platform: "node",
    // Preserve unspecified native defaults if a wrapper changes the platform.
    ...(options.format || isNativeChildCompiler(options)
      ? { format: options.format ?? "cjs" }
      : {}),
    external: [
      "@vanilla-extract",
      "@mincho-js/css",
      ...(options.externals ?? [])
    ],
    alias: options.alias,
    loader: options.loader
  };
}

export function entryImportMapping(
  options: ResolverOptions,
  { path, importer, namespace }: OnResolveArgs
): string | undefined {
  const mappings = options.resolvedImports;
  if (
    (!namespace || namespace === "file") &&
    importer === options.filePath &&
    mappings &&
    Object.hasOwn(mappings, path)
  )
    return mappings[path];
}

function isRuntimeFileScope(args: OnResolveArgs, target: string): boolean {
  try {
    return target === createRequire(args.importer).resolve(args.path);
  } catch {
    // A host may provide a replacement even when the official module is absent.
    return false;
  }
}

// Probe the package export without the child compiler's external rule or host
// redirects. No module is loaded. The result may preserve an ESM external,
// but cannot grant the CommonJS evaluator a producer facade.
async function nativeFileScopeImport(
  build: Parameters<Plugin["setup"]>[0],
  args: OnResolveArgs,
  nodeDefaults: boolean
): Promise<string | undefined> {
  let target: string | undefined;
  await build.esbuild.build({
    platform: "node",
    absWorkingDir: args.resolveDir,
    // An explicit conditions list suppresses esbuild's automatic "module"
    // condition; the native Node import and the bundler can select different
    // public files from the same conditional export.
    conditions: nodeDefaults ? [] : build.initialOptions.conditions,
    mainFields: nodeDefaults ? ["main"] : build.initialOptions.mainFields,
    tsconfigRaw: {},
    stdin: { contents: "" },
    write: false,
    logLevel: "silent",
    plugins: [
      {
        name: "mincho:native-file-scope-import",
        setup(probe) {
          probe.onStart(async () => {
            const result = await probe.resolve(args.path, {
              importer: args.importer,
              resolveDir: args.resolveDir,
              kind: args.kind,
              namespace: "file"
            });
            if (
              !result.errors.length &&
              !result.external &&
              result.namespace === "file"
            )
              target = result.path;
          });
        }
      }
    ]
  });
  return target;
}

// This metadata only drives watches. The native resolver above decides whether
// the export selects the mapped file. Resolve the package from the issuer, even
// if its exported file is under a nested package scope or is itself a symlink.
async function fileScopeManifest(issuer: string): Promise<string | undefined> {
  const name = "@vanilla-extract/css";
  const pnp = (
    Module as typeof Module & {
      findPnpApi?(issuer: string): {
        resolveToUnqualified(name: string, issuer: string): string | null;
      } | null;
    }
  ).findPnpApi?.(issuer);
  if (pnp) {
    try {
      const directory = pnp.resolveToUnqualified(name, issuer);
      if (directory) return join(directory, "package.json");
    } catch {
      // The mapping may replace an undeclared package.
    }
    return;
  }
  // A package self-reference is resolved before installed dependencies.
  for (let dir = dirname(issuer); ; dir = dirname(dir)) {
    const file = join(dir, "package.json");
    const bytes = await readFile(file, "utf8").catch(() => undefined);
    if (bytes !== undefined) {
      try {
        const pkg = JSON.parse(bytes.replace(/^\uFEFF/, ""));
        if (pkg.name === name && pkg.exports) return file;
      } catch {
        /* Native resolution supplies any diagnostic. */
      }
      break;
    }
    if (dir === dirname(dir)) break;
  }
  for (const dir of createRequire(issuer).resolve.paths(name) ?? []) {
    const file = join(dir, name, "package.json");
    if (
      await stat(file).then(
        (s) => s.isFile(),
        () => false
      )
    )
      return file;
  }
}

function mappedEsmNeedsChild(
  path: string,
  args: OnResolveArgs,
  { define, loader, platform }: BuildOptions,
  readerOwnsSource: boolean
): boolean {
  const type = args.with?.type;
  return (
    readerOwnsSource ||
    platform !== "node" ||
    Object.keys(define ?? {}).length > 0 ||
    type === "text" ||
    type === "bytes" ||
    type === "json" ||
    /[.](?:jsx|tsx)$/.test(path) ||
    (!!loader &&
      Object.keys(loader).some((ext) => path.endsWith(ext)) &&
      (!/[.](?:cjs|mjs|js)$/.test(path) ||
        effectiveLoader(path, loader) !== "js"))
  );
}

export interface MappedScopeSelection {
  result: OnResolveResult;
  publicExport: boolean;
  fileScopeRuntime?: string;
}

export function resolvedImportPlugin(
  options: ResolverOptions,
  officialFileScope?: (args: OnResolveArgs) => OnResolveResult | undefined,
  selectMappedScope?: (
    args: OnResolveArgs,
    selection: MappedScopeSelection
  ) => OnResolveResult | undefined,
  readerOwnsSource = !!options.readFile
): Plugin[] {
  if (!options.resolvedImports) return [];
  return [
    {
      name: "mincho:resolved-imports",
      setup(build) {
        // The build's proof probe and emitted edge must select the same target,
        // including when a host mapping points through a symlink.
        const targets = new Map<string, Promise<string>>();
        // The exact host mapping has one target for this API and entry.
        let manifest: Promise<string | undefined> | undefined;
        let exportedImport: Promise<boolean> | undefined;
        build.onStart(() => {
          manifest = undefined;
          exportedImport = undefined;
          targets.clear();
        });
        build.onResolve({ filter: /.*/ }, async (args) => {
          const mapping = entryImportMapping(options, args);
          if (mapping === undefined) return;
          let target = targets.get(mapping);
          if (!target) {
            target = canonicalFilePath(mapping);
            targets.set(mapping, target);
          }
          const path = await target;
          // A resolution-only query names the selected file at runtime. It
          // neither bundles that file nor acquires a producer facade.
          if (args.kind === "require-resolve") return { path, external: true };
          if (args.path === "@vanilla-extract/css/fileScope") {
            const esmImport =
              args.kind === "import-statement" ||
              args.kind === "dynamic-import";
            const runtime = isRuntimeFileScope(args, path);
            const mappedResult = async (
              external: boolean,
              publicExport: boolean
            ) => {
              manifest ??= fileScopeManifest(args.importer);
              const metadata = await manifest;
              const watchFiles = metadata ? [metadata] : [];
              const result = external
                ? {
                    path: pathToFileURL(path).href,
                    external: true,
                    watchFiles: [...watchFiles, path]
                  }
                : { path, watchFiles };
              return selectMappedScope
                ? selectMappedScope(args, {
                    result,
                    publicExport,
                    fileScopeRuntime:
                      runtime &&
                      !external &&
                      !Object.keys(args.with ?? {}).length
                        ? path
                        : undefined
                  })
                : result;
            };
            if (runtime) {
              const facade = officialFileScope?.(args);
              if (facade) return facade;
              if (!esmImport) return { path, external: true };
            } else {
              if (!esmImport || build.initialOptions.format !== "esm")
                return { path };
              // A private replacement stays the mapped file. Only a public
              // package export participates in the native fileScope fallback.
              exportedImport ??= (async () =>
                path === (await nativeFileScopeImport(build, args, true)) ||
                path === (await nativeFileScopeImport(build, args, false)))();
              if (!(await exportedImport)) return mappedResult(false, false);
            }
            // A caller reader or loader owns the actual source. A Node file URL
            // can preserve a native namespace only in a Node child.
            const childFile =
              esmImport &&
              build.initialOptions.format === "esm" &&
              mappedEsmNeedsChild(
                path,
                args,
                build.initialOptions,
                readerOwnsSource
              );
            return mappedResult(!childFile, true);
          }
          return { path };
        });
      }
    }
  ];
}

/** Let a later SDK file loader handle the native private role before our Babel fallback. */
export function deferHostRoleLoads(
  hasLaterPlugins: () => boolean,
  deferLoad: (file: string) => void
): Plugin {
  return {
    name: "mincho:variant-host-loader",
    setup(build) {
      // Preserve existing priority for a late SDK role loader.
      build.onResolve(
        { filter: /^#mincho-variant-role$/, namespace: "file" },
        (args) => {
          if (!hasLaterPlugins() || !args.importer) return;
          try {
            const from = createRequire(args.importer);
            const entry = from.resolve("@mincho-js/css");
            const role = from.resolve(args.path);
            const root = dirname(dirname(entry));
            if (role !== join(dirname(entry), "runtime/variantRole.cjs"))
              return;
            for (const file of [
              role,
              join(root, "esm/runtime/variantRole.mjs")
            ])
              deferLoad(file);
          } catch {
            /* Native resolution determines the result. */
          }
          return undefined;
        }
      );
    }
  };
}

async function resolutionIdentity(
  result: ResolveResult
): Promise<ResolutionIdentity | undefined> {
  if (
    result.errors.length ||
    (!result.external &&
      (result.namespace !== "file" || !isAbsolute(result.path)))
  )
    return;
  return {
    path: result.path,
    namespace: result.namespace,
    suffix: result.suffix,
    external: result.external,
    sideEffects: result.sideEffects,
    physicalPath: result.external ? null : await realpath(result.path)
  };
}

export function createCompileResolutionObserver(options: ResolverOptions) {
  const resolving = {};
  const records = new Map<
    string,
    CompileResolutionManifest["records"][number]
  >();
  let unknown = false;
  let started = false;
  let esm = false;
  const context = compilationResolutionOptions(options);
  const contextKeys = [
    ...Object.keys(context),
    "conditions",
    "define",
    "mainFields",
    "nodePaths",
    "packages",
    "preserveSymlinks",
    "resolveExtensions",
    "tsconfig",
    "tsconfigRaw"
  ] as const;
  const signature = (value: BuildOptions) =>
    JSON.stringify(contextKeys.map((key) => value[key as keyof BuildOptions]));
  const expectedContext = signature(context);
  const plugin: Plugin = {
    name: "mincho:compile-resolution-proof",
    setup(build) {
      build.onStart(() => {
        started = true;
        esm = build.initialOptions.format === "esm";
        if (signature(build.initialOptions) !== expectedContext) unknown = true;
      });
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData === resolving || unknown) return;
        if (args.pluginData != null || !["file", ""].includes(args.namespace)) {
          unknown = true;
          return;
        }
        const request: ResolutionRequest = {
          specifier: args.path,
          importer: args.importer,
          namespace: args.namespace,
          resolveDir: args.resolveDir,
          kind: args.kind,
          with: Object.fromEntries(
            Object.entries(args.with).sort(([a], [b]) => a.localeCompare(b))
          )
        };
        const { specifier, ...resolveOptions } = request;
        const resolved = await build.resolve(specifier, {
          ...resolveOptions,
          pluginData: resolving
        });
        let identity: ResolutionIdentity | undefined;
        try {
          identity = await resolutionIdentity(resolved);
        } catch {
          /* Keep native resolution/error behavior. */
        }
        if (
          !identity ||
          (resolved.pluginData != null && resolved.pluginData !== resolving)
        ) {
          unknown = true;
          return;
        }
        const key = JSON.stringify(request);
        const previous = records.get(key);
        if (
          previous &&
          JSON.stringify(previous.result) !== JSON.stringify(identity)
        )
          unknown = true;
        records.set(key, { request, result: identity });
        // Continue native resolution: ResolveResult does not carry all the
        // parser settings (such as dependency tsconfig JSX options).
        return undefined;
      });
    }
  };
  return {
    plugin,
    isProbe: (args: OnResolveArgs) => args.pluginData === resolving,
    /** Only the native resolver and our exact host mappings have replay semantics. */
    observePlugin(candidate: Plugin): Plugin {
      return {
        ...candidate,
        setup(build) {
          return candidate.setup({
            ...build,
            onResolve(config, callback) {
              unknown = true;
              return build.onResolve(config, callback);
            }
          });
        }
      };
    },
    finish(
      metafile?: Metafile,
      fileScopeRuntime?: string
    ): CompileResolutionManifest | undefined {
      if (!started || unknown || !metafile) return;
      const cwd = options.cwd ?? process.cwd();
      const synthetic = new Set([
        resolve(options.filePath),
        resolve(cwd, basename(options.filePath))
      ]);
      const observed = new Set(
        [...records.values()].flatMap(({ result }) =>
          result.external ? [] : [result.path, result.physicalPath!]
        )
      );
      const metafilePhysicalPath = (path: string) => {
        const exact = resolve(cwd, path);
        // esbuild's file-namespace receipt can identify a literal ? or #.
        // Strip a host request suffix only when the exact path isn't observed.
        return observed.has(exact) || synthetic.has(exact)
          ? exact
          : resolve(cwd, internalStripStaticCssEvalRequestQuery(path));
      };
      const edgeKey = (
        importer: string,
        target: string,
        kind: string,
        external: boolean,
        attributes?: Record<string, string>
      ) =>
        JSON.stringify([
          importer,
          target,
          kind,
          external,
          Object.entries(attributes ?? {}).sort(([a], [b]) =>
            a.localeCompare(b)
          )
        ]);
      const observedEdges = new Map<string, Set<string>>();
      for (const { request, result } of records.values()) {
        const importer = metafilePhysicalPath(request.importer);
        const targets = result.external
          ? [result.path]
          : [result.path, result.physicalPath!].map(metafilePhysicalPath);
        for (const target of targets) {
          const key = edgeKey(
            importer,
            target,
            request.kind,
            result.external,
            request.with
          );
          let specifiers = observedEdges.get(key);
          if (!specifiers) observedEdges.set(key, (specifiers = new Set()));
          specifiers.add(request.specifier);
        }
      }
      // Glob modules and custom virtual inputs can hide future resolution edges.
      // A proof with an unobserved input is incomplete, even if all old files match.
      for (const [file, input] of Object.entries(metafile.inputs)) {
        const path = metafilePhysicalPath(file);
        if (!synthetic.has(path) && !observed.has(path)) return;
        // Empty globs have no dispatcher input, but their synthesized import
        // still appears here. Every resolution edge needs a native observation.
        for (const imported of input.imports) {
          // Lowered syntax imports esbuild's own runtime helpers without using
          // the resolver. They have no filesystem or package lookup to replay.
          if (
            imported.path === "<runtime>" &&
            imported.kind === "import-statement" &&
            imported.external &&
            imported.original === undefined
          )
            continue;
          const target = imported.external
            ? imported.path
            : metafilePhysicalPath(imported.path);
          const observed = observedEdges.get(
            edgeKey(
              path,
              target,
              imported.kind,
              imported.external === true,
              imported.with
            )
          );
          // Native external entries may omit the original specifier; native
          // file edges must expose the original requested edge.
          if (
            !observed ||
            (imported.original === undefined
              ? !imported.external
              : !observed.has(imported.original))
          )
            return;
        }
      }
      return {
        version: 1,
        ...(esm ? { format: "esm" as const } : {}),
        ...(fileScopeRuntime ? { fileScopeRuntime } : {}),
        records: [...records]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([, record]) => record)
      };
    }
  };
}

/** Re-run the native resolver, including its unsuccessful higher-priority lookups. */
export async function validateCompileResolutions(
  options: ResolverOptions,
  manifest: CompileResolutionManifest | undefined,
  readerOwnsSource = !!options.readFile
): Promise<boolean> {
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.records))
    return false;
  if ((manifest.format ?? "cjs") !== (options.format ?? "cjs")) return false;
  if (!manifest.records.length) return true;
  const esbuild = options.esbuild ?? defaultEsbuild;
  if (typeof esbuild.context !== "function") return false;
  return measureCompilationPhase("compile-resolution-validate", async () => {
    let valid = true;
    let fileScopeRuntime: string | undefined;
    const context = await esbuild.context({
      ...compilationResolutionOptions(options),
      stdin: {
        contents: "",
        sourcefile: basename(options.filePath),
        resolveDir: dirname(options.filePath)
      },
      bundle: true,
      write: false,
      logLevel: "silent",
      plugins: [
        ...resolvedImportPlugin(
          options,
          undefined,
          (_args, selected) => {
            if (selected.fileScopeRuntime)
              fileScopeRuntime = selected.fileScopeRuntime;
            return selected.result;
          },
          readerOwnsSource
        ),
        {
          name: "mincho:compile-resolution-validation",
          setup(build) {
            build.onStart(async () => {
              await Promise.all(
                manifest.records.map(async ({ request, result }) => {
                  const { specifier, ...resolveOptions } = request;
                  const current = await resolutionIdentity(
                    await build.resolve(specifier, resolveOptions)
                  );
                  if (JSON.stringify(current) !== JSON.stringify(result))
                    valid = false;
                })
              );
            });
          }
        }
      ]
    });
    try {
      await context.rebuild();
    } finally {
      await context.dispose();
    }
    // A mapped file can stay in the child while a change to the issuer's
    // require export changes whether it needs its own producer wrapper.
    valid &&= fileScopeRuntime === manifest.fileScopeRuntime;
    recordCompilationDiagnostic("compile-resolution-probes", {
      count: manifest.records.length,
      valid
    });
    return valid;
  });
}
