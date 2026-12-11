import { internalOptimizeCompiledRecipeSource } from "@mincho-js/integration";
import {
  type BabelOptions,
  type MinchoDiagnosticsOptions,
  CompilationDiagnostics,
  InternalCompilationCache,
  internalCanSkipMinchoTransform,
  internalCssCompilerDependencyNames,
  internalCaptureBuildAliases,
  internalCanBypassJsxRuntimeGuards,
  InternalCompilationExecution,
  type MinchoExecutionOptions,
  type MinchoCacheOptions,
  type MinchoCssChunkSharingOptions,
  InternalRuntimeOptimizations,
  internalRebindSymbolicTokenArtifact,
  internalResolveOptimizationOptions,
  internalResolveIdentifiers,
  internalSerializeDefaultCssImport,
  type MinchoIdentifiers,
  type OptimizationMode,
  type BabelTransformResult,
  type InternalStaticCssEvalLoadedSource as StaticCssEvalLoadedSource,
  type InternalStaticCssEvalMetadataLike as StaticCssEvalMetadata,
  type InternalStaticCssEvalSourceResolution as StaticCssEvalSourceResolution,
  babelTransformSource,
  internalCreateNativeApplicationTransform,
  internalPossibleNativeApplicationInput,
  internalNativeApplicationEvaluationOptions,
  internalPreparationGraph as PreparationGraph,
  internalCollectStaticCssEvalDependencyIds as collectStaticCssEvalDependencyIds,
  compile,
  hasNodeModulesSegment,
  internalCreateStaticCssEvalSourceIdentity as createStaticCssEvalSourceIdentity,
  internalGetStaticCssEvalRealpathOrResolvedPath as getRealpathOrResolvedPath,
  internalGetScriptLoader as getScriptLoader,
  internalLocalGraphResolver as localGraphResolver,
  internalEffectiveLoader as effectiveLoader,
  internalMinchoProjectEngine,
  internalNormalizeStaticCssEvalFileId as normalizeStaticCssEvalFileId,
  internalProcessManagedRegistryFile,
  runDefineRulesPresetRegistryStep
} from "@mincho-js/integration";
import { vanillaExtractPlugin } from "@vanilla-extract/esbuild-plugin";
import { cssFileFilter } from "@vanilla-extract/integration";
import {
  build as nativeBuild,
  type Plugin as EsbuildPlugin,
  type OnLoadResult,
  type OnLoadArgs,
  type OnResolveArgs,
  type Loader,
  type PluginBuild,
  type ResolveResult
} from "esbuild";
import type { BuildOptions, ResolveOptions } from "esbuild";
import { parse } from "@babel/parser";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { types } from "node:util";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve as resolvePath,
  sep
} from "node:path";
import { EsbuildAssets } from "./assets.js";
import {
  dataModule,
  isDataFile,
  staticImports,
  usesNativeScriptResolution,
  usesNativePackageResolution
} from "./wrapperInputs.js";
import {
  getBuildTransaction,
  inputKey,
  recordPackageGraph
} from "./buildInputSnapshot.js";
import {
  ScriptLoader,
  StaticCssEvalLoadedSourceCache,
  StaticCssEvalResolutionCache,
  createEsbuildStaticCssEvalSourceProvider,
  createStaticCssEvalResolveResult,
  getWatchableStaticCssEvalDependencyFiles,
  parseEsbuildStaticCssEvalLoadId,
  resolveStaticCssEvalImportFromFileSystem,
  stripStaticCssEvalQuery
} from "./staticCssEvalSourceProvider.js";
import { appendInlineSourceMap } from "./inlineSourceMap.js";

// ResolveResult omits both the disabled bit and the secondary package path.
// A source-free native scan can expose the latter by visiting the require
// target. A conditional export keeps distinct edges in this probe. Only an
// actual application visit can select the secondary for the current build.
async function browserFileSelection(
  build: PluginBuild,
  host: BuildOptions,
  specifier: string,
  request: ResolveOptions,
  selected: Pick<ResolveResult, "path" | "suffix">,
  possibleBrowserDisable: boolean | undefined,
  inspectSecondary: boolean
) {
  if (
    (host.platform ?? "browser") !== "browser" ||
    (!inspectSecondary && (!possibleBrowserDisable || isAbsolute(specifier))) ||
    !request.importer ||
    !request.resolveDir
  )
    return;
  const spec = JSON.stringify(specifier);
  const contents =
    request.kind === "require-call"
      ? `require(${spec})`
      : request.kind === "dynamic-import"
        ? `import(${spec})`
        : `import ${spec}`;
  const probe = await build.esbuild.build({
    absWorkingDir: host.absWorkingDir,
    platform: host.platform,
    mainFields: host.mainFields,
    conditions: host.conditions,
    resolveExtensions: host.resolveExtensions,
    alias: host.alias,
    preserveSymlinks: host.preserveSymlinks,
    nodePaths: host.nodePaths,
    tsconfig: host.tsconfig,
    tsconfigRaw: host.tsconfigRaw,
    external: host.external,
    packages: host.packages,
    stdin: {
      sourcefile: request.importer,
      resolveDir: request.resolveDir,
      contents: inspectSecondary
        ? contents + "; try { require(" + spec + ") } catch {}"
        : contents
    },
    bundle: true,
    write: false,
    metafile: true,
    absPaths: ["metafile"],
    logLevel: "silent",
    plugins: [
      {
        name: "mincho:browser-file-selection",
        setup(b) {
          b.onLoad({ filter: /.*/ }, () => ({ contents: "", loader: "empty" }));
        }
      }
    ]
  });
  const edges = probe.metafile.inputs[request.importer]?.imports;
  const edge = edges?.find(
    (edge) => edge.original === specifier && edge.kind === request.kind
  );
  if (!edge)
    throw new Error(
      `[mincho] Missing native resolution for CSS dependency ${specifier} from ${request.importer}.`
    );
  if (edge.path === "(disabled):" + selected.path + selected.suffix)
    return { disabled: true };
  if (
    inspectSecondary &&
    !edge.external &&
    edge.path !== selected.path + selected.suffix &&
    edges?.some(
      (other) =>
        other.kind === "require-call" &&
        !other.external &&
        other.path === edge.path
    )
  ) {
    if (
      !isAbsolute(edge.path) ||
      selected.suffix ||
      Object.keys(request.with ?? {}).length
    )
      throw new Error(
        `[mincho] Cannot establish the secondary file identity of ${specifier} from ${request.importer} (${edge.path}).`
      );
    return { secondary: edge.path };
  }
}

function hasExactBuildPlugins(
  options: BuildOptions,
  expected: readonly EsbuildPlugin[]
): boolean {
  if (types.isProxy(options)) return false;
  const list = Object.getOwnPropertyDescriptor(options, "plugins");
  if (!list || !Object.prototype.hasOwnProperty.call(list, "value"))
    return false;
  const plugins: unknown = list.value;
  if (
    !Array.isArray(plugins) ||
    types.isProxy(plugins) ||
    plugins.length !== expected.length
  )
    return false;
  return expected.every((plugin, i) => {
    const entry = Object.getOwnPropertyDescriptor(plugins, i);
    return (
      entry !== undefined &&
      Object.prototype.hasOwnProperty.call(entry, "value") &&
      entry.value === plugin
    );
  });
}

const sidecarCssImports = Symbol("Mincho sidecar CSS imports");
const residentOrigin = Symbol("native application sidecar");
const deferredApplicationView = Symbol("native application view unavailable");

type SidecarOwner = {
  path: string;
  mainFilePath: string;
  parserPlugins?: BabelTransformResult["parserPlugins"];
  ruleInputs?: BabelTransformResult["ruleInputs"];
};

type ResidentOrigin = SidecarOwner &
  Readonly<{
    id: string;
    file: string;
    suffix: string;
    contents: string;
    generation: object;
  }>;

type SidecarData = SidecarOwner & { [residentOrigin]?: ResidentOrigin };
type NativeCssImport = {
  specifier: string;
  resolveDir: string;
  suffix: string;
};

function nativeCssSerializer(
  imports: Map<string, NativeCssImport>,
  root: string
): NonNullable<
  Parameters<
    typeof internalProcessManagedRegistryFile
  >[0]["serializeVirtualCssPath"]
> {
  return ({ fileName, source, origin }) =>
    internalSerializeDefaultCssImport(fileName, source, (specifier) => {
      if (!origin) return specifier;
      const resolveDir = dirname(origin);
      const directory = relative(root, resolveDir).split(sep).join("/");
      // One logical name and CSS text may have several physical URL bases.
      const key = createHash("sha256")
        .update(JSON.stringify([directory, specifier]))
        .digest("hex");
      const request = `mincho-css-import:${key}`;
      imports.set(request, { specifier, resolveDir, suffix: `#mincho-${key}` });
      return request;
    });
}

const integrationHelpers = {
  babelTransformSource,
  compile,
  processDefineRulesPresetRegistryFile: internalProcessManagedRegistryFile,
  runDefineRulesPresetRegistryStep
};

function fullyMinified(options: BuildOptions) {
  return (
    options.minify === true ||
    (options.minifyIdentifiers === true &&
      options.minifySyntax === true &&
      options.minifyWhitespace === true)
  );
}

function optimizationModeForBuild(
  options: BuildOptions,
  explicit?: OptimizationMode
): OptimizationMode {
  if (explicit) return explicit;
  const nodeEnv = options.define?.["process.env.NODE_ENV"];
  const production = nodeEnv
    ? nodeEnv === '"production"' || nodeEnv === "'production'"
    : fullyMinified(options);
  return production ? "production" : "development";
}

// The Node child needs the browser's implicit leaf. In esbuild 0.28.2 a
// process.env define still supplies the object for aliases, but a direct
// process.env.NODE_ENV read gets the leaf unless process or the leaf is defined.
function applicationDefines(host: BuildOptions) {
  if (
    (host.platform ?? "browser") !== "browser" ||
    host.define?.process !== undefined ||
    host.define?.["process.env.NODE_ENV"] !== undefined
  )
    return host.define;
  return {
    ...host.define,
    "process.env.NODE_ENV": fullyMinified(host)
      ? '"production"'
      : '"development"'
  };
}

export interface MinchoEsbuildPluginOptions {
  diagnostics?: MinchoDiagnosticsOptions;
  cache?: MinchoCacheOptions;
  execution?: MinchoExecutionOptions;

  /** Defaults to development unless NODE_ENV or full minification selects production. */
  optimizationMode?: OptimizationMode;
  identifiers?: MinchoIdentifiers;
  bundleSize?: BabelOptions["bundleSize"];
  optimize?: BabelOptions["optimize"];
  includeNodeModulesPattern?: RegExp;
  jsxCssProp?: BabelOptions["jsxCssProp"];

  /** Additional build-time calls; local files are relative to absWorkingDir. */
  extractCalls?: BabelOptions["extractCalls"];
  experimental?: {
    nonInheritingCssVars?: boolean;
    globalAtomicClasses?: boolean;
    compileClass?: boolean;
    cssBooleanGates?: boolean;

    /** Available through the one-shot buildWithMincho API. */
    cssChunkSharing?: MinchoCssChunkSharingOptions;
  };
}

/**
 * Plugin flow:
 * 1. Intercepts TypeScript/JavaScript files (*.tsx, *.jsx, *.ts, *.js)
 * 2. Extracts CSS using Babel and injects imports to generated CSS files (extracted_[hash].css.ts)
 * 3. Processes extracted CSS:
 *    - Resolves all imports in the CSS files
 *    - Bundles the code with proper file scoping
 *    - Generates vanilla-extract compatible .css.ts files
 *    - Hands off to @vanilla-extract/esbuild-plugin for final CSS processing
 * 4. Returns the transformed JavaScript with proper CSS imports
 *
 * This plugin integrates Mincho.js styling with ESBuild's build process,
 * enabling zero-runtime CSS-in-JS with type safety.
 */
export function minchoEsbuildPlugin(
  options: MinchoEsbuildPluginOptions = {}
): EsbuildPlugin {
  return createMinchoEsbuildPlugin(options);
}

type RuntimeLoader = Parameters<PluginBuild["onLoad"]>[1];

function getMinchoScriptLoader(path: string, loaders: BuildOptions["loader"]) {
  return path.endsWith(".css.ts") ? undefined : getScriptLoader(path, loaders);
}

// A retained JSX edge in the first slot can be resolved exactly once, but
// resolve() doesn't say whether a later plugin or the native resolver won.
// Check only an ambiguous same-file result. Compile both parser views without
// running any caller hooks, bundling dependencies, or executing the module.
async function verifyJsxSelection(
  host: BuildOptions,
  specifier: string,
  request: ResolveOptions,
  selected: ResolveResult
) {
  if (
    host.tsconfig ||
    host.tsconfigRaw ||
    selected.pluginData != null ||
    !request.resolveDir
  )
    return;
  // Directory entries and substituted extensions can resolve to the
  // same file too. The native probe below owns that comparison.
  let ambiguous = false;
  const view = await nativeBuild({
    absWorkingDir: host.absWorkingDir,
    entryPoints: { native: selected.path, selected: "mincho:explicit-jsx" },
    outdir: ".",
    bundle: false,
    write: false,
    format: "esm",
    logLevel: "silent",
    platform: host.platform,
    loader: host.loader,
    resolveExtensions: host.resolveExtensions,
    jsx: host.jsx,
    jsxFactory: host.jsxFactory,
    jsxFragment: host.jsxFragment,
    jsxImportSource: host.jsxImportSource,
    jsxDev: host.jsxDev,
    jsxSideEffects: host.jsxSideEffects,
    plugins: [
      {
        name: "mincho:jsx-selection",
        setup(probe) {
          probe.onResolve({ filter: /^mincho:explicit-jsx$/ }, async () => {
            const native = await probe.resolve(specifier, request);
            ambiguous =
              native.path === selected.path &&
              native.sideEffects === selected.sideEffects &&
              native.namespace === selected.namespace &&
              !native.suffix &&
              !native.external;
            return { path: selected.path, suffix: "?explicit" };
          });
        }
      }
    ]
  });
  if (ambiguous && view.outputFiles[0]?.text !== view.outputFiles[1]?.text)
    throw new Error(
      `[mincho] Cannot verify implicit JSX settings for CSS dependency ${specifier} from ${request.importer} (${selected.path}). A later resolver can select the same file without its tsconfig. Place passive observers before Mincho or specify the JSX settings explicitly.`
    );
}

// Relative CJS requests preserved by esbuild run from the emitted entry.
// A single ordinary entry has no [dir] component under the default outbase.
function nodeOutput(host: BuildOptions) {
  const cwd = host.absWorkingDir ?? process.cwd();
  if (host.outfile) return resolvePath(cwd, host.outfile);
  if (
    host.outdir &&
    !host.outbase &&
    !host.stdin &&
    !/[/\\]/.test(host.entryNames ?? "") &&
    Array.isArray(host.entryPoints) &&
    host.entryPoints.length === 1 &&
    typeof host.entryPoints[0] === "string" &&
    !host.entryPoints[0].includes("*")
  )
    return resolvePath(cwd, host.outdir) + sep;
}

// The Node cache outlives a plugin setup (including the wrapper's analysis
// pass). Ownership follows the exact object and never transfers by filename.
const externalDigests = new WeakMap<NodeJS.Module, string>();
const priorChildren = new WeakMap<NodeJS.Module, Set<string>>();

// require(esm) can return the same namespace even after its CommonJS
// wrapper disappears. Never authorize a new digest for that namespace.
const externalNamespaces = new WeakMap<
  object,
  { file: string; hash: string }
>();

function externalJsType(file: string, watches: Set<string>) {
  for (
    let dir = dirname(file);
    !hasNodeModulesSegment(dir, basename);
    dir = dirname(dir)
  ) {
    const manifest = join(dir, "package.json");
    watches.add(manifest);
    try {
      const type: unknown = JSON.parse(
        fs.readFileSync(manifest, "utf8").replace(/^\uFEFF/, "")
      ).type;
      return type === "module" || type === "commonjs" ? type : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "unknown";
    }
    if (dir === dirname(dir)) break;
  }
}

// An ESM "module.exports" export can make require() return any value.
// In a typeless .js file even the package scope cannot identify it. Check
// real export syntax, not __esModule, comments or strings in CommonJS.
const opaqueEsm = new WeakSet<NodeJS.Module>();

function hasModuleSyntax(file: string) {
  try {
    const source = fs.readFileSync(file, "utf8");
    if (!/\bexport\b/.test(source)) return false;
    return (
      parse(source, {
        sourceType: "unambiguous",
        allowReturnOutsideFunction: true,
        allowNewTargetOutsideFunction: true
      }).program.sourceType === "module"
    );
  } catch {
    // Unreadable or unparseable bytes cannot establish CommonJS provenance.
    return true;
  }
}

function verifiedEsmLeaf(file: string, namespace: object, fresh: boolean) {
  try {
    const contents = fs.readFileSync(file);
    const hash = createHash("sha256").update(contents).digest("hex");
    const prior = externalNamespaces.get(namespace);
    if (prior) return prior.file === file && prior.hash === hash;
    // Node's Module.children does not expose the ESM import graph.
    if (!fresh || dataModule({ contents }) !== "leaf") return false;
    externalNamespaces.set(namespace, { file, hash });
    return true;
  } catch {
    // Missing or unreadable bytes cannot verify a retained namespace.
    return false;
  }
}

// Node removes a throwing child, even if it was loaded from a getter on
// a cached parent. Follow literal relative requests for retry watches only.
// They do not establish cache ownership or authorize invalidating a module.
function watchFailedChildren(roots: Set<string>, watches: Set<string>) {
  const pending = new Set(roots);
  for (const file of pending) {
    if (!/\.c?js$/.test(file)) continue;
    try {
      const load = createRequire(file);
      const program = parse(fs.readFileSync(file, "utf8"), {
        sourceType: "commonjs"
      }).program;
      const nodes: unknown[] = [program];
      while (nodes.length) {
        const node = nodes.pop();
        if (!node || typeof node !== "object") continue;
        if (Array.isArray(node)) {
          for (const item of node) nodes.push(item);
          continue;
        }
        if (!("type" in node)) continue;
        for (const child of Object.values(node)) nodes.push(child);
        if (node.type !== "CallExpression") continue;
        const call = node as Extract<
          ReturnType<typeof import("@babel/parser").parseExpression>,
          { type: "CallExpression" }
        >;
        const [request] = call.arguments;
        if (
          call.callee.type !== "Identifier" ||
          call.callee.name !== "require" ||
          call.arguments.length !== 1 ||
          request?.type !== "StringLiteral" ||
          !/^\.{1,2}[/\\]/.test(request.value)
        )
          continue;
        try {
          const child = load.resolve(request.value);
          if (!/\.(?:[cm]?js|json)$/.test(child)) continue;
          watches.add(child);
          pending.add(child);
        } catch {
          // esbuild also watches paths which do not exist yet.
          const target = resolvePath(dirname(file), request.value);
          watches.add(target);
          if (!extname(target))
            for (const suffix of [".js", ".json", "/index.js", "/index.json"])
              watches.add(target + suffix);
        }
      }
    } catch {
      // Preserve the original failure, including unreadable or invalid roots.
    }
  }
}

class ExternalModules {
  // A throwing parent is absent from Node's cache. Keep its retry evidence
  // only for this build context.
  private readonly failed = new Map<string, Set<string>>();

  async evaluate<T>(
    roots: Set<string>,
    watches: Set<string>,
    run: () => Promise<T>
  ) {
    if (!roots.size) return run();
    const cache = createRequire(roots.values().next().value!).cache;
    const digest = (file: string) =>
      createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    const parents = new Map<NodeJS.Module, Set<NodeJS.Module>>();
    const stale = new Set<NodeJS.Module>();
    const inspect = (mod: NodeJS.Module | undefined) => {
      if (!mod || parents.has(mod)) return;
      const hash = externalDigests.get(mod);
      if (!hash) return;
      parents.set(mod, new Set());
      const file = mod.filename;
      if (cache[file] !== mod || !fs.existsSync(file) || digest(file) !== hash)
        stale.add(mod);
      for (const child of mod.children) {
        inspect(child);
        parents.get(child)?.add(mod);
      }
    };
    // Validate this root's own history, including a temporarily detached
    // child that an edited parent may require again on its first execution.
    const histories = new Map<string, Set<string>>();
    for (const file of roots) {
      const root = cache[file];
      const previous =
        (root && priorChildren.get(root)) ??
        this.failed.get(file) ??
        new Set<string>();
      histories.set(file, previous);
      inspect(root);
      for (const path of previous) {
        const child = cache[path];
        if (child && externalDigests.has(child)) inspect(child);
        else previous.delete(path);
      }
    }
    // A new root can synchronously require any already managed child
    // before Node exposes the new edge. Check exact owned cache objects
    // in the same pass that records foreign entries, before running JS.
    const existing = new Set(Object.keys(cache));
    for (const file of existing) inspect(cache[file]);
    for (const mod of stale) {
      for (const parent of parents.get(mod)!) stale.add(parent);
      if (cache[mod.filename] === mod) {
        delete cache[mod.filename];
        existing.delete(mod.filename);
      }
    }
    // An already owned root can require a new child during this evaluation.
    // Only acquire reachable modules that were absent before the call.
    const seen = new Set<NodeJS.Module>();
    let unsupported: Error | undefined;
    const observe = (
      mod: NodeJS.Module | undefined,
      history: Set<string>,
      root: string,
      managed = true
    ) => {
      if (!mod || seen.has(mod)) return;
      seen.add(mod);
      const file = mod.filename;
      if (!/\.(?:[cm]?js|json)$/.test(file)) return;
      const fresh = managed && !existing.has(file);
      const owned = fresh || externalDigests.has(mod);
      const namespace =
        /\.m?js$/.test(file) && types.isModuleNamespaceObject(mod.exports);
      const scope = file.endsWith(".js")
        ? externalJsType(file, watches)
        : undefined;
      if (
        file.endsWith(".mjs") ||
        namespace ||
        scope === "module" ||
        scope === "unknown" ||
        opaqueEsm.has(mod) ||
        (file.endsWith(".js") &&
          !scope &&
          !externalDigests.has(mod) &&
          hasModuleSyntax(file))
      ) {
        // Rewriting the source as CommonJS cannot change a cached wrapper.
        if (!namespace) opaqueEsm.add(mod);
        watches.add(file);
        if (
          namespace &&
          cache[file] === mod &&
          scope !== "commonjs" &&
          scope !== "unknown" &&
          verifiedEsmLeaf(file, mod.exports, fresh)
        )
          return;
        unsupported ??= new Error(
          `[mincho] Cannot verify external ESM dependency ${file} from ${root}. Node retains ESM across rebuilds. Restart the Node process after edits, bundle this dependency, or use CommonJS or JSON.`
        );
        return;
      }
      if (cache[file] !== mod) return;
      if (owned) {
        if (!externalDigests.has(mod)) externalDigests.set(mod, digest(file));
        watches.add(file);
        history.add(file);
      }
      // A warm parent can expose an unverified ESM leaf. Looking through
      // it grants no ownership of that parent or its other dependencies.
      for (const child of mod.children) observe(child, history, root, owned);
    };
    // Check only still-reachable edges after invalidating edited CJS parents.
    for (const file of roots) {
      seen.clear();
      observe(cache[file], histories.get(file)!, file);
    }
    if (unsupported) throw unsupported;
    let result: T;
    try {
      result = await run();
    } catch (error) {
      watchFailedChildren(roots, watches);
      throw error;
    } finally {
      // A module may have finished loading before an export getter or
      // stylesheet failed. Keep it eligible for refresh on the next attempt.
      for (const file of roots) {
        watches.add(file);
        const root = cache[file];
        const history = histories.get(file)!;
        seen.clear();
        observe(root, history, file);
        if (root && externalDigests.has(root)) {
          history.delete(file);
          priorChildren.set(root, history);
          this.failed.delete(file);
        }
      }
      // Node removes a throwing parent from the cache. A newly initialized
      // child's first parent still identifies the failed acquisition. Never
      // claim an unrelated cache addition or a previously warm descendant.
      if ([...roots].some((file) => !cache[file])) {
        for (const file of Object.keys(cache)) {
          if (existing.has(file)) continue;
          const child = cache[file];
          const visited = new Set<NodeJS.Module>();
          for (
            let parent = child?.parent;
            parent && !visited.has(parent);
            parent = parent.parent
          ) {
            if (existing.has(parent.filename)) break;
            visited.add(parent);
            if (roots.has(parent.filename) && !cache[parent.filename]) {
              const history = histories.get(parent.filename)!;
              observe(child, history, parent.filename);
              this.failed.set(parent.filename, history);
              break;
            }
          }
        }
      }
    }
    if (unsupported) throw unsupported;
    return result;
  }
}

function dependencyPath(path: string) {
  return path.includes("node_modules") || /(^|[\\/])\.yarn[\\/]/.test(path);
}

function getOwnedRuntimeLoader(
  build: PluginBuild,
  callback: RuntimeLoader,
  args: OnLoadArgs,
  ownsDirectSlot: boolean,
  knownDecliningLoader?: RuntimeLoader
): RuntimeLoader | undefined {
  const registration = getBuildTransaction(build.initialOptions)?.loaders?.get(
    callback
  );
  if (!registration) return ownsDirectSlot ? callback : undefined;
  // The transaction observer sees actual callback order and preserves its host
  // wrapper. esbuild uses Go regexes, so JS cannot safely replay arbitrary
  // filters. An earlier handler in this namespace remains opaque unless its
  // exact callback is known to decline this input.
  return registration.preceding.some(
    ({ namespace, callback: earlier }) =>
      earlier !== knownDecliningLoader &&
      (!namespace || namespace === args.namespace)
  )
    ? undefined
    : registration.load;
}

function resolutionKey(specifier: string, options: ResolveOptions) {
  return JSON.stringify([
    specifier,
    options.importer,
    options.namespace ?? "file",
    options.kind,
    options.resolveDir,
    Object.entries(options.with ?? {}).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )
  ]);
}

type ScannerRequest = {
  owner: object;
  native: boolean;
  selected?: ResolveResult;
};

class NativeResolverObserver {
  // A second dispatch with the same identity (e.g. a plugin's resolve()
  // query) cannot establish which occurrence belongs to the application.
  readonly requests = new Map<string, ScannerRequest | null>();
  owners = new WeakMap<object, { issuer: string; shared: Set<string> }>();
  readonly directInputs = new Set<string>();
  nativeLoad?: (args: OnLoadArgs) => void;
  private complete?: () => boolean;
  private noTail?: () => boolean;
  observeCssOnly = false;

  clear() {
    this.owners = new WeakMap();
    this.requests.clear();
    this.directInputs.clear();
  }

  start(args: OnResolveArgs) {
    const key = resolutionKey(args.path, args);
    this.requests.set(
      key,
      this.requests.has(key)
        ? null
        : { owner: args.pluginData, native: this.noTail?.() === true }
    );
  }

  private pending(args: OnResolveArgs) {
    if (args.kind !== "import-statement" || !args.pluginData) return;
    const request = this.requests.get(resolutionKey(args.path, args));
    if (request?.owner === args.pluginData) return request;
  }

  private record(
    request: ScannerRequest,
    args: OnResolveArgs,
    selected: ResolveResult,
    native: boolean
  ) {
    if (this.pending(args) !== request || !this.complete?.()) return;
    request.selected = selected;
    request.native = native;
    if (
      selected.namespace === "file" &&
      !selected.external &&
      !selected.suffix &&
      selected.pluginData == null
    )
      this.directInputs.add(selected.path);
  }

  private readonly cssLookups = new WeakMap<
    object,
    { pluginData: unknown; native: boolean }
  >();

  // An erased import has no scanner dispatch. Follow its one host resolve()
  // through the observed tail, even when a resolver returns the native path.
  async resolveCssOnly(
    build: PluginBuild,
    path: string,
    request: ResolveOptions
  ) {
    const token = {};
    const lookup = { pluginData: request.pluginData, native: false };
    this.cssLookups.set(token, lookup);
    try {
      const result = await build.resolve(path, {
        ...request,
        pluginData: token
      });
      return { result, native: lookup.native };
    } finally {
      this.cssLookups.delete(token);
    }
  }

  // esbuild snapshots plugin identities before setup, then reads each setup
  // in order. Hand off only to the next plain registration, restoring it
  // before calling it. A partial chain cannot witness a shared selection.
  observeTail(host: BuildOptions, ...leading: EsbuildPlugin[]) {
    if (types.isProxy(host)) return;
    const plugins: EsbuildPlugin[] | undefined =
      Object.getOwnPropertyDescriptor(host, "plugins")?.value;
    if (!Array.isArray(plugins) || types.isProxy(plugins)) return;
    const chain: EsbuildPlugin[] = [];
    for (let i = 0; i < plugins.length; i++) {
      const plugin = Object.getOwnPropertyDescriptor(plugins, i)?.value;
      if (!plugin || chain.includes(plugin)) return;
      chain.push(plugin);
    }
    const start = chain.indexOf(leading[0]!);
    if (start < 0 || !leading.every((p, i) => chain[start + i] === p)) return;
    const first = start + leading.length;
    const intact = () => hasExactBuildPlugins(host, chain);

    if (first === chain.length) {
      this.noTail = intact;
      return;
    }
    const arm = (index: number) => {
      if (!intact()) return;
      this.observeNextResolver(host, chain[index]!, (build) => {
        if (index + 1 < chain.length) return arm(index + 1);
        if (!intact()) return;
        this.complete = intact;
        // Erased imports have a separate, single-tail lookup contract.
        this.observeCssOnly =
          leading.length === 2 && start === 0 && first === index;
        this.observeFallthrough(build);
      });
    };
    arm(first);
  }

  private observeNextResolver(
    host: BuildOptions,
    next: EsbuildPlugin,
    advance: (build: PluginBuild) => void
  ) {
    if (types.isProxy(next) || Object.getPrototypeOf(next) !== Object.prototype)
      return;
    const descriptor = Object.getOwnPropertyDescriptor(next, "setup");
    if (!descriptor?.writable || typeof descriptor.value !== "function") return;
    const setup: EsbuildPlugin["setup"] = descriptor.value;
    const restore = () => {
      if (Object.getOwnPropertyDescriptor(next, "setup")?.value === observe)
        next.setup = setup;
    };
    const observe: EsbuildPlugin["setup"] = (build) => {
      restore();
      if (build.initialOptions !== host) return setup(build);
      const registered = setup({
        ...build,
        onResolve: (options, callback) =>
          build.onResolve(options, async (args) => {
            const lookup = this.cssLookups.get(args.pluginData);
            if (lookup)
              return callback({ ...args, pluginData: lookup.pluginData });
            const request = this.pending(args);
            const result = await callback(args);
            // Leave the entire native result (including watches) to esbuild.
            // Only plain explicit winners are evidence for the sidecar.
            if (
              request &&
              result &&
              !types.isProxy(result) &&
              Object.getPrototypeOf(result) === Object.prototype
            ) {
              const fields = Object.getOwnPropertyDescriptors(result);
              const path = fields.path?.value;
              if (
                (path || fields.external?.value) &&
                !fields.errors?.value?.length &&
                Object.values(fields).every((field) => "value" in field)
              ) {
                const selected = createStaticCssEvalResolveResult(
                  path || args.path
                );
                selected.namespace = result.namespace || "file";
                selected.pluginData = result.pluginData;
                selected.suffix = result.suffix ?? "";
                selected.external = result.external ?? false;
                selected.sideEffects = result.sideEffects ?? true;
                this.record(request, args, selected, false);
              }
            }
            return result;
          })
      });
      if (registered) return registered.then(() => advance(build));
      advance(build);
    };
    next.setup = observe;
    // A setup failure can terminate esbuild's registration loop early.
    setImmediate(restore);
  }

  private observeFallthrough(build: PluginBuild) {
    // Only the scanner can attest that every registered resolver declined.
    // Reproduce that one native lookup without invoking application hooks.
    build.onResolve({ filter: /.*/, namespace: "file" }, async (args) => {
      const lookup = this.cssLookups.get(args.pluginData);
      if (lookup) {
        lookup.native = true;
        return;
      }
      const request = this.pending(args);
      if (!request || !this.complete?.()) return;
      const native = localGraphResolver(build.initialOptions);
      try {
        const selected = await native.select(
          args.path,
          args.importer,
          args.kind,
          args.with
        );
        this.record(request, args, selected, true);
      } finally {
        await native.dispose();
      }
      return undefined;
    });
    build.onLoad({ filter: /.*/, namespace: "file" }, (args) => {
      if (this.complete?.()) this.nativeLoad?.(args);
      return undefined;
    });
  }
}

/** The native plugin and consumer analysis invoke the same registered handler. */
class NativeCssRuntimeBridge {
  readonly resolvers = new NativeResolverObserver();
  private load?: RuntimeLoader;
  private hostLoad?: RuntimeLoader;
  private scriptLoad?: RuntimeLoader;
  private pending = new Map<string, Promise<OnLoadResult | null | undefined>>();
  private active = new AsyncLocalStorage<ReadonlySet<string>>();
  private generation = 0;
  private knownScriptDeclines = true;

  constructor(
    private readonly context: string,
    private readonly selectLoad: (
      args: OnLoadArgs,
      callback: RuntimeLoader,
      scriptLoad?: RuntimeLoader,
      observedDecline?: RuntimeLoader
    ) => RuntimeLoader | undefined
  ) {}

  begin() {
    this.generation++;
    this.pending.clear();
  }

  register(load: RuntimeLoader) {
    this.load = load;

    return (this.hostLoad = (args: OnLoadArgs) => this.loadShared(args));
  }

  registerScriptLoader(load: RuntimeLoader) {
    this.scriptLoad = load;
  }

  recordNativeLoader(options: Parameters<PluginBuild["onLoad"]>[0]) {
    if (
      (!options.namespace || options.namespace === "file") &&
      (options.filter.source !== cssFileFilter.source ||
        options.filter.flags !== cssFileFilter.flags)
    )
      this.knownScriptDeclines = false;
  }

  declinesScript(args: OnLoadArgs) {
    return (
      args.namespace === "file" &&
      this.knownScriptDeclines &&
      !cssFileFilter.test(args.path)
    );
  }

  private async loadShared(args: OnLoadArgs) {
    const key = JSON.stringify([
      args.namespace,
      args.path,
      args.suffix,
      args.with
    ]);
    if (this.active.getStore()?.has(key)) return { watchFiles: [args.path] };

    const cached = this.pending.get(key);
    if (cached) return cached;
    const active = new Set(this.active.getStore());
    active.add(key);
    const pending = this.active.run(active, async () => this.load?.(args));
    this.pending.set(key, pending);

    try {
      const loaded = await pending;
      if (
        (loaded?.contents === undefined || loaded.errors?.length) &&
        this.pending.get(key) === pending
      )
        this.pending.delete(key);

      return loaded;
    } catch (error) {
      if (this.pending.get(key) === pending) this.pending.delete(key);
      throw error;
    }
  }

  async source(id: string, observedDecline?: RuntimeLoader) {
    const { path, namespace, suffix } = parseEsbuildStaticCssEvalLoadId(id);
    if (namespace !== "file" || !cssFileFilter.test(path)) return undefined;
    const generation = this.generation;
    let loaded: OnLoadResult | null | undefined;
    const args: OnLoadArgs = {
      path,
      namespace,
      suffix,
      with: {},
      pluginData: undefined
    };
    const load =
      this.hostLoad &&
      this.selectLoad(args, this.hostLoad, this.scriptLoad, observedDecline);
    if (!load) return { watchFiles: [path] };

    try {
      loaded = await load(args);
    } catch {
      return { watchFiles: [path] };
    }
    const watchFiles = [
      ...new Set([path, ...(loaded?.watchFiles ?? [])])
    ].sort();

    if (
      generation !== this.generation ||
      loaded?.errors?.length ||
      loaded?.contents === undefined
    )
      return { watchFiles };

    const source =
      typeof loaded.contents === "string"
        ? loaded.contents
        : Buffer.from(loaded.contents).toString("utf8");
    const sourceHash = createHash("sha256").update(source).digest("hex");

    return {
      source,
      sourceHash,
      watchFiles,
      version: JSON.stringify(["esbuild", this.context, id, sourceHash])
    };
  }
}

function createMinchoEsbuildPlugin(
  {
    includeNodeModulesPattern,
    diagnostics: diagnosticsOptions,
    cache: cacheOptions,
    execution: executionOptions,
    optimize: optimizationOverrides,
    bundleSize,
    optimizationMode,
    identifiers,
    jsxCssProp,
    extractCalls,
    experimental
  }: MinchoEsbuildPluginOptions = {},
  getRuntimeBridge?: (build: PluginBuild) => NativeCssRuntimeBridge,
  ownsNativeTail?: (build: PluginBuild, args: OnLoadArgs) => boolean,
  nativeCss = false,
  ownsBuildSetup?: (build: PluginBuild) => boolean
): EsbuildPlugin {
  const plugin: EsbuildPlugin = {
    name: "mincho-js-esbuild",

    setup(build) {
      const runtimeBridge = getRuntimeBridge?.(build);
      const scanner = runtimeBridge?.resolvers ?? new NativeResolverObserver();
      const mode = optimizationModeForBuild(
        build.initialOptions,
        optimizationMode
      );
      const optimize = internalResolveOptimizationOptions(
        mode,
        optimizationOverrides
      );
      if (
        typeof experimental?.cssChunkSharing === "object" &&
        experimental.cssChunkSharing.cost
      )
        throw new Error(
          "CSS sharing cost scenarios are currently supported by the Vite application adapter only."
        );
      if (
        experimental?.cssChunkSharing &&
        !getBuildTransaction(build.initialOptions)
      )
        throw new Error(
          "cssChunkSharing requires buildWithMincho(); plugin-only and context/watch builds are unsupported."
        );

      const execution = new InternalCompilationExecution(
        executionOptions,
        cacheOptions !== false
      );

      const compilationCache =
        cacheOptions !== false ? new InternalCompilationCache() : undefined;

      compilationCache?.configure(
        cacheOptions,
        join(
          build.initialOptions.absWorkingDir ?? process.cwd(),
          ".cache/mincho"
        ),
        "esbuild",
        execution.io
      );
      execution.compilationCache = compilationCache;

      const runtimeOptimizations = new InternalRuntimeOptimizations();
      const scriptOwners = new AsyncLocalStorage<ReadonlySet<string>>();
      const speculativeScript = new AsyncLocalStorage<true>();
      const residentSidecars = new Map<string, ResidentOrigin>();
      let residentGeneration = {};
      const residentPackageNames = new Map<
        string,
        Promise<ReadonlySet<string> | undefined>
      >();

      const setupAliases = internalCaptureBuildAliases(build.initialOptions);
      const ownsAliasSetup = () =>
        ownsBuildSetup?.(build) ??
        hasExactBuildPlugins(build.initialOptions, [plugin]);
      const ownedAliasSetupAtRegistration = ownsAliasSetup();
      // Only this entry and its explicitly inspected static imports can
      // observe the package cells. An extra root or loader withdraws ownership.
      const host = build.initialOptions;
      const entry =
        extractCalls &&
        nativeCss &&
        Array.isArray(host.entryPoints) &&
        host.entryPoints.length === 1
          ? host.entryPoints[0]
          : undefined;
      const ownsProviderSetup = () =>
        ownsAliasSetup() ||
        getBuildTransaction(build.initialOptions)?.onlyMinchoPlugins === true;
      const closedProviderEntry =
        extractCalls &&
        nativeCss &&
        ownsProviderSetup() &&
        build.esbuild.build === nativeBuild &&
        host.bundle &&
        !host.stdin &&
        !includeNodeModulesPattern &&
        !host.inject?.length &&
        !host.alias &&
        !host.define &&
        !host.loader &&
        !host.mangleProps &&
        !host.pure?.length &&
        !host.drop?.length &&
        !host.dropLabels?.length &&
        !host.banner &&
        !host.footer &&
        !host.preserveSymlinks &&
        !host.external?.length &&
        host.packages !== "external" &&
        typeof entry === "string" &&
        !entry.includes("*")
          ? resolvePath(host.absWorkingDir ?? process.cwd(), entry)
          : undefined;
      const ownsProviderRoot = (path: string) =>
        path === closedProviderEntry && ownsProviderSetup();
      const residentAliasInputs = new Map<string, readonly string[]>();
      async function aliasesPreserveNativeOwner(
        path: string,
        generation: object
      ): Promise<boolean> {
        // esbuild snapshots flags before onStart. A subsequently observed
        // change is not permission to reinterpret the native resolution.
        if (!setupAliases?.matches(build.initialOptions)) return false;
        const aliases = setupAliases.entries;
        if (!aliases.length) return true;
        // An unknown later setup can change a flag and restore it in onStart.
        // Snapshot equality proves a configured alias only on the owned path.
        if (!ownedAliasSetupAtRegistration || !ownsAliasSetup()) return false;
        const configuredSource =
          typeof jsxCssProp === "object" && jsxCssProp
            ? jsxCssProp.importSource
            : undefined;
        const [name, target] = aliases[0]!;
        // Only a single configured bare-package alias to a separate physical
        // preset can coexist with the closed plain JS owner.
        if (
          aliases.length !== 1 ||
          name !== configuredSource ||
          !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name) ||
          isBuiltin(name) ||
          !(
            isAbsolute(target) ||
            target.startsWith("./") ||
            target.startsWith("../")
          )
        )
          return false;
        try {
          const targetPath = resolvePath(
            build.initialOptions.absWorkingDir ?? process.cwd(),
            target
          );
          const [owner, preset] = await Promise.all([
            fs.promises.realpath(path),
            fs.promises.realpath(targetPath)
          ]);
          // esbuild can read returned watch paths even for one-shot builds.
          // Never hand it an unused alias that resolved to a special file.
          if (!(await fs.promises.stat(preset)).isFile()) return false;
          if (generation === residentGeneration)
            residentAliasInputs.set(path, [targetPath, preset]);
          if (preset === owner) return false;
          // The declaration graph is traversed once per selected CSS package
          // key and watch generation (including PnP's virtual issuer context).
          const css = createRequire(path).resolve("@mincho-js/css");
          let pending = residentPackageNames.get(css);
          if (!pending) {
            pending = internalCssCompilerDependencyNames(path).catch(
              () => undefined
            );
            residentPackageNames.set(css, pending);
          }
          const names = await pending;
          return (
            generation === residentGeneration &&
            setupAliases.matches(build.initialOptions) &&
            names !== undefined &&
            !names.has(name)
          );
        } catch {
          return false;
        }
      }
      function clearResidentOrigins() {
        residentGeneration = {};
        residentSidecars.clear();
        localCandidates.clear();
        residentPackageNames.clear();
        residentAliasInputs.clear();
      }
      const localRequests = new Map(
        Object.entries(extractCalls ?? {})
          .filter(([request]) => request.startsWith(".") || isAbsolute(request))
          .map(
            ([request, names]) =>
              [
                resolvePath(
                  build.initialOptions.absWorkingDir ?? process.cwd(),
                  request
                ),
                names
              ] as const
          )
      );
      const localCandidates = new Map<string, boolean>();
      const preparationGraph = new PreparationGraph();
      build.onStart(() => runtimeBridge?.begin());
      const preparedScripts = new Map<
        string,
        ReturnType<typeof prepareUncachedScript>
      >();

      const sidecarOwners = new Map<
        string,
        SidecarOwner & { retained?: Set<string> }
      >();

      const sidecarLoads = new Map<string, Promise<OnLoadResult>>();
      const unguardedJsxImporters = new Map<string, object>();
      let jsxGuardGeneration = {};
      build.onDispose?.(async () => {
        scanner.clear();
        await execution.close();
        compilationCache?.clear();
        runtimeOptimizations.clear();
        preparedScripts.clear();
        preparationGraph.clear();
        sidecarOwners.clear();
        sidecarLoads.clear();
        clearResidentOrigins();
      });

      const diagnostics = new CompilationDiagnostics(
        diagnosticsOptions,
        "esbuild"
      );

      const transaction = getBuildTransaction(build.initialOptions);

      if (transaction) {
        const root = build.initialOptions.absWorkingDir ?? process.cwd();
        transaction.cssSharingDiagnostics = {
          record: (detail) => diagnostics.record(root, "css-sharing", detail),

          flush: () => diagnostics.flush(root)
        };
      }

      let nativeApplicationTransform: typeof babelTransformSource | undefined;
      const traced = {
        compile: (options: Parameters<typeof compile>[0]) =>
          diagnostics.run(options.originalPath, "sidecar-compile", () =>
            execution.run(() =>
              integrationHelpers.compile({
                ...options,
                dependencyGraph: optimize.dependencyGraph,
                staticStyles: optimize.staticStyles
              })
            )
          ),

        babelTransformSource: (
          options: Parameters<typeof babelTransformSource>[0],
          resident: boolean
        ) =>
          diagnostics.run(options.filename, "transform", () =>
            execution.run(() =>
              resident
                ? (nativeApplicationTransform ??=
                    internalCreateNativeApplicationTransform())(options)
                : integrationHelpers.babelTransformSource(options)
            )
          ),

        processDefineRulesPresetRegistryFile: (
          options: Parameters<typeof internalProcessManagedRegistryFile>[0],
          diagnosticId = options.filePath
        ) =>
          diagnostics.run(diagnosticId, "css-evaluation", () =>
            execution.run(() =>
              integrationHelpers.processDefineRulesPresetRegistryFile({
                ...options,
                staticStyles: optimize.staticStyles,
                ...(optimize.symbolicTokens ? { symbolicTokens: true } : {}),
                ...(optimize.staticScopedCx ? { staticScopedCx: true } : {})
              })
            )
          )
      };

      const resolvers = new Map<string, string>();
      const resolverCache = new Map<string, string>();

      const staticCssEvalResolutionCache: StaticCssEvalResolutionCache =
        new Map();

      const externalModules = new ExternalModules();
      const hostResolutions = new Map<string, ResolveResult>();
      // An open direct build has no wrapper observer. When we own the first
      // slot, let the native scanner dispatch shared file requests once, with
      // the actual issuer data. A speculative query would call the resolver
      // again, before the application even returns its retained imports.
      const visitedFiles = new Set<string>();
      const pendingSecondary = new Map<string, string>();

      const directFile = (specifier: string, type?: string) => {
        if (
          transaction ||
          ownsProviderSetup() ||
          (extractCalls && Object.hasOwn(extractCalls, specifier)) ||
          (!(isAbsolute(specifier) || /^\.{1,2}[/\\]/.test(specifier)) &&
            (!/^[a-zA-Z0-9_@-]/.test(specifier) ||
              isBuiltin(specifier) ||
              specifier.startsWith("@mincho-js/") ||
              // Registered factory analysis needs the style runtime identity
              // before the host scans ordinary application imports.
              specifier.startsWith("@vanilla-extract/")))
        )
          return false;
        const path = stripStaticCssEvalQuery(specifier);
        return (
          !extname(path) ||
          !!getMinchoScriptLoader(path, host.loader) ||
          isDataFile(path, host.loader, type)
        );
      };
      // Only native dispatch can show that all preceding file loaders declined.
      // A speculative runtime proof may also call loadScript for this same id.
      const nativeFileLoads = new Map<string, string | null>();
      scanner.nativeLoad = (args) => {
        nativeFileLoads.set(inputKey(args), null);
      };
      const loadingFiles = new Map<string, Promise<OnLoadResult | undefined>>();
      const resolutionEvidence = (result: ResolveResult) =>
        result.pluginData === undefined && !result.errors.length
          ? JSON.stringify([
              result.path,
              result.namespace || "file",
              result.suffix,
              result.external,
              result.sideEffects
            ])
          : undefined;

      const staticCssEvalLoadedSourceCache: StaticCssEvalLoadedSourceCache =
        new Map();

      const staticCssEvalProjectEngine = new internalMinchoProjectEngine();

      const assets = new EsbuildAssets(build);

      build.onStart(() => {
        scanner.clear();
        jsxGuardGeneration = {};
        unguardedJsxImporters.clear();
        execution.begin();
        diagnostics.begin();
        compilationCache?.begin();
        runtimeOptimizations.clear();
        preparedScripts.clear();
        preparationGraph.clear();
        sidecarOwners.clear();
        sidecarLoads.clear();
        clearResidentOrigins();
        assets.beginBuild();
      });
      build.onResolve({ filter: /.*/ }, (args) =>
        args.kind === "url-token" ? assets.resolveCssUrl(args.path) : undefined
      );
      build.onResolve({ filter: /.*/, namespace: "file" }, (args) => {
        if (args.kind !== "import-statement") return;
        const owner = scanner.owners.get(args.pluginData);
        if (
          owner?.shared.has(args.path) &&
          owner.issuer === args.importer &&
          dirname(owner.issuer) === args.resolveDir &&
          directFile(args.path, args.with.type)
        )
          // Keep the winning result, including watchFiles and watchDirs,
          // in the scanner. A nested build.resolve loses both watches.
          scanner.start(args);
        return undefined;
      });

      build.onResolve(
        { filter: /^@mincho-js\/react\/jsx(?:-dev)?-runtime$/ },
        async (args) => {
          if (
            (args.kind !== "import-statement" &&
              args.kind !== "require-call") ||
            args.pluginData?.jsxGuardGeneration !== jsxGuardGeneration ||
            unguardedJsxImporters.get(args.importer) !== jsxGuardGeneration
          )
            return;

          return build.resolve(args.path.replace("/jsx", "/compiled-jsx"), {
            importer: args.importer,
            namespace: args.namespace,
            resolveDir: args.resolveDir,
            kind: args.kind,
            pluginData: args.pluginData
          });
        }
      );

      const rootRealpath = getRealpathOrResolvedPath(
        build.initialOptions.absWorkingDir ?? process.cwd()
      );

      build.onEnd(async (result) => {
        resolvers.clear();
        resolverCache.clear();
        staticCssEvalResolutionCache.clear();
        hostResolutions.clear();
        scanner.clear();
        visitedFiles.clear();
        pendingSecondary.clear();
        nativeFileLoads.clear();
        loadingFiles.clear();
        staticCssEvalLoadedSourceCache.clear();
        preparedScripts.clear();
        preparationGraph.clear();
        sidecarOwners.clear();
        sidecarLoads.clear();
        clearResidentOrigins();
        runtimeOptimizations.clear();

        try {
          await diagnostics.run(
            await rootRealpath,
            "input-validation",
            async () => compilationCache?.end(!result?.errors.length)
          );

          if (result) return await assets.finishBuild(result);
        } finally {
          await diagnostics.flush(
            build.initialOptions.absWorkingDir ?? process.cwd()
          );
        }
      });

      const currentOrigin = (origin: ResidentOrigin) =>
        origin.generation === residentGeneration &&
        residentSidecars.get(origin.id) === origin;
      const staleOrigin = (file: string) => ({
        errors: [
          {
            text: "Mincho native application sidecar changed during publication"
          }
        ],
        watchFiles: [file]
      });
      const originData = (origin: ResidentOrigin): SidecarData => ({
        path: origin.path,
        mainFilePath: origin.mainFilePath,
        [residentOrigin]: origin
      });

      build.onResolve({ filter: /^extracted_(.*)\.css\.ts$/ }, async (args) => {
        const origin: ResidentOrigin | undefined =
          args.pluginData?.[residentOrigin];
        if (origin && args.path === origin.path) {
          if (!currentOrigin(origin) || args.importer !== origin.mainFilePath)
            return staleOrigin(origin.mainFilePath);
          return {
            namespace: "extracted-css",
            path: origin.file,
            suffix: origin.suffix,
            pluginData: originData(origin)
          };
        }
        if (!resolvers.has(args.path)) {
          return;
        }

        const resolvedPath = join(args.importer, "..", args.path);

        return {
          namespace: "extracted-css",
          path: resolvedPath,
          pluginData: {
            path: args.path,
            mainFilePath: args.pluginData?.mainFilePath
          }
        };
      });

      async function compileSidecar(
        path: string,
        pluginData: SidecarData
      ): Promise<OnLoadResult> {
        const origin = pluginData[residentOrigin];
        const resolverContents =
          origin?.contents ?? resolvers.get(pluginData.path)!;
        const parserPlugins = origin
          ? origin.parserPlugins
          : sidecarOwners.get(path)?.parserPlugins;
        const ruleInputs =
          origin?.ruleInputs ?? sidecarOwners.get(path)?.ruleInputs;
        const runtimeExternals = new Set<string>();
        const evaluationWatches = new Set<string>();
        const assetBridge = assets.createCompileBridge(evaluationWatches);
        const plugins = [assetBridge.plugin];
        const accepted = transaction?.wrapperInputs?.child(
          pluginData.mainFilePath,
          path
        );
        if (accepted) plugins.push(accepted);
        const compiler = transaction?.wrapperInputs?.options ?? host;
        const { mangleProps, mangleQuoted, reserveProps, mangleCache } =
          compiler;
        if (mangleProps) {
          // Property selection can change a style value. Apply the same rules
          // on both sides of the child bundle. The extra plugin bypasses
          // cached child output, including results from another mangle cache.
          plugins.push({
            name: "mincho-child-property-mangling",
            setup(child) {
              Object.assign(child.initialOptions, {
                mangleProps,
                mangleQuoted,
                reserveProps,
                mangleCache
              });
            }
          });
        }
        const {
          source,
          watchFiles = [],
          watchDirs,
          cssScopeOrigins
        } = await traced.compile({
          esbuild: build.esbuild,
          filePath: path,
          originalPath: pluginData.mainFilePath!,
          contents: resolverContents,
          ruleInputs,
          externals: [],
          cwd: compiler.absWorkingDir,
          loader: assets.getCompileLoaders(),
          define: applicationDefines(compiler),
          scriptOptions: {
            resolveExtensions: compiler.resolveExtensions,
            preserveSymlinks: compiler.preserveSymlinks,
            nodePaths: compiler.nodePaths,
            jsx: compiler.jsx,
            jsxFactory: compiler.jsxFactory,
            jsxFragment: compiler.jsxFragment,
            jsxImportSource: compiler.jsxImportSource,
            jsxDev: compiler.jsxDev,
            jsxSideEffects: compiler.jsxSideEffects,
            tsconfig: compiler.tsconfig,
            tsconfigRaw: compiler.tsconfigRaw
          },
          resolveApplicationImports: "files",
          ...((ruleInputs?.length ||
            compiler.platform !== "node" ||
            compiler.resolveExtensions ||
            // Package externals can also select a different implementation
            // at runtime (Node require vs. the child compiler's import).
            compiler.external?.length ||
            compiler.packages === "external" ||
            compiler.conditions ||
            compiler.mainFields ||
            // A caller resolver can supply its own package selection on Node too.
            (host.plugins?.length && !ownsProviderSetup())) && {
            resolveHostPackage: async (
              { path: specifier, ...request },
              possibleBrowserDisable
            ) => {
              const key = resolutionKey(specifier, request);
              const captured = transaction?.wrapperInputs?.selection({
                path: specifier,
                ...request
              });
              const retained =
                request.importer === pluginData.mainFilePath &&
                request.kind === "import-statement"
                  ? sidecarOwners.get(path)?.retained?.has(specifier)
                  : undefined;
              const dispatch = scanner.requests.get(key);
              const dispatched = dispatch !== undefined;
              let observed = dispatched
                ? dispatch?.selected
                : hostResolutions.get(key);
              const nativeRequest = dispatch?.native === true;
              // TypeScript can erase an import used only by the extracted rule.
              // In the first slot a missing scanner dispatch is a CSS-only edge.
              const erased =
                !dispatched &&
                !observed &&
                retained &&
                directFile(specifier, request.with.type) &&
                host.plugins?.[0] === plugin;
              if (
                !captured &&
                !observed &&
                !erased &&
                (retained || dispatched) &&
                directFile(specifier, request.with.type)
              ) {
                // Do not call an earlier resolver again. Reproduce only the
                // native fallback after an observed decline and a known tail.
                if (
                  !nativeRequest ||
                  !(
                    host.plugins?.at(-1) === plugin ||
                    ownsNativeTail?.(build, {
                      namespace: "file",
                      path: specifier,
                      with: request.with,
                      suffix: "",
                      pluginData: undefined
                    })
                  )
                )
                  throw new Error(
                    `[mincho] Cannot verify the host resolution of CSS dependency ${specifier} from ${request.importer}. Use buildWithMincho to capture the selected input.`
                  );
                const native = localGraphResolver(compiler);
                try {
                  observed = await native.select(
                    specifier,
                    request.importer,
                    request.kind,
                    request.with
                  );
                } finally {
                  await native.dispose();
                }
              }
              const cssOnly = retained === false || erased;
              // Only a fully observed chain can keep the lookup token private.
              const cssLookup =
                cssOnly &&
                !captured &&
                !observed &&
                scanner.observeCssOnly &&
                directFile(specifier, request.with.type)
                  ? await scanner.resolveCssOnly(build, specifier, request)
                  : undefined;
              let selected =
                captured ??
                observed ??
                cssLookup?.result ??
                (await build.resolve(specifier, request));
              if (selected.errors.length) {
                const [error] = selected.errors;
                // build.resolve lacks the calling source's try/catch context.
                // Preserve errors from actual resolver callbacks and config.
                if (
                  request.kind === "require-call" &&
                  selected.errors.length === 1 &&
                  !selected.path &&
                  error &&
                  !error.pluginName &&
                  !error.id &&
                  error.location === null &&
                  error.detail === undefined
                )
                  return { nativeRequireError: error };
                throw new Error(selected.errors.map((e) => e.text).join("\n"));
              }
              if (selected.external) {
                // An explicit Node CJS external is loaded by require from the
                // output, outside both the app's and the child's transforms.
                if (
                  compiler.platform === "node" &&
                  (compiler.format ?? "cjs") === "cjs" &&
                  ((isAbsolute(selected.path) &&
                    selected.path.endsWith(".cjs")) ||
                    /^\.{1,2}[/\\].+\.cjs$/.test(selected.path) ||
                    (!selected.path.startsWith(".") &&
                      !isAbsolute(selected.path) &&
                      !isBuiltin(selected.path) &&
                      !selected.path.startsWith("#") &&
                      !selected.path.includes(":"))) &&
                  !selected.suffix &&
                  !Object.keys(request.with).length
                ) {
                  const output = isAbsolute(selected.path)
                    ? selected.path
                    : nodeOutput(compiler);
                  if (!output)
                    throw new Error(
                      `[mincho] Cannot establish the Node output directory for CSS external ${specifier} from ${request.importer}.`
                    );
                  const runtime = createRequire(output).resolve(selected.path);
                  runtimeExternals.add(runtime);
                  return { runtimeExternal: runtime };
                }
                if (captured || selected.path !== specifier)
                  return { path: selected.path, external: true };
                return;
              }
              if (!selected.path) return;
              const nativeSelection =
                captured?.nativePackage ??
                (ownsProviderSetup() || nativeRequest);
              const browser = await browserFileSelection(
                build,
                compiler,
                specifier,
                request,
                selected,
                !transaction?.onlyMinchoPlugins && possibleBrowserDisable,
                nativeSelection &&
                  usesNativePackageResolution(
                    compiler,
                    { path: specifier, ...request },
                    selected
                  )
              );
              if (browser?.secondary) {
                const secondary = browser.secondary;
                const id = inputKey({
                  path: secondary,
                  namespace: "file",
                  suffix: "",
                  with: request.with,
                  pluginData: undefined
                });
                if (visitedFiles.has(id)) {
                  selected = { ...selected, path: secondary };
                } else {
                  // There is no scan-complete hook before write:true. If a
                  // later branch visits this exact file, stop its load before
                  // esbuild can link the graph with an obsolete sidecar.
                  pendingSecondary.set(
                    id,
                    `[mincho] Late secondary selection for CSS dependency ${specifier} from ${request.importer}: ${secondary} was visited after selecting ${selected.path}.`
                  );
                }
              }
              const instance = inputKey({
                path: selected.path,
                namespace: selected.namespace,
                suffix: selected.suffix,
                pluginData: selected.pluginData,
                with: request.with
              });
              const data = isDataFile(
                selected.path,
                compiler.loader,
                request.with.type
              );
              // Owning the first slot proves a normal application script load.
              // After a decline, only a known native tail can attest disk bytes.
              const needsLoadProof =
                !transaction &&
                !cssOnly &&
                (host.plugins?.[0] !== plugin ||
                  selected.pluginData != null ||
                  (!ownsProviderSetup() &&
                    (data || dependencyPath(selected.path)))) &&
                (data || getMinchoScriptLoader(selected.path, compiler.loader));
              // Joining a dispatched Mincho load is safe. Never wait for a
              // callback that a preceding winner can prevent from running.
              const loading = loadingFiles.get(instance);
              if (needsLoadProof && loading)
                await preparationGraph.wait(
                  request.importer,
                  selected.path,
                  () => loading
                );
              const recordedSource = nativeFileLoads.get(instance);
              if (
                selected.namespace !== "file" ||
                !isAbsolute(selected.path) ||
                !fs
                  .statSync(selected.path, { throwIfNoEntry: false })
                  ?.isFile() ||
                (needsLoadProof &&
                  (recordedSource === undefined ||
                    (recordedSource !== null &&
                      fs.readFileSync(selected.path, "utf8") !==
                        recordedSource)))
              )
                throw new Error(
                  `[mincho] Cannot evaluate CSS dependency ${specifier} from ${request.importer} using its host loader (${selected.namespace}:${selected.path}). Use buildWithMincho to capture caller loader results.`
                );
              // The closed two-pass host has a physical snapshot loader after
              // Mincho. It supplies the file bytes even at a disabled address.
              if (browser?.disabled) {
                // A loader can supply real bytes even for a native disabled
                // address. Only the known, declining Mincho handlers prove empty.
                const args = {
                  pluginData: selected.pluginData,
                  path: selected.path,
                  namespace: selected.namespace,
                  suffix: selected.suffix,
                  with: request.with
                };
                if (
                  !ownedAliasSetupAtRegistration ||
                  !ownsAliasSetup() ||
                  (runtimeBridge && !runtimeBridge.declinesScript(args)) ||
                  includeNodeModulesPattern?.global ||
                  includeNodeModulesPattern?.sticky ||
                  selected.suffix ||
                  Object.keys(request.with).length ||
                  !getMinchoScriptLoader(selected.path, compiler.loader)
                )
                  throw new Error(
                    `[mincho] Cannot establish the loader for disabled CSS dependency ${specifier} from ${request.importer}.`
                  );
                // An eligible Mincho script loader wins ahead of native empty.
                // Its physical source follows the existing child transform path.
                if (
                  (selected.path.includes("node_modules") ||
                    /(^|[/\\])\.yarn[/\\]/.test(selected.path)) &&
                  !includeNodeModulesPattern?.test(selected.path)
                )
                  return {
                    path: selected.path,
                    empty: "native" as const,
                    sideEffects: selected.sideEffects
                  };
              }
              if (
                observed &&
                !dispatched &&
                (retained || scanner.directInputs.has(request.importer)) &&
                directFile(specifier) &&
                usesNativeScriptResolution(
                  { path: specifier, ...request },
                  observed,
                  compiler.loader
                )
              )
                await verifyJsxSelection(
                  compiler,
                  specifier,
                  request,
                  observed
                );
              const repeated =
                request.importer === pluginData.mainFilePath &&
                ruleInputs?.some((input) => input.source === specifier);
              return {
                path: selected.path,
                suffix: selected.suffix,
                ...(repeated && {
                  readSource: async () => {
                    // Reuse the script returned by this host's loader. In the
                    // first slot prepareScript is the application loader itself.
                    if (typeof recordedSource === "string")
                      return recordedSource;
                    if (
                      !needsLoadProof &&
                      !selected.suffix &&
                      !selected.pluginData &&
                      (!transaction || transaction.onlyMinchoPlugins) &&
                      !Object.keys(request.with).length
                    ) {
                      const script = await prepareScript(selected.path);
                      if (script && script !== deferredApplicationView)
                        return script.result.code;
                    }
                    throw new Error(
                      "Cannot verify selected producer " +
                        specifier +
                        " from " +
                        request.importer
                    );
                  }
                }),
                // Repeated initializers must pass through readSource. A native
                // child fallthrough would skip verification of the producer.
                nativeJsx:
                  !repeated &&
                  (captured?.nativeJsx ??
                    ((ownsProviderSetup() ||
                      nativeRequest ||
                      cssLookup?.native === true) &&
                      usesNativeScriptResolution(
                        { path: specifier, ...request },
                        selected,
                        compiler.loader
                      ))),
                sideEffects: selected.sideEffects
              };
            }
          }),
          alias: origin ? setupAliases?.alias : compiler.alias,
          plugins,
          cacheBridge: origin
            ? {
                ...assetBridge.cacheBridge,
                key: JSON.stringify([assetBridge.cacheBridge.key, origin.id])
              }
            : assetBridge.cacheBridge,
          cache: compilationCache,
          readFileBytes: transaction?.snapshot.readFile.bind(
            transaction.snapshot
          ),
          readFile: transaction
            ? (filePath: string) =>
                transaction.snapshot
                  .readFile(filePath)
                  .then((bytes) => bytes.toString("utf8"))
            : undefined,
          resolverCache,
          ...(parserPlugins ? { parserPlugins } : {})
        });

        if (origin && !currentOrigin(origin))
          return staleOrigin(origin.mainFilePath);
        const cssImports = new Map<string, NativeCssImport>();

        try {
          const {
            ancestorStyleSpecifiers,
            source: registrySource,
            symbolicTokens,
            packageGraph
          } = await integrationHelpers.runDefineRulesPresetRegistryStep(() => {
            if (origin && !currentOrigin(origin))
              throw new Error(
                "Mincho native application sidecar changed before CSS evaluation"
              );
            const evaluation: Parameters<
              typeof internalProcessManagedRegistryFile
            >[0] = {
              source,
              cssScopeOrigins,
              filePath: path,
              outputCss: undefined,
              ...(nativeCss && {
                serializeVirtualCssPath: nativeCssSerializer(
                  cssImports,
                  compiler.absWorkingDir ?? process.cwd()
                )
              }),
              identOption: internalResolveIdentifiers(mode, identifiers)
            };
            return externalModules.evaluate(
              runtimeExternals,
              evaluationWatches,
              () =>
                origin
                  ? traced.processDefineRulesPresetRegistryFile(
                      internalNativeApplicationEvaluationOptions(
                        evaluation,
                        origin.id
                      ),
                      origin.file + origin.suffix
                    )
                  : traced.processDefineRulesPresetRegistryFile(evaluation)
            );
          });

          if (transaction) {
            if (!packageGraph)
              throw new Error(
                "Mincho build requires package graph metadata from the registry."
              );

            // Babel currently emits one extracted module per source. Keep
            // multiple extraction identities complete and order-independent.
            recordPackageGraph(
              transaction,
              pluginData.mainFilePath,
              path,
              packageGraph
            );
          }

          const contents = `${ancestorStyleSpecifiers
            .map((specifier) => `import ${JSON.stringify(specifier)};`)
            .join(
              "\n"
            )}${ancestorStyleSpecifiers.length === 0 ? "" : "\n"}${await internalOptimizeCompiledRecipeSource(registrySource, path, { optimize, bundleSize })}`;

          return {
            contents,
            ...((cssImports.size || symbolicTokens) && {
              pluginData: {
                ...(cssImports.size && { [sidecarCssImports]: cssImports }),
                ...(symbolicTokens && {
                  symbolicTokens: internalRebindSymbolicTokenArtifact(
                    symbolicTokens,
                    contents
                  )
                })
              }
            }),
            loader: "js",
            resolveDir: dirname(path),
            ...(watchDirs?.length ? { watchDirs } : {}),
            watchFiles: [...new Set([...watchFiles, ...evaluationWatches])]
          };
        } catch (error) {
          if (runtimeExternals.size)
            return {
              watchFiles: [
                ...new Set([
                  ...watchFiles,
                  ...runtimeExternals,
                  ...evaluationWatches
                ])
              ],
              ...(watchDirs?.length ? { watchDirs } : {}),
              errors: [
                {
                  text: error instanceof Error ? error.message : String(error),
                  detail: error
                }
              ]
            };
          if (error instanceof ReferenceError) {
            return {
              errors: [
                {
                  text: error.toString(),
                  detail:
                    "This usually happens if you use a browser api at the top level of a file being imported."
                }
              ]
            };
          }

          throw error;
        }
      }

      async function loadSidecar(
        path: string,
        supplied?: SidecarData,
        suffix = ""
      ): Promise<OnLoadResult> {
        if (transaction?.wrapperInputs?.preparing(path))
          throw new Error("Circular wrapper sidecar preparation for " + path);
        const origin = supplied?.[residentOrigin];
        if (
          origin &&
          (!currentOrigin(origin) ||
            origin.file !== path ||
            origin.suffix !== suffix)
        )
          return staleOrigin(origin.mainFilePath);
        const key = origin?.id ?? path;
        const cached = sidecarLoads.get(key);
        if (cached && !origin) return cached;
        const owner = origin ? supplied : (sidecarOwners.get(path) ?? supplied);
        if (!owner) return {};
        const pending = cached ?? compileSidecar(path, owner);
        if (!cached) sidecarLoads.set(key, pending);
        const discard = () => {
          if (sidecarLoads.get(key) === pending) sidecarLoads.delete(key);
        };

        try {
          const result = await pending;
          if (result.errors?.length) discard();
          return origin && !currentOrigin(origin)
            ? staleOrigin(origin.mainFilePath)
            : result;
        } catch (error) {
          discard();
          if (origin && !currentOrigin(origin))
            return staleOrigin(origin.mainFilePath);
          throw error;
        }
      }

      build.onLoad({ filter: /.*/, namespace: "extracted-css" }, (args) => {
        const load = () => loadSidecar(args.path, args.pluginData, args.suffix);
        const owner = sidecarOwners.get(args.path);
        const source = owner && resolvers.get(owner.path);
        return (
          (owner && source && !sidecarLoads.has(args.path)
            ? transaction?.wrapperInputs?.collect(
                args,
                owner.mainFilePath,
                source,
                load
              )
            : undefined) ?? load()
        );
      });

      async function prepareScript(path: string, native = false) {
        const generation = residentGeneration;
        if (scriptOwners.getStore()?.has(path)) return;
        const compiler = transaction?.wrapperInputs?.options ?? host;
        const loader = getMinchoScriptLoader(path, compiler.loader);
        if (!loader) return;

        if (dependencyPath(path)) {
          if (
            !includeNodeModulesPattern ||
            !includeNodeModulesPattern.test(path)
          )
            return;
        }

        const source = transaction
          ? (await transaction.snapshot.readFile(path)).toString("utf8")
          : compilationCache?.hasActiveInputs
            ? Buffer.from(
                await diagnostics.run(path, "source-read", () =>
                  compilationCache.readFile(path)
                )
              ).toString("utf8")
            : await fs.promises.readFile(path, "utf8");

        let resident = false;
        const registered = localRequests.get(path);
        if (
          loader === "js" &&
          registered?.length &&
          !transaction &&
          build.initialOptions.plugins?.[0] === plugin &&
          build.esbuild.build === nativeBuild &&
          /\blet\b/.test(source) &&
          /\bfunction\b/.test(source) &&
          (await aliasesPreserveNativeOwner(path, generation))
        ) {
          const candidateKey = path + "\0" + source;
          const previous = localCandidates.get(candidateKey);
          if (previous !== undefined) resident = previous;
          else {
            resident = internalPossibleNativeApplicationInput(
              path,
              source,
              registered
            );
            if (generation === residentGeneration)
              localCandidates.set(candidateKey, resident);
          }
        }
        // A speculative import cannot get a final native occurrence in advance.
        // Do not let it publish a legacy sidecar or wait for the host scanner.
        if (resident && (!native || generation !== residentGeneration))
          return deferredApplicationView;
        const key = path + "\0" + (resident ? "resident\0" : "") + source;
        const cached = preparedScripts.get(key);
        const owner = [...(scriptOwners.getStore() ?? [])].at(-1);
        const observe = async (
          pending: ReturnType<typeof prepareUncachedScript>
        ) => {
          const value = await preparationGraph.wait(owner, path, () => pending);
          return resident && generation !== residentGeneration
            ? deferredApplicationView
            : value;
        };
        if (cached) return observe(cached);

        const owners = new Set(scriptOwners.getStore());
        owners.add(path);
        const pending = scriptOwners.run(owners, () =>
          prepareUncachedScript(path, source, loader, resident, generation)
        );
        preparedScripts.set(key, pending);

        try {
          return await observe(pending);
        } catch (error) {
          if (preparedScripts.get(key) === pending) preparedScripts.delete(key);

          throw error;
        }
      }

      async function prepareUncachedScript(
        path: string,
        source: string,
        loader: NonNullable<ReturnType<typeof getScriptLoader>>,
        resident: boolean,
        generation: object
      ) {
        const ownerGeneration = jsxGuardGeneration;
        const ownerSourceHash = createHash("sha256")
          .update(source)
          .digest("hex");
        const provider = createEsbuildStaticCssEvalSourceProvider({
          build: {
            ...build,
            async resolve(specifier, options = {}) {
              // Ordinary CSS analysis cannot observe a caller loader before
              // the owner has returned its imports to the native scanner.
              const inputs = transaction?.wrapperInputs;
              // A JSX css prop is consumed during the source transform.
              // There may be no retained import for the scanner to visit.
              if (
                options.kind === "import-statement" &&
                directFile(specifier, options.with?.type) &&
                !(
                  jsxCssProp &&
                  (loader === "jsx" || loader === "tsx") &&
                  host.plugins?.[0] === plugin
                )
              )
                return createStaticCssEvalResolveResult("");
              const result = await build.resolve(
                specifier,
                inputs?.resolveFilters.length &&
                  !extractCalls &&
                  options.pluginData == null
                  ? { ...options, pluginData: inputs.analysisProbe }
                  : options
              );
              const evidence = resolutionEvidence(result);
              const key = resolutionKey(specifier, options);
              if (evidence) hostResolutions.set(key, result);
              else hostResolutions.delete(key);
              return result;
            }
          },
          ownerId: path,
          ownerSource: source,
          assets,
          rootRealpath,
          resolutionCache: staticCssEvalResolutionCache,
          loadedSourceCache: staticCssEvalLoadedSourceCache
        });

        const compiler = transaction?.wrapperInputs?.options ?? host;
        const options = {
          filename: path,
          root: await rootRealpath,
          source,
          loader,
          babel: {
            ...(compiler.mangleProps && {
              preserveCssKeys: {
                mangleProps: [
                  compiler.mangleProps.source,
                  compiler.mangleProps.flags
                ] as const,
                mangleQuoted: compiler.mangleQuoted,
                reserveProps:
                  compiler.reserveProps &&
                  ([
                    compiler.reserveProps.source,
                    compiler.reserveProps.flags
                  ] as const),
                unmangled: Object.entries(compiler.mangleCache ?? {})
                  .filter(([key, value]) => value === false || value === key)
                  .map(([key]) => key)
              }
            }),
            jsxCssProp,
            extractCalls,
            optimize,
            bundleSize,
            experimental: {
              ...(experimental?.nonInheritingCssVars !== undefined
                ? { nonInheritingCssVars: experimental.nonInheritingCssVars }
                : {}),
              ...(experimental?.globalAtomicClasses !== undefined
                ? { globalAtomicClasses: experimental.globalAtomicClasses }
                : {}),
              ...(experimental?.compileClass !== undefined
                ? { compileClass: experimental.compileClass }
                : {}),
              ...(experimental?.cssBooleanGates !== undefined
                ? { cssBooleanGates: experimental.cssBooleanGates }
                : {})
            },
            compilationCache,
            ...(extractCalls && {
              providerRoot: ownsProviderRoot(path)
                ? ("closed" as const)
                : ("open" as const)
            }),
            deferRuleInputs: true,
            staticCssEvalSourceProvider: provider,
            consumerRuntimeSource: async (
              id: string,
              request?: Parameters<
                NonNullable<BabelOptions["consumerRuntimeSource"]>
              >[1]
            ) => {
              const host = parseEsbuildStaticCssEvalLoadId(id);
              if (request?.purpose === "intrinsic-owner") {
                const hostOptions = compiler;
                // Additional veto observation under the standard-intrinsics
                // model, NOT proof of the final Babel output or a complete
                // execution graph. Native discovery reads nearest/extended
                // tsconfigs under the host's stable-build-input assumption;
                // esbuild does not expose that configuration closure here.
                if (
                  host.namespace !== "file" ||
                  host.suffix ||
                  !isAbsolute(host.path) ||
                  host.path !== path ||
                  hostOptions.inject?.length ||
                  !getOwnedRuntimeLoader(
                    build,
                    loadScript,
                    {
                      path,
                      namespace: "file",
                      suffix: "",
                      with: {},
                      pluginData: undefined
                    },
                    build.initialOptions.plugins?.[0] === plugin
                  )
                )
                  return undefined;
                const unavailable = { watchFiles: [path], authoringId: path };
                if (
                  request.sourceHash !== ownerSourceHash ||
                  ownerGeneration !== jsxGuardGeneration
                )
                  return unavailable;
                try {
                  // Never reuse a native view across requests/cache validation.
                  // No user plugins, injection, bundling, execution or writes.
                  const view = await nativeBuild({
                    absWorkingDir: hostOptions.absWorkingDir,
                    entryPoints: [path],
                    bundle: false,
                    write: false,
                    metafile: true,
                    format: "esm",
                    treeShaking: false,
                    logLevel: "silent",
                    platform: hostOptions.platform,
                    target: hostOptions.target,
                    supported: hostOptions.supported,
                    define: hostOptions.define,
                    tsconfig: hostOptions.tsconfig,
                    tsconfigRaw: hostOptions.tsconfigRaw,
                    jsx: hostOptions.jsx,
                    jsxFactory: hostOptions.jsxFactory,
                    jsxFragment: hostOptions.jsxFragment,
                    jsxImportSource: hostOptions.jsxImportSource,
                    jsxDev: hostOptions.jsxDev,
                    jsxSideEffects: hostOptions.jsxSideEffects,
                    plugins: [
                      {
                        name: "mincho-intrinsic-owner-observation",
                        setup(native) {
                          native.onLoad(
                            { filter: /.*/, namespace: "file" },
                            (args) =>
                              args.path === path
                                ? {
                                    contents: source,
                                    loader,
                                    resolveDir: dirname(path)
                                  }
                                : {
                                    errors: [
                                      {
                                        text: "Unexpected native owner observation input"
                                      }
                                    ]
                                  }
                          );
                        }
                      }
                    ]
                  });
                  if (
                    ownerGeneration !== jsxGuardGeneration ||
                    view.outputFiles?.length !== 1
                  )
                    return unavailable;
                  const observedSource = view.outputFiles[0]!.text;
                  const sourceHash = createHash("sha256")
                    .update(observedSource)
                    .digest("hex");
                  return {
                    source: observedSource,
                    sourceHash,
                    authoringId: path,
                    watchFiles: [path],
                    version: JSON.stringify([
                      "esbuild-intrinsic-owner-veto/v1",
                      path,
                      ownerSourceHash,
                      sourceHash
                    ])
                  };
                } catch {
                  return unavailable;
                }
              }
              const sidecarOwner =
                host.namespace === "extracted-css" || host.namespace === "file"
                  ? sidecarOwners.get(host.path)?.mainFilePath
                  : undefined;
              if (sidecarOwner) {
                if (scriptOwners.getStore()?.has(sidecarOwner))
                  return {
                    watchFiles: [sidecarOwner],
                    authoringId: sidecarOwner
                  };

                const loaded = await loadSidecar(host.path);
                const watchFiles = [
                  ...new Set([sidecarOwner, ...(loaded.watchFiles ?? [])])
                ];
                if (
                  loaded.errors?.length ||
                  typeof loaded.contents !== "string"
                )
                  return { watchFiles, authoringId: sidecarOwner };

                const sourceHash = createHash("sha256")
                  .update(loaded.contents)
                  .digest("hex");

                return {
                  source: loaded.contents,
                  sourceHash,
                  authoringId: sidecarOwner,
                  watchFiles,
                  version: JSON.stringify(["esbuild-sidecar", id, sourceHash])
                };
              }

              if (host.namespace !== "file") return undefined;
              const file = host.path;
              const scriptLoader = getMinchoScriptLoader(file, compiler.loader);
              // Match actual onLoad order: our script handler precedes native
              // CSS, including scripts whose names also match cssFileFilter.
              // Observe its owned output below rather than a later handler.
              if (!scriptLoader) {
                const native = await runtimeBridge?.source(id);
                if (native !== undefined) return native;

                const loader = effectiveLoader(file, compiler.loader);
                const args: OnLoadArgs = {
                  path: file,
                  namespace: "file",
                  suffix: host.suffix,
                  pluginData: undefined,
                  with: {}
                };
                // This is the core loader's non-JS contract, not a filename
                // whitelist: both the complete callback order and effective
                // loader must prove that no plugin can substitute JavaScript.
                const ownedHead = getOwnedRuntimeLoader(
                  build,
                  loadScript,
                  args,
                  build.initialOptions.plugins?.[0] === plugin
                );
                const registeredTail = getBuildTransaction(
                  build.initialOptions
                )?.loaders?.get(loadScript)?.nativeFileFallback;
                const ownedTail =
                  (registeredTail && runtimeBridge?.declinesScript(args)) ||
                  build.initialOptions.plugins?.at(-1) === plugin ||
                  ownsNativeTail?.(build, args);
                if (
                  isAbsolute(file) &&
                  !host.suffix &&
                  ownedHead &&
                  ownedTail &&
                  request?.purpose === "intrinsic-effects" &&
                  request.attributes === "none" &&
                  (loader === "css" || loader === "local-css")
                ) {
                  const importer = parseEsbuildStaticCssEvalLoadId(
                    request.importerId
                  );
                  if (importer.namespace !== "file" || importer.suffix)
                    return { watchFiles: [file] };
                  const resolveOptions: ResolveOptions = {
                    importer: importer.path,
                    namespace: "file",
                    kind:
                      request.resolutionMode === "require"
                        ? "require-call"
                        : "import-statement",
                    resolveDir: dirname(importer.path)
                  };
                  const key = resolutionKey(request.specifier, resolveOptions);
                  const previous = hostResolutions.get(key);
                  const original = previous && resolutionEvidence(previous);
                  if (!original) return { watchFiles: [file] };
                  const resolved = await build.resolve(
                    request.specifier,
                    resolveOptions
                  );
                  const observed = resolutionEvidence(resolved);
                  if (
                    !observed ||
                    observed !== original ||
                    resolved.external ||
                    (resolved.namespace && resolved.namespace !== "file") ||
                    resolved.suffix ||
                    stripStaticCssEvalQuery(resolved.path) !== resolved.path ||
                    (await getRealpathOrResolvedPath(resolved.path)) !==
                      (await getRealpathOrResolvedPath(file))
                  )
                    return { watchFiles: [file] };
                  const bytes = transaction
                    ? await transaction.snapshot.readFile(file)
                    : compilationCache?.hasActiveInputs
                      ? await compilationCache.readFile(file)
                      : await fs.promises.readFile(file);
                  const sourceHash = createHash("sha256")
                    .update(bytes)
                    .digest("hex");
                  return {
                    watchFiles: [file],
                    authoringId: file,
                    intrinsicEffects: {
                      kind: "native-css" as const,
                      loader,
                      sourceHash,
                      version: JSON.stringify([
                        "esbuild-native-css/v1",
                        id,
                        loader,
                        sourceHash,
                        original
                      ])
                    }
                  };
                }

                // A separately installed host plugin has no callable load API.
                // Never substitute authoring text for an unavailable CSS view.
                if (cssFileFilter.test(file)) return { watchFiles: [file] };
              }
              if (!isAbsolute(file)) return undefined;
              if (!scriptLoader)
                return request?.purpose === "intrinsic-effects"
                  ? { watchFiles: [file] }
                  : undefined;
              if (
                scriptOwners.getStore()?.has(file) ||
                scriptLoadStack.getStore()?.has(file)
              )
                return { watchFiles: [file], authoringId: file };

              const args: OnLoadArgs = {
                path: file,
                namespace: "file",
                suffix: host.suffix,
                pluginData: undefined,
                with: {}
              };
              // esbuild exposes no API to replay earlier onLoad callbacks.
              // Ordinary plugin builds can only prove our first slot, while
              // buildWithMincho records the actual registration order.
              const ownedLoad = getOwnedRuntimeLoader(
                build,
                loadScript,
                args,
                build.initialOptions.plugins?.[0] === plugin
              );
              if (!ownedLoad) return { watchFiles: [file], authoringId: file };

              const generation = jsxGuardGeneration;
              const loaded = await speculativeScript.run(true, () =>
                ownedLoad(args)
              );
              if (!loaded) {
                if (generation !== jsxGuardGeneration)
                  return { watchFiles: [file], authoringId: file };
                if (
                  request?.purpose === "registered-binding-slots" &&
                  !host.suffix
                ) {
                  // A compiled CSS module may also have a JS extension. Only
                  // consult its native handler after the preceding script
                  // handler actually declined these load arguments.
                  const native = await runtimeBridge?.source(id, loadScript);
                  if (native !== undefined) return native;
                }
                const registration = getBuildTransaction(
                  build.initialOptions
                )?.loaders?.get(loadScript);
                const nativeFallback =
                  registration?.nativeFileFallback &&
                  runtimeBridge?.declinesScript(args);
                const finalPlugin =
                  build.initialOptions.plugins?.at(-1) === plugin;
                if (
                  request?.purpose === "registered-binding-slots" &&
                  host.namespace === "file" &&
                  !host.suffix &&
                  scriptLoader === "js" &&
                  (nativeFallback ||
                    finalPlugin ||
                    ownsNativeTail?.(build, args))
                ) {
                  // Native JS owns this file after our observed decline. A
                  // const export's binding cannot be replaced by define/inject.
                  // A closed single-entry configuration separately certifies native
                  // JS bytes for the bounded provider initialization proof.
                  const source = (
                    await (transaction
                      ? transaction.snapshot.readFile(file)
                      : fs.promises.readFile(file))
                  ).toString("utf8");
                  const sourceHash = createHash("sha256")
                    .update(source)
                    .digest("hex");
                  const nativeProviderInput = ownsProviderRoot(path);
                  return {
                    source,
                    sourceHash,
                    ...(nativeProviderInput && {
                      nativeProviderInput: true as const
                    }),
                    version: nativeProviderInput
                      ? "provider-input/" + sourceHash
                      : sourceHash,
                    watchFiles: [file],
                    authoringId: file
                  };
                }
                return nativeFallback ||
                  finalPlugin ||
                  ownsNativeTail?.(build, args)
                  ? undefined
                  : { watchFiles: [file], authoringId: file };
              }
              const watchFiles = [
                ...new Set([file, ...(loaded.watchFiles ?? [])])
              ];
              if (
                generation !== jsxGuardGeneration ||
                loaded.errors?.length ||
                typeof loaded.contents !== "string"
              )
                return { watchFiles, authoringId: file };
              const sourceHash = createHash("sha256")
                .update(loaded.contents)
                .digest("hex");
              return {
                source: loaded.contents,
                sourceHash,
                ...(request?.purpose === "registered-binding-slots" &&
                  ownsProviderRoot(path) &&
                  !host.suffix &&
                  loaded.loader === "js" &&
                  loaded.pluginData?.mainFilePath === file && {
                    nativeProviderInput: true as const
                  }),
                authoringId: file,
                watchFiles,
                version: JSON.stringify([
                  "esbuild-script",
                  id,
                  mode,
                  sourceHash
                ])
              };
            },
            staticCssEvalProjectEngine,
            ...(diagnostics.enabled ? { diagnostics: true } : {})
          },
          sourceMaps: Boolean(compiler.sourcemap)
        };

        const result: BabelTransformResult =
          (await internalCanSkipMinchoTransform(options))
            ? {
                code: source,
                result: ["", ""],
                runtimeCandidates: { recipes: false, styled: false }
              }
            : await traced.babelTransformSource(options, resident);

        const [file, cssExtract] = result.result;

        if (
          file &&
          cssExtract &&
          cssExtract !== result.code &&
          !result.nativeApplicationPhase &&
          (!resident || generation === residentGeneration)
        ) {
          if (resolvers.get(file) !== cssExtract)
            sidecarLoads.delete(join(path, "..", file));

          resolvers.set(file, cssExtract);
          sidecarOwners.set(join(path, "..", file), {
            ruleInputs: result.ruleInputs,
            path: file,
            mainFilePath: path,
            ...(!transaction &&
              !ownsProviderSetup() && {
                retained: staticImports(result.code)
              }),
            ...(result.parserPlugins
              ? { parserPlugins: result.parserPlugins }
              : {})
          });
          resolverCache.delete(path);
        }

        return { result, options, provider, loader };
      }

      const scriptLoadStack = new AsyncLocalStorage<Set<string>>();
      async function loadScript(
        args: OnLoadArgs
      ): Promise<OnLoadResult | undefined> {
        if (
          args.namespace === "file" &&
          args.with &&
          !speculativeScript.getStore()
        ) {
          const id = inputKey(args);
          const conflict = pendingSecondary.get(id);
          if (conflict)
            return { errors: [{ text: conflict }], watchFiles: [args.path] };
          visitedFiles.add(id);
        }
        const active = scriptLoadStack.getStore();
        if (active?.has(args.path)) return;
        const pending = scriptLoadStack.run(
          new Set([...(active ?? []), args.path]),
          () => loadUncachedScript(args)
        );
        if (
          speculativeScript.getStore() ||
          args.namespace !== "file" ||
          transaction ||
          (ownsProviderSetup() && args.pluginData == null)
        )
          return pending;
        const instance = inputKey(args);
        loadingFiles.set(instance, pending);
        try {
          const loaded = await pending;
          const loader = getMinchoScriptLoader(args.path, host.loader);
          // Only a real host load can attest which callback won. If Mincho
          // supplied bytes, compare them with the physical input on selection.
          if (
            loader &&
            loaded?.loader === loader &&
            typeof loaded.contents === "string"
          )
            nativeFileLoads.set(instance, loaded.contents);
          else if (
            (loader || isDataFile(args.path, host.loader, args.with.type)) &&
            !loaded &&
            (host.plugins?.at(-1) === plugin || ownsNativeTail?.(build, args))
          )
            nativeFileLoads.set(instance, null);
          return loaded;
        } finally {
          loadingFiles.delete(instance);
        }
      }

      async function loadUncachedScript(
        args: OnLoadArgs
      ): Promise<OnLoadResult | undefined> {
        if (
          args.with?.type === "json" ||
          args.with?.type === "text" ||
          args.with?.type === "bytes"
        )
          return;

        const loadGeneration = jsxGuardGeneration;
        const generation = residentGeneration;
        const native =
          args.namespace === "file" && !speculativeScript.getStore();
        let prepared: Awaited<ReturnType<typeof prepareScript>>;
        try {
          prepared = await prepareScript(args.path, native);
        } catch (error) {
          if (
            !extractCalls ||
            !native ||
            !(error instanceof Error) ||
            !("staticCssEval" in error)
          )
            throw error;
          // esbuild discards watches when onLoad throws. Keep the rejected
          // input live so correcting a provider can recover the same context.
          const watched = getWatchableStaticCssEvalDependencyFiles(
            await rootRealpath,
            error.staticCssEval as BabelTransformResult["staticCssEval"],
            args.path
          );
          if (!watched.length) throw error;
          return {
            errors: [{ text: error.message, detail: error }],
            watchFiles: [args.path, ...watched]
          };
        }
        if (prepared === deferredApplicationView)
          return native ? staleOrigin(args.path) : { watchFiles: [args.path] };
        if (!prepared) return;

        const { options, loader, provider } = prepared;
        const [request, contents] = prepared.result.result;
        let origin: ResidentOrigin | undefined;
        if (prepared.result.nativeApplicationPhase && request && contents) {
          if (!native || generation !== residentGeneration)
            return staleOrigin(args.path);
          const attributes = Object.entries(args.with ?? {}).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0
          );
          const file = join(args.path, "..", request);
          const digest = createHash("sha256")
            .update(
              JSON.stringify([
                args.path,
                file,
                args.suffix,
                attributes,
                options.source,
                contents
              ])
            )
            .digest("hex");
          const id = "mincho-native-application:" + digest;
          origin = residentSidecars.get(id);
          if (!origin) {
            origin = Object.freeze({
              id,
              generation,
              file,
              contents,
              path: request,
              mainFilePath: args.path,
              suffix: "#mincho-application-" + digest,
              ruleInputs: prepared.result.ruleInputs,
              parserPlugins: prepared.result.parserPlugins
            });
            residentSidecars.set(id, origin);
          }
        }
        const result = await diagnostics.run(
          args.path,
          "runtime-optimization",
          () =>
            runtimeOptimizations.transform(options, prepared.result, {
              resolve: (importer, specifier, options) => {
                if (
                  origin &&
                  importer === origin.mainFilePath &&
                  specifier === origin.path
                )
                  return currentOrigin(origin) ? { id: origin.id } : null;
                const sidecar = join(importer, "..", specifier);

                return sidecarOwners.has(sidecar)
                  ? { id: sidecar }
                  : provider.resolve(importer, specifier, options);
              },

              load: async (id) => {
                const nativeSidecar = residentSidecars.get(id);
                if (nativeSidecar || sidecarOwners.has(id)) {
                  const loaded = nativeSidecar
                    ? await loadSidecar(
                        nativeSidecar.file,
                        originData(nativeSidecar),
                        nativeSidecar.suffix
                      )
                    : await loadSidecar(id);

                  return loaded.errors?.length ||
                    typeof loaded.contents !== "string"
                    ? null
                    : {
                        source: loaded.contents,
                        symbolicTokens: loaded.pluginData?.symbolicTokens
                      };
                }

                if (id === args.path) return null;

                const script = await prepareScript(id);

                return script && script !== deferredApplicationView
                  ? { source: script.result.code }
                  : null;
              }
            })
        );

        if (origin && !currentOrigin(origin)) return staleOrigin(args.path);
        const { code, map, staticCssEval } = result;
        const bypassJsxGuards =
          loadGeneration === jsxGuardGeneration &&
          optimize.jsxRuntimeGuards === true &&
          code.includes("<") &&
          internalCanBypassJsxRuntimeGuards(code, args.path);

        if (bypassJsxGuards)
          unguardedJsxImporters.set(args.path, loadGeneration);
        else if (loadGeneration === jsxGuardGeneration)
          unguardedJsxImporters.delete(args.path);

        const existingDependencies =
          staticCssEvalProjectEngine.getFileResult(args.path)
            ?.dependencyFiles ?? [];

        const pluginData = {
          mainFilePath: args.path,
          ...(origin ? { [residentOrigin]: origin } : {}),
          ...(bypassJsxGuards ? { jsxGuardGeneration: loadGeneration } : {})
        };
        if (
          native &&
          !transaction &&
          !ownsProviderSetup() &&
          ((request && contents) ||
            (scanner.directInputs.has(args.path) &&
              code.includes("export") &&
              dataModule({ loader, contents: code }) === "barrel"))
        ) {
          const shared = staticImports(request && contents ? contents : code);
          // Check the loader at dispatch, when import attributes are known.
          if (shared?.size)
            scanner.owners.set(pluginData, { issuer: args.path, shared });
        }
        // Keep the existing extension watches for imports that may be
        // erased from the application and resolved only for CSS.
        const candidates = new Set<string>();
        for (const specifier of scanner.owners.get(pluginData)?.shared ?? []) {
          const file = stripStaticCssEvalQuery(specifier);
          if (
            extname(file) ||
            !directFile(specifier) ||
            !(isAbsolute(file) || /^\.{1,2}[/\\]/.test(file))
          )
            continue;
          const stem = resolvePath(dirname(args.path), file);
          candidates.add(stem);
          const directory = fs
            .statSync(stem, { throwIfNoEntry: false })
            ?.isDirectory();
          for (const extension of host.resolveExtensions ?? [
            ".tsx",
            ".ts",
            ".jsx",
            ".js",
            ".css",
            ".json"
          ]) {
            candidates.add(stem + extension);
            if (directory)
              candidates.add(resolvePath(stem, "index" + extension));
          }
        }
        return {
          contents: map
            ? appendInlineSourceMap(code, JSON.stringify(map))
            : code,
          loader,
          pluginData,
          watchFiles: [
            ...new Set([
              ...candidates,
              ...getWatchableStaticCssEvalDependencyFiles(
                await rootRealpath,
                {
                  dependencyFiles: [
                    ...new Set([
                      ...existingDependencies,
                      ...collectStaticCssEvalDependencyIds(staticCssEval)
                    ])
                  ]
                },
                args.path
              ),
              ...(generation === residentGeneration
                ? (residentAliasInputs.get(args.path) ?? [])
                : [])
            ])
          ]
        };
      }

      if (!runtimeBridge && !transaction) scanner.observeTail(host, plugin);
      runtimeBridge?.registerScriptLoader(loadScript);
      build.onLoad({ filter: /.*/, namespace: "file" }, loadScript);
    }
  };
  return plugin;
}

export const minchoEsbuildPlugins = (
  options: MinchoEsbuildPluginOptions = {}
) => {
  const bridges = new WeakMap<BuildOptions, NativeCssRuntimeBridge>();
  const getRuntimeBridge = (build: PluginBuild): NativeCssRuntimeBridge => {
    let bridge = bridges.get(build.initialOptions);
    if (!bridge) {
      bridge = new NativeCssRuntimeBridge(
        JSON.stringify({
          root: build.initialOptions.absWorkingDir ?? process.cwd(),
          identifiers: internalResolveIdentifiers(
            optimizationModeForBuild(
              build.initialOptions,
              options.optimizationMode
            ),
            options.identifiers
          ),
          externals: ["@mincho-js/transform-to-vanilla"]
        }),
        (args, callback, scriptLoad, observedDecline) => {
          const compiler =
            getBuildTransaction(build.initialOptions)?.wrapperInputs?.options ??
            build.initialOptions;
          const scriptDeclines =
            (observedDecline !== undefined && observedDecline === scriptLoad) ||
            !getMinchoScriptLoader(args.path, compiler.loader);
          return getOwnedRuntimeLoader(
            build,
            callback,
            args,
            scriptDeclines &&
              build.initialOptions.plugins?.[0] === scriptPlugin &&
              build.initialOptions.plugins?.[1] === nativePlugin,
            scriptDeclines ? scriptLoad : undefined
          );
        }
      );
      bridges.set(build.initialOptions, bridge);
    }

    return bridge;
  };

  const scriptPlugin = createMinchoEsbuildPlugin(
    options,
    (build) => {
      // Reusing an options object for a new context starts a fresh handoff.
      bridges.delete(build.initialOptions);
      return getRuntimeBridge(build);
    },
    (build, args) =>
      build.initialOptions.plugins?.at(-2) === scriptPlugin &&
      build.initialOptions.plugins.at(-1) === nativePlugin &&
      getRuntimeBridge(build).declinesScript(args),
    true,
    ({ initialOptions }) =>
      hasExactBuildPlugins(initialOptions, [scriptPlugin, nativePlugin])
  );
  const nativePlugin: EsbuildPlugin = {
    name: vanillaExtractPlugin().name,
    setup(build: PluginBuild) {
      const cssRequest = Symbol("Mincho CSS request");
      const cssLoad = Symbol("Mincho native CSS load");
      build.onResolve(
        { filter: /^mincho-css-import:/, namespace: "extracted-css" },
        (args) => {
          const css: NativeCssImport | undefined = args.pluginData?.[
            sidecarCssImports
          ]?.get(args.path);
          if (!css) return;
          return build.resolve(css.specifier, {
            kind: args.kind,
            importer: args.importer,
            namespace: args.namespace,
            resolveDir: args.resolveDir,
            with: args.with,
            pluginData: { ...args.pluginData, [cssRequest]: css }
          });
        }
      );
      const registered = vanillaExtractPlugin({
        externals: ["@mincho-js/transform-to-vanilla"],
        identifiers: internalResolveIdentifiers(
          optimizationModeForBuild(
            build.initialOptions,
            options.optimizationMode
          ),
          options.identifiers
        )
      }).setup({
        ...build,
        onResolve(options, nativeResolve) {
          build.onResolve(options, async (args) => {
            const result = await nativeResolve(args);
            const css: NativeCssImport | undefined =
              args.pluginData?.[cssRequest];
            if (css?.specifier !== args.path) return result;
            if (!result?.path || result.external) return result;
            return {
              ...result,
              suffix: (result.suffix ?? "") + css.suffix,
              pluginData: {
                [cssLoad]: css.resolveDir,
                native: result.pluginData,
                suffix: result.suffix ?? ""
              }
            };
          });
        },
        onLoad(loadOptions, callback) {
          const bridge = getRuntimeBridge(build);
          bridge.recordNativeLoader(loadOptions);
          // The transaction identifies the native producer by the exact
          // registered callback. Do not wrap that handler to load virtual CSS.
          if (
            loadOptions.namespace === undefined &&
            loadOptions.filter.source === cssFileFilter.source &&
            loadOptions.filter.flags === cssFileFilter.flags
          ) {
            build.onLoad(loadOptions, bridge.register(callback));
            return;
          }
          build.onLoad(loadOptions, async (args) => {
            const resolveDir: string | undefined = args.pluginData?.[cssLoad];
            if (!resolveDir) return callback(args);
            const result = await callback({
              ...args,
              pluginData: args.pluginData.native,
              suffix: args.pluginData.suffix
            });
            return result?.loader === "css"
              ? { ...result, resolveDir }
              : result;
          });
        }
      });
      const observe = () => {
        if (!getBuildTransaction(build.initialOptions))
          getRuntimeBridge(build).resolvers.observeTail(
            build.initialOptions,
            scriptPlugin,
            nativePlugin
          );
      };
      if (registered) return registered.then(observe);
      observe();
    }
  };
  return [scriptPlugin, nativePlugin];
};

// == Tests ====================================================================
// Ignore errors when compiling to CommonJS.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
if (import.meta.vitest) {
  // Watch fixtures deliberately include partial metadata from legacy providers.
  // Keep that compatibility cast at the fixture boundary, outside production code.
  function createBabelTransformFixture(
    result: Omit<BabelTransformResult, "staticCssEval"> & {
      staticCssEval?: StaticCssEvalMetadata;
    }
  ): BabelTransformResult {
    return result as BabelTransformResult;
  }

  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
  const { afterEach, beforeAll, describe, expect, it, vi } = import.meta.vitest;

  describe("native CSS consumer runtime source", () => {
    it("shares the actual native handler result with the normal host load", async () => {
      const bridge = new NativeCssRuntimeBridge("test", (_args, load) => load);
      const handler = vi.fn(() => ({
        contents: 'export const theme = "class_red";',
        loader: "js" as const,
        watchFiles: ["/theme.css.ts", "/tokens.ts"]
      }));
      const hostLoad = bridge.register(handler);
      bridge.begin();
      const source = await bridge.source("/theme.css.ts");
      const host = await hostLoad({
        path: "/theme.css.ts",
        namespace: "file",
        suffix: "",
        with: {},
        pluginData: undefined
      });

      expect(source).toMatchObject({
        source: host?.contents,
        watchFiles: ["/theme.css.ts", "/tokens.ts"]
      });
      expect(source?.sourceHash).toBe(
        createHash("sha256").update(String(host?.contents)).digest("hex")
      );
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("refreshes serialized source after a transitive dependency rebuild", async () => {
      const bridge = new NativeCssRuntimeBridge("test", (_args, load) => load);
      let token = "red";
      const handler = vi.fn(() => ({
        contents: `export const theme = ${JSON.stringify(token)};`,
        watchFiles: ["/tokens.ts"]
      }));
      bridge.register(handler);
      bridge.begin();
      const red = await bridge.source("/theme.css.ts?client");
      token = "blue";
      bridge.begin();
      const blue = await bridge.source("/theme.css.ts?client");

      expect(red?.source).toContain("red");
      expect(blue?.source).toContain("blue");
      expect(blue?.sourceHash).not.toBe(red?.sourceHash);
      expect(blue?.version).not.toBe(red?.version);
      expect(blue?.watchFiles).toContain("/tokens.ts");
      expect(handler).toHaveBeenCalledTimes(2);
      bridge.begin();
      expect((await bridge.source("/theme.css.ts?client"))?.version).toBe(
        blue?.version
      );
      expect(handler).toHaveBeenCalledTimes(3);
    });

    it("does not await a recursive CSS load or retain its unavailable result", async () => {
      const bridge = new NativeCssRuntimeBridge("test", (_args, load) => load);
      let inner: Awaited<ReturnType<NativeCssRuntimeBridge["source"]>>;
      const handler = vi.fn(async () => {
        inner = await bridge.source("/theme.css.ts");

        return {
          contents: 'export const theme = "ready";',
          watchFiles: ["/tokens.ts"]
        };
      });
      bridge.register(handler);
      const result = await bridge.source("/theme.css.ts");

      expect(inner).toEqual({ watchFiles: ["/theme.css.ts"] });
      expect(result?.source).toContain("ready");
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("preserves failure watches and retries instead of caching a negative surface", async () => {
      const bridge = new NativeCssRuntimeBridge("test", (_args, load) => load);
      const handler = vi
        .fn<Parameters<PluginBuild["onLoad"]>[1]>()
        .mockReturnValueOnce({
          watchFiles: ["/missing.ts"],
          errors: [{ text: "missing" }]
        })
        .mockReturnValueOnce({
          contents: "export const theme = 1;",
          watchFiles: ["/missing.ts"]
        });
      bridge.register(handler);

      expect(await bridge.source("/theme.css.ts")).toEqual({
        watchFiles: ["/missing.ts", "/theme.css.ts"]
      });
      expect(await bridge.source("/theme.css.ts")).toMatchObject({
        source: "export const theme = 1;"
      });
      expect(handler).toHaveBeenCalledTimes(2);
      expect(await bridge.source("/ordinary.ts")).toBeUndefined();
    });
  });

  // Test the emitted capability/source relationship, not merely an added field.
  async function expectedScopeRuntime(source: string, origin: string) {
    const { createHash } = await import("node:crypto");
    const digest = (value: string) =>
      createHash("sha256").update(value).digest("hex");
    const factories = [
      ...new Set(source.match(/__mincho_css_scope_factory_[a-f0-9]{48}\b/g))
    ];
    expect(factories).toHaveLength(1);
    const factoryName = factories[0]!;
    const id = `mincho:css-scope-runtime:${digest(origin)}`;
    expect(source).toContain(`typeof ${factoryName} === "function"`);
    expect(source).toContain(`${factoryName}(${JSON.stringify(id)})`);
    return {
      factoryName,
      id,
      sourceHash: createHash("sha256").update(source, "utf16le").digest("hex")
    };
  }

  const DEFINE_RULES_PRESET_SCHEMA = "mincho.defineRulesPreset";

  type DefineRulesPresetSerializationCase = {
    caseId: string;
    expectedEvaluation: "serialized" | "not-serialized";
    expectedRegistryInstances: number;
    expectedSourceSnippets: readonly string[];
    relativePath: string;
  };

  type DefineRulesPresetSerializationFixtureCase =
    DefineRulesPresetSerializationCase & {
      fixturePath: string;
    };

  type DefineRulesPresetRegistryResult = Awaited<
    ReturnType<typeof internalProcessManagedRegistryFile>
  >;

  type DefineRulesPresetSerializationPaths = {
    consumer: string;
  };

  type DefineRulesPresetSerializationManifest = {
    DEFINE_RULES_PRESET_SERIALIZATION_PATHS: DefineRulesPresetSerializationPaths;
    DEFINE_RULES_PRESET_SERIALIZATION_REGISTRY_MATRIX_CASES: readonly DefineRulesPresetSerializationCase[];
    createDefineRulesPresetSerializationFixturePath: (
      relativePath: string
    ) => string;
  };

  let sourceBabelTransform: typeof babelTransformSource;
  let consumerFixturePath: string;
  let registryFixtureMatrixCases: DefineRulesPresetSerializationFixtureCase[] =
    [];

  let serializedRegistryFixtureCases: DefineRulesPresetSerializationFixtureCase[] =
    [];

  function getDefineRulesPresetSerializationManifestUrl(): string {
    return new URL(
      "../../integration/src/__fixtures__/defineRules-preset-serialization/manifest.ts",
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
      import.meta.url
    ).href;
  }

  async function loadDefineRulesPresetSerializationManifest(): Promise<DefineRulesPresetSerializationManifest> {
    return (await import(
      getDefineRulesPresetSerializationManifestUrl()
    )) as DefineRulesPresetSerializationManifest;
  }

  function createFixtureMatrixCases(
    fixtureCases: readonly DefineRulesPresetSerializationCase[],
    createFixturePath: (relativePath: string) => string
  ): DefineRulesPresetSerializationFixtureCase[] {
    return fixtureCases.map((fixtureCase) => ({
      ...fixtureCase,
      fixturePath: createFixturePath(fixtureCase.relativePath)
    }));
  }

  function initializeDefineRulesPresetSerializationFixtures(
    manifest: DefineRulesPresetSerializationManifest
  ): void {
    const {
      DEFINE_RULES_PRESET_SERIALIZATION_PATHS,
      DEFINE_RULES_PRESET_SERIALIZATION_REGISTRY_MATRIX_CASES,
      createDefineRulesPresetSerializationFixturePath
    } = manifest;

    consumerFixturePath = createDefineRulesPresetSerializationFixturePath(
      DEFINE_RULES_PRESET_SERIALIZATION_PATHS.consumer
    );
    registryFixtureMatrixCases = createFixtureMatrixCases(
      DEFINE_RULES_PRESET_SERIALIZATION_REGISTRY_MATRIX_CASES,
      createDefineRulesPresetSerializationFixturePath
    );
    serializedRegistryFixtureCases = registryFixtureMatrixCases.filter(
      (fixtureCase) => fixtureCase.expectedEvaluation === "serialized"
    );
  }

  beforeAll(async () => {
    initializeDefineRulesPresetSerializationFixtures(
      await loadDefineRulesPresetSerializationManifest()
    );

    sourceBabelTransform = await loadSourceBabelTransform();
  });

  interface MockLoadArgs {
    path: string;
    pluginData?: {
      path?: string;
      mainFilePath?: string;
    };
  }

  interface MockResolveArgs {
    path: string;
    importer: string;
    pluginData?: {
      mainFilePath?: string;
    };
  }

  type ScriptLoadResult = {
    contents: string;
    loader: ScriptLoader;
    pluginData: {
      mainFilePath: string;
    };
    watchFiles: string[];
  };

  function getScriptLoadWatchFiles(value: unknown): string[] {
    if (
      typeof value !== "object" ||
      value === null ||
      !("watchFiles" in value) ||
      !Array.isArray(value.watchFiles) ||
      !value.watchFiles.every((file) => typeof file === "string")
    ) {
      throw new Error("Expected script load result to include watch files");
    }

    return value.watchFiles;
  }

  type ResolvedExtractedCssResult = {
    namespace: string;
    path: string;
    pluginData: {
      path: string;
      mainFilePath: string;
    };
  };

  type ExtractedCssLoadResult = {
    contents: string;
    loader: string;
    resolveDir: string;
  };

  type LoadCallback = (args: MockLoadArgs) => Promise<unknown>;

  type ResolveCallback = (args: MockResolveArgs) => Promise<unknown>;

  type TestEsbuildApi = Parameters<typeof compile>[0]["esbuild"];

  function createBuildHarness({
    absWorkingDir = "/workspace",
    esbuild,
    minify = false,
    loader,
    outdir,
    plugin = minchoEsbuildPlugin(),
    resolve: resolveImport
  }: {
    absWorkingDir?: string;
    esbuild?: TestEsbuildApi;
    minify?: boolean;
    loader?: Record<string, Loader>;
    outdir?: string;
    plugin?: EsbuildPlugin;
    resolve?: PluginBuild["resolve"];
  } = {}) {
    let extractedCssResolveCallback: ResolveCallback | undefined;
    let extractedCssLoadCallback: LoadCallback | undefined;
    let scriptLoadCallback: LoadCallback | undefined;
    let endCallback: (() => void) | undefined;

    const build = {
      esbuild: esbuild ?? {},
      initialOptions: {
        absWorkingDir,
        minify,
        loader,
        outdir,
        plugins: [plugin]
      },

      async resolve(path: string, options?: { importer?: string }) {
        if (resolveImport) {
          return resolveImport(path, options);
        }

        const importer = options?.importer ?? join(absWorkingDir, "entry.ts");
        const resolvedPath = resolveStaticCssEvalImportFromFileSystem(
          importer,
          path
        );

        return resolvedPath
          ? createStaticCssEvalResolveResult(resolvedPath)
          : {
              errors: [],
              warnings: [],
              path: "",
              external: false,
              sideEffects: true,
              namespace: "",
              suffix: "",
              pluginData: undefined
            };
      },

      onResolve(_options: { filter: RegExp }, callback: ResolveCallback): void {
        extractedCssResolveCallback = callback;
      },

      onLoad(
        options: { filter: RegExp; namespace?: string },
        callback: LoadCallback
      ): void {
        if (options.namespace === "extracted-css") {
          extractedCssLoadCallback = callback;

          return;
        }

        scriptLoadCallback = callback;
      },

      onStart(): void {},

      onEnd(callback: () => void): void {
        endCallback = callback;
      }
    } as unknown as Parameters<EsbuildPlugin["setup"]>[0];

    plugin.setup(build);

    return {
      endBuild() {
        endCallback?.();
      },

      async loadScript(args: MockLoadArgs) {
        if (scriptLoadCallback == null) {
          throw new Error("Missing script onLoad callback");
        }

        if (fs.existsSync(args.path)) return scriptLoadCallback(args);

        // Unit fixtures with mocked transforms need no disk-backed owner.
        const readFile = fs.promises.readFile.bind(fs.promises);
        const readSpy = vi
          .spyOn(fs.promises, "readFile")
          .mockImplementation(((file: fs.PathLike, options: unknown) =>
            file === args.path
              ? Promise.resolve('import { css } from "@mincho-js/css";')
              : readFile(
                  file,
                  options as "utf8"
                )) as typeof fs.promises.readFile);

        try {
          return await scriptLoadCallback(args);
        } finally {
          readSpy.mockRestore();
        }
      },

      async resolveExtractedCss(args: MockResolveArgs) {
        if (extractedCssResolveCallback == null) {
          throw new Error("Missing extracted-css onResolve callback");
        }

        return extractedCssResolveCallback(args);
      },

      async loadExtractedCss(args: MockLoadArgs) {
        if (extractedCssLoadCallback == null) {
          throw new Error("Missing extracted-css onLoad callback");
        }

        return extractedCssLoadCallback(args);
      }
    };
  }

  function readFixtureSource(filePath: string): string {
    return fs.readFileSync(filePath, "utf8");
  }

  function normalizeFixtureSourceWhitespace(source: string): string {
    return source.replace(/\s+/g, " ").trim();
  }

  function expectSourceToContainSnippet(source: string, snippet: string): void {
    expect(normalizeFixtureSourceWhitespace(source)).toContain(
      normalizeFixtureSourceWhitespace(snippet)
    );
  }

  function createEmptyRegistrySession(): DefineRulesPresetRegistryResult["registrySession"] {
    return {
      instances: [],
      nextRegistrationIndex: 0,
      nextRegistrationIndexByFileScope: {}
    };
  }

  function createRegistryResult(
    source: string
  ): DefineRulesPresetRegistryResult {
    return {
      ancestorStyleSpecifiers: [],
      source,
      registrySession: createEmptyRegistrySession()
    };
  }

  async function createV5PresetBuildSource(
    filePath = "src/extracted_rules.css.ts"
  ): Promise<{
    className: string;
    marker: string;
    source: string;
  }> {
    const [css, fileScope] = await Promise.all([
      import("@mincho-js/css"),
      import("@vanilla-extract/css/fileScope")
    ]);

    fileScope.setFileScope(filePath, "@mincho-js/esbuild");

    try {
      const rules = css.defineRules({ properties: { background: true } });
      const className = rules.css({ background: "blue" });
      const marker = splitClassNames(className).find(isSegmentMarker);
      if (marker === undefined) {
        throw new Error(
          "Expected defineRules output to include a segment marker"
        );
      }

      return {
        className,
        marker,
        source: `
          export const preset = ${JSON.stringify(rules.preset)};
          export const shared = ${JSON.stringify(className)};
        `
      };
    } finally {
      fileScope.endFileScope();
    }
  }

  function expectSourceToContainV5PresetArtifact(source: string): void {
    expect(source).toMatch(
      new RegExp(
        `["']?schema["']?\\s*:\\s*["']${escapeRegExp(DEFINE_RULES_PRESET_SCHEMA)}["']`
      )
    );
    expect(source).toMatch(/["']?version["']?\s*:\s*5/);
    expect(source).toMatch(/["']?rootNodeId["']?\s*:\s*["'][a-f0-9]{64}["']/);
    expect(source).toMatch(/["']?nodes["']?\s*:\s*\[/);
    expect(source).toMatch(
      /["']?origin["']?\s*:\s*["'](?:mincho|@mincho-js\/esbuild):/
    );
    expect(source).toMatch(/["']?atoms["']?\s*:\s*\[/);
    expect(source).not.toMatch(/["']?classNameByCache["']?\s*:/);
    expect(source).not.toMatch(/["']?writeKeyByCacheKey["']?\s*:/);
    expect(source).not.toMatch(/["']?conditionById["']?\s*:/);
    expect(source).not.toMatch(/["']?propertyById["']?\s*:/);
    expect(source).not.toMatch(/["']?writeKeyById["']?\s*:/);

    expectSourceV5PresetArtifactToOmitRuntimeFields(source);
  }

  function expectSourceV5PresetArtifactToOmitRuntimeFields(
    source: string
  ): void {
    const artifactSource = extractV5PresetArtifactSource(source);

    expect(artifactSource).not.toMatch(/["']?registeredSegments["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?segmentCache["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?fullResultCache["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?atomicClassByClassName["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?cx["']?\s*:/);
  }

  function extractV5PresetArtifactSource(source: string): string {
    const schemaMatch = source.match(
      new RegExp(
        `["']?schema["']?\\s*:\\s*["']${escapeRegExp(DEFINE_RULES_PRESET_SCHEMA)}["']`
      )
    );
    if (schemaMatch?.index == null) {
      throw new Error("Expected defineRules preset schema in source");
    }

    const artifactStart = source.lastIndexOf("{", schemaMatch.index);
    if (artifactStart === -1) {
      throw new Error("Expected defineRules preset artifact object in source");
    }

    let depth = 0;

    for (let index = artifactStart; index < source.length; index += 1) {
      const char = source[index];

      if (char === "{") depth += 1;
      if (char === "}") depth -= 1;

      if (depth === 0) {
        return source.slice(artifactStart, index + 1);
      }
    }

    throw new Error("Expected defineRules preset artifact object to close");
  }

  function expectSourceToContainPopulatedPresetAtom(source: string): void {
    expect(source).toMatch(/["']?className["']?\s*:\s*["'][^"']+["']/);
  }

  function expectSourceToContainPresetAtomClassName(
    source: string,
    className: string
  ): void {
    expectSourceToContainV5PresetArtifact(source);

    for (const atomClassName of splitClassNames(className).filter(
      (token) => !isSegmentMarker(token)
    )) {
      expect(source).toMatch(
        new RegExp(
          `["']?className["']?\\s*:\\s*["']${escapeRegExp(atomClassName)}["']`
        )
      );
    }
  }

  function countV5PresetArtifacts(source: string): number {
    return Array.from(
      source.matchAll(
        new RegExp(
          `["']?schema["']?\\s*:\\s*["']${escapeRegExp(DEFINE_RULES_PRESET_SCHEMA)}["']`,
          "g"
        )
      )
    ).length;
  }

  it("counts V5 preset artifacts independently of property order", () => {
    expect(
      countV5PresetArtifacts(
        'const first={version:5,schema:"mincho.defineRulesPreset"};const second={schema:"mincho.defineRulesPreset",nodes:[],version:5};'
      )
    ).toBe(2);
  });

  function createLivePresetBuildSource(): string {
    return `
      import { defineRules } from "@mincho-js/css";

      export const { css, preset } = defineRules({ properties: { background: true } });
      export const fillBlue = css({ background: "blue" });
    `;
  }

  function createLivePresetSmokeEntrySource(): string {
    return `
      import { css as vanillaCss, defineRules } from "@mincho-js/css";

      export const { css: presetCss, preset } = defineRules({
        debugId: "esbuild-build-smoke",
        properties: {
          background: true
        }
      });
      export const fillBlue = vanillaCss([
        presetCss({ background: "blue" })
      ]);
    `;
  }

  async function createLivePresetSmokeFixture(prefix: string) {
    const cacheRoot = join(process.cwd(), "packages/esbuild/.cache");
    await fs.promises.mkdir(cacheRoot, { recursive: true });

    const root = await fs.promises.mkdtemp(join(cacheRoot, prefix));
    const srcRoot = join(root, "src");
    const entryPath = join(srcRoot, "entry.ts");
    await fs.promises.mkdir(srcRoot, { recursive: true });
    await fs.promises.writeFile(entryPath, createLivePresetSmokeEntrySource());

    return {
      entryPath,
      root
    };
  }

  function createJsxCssPropFixtureSource(): string {
    return `
      function App() {
        return <div className="base" css={{ color: "red" }} />;
      }
    `;
  }

  function createJsxCssPropV2ClassValueFixtureSource(): string {
    return `
      const styleA = "style-a";
      const styleB = ["style-b"];
      const spreadProps = {
        className: "from-spread",
        css: "leaked-css",
        id: "root"
      };
      const motion = { div: "div" };

      function Button(props) {
        return <button {...props} />;
      }

      function App() {
        return <>
          <Button css={styleA} />
          <motion.div css={styleB} />
        </>;
      }

      function SpreadApp() {
        return <div {...spreadProps} css={styleA} />;
      }
    `;
  }

  async function createJsxCssPropFixture(
    prefix: string,
    source = createJsxCssPropFixtureSource()
  ) {
    const cacheRoot = join(process.cwd(), "packages/esbuild/.cache");
    await fs.promises.mkdir(cacheRoot, { recursive: true });

    const root = await fs.promises.mkdtemp(join(cacheRoot, prefix));
    const srcRoot = join(root, "src");
    const entryPath = join(srcRoot, "entry.tsx");
    await fs.promises.mkdir(srcRoot, { recursive: true });
    await fs.promises.writeFile(entryPath, source, "utf8");

    return {
      entryPath,
      root,
      source
    };
  }

  function createImportedCssPropEntrySource(
    importPath = "./styles",
    cssExpression = "button"
  ): string {
    return `
      import { button } from "${importPath}";

      function App() {
        return <div css={${cssExpression}} />;
      }

      export { App };
    `;
  }

  function createNamespaceCssPropEntrySource(
    importPath = "./barrel",
    cssExpression = "styles.button.primary"
  ): string {
    return `
      import * as styles from "${importPath}";

      function App() {
        return <div css={${cssExpression}} />;
      }
    `;
  }

  function createImportedStyleSource(color: string): string {
    return `export const button = { color: "${color}" } as const;`;
  }

  function createDuplicatedStaticCssEvalMetadataVariants(
    filePath: string,
    kind = "imported"
  ): StaticCssEvalMetadata {
    return {
      dependencyFiles: [`/@fs${filePath}?import#dep`],
      dependencies: [{ file: `ssr:/@fs${filePath}?dep#hash`, kind }],
      resolvedDependencies: [
        {
          resolvedFile: `/@fs${filePath}?resolved#hash`,
          canonicalModuleId: `ssr:/@fs${filePath}?canonical#hash`,
          normalizedPathKey: `/@fs${filePath}?normalized#hash`
        }
      ],
      cacheKeys: [
        {
          resolvedFile: `/@fs${filePath}?cache#hash`,
          resolvedId: `ssr:/@fs${filePath}?cache-id#hash`
        }
      ],
      resolvedModuleIds: [`ssr:/@fs${filePath}?module#hash`]
    };
  }

  function createExportStarStaticCssEvalMetadata({
    barrelPath,
    explicitDefaultPath,
    terminalLeafPath
  }: {
    readonly barrelPath: string;
    readonly explicitDefaultPath?: string;
    readonly terminalLeafPath: string;
  }): StaticCssEvalMetadata {
    const dependencyPaths = [
      barrelPath,
      ...(explicitDefaultPath ? [explicitDefaultPath] : []),
      terminalLeafPath
    ];

    return {
      dependencyFiles: dependencyPaths.map(
        (filePath) => `/@fs${filePath}?import#dep`
      ),
      dependencies: dependencyPaths.map((filePath) => ({
        file: `ssr:/@fs${filePath}?dep#hash`,
        kind: "reexported"
      })),
      resolvedDependencies: dependencyPaths.map((filePath) => ({
        resolvedFile: `/@fs${filePath}?resolved#hash`,
        canonicalModuleId: `ssr:/@fs${filePath}?canonical#hash`,
        normalizedPathKey: `/@fs${filePath}?normalized#hash`
      })),
      cacheKeys: dependencyPaths.map((filePath) => ({
        resolvedFile: `/@fs${filePath}?cache#hash`,
        resolvedId: `ssr:/@fs${filePath}?cache-id#hash`
      })),
      resolvedModuleIds: dependencyPaths.map(
        (filePath) => `ssr:/@fs${filePath}?module#hash`
      )
    };
  }

  async function createImportedCssPropEsbuildFixture(
    prefix: string,
    options: {
      entrySource?: string;
      styleSource?: string;
    } = {}
  ) {
    const cacheRoot = join(process.cwd(), "packages/esbuild/.cache");
    await fs.promises.mkdir(cacheRoot, { recursive: true });

    const root = await fs.promises.mkdtemp(join(cacheRoot, prefix));
    const srcRoot = join(root, "src");
    const entryPath = join(srcRoot, "entry.tsx");
    const stylesPath = join(srcRoot, "styles.ts");
    const entrySource =
      options.entrySource ?? createImportedCssPropEntrySource();

    const styleSource = options.styleSource ?? createImportedStyleSource("red");

    await fs.promises.mkdir(srcRoot, { recursive: true });
    await fs.promises.writeFile(entryPath, entrySource, "utf8");
    await fs.promises.writeFile(stylesPath, styleSource, "utf8");

    return {
      entryPath,
      entrySource,
      root,
      srcRoot,
      stylesPath,
      styleSource
    };
  }

  function createMappedEsbuildResolve(
    resolutions: Record<string, ResolveResult>
  ): PluginBuild["resolve"] {
    return async (source, options) => {
      const importer = options?.importer ?? "";
      const mappedResolution =
        resolutions[`${importer}\0${source}`] ??
        resolutions[source] ??
        resolutions[stripStaticCssEvalQuery(source)];

      if (mappedResolution) {
        return mappedResolution;
      }

      const resolvedPath = resolveStaticCssEvalImportFromFileSystem(
        importer,
        source
      );

      return resolvedPath
        ? createStaticCssEvalResolveResult(resolvedPath)
        : createStaticCssEvalResolveResult("");
    };
  }

  function createSuffixedEsbuildResolveResult(
    path: string,
    suffix: string
  ): ResolveResult {
    return {
      ...createStaticCssEvalResolveResult(path),
      suffix
    };
  }

  async function loadCssPropSidecarSourceFromHarness(
    harness: ReturnType<typeof createBuildHarness>,
    entryPath: string
  ): Promise<{ scriptSource: string; sidecarSource: string }> {
    const compileSpy = vi
      .spyOn(integrationHelpers, "compile")
      .mockResolvedValue({
        cssScopeOrigins: [],
        watchFiles: [],
        source: "compiled static css"
      } as Awaited<ReturnType<typeof compile>>);

    vi.spyOn(
      integrationHelpers,
      "processDefineRulesPresetRegistryFile"
    ).mockResolvedValue(createRegistryResult("registered static css"));

    const scriptLoadResult = (await harness.loadScript({
      path: entryPath
    })) as ScriptLoadResult;

    const { file: sidecarFile } = extractCssPropSidecarImport(
      scriptLoadResult.contents
    );

    const resolveResult = (await harness.resolveExtractedCss({
      path: sidecarFile,
      importer: entryPath,
      pluginData: scriptLoadResult.pluginData
    })) as ResolvedExtractedCssResult;

    await harness.loadExtractedCss({
      path: resolveResult.path,
      pluginData: resolveResult.pluginData
    });

    const compileOptions = compileSpy.mock.calls[0]?.[0];

    if (compileOptions == null) {
      throw new Error("Expected extracted css sidecar to be compiled");
    }

    return {
      scriptSource: scriptLoadResult.contents,
      sidecarSource: compileOptions.contents
    };
  }

  function collectEsbuildOutputTexts(result: {
    outputFiles?: Array<{ path: string; text: string }>;
  }): {
    all: string;
    css: string;
    js: string;
  } {
    const outputFiles = result.outputFiles ?? [];
    const js = outputFiles
      .filter((outputFile) => /\.(?:mjs|js)$/.test(outputFile.path))
      .map((outputFile) => outputFile.text)
      .join("\n");

    const css = outputFiles
      .filter((outputFile) => outputFile.path.endsWith(".css"))
      .map((outputFile) => outputFile.text)
      .join("\n");

    return {
      all: outputFiles.map((outputFile) => outputFile.text).join("\n"),
      css,
      js
    };
  }

  function expectCssPropBuildOutputToContainColor(
    output: { all: string; css: string; js: string },
    color: string
  ): void {
    expect(output.css).toContain(`color: ${color};`);
    expect(output.js).not.toContain(" css=");
    expect(output.js).not.toContain("css={");
  }

  function createRealRegistryBuildEntrySource(
    fixtureCase: DefineRulesPresetSerializationFixtureCase,
    _fixtureSource: string
  ): string {
    if (fixtureCase.caseId === "registry-helper-wrapped-executed") {
      return `
        import { css, defineRules } from "@mincho-js/css";
        function createPresetOwner() {
          return defineRules({ properties: { color: true, display: true } });
        }
        const presetOwner = createPresetOwner();
        export const { css: presetCss, preset } = presetOwner;
        export const shared = presetCss({ color: "rebeccapurple", display: "flex" });
        export const __registryBuildMarker = css([shared]);
        export const __registryBuildPresetArtifact = JSON.stringify(preset);
      `;
    }

    if (fixtureCase.caseId === "registry-iife-executed") {
      return `
        import { css, defineRules } from "@mincho-js/css";
        const presetOwner = (() => defineRules({ properties: { color: true, display: true } }))();
        export const { css: presetCss, preset } = presetOwner;
        export const shared = presetCss({ color: "rebeccapurple", display: "flex" });
        export const __registryBuildMarker = css([shared]);
        export const __registryBuildPresetArtifact = JSON.stringify(preset);
      `;
    }

    if (fixtureCase.caseId === "registry-nested-function-executed") {
      return `
        import { css, defineRules } from "@mincho-js/css";
        function createPresetOwner() {
          return defineRules({ properties: { color: true, display: true } });
        }
        const presetOwner = createPresetOwner();
        export const { css: presetCss, preset } = presetOwner;
        export const shared = presetCss({ color: "rebeccapurple", display: "flex" });
        export const __registryBuildMarker = css([shared]);
        export const __registryBuildPresetArtifact = JSON.stringify(preset);
      `;
    }

    if (fixtureCase.caseId === "registry-multiple-instances") {
      return `
        import { css, defineRules } from "@mincho-js/css";
        const primaryPresetOwner = defineRules({ properties: { color: true, display: true } });
        const secondaryPresetOwner = defineRules({ properties: { padding: true, margin: true } });
        export const { css: primaryCss, preset: primaryPreset } = primaryPresetOwner;
        export const secondaryPreset = secondaryPresetOwner.preset;
        export const shared = primaryCss({ color: "rebeccapurple", display: "flex" });
        export const secondaryShared = secondaryPresetOwner.css({ padding: 17, margin: 7 });
        export const __registryBuildMarker = css([shared, secondaryShared]);
        export const __registryBuildPresetArtifacts = [
          JSON.stringify(primaryPreset),
          JSON.stringify(secondaryPreset)
        ];
      `;
    }

    if (fixtureCase.caseId === "registry-imported-helper-executed") {
      return `
        import { css } from "@mincho-js/css";
        import { createPresetOwner } from "./helper";
        const presetOwner = createPresetOwner();
        export const { css: presetCss, preset } = presetOwner;
        export const shared = presetCss({ color: "rebeccapurple", display: "flex" });
        export const __registryBuildMarker = css([shared]);
        export const __registryBuildPresetArtifact = JSON.stringify(preset);
      `;
    }

    return _fixtureSource;
  }

  async function createRealEsbuildRegistryFixture(
    fixtureCase: DefineRulesPresetSerializationFixtureCase
  ) {
    const cacheRoot = join(process.cwd(), "packages/esbuild/.cache");
    await fs.promises.mkdir(cacheRoot, { recursive: true });

    const root = await fs.promises.mkdtemp(
      join(cacheRoot, `${fixtureCase.caseId}-`)
    );

    const srcRoot = join(root, "src");
    await fs.promises.cp(dirname(fixtureCase.fixturePath), srcRoot, {
      recursive: true
    });

    const fixtureSource = await fs.promises.readFile(
      join(srcRoot, "index.css.ts"),
      "utf8"
    );

    const entrySource = createRealRegistryBuildEntrySource(
      fixtureCase,
      fixtureSource
    );

    const entryPath = join(srcRoot, "entry.ts");
    await fs.promises.writeFile(entryPath, entrySource);

    return {
      entryPath,
      root
    };
  }

  async function buildRealEsbuildRegistryFixture(
    fixtureCase: DefineRulesPresetSerializationFixtureCase
  ) {
    const realEsbuild = await import("esbuild");
    const { entryPath, root } =
      await createRealEsbuildRegistryFixture(fixtureCase);

    const fixtureSource = await fs.promises.readFile(
      join(root, "src/index.css.ts"),
      "utf8"
    );

    const babelTransformSpy = vi
      .spyOn(integrationHelpers, "babelTransformSource")
      .mockResolvedValue({
        code: 'import "extracted_registry.css.ts";\nexport const __registryBuildMarker = "entry";',
        result: ["extracted_registry.css.ts", fixtureSource]
      });

    const registrySources: string[] = [];
    const processRegistryFile =
      integrationHelpers.processDefineRulesPresetRegistryFile;

    integrationHelpers.processDefineRulesPresetRegistryFile = async (
      options
    ) => {
      const result = await processRegistryFile(options);
      registrySources.push(result.source);

      return result;
    };

    try {
      const result = await realEsbuild.build({
        absWorkingDir: root,
        bundle: true,
        entryPoints: [entryPath],
        external: ["@mincho-js/css"],
        format: "esm",
        minify: false,
        outdir: join(root, "dist"),
        plugins: minchoEsbuildPlugins(),
        write: false
      });

      const jsOutput = result.outputFiles.find((outputFile) =>
        outputFile.path.endsWith(".js")
      );

      const cssOutput = result.outputFiles.find((outputFile) =>
        outputFile.path.endsWith(".css")
      );

      if (jsOutput == null) {
        throw new Error("Expected esbuild registry build to emit a JS file");
      }

      return {
        css: cssOutput?.text ?? "",
        js: jsOutput.text,
        registrySource: registrySources.join("\n")
      };
    } finally {
      integrationHelpers.processDefineRulesPresetRegistryFile =
        processRegistryFile;
      babelTransformSpy.mockRestore();
      await fs.promises.rm(root, { force: true, recursive: true });
    }
  }

  function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function extractFillBlueClassName(source: string): string {
    const match = source.match(/fillBlue\s*=\s*["']([^"']+)["']/);
    if (match?.[1] == null) {
      throw new Error(
        "Expected build output to include a fillBlue class literal"
      );
    }

    return match[1];
  }

  function extractExportedVariableInitFromBuildSource(
    source: string,
    exportName: string
  ): string {
    const inlineExportedVariableMatch = new RegExp(
      `\\bexport\\s+(?:const|let|var)\\s+${escapeRegExp(exportName)}\\s*=\\s*([^;]+);`
    ).exec(source);
    if (inlineExportedVariableMatch?.[1] != null) {
      return inlineExportedVariableMatch[1].trim();
    }

    const namedExportMatch = Array.from(
      source.matchAll(/\bexport\s*\{([\s\S]*?)\}\s*;/g)
    ).find(([, exportSpecifiers]) =>
      exportSpecifiers
        ?.split(",")
        .some(
          (specifier) => specifier.trim().split(/\s+as\s+/)[0] === exportName
        )
    );
    if (namedExportMatch == null) {
      throw new Error(`Failed to locate exported variable ${exportName}`);
    }

    const variableMatch = new RegExp(
      `\\b(?:const|let|var)\\s+${escapeRegExp(exportName)}\\s*=\\s*([^;]+);`
    ).exec(source);

    if (variableMatch?.[1] == null) {
      throw new Error(`Failed to locate exported variable ${exportName}`);
    }

    return variableMatch[1].trim();
  }

  function extractExportedStringValueFromBuildSource(
    source: string,
    exportName: string
  ): string {
    const exportedInit = extractExportedVariableInitFromBuildSource(
      source,
      exportName
    );

    const stringLiteralMatch = /^(?:"([^"]+)"|'([^']+)')$/.exec(exportedInit);

    if (stringLiteralMatch == null) {
      throw new Error(`Expected export ${exportName} to be a string literal`);
    }

    return stringLiteralMatch[1] ?? stringLiteralMatch[2]!;
  }

  function splitClassNames(className: string): string[] {
    return className.split(/\s+/).filter(Boolean);
  }

  function isSegmentMarker(className: string): boolean {
    return className.startsWith("__mincho_seg_");
  }

  function expectCssSourceToContainClassNames(
    source: string,
    className: string
  ): void {
    for (const fragmentClassName of splitClassNames(className).filter(
      (token) => !isSegmentMarker(token)
    )) {
      expect(source).toContain(`.${fragmentClassName}`);
    }
  }

  function hasCssCallWithStringProperty(
    source: string,
    propertyName: string,
    propertyValue: string
  ): boolean {
    return new RegExp(
      `\\bcss\\s*\\(\\s*\\{[\\s\\S]*?${escapeRegExp(propertyName)}\\s*:\\s*["']${escapeRegExp(propertyValue)}["'][\\s\\S]*?\\}\\s*\\)`
    ).test(source);
  }

  function extractCssPropSidecarImport(code: string): {
    file: string;
    localNames: string[];
  } {
    const sidecarImportMatch =
      /import \{ ([^}]+) \} from "(extracted_[^"]+\.css\.ts)";/.exec(code);

    if (sidecarImportMatch == null) {
      throw new Error(
        "Expected transformed code to import an extracted sidecar"
      );
    }

    return {
      file: sidecarImportMatch[2]!,
      localNames: [
        ...(sidecarImportMatch[1]?.matchAll(
          /(?:^|, )([A-Za-z_$][\w$]*)(?: as ([A-Za-z_$][\w$]*))?/g
        ) ?? [])
      ].map(([, importedName, localName]) => localName ?? importedName)
    };
  }

  function extractCxIdentifierFromSource(source: string): string {
    const cxImportMatch =
      /import \{ [^}]*\bcx(?: as ([A-Za-z_$][\w$]*))?[^}]*\} from "@mincho-js\/css\/classname";/.exec(
        source
      );

    if (cxImportMatch == null) {
      throw new Error("Expected transformed source to import cx");
    }

    return cxImportMatch[1] ?? "cx";
  }

  function expectSourceToContainV2ClassValueCssPropLowering(
    source: string,
    cxIdentifier: string
  ): void {
    expect(source).toMatch(
      new RegExp(
        `<Button className=\\{${escapeRegExp(cxIdentifier)}\\(styleA\\)\\} />`
      )
    );
    expect(source).toMatch(/<motion\.div className=\{[A-Za-z_$][\w$]*\} \/>/);
    expect(source).not.toContain(`${cxIdentifier}(styleB)`);
    expect(source).toContain("css: _minchoCssProp");
    expect(source).toContain("..._minchoRest");
    expect(source).toMatch(
      new RegExp(
        `className=\\{${escapeRegExp(cxIdentifier)}\\(_minchoClassName, styleA\\)\\}`
      )
    );
  }

  function createDeferred<Value>() {
    let resolve!: (value: Value | PromiseLike<Value>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<Value>((nextResolve, nextReject) => {
      resolve = nextResolve;
      reject = nextReject;
    });

    return {
      promise,
      resolve,
      reject
    };
  }

  async function loadSourceBabelTransform() {
    const sourceIntegrationUrl = new URL(
      "../../integration/src/babel" + ".ts",
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
      import.meta.url
    ).href;

    const sourceIntegrationModule = (await import(
      /* @vite-ignore */ sourceIntegrationUrl
    )) as {
      babelTransformSource: typeof babelTransformSource;
    };

    return sourceIntegrationModule.babelTransformSource;
  }

  function spyOnSourceBabelTransform() {
    return vi
      .spyOn(integrationHelpers, "babelTransformSource")
      .mockImplementation(sourceBabelTransform);
  }

  async function loadExtractedCssFromEntry(
    harness: ReturnType<typeof createBuildHarness>,
    entryPath = "/workspace/src/app.ts",
    extractedPath = "extracted_rules.css.ts"
  ) {
    const scriptLoadResult = (await harness.loadScript({
      path: entryPath
    })) as ScriptLoadResult;

    const resolveResult = (await harness.resolveExtractedCss({
      path: extractedPath,
      importer: entryPath,
      pluginData: scriptLoadResult.pluginData
    })) as ResolvedExtractedCssResult;

    const loadResult = (await harness.loadExtractedCss({
      path: resolveResult.path,
      pluginData: resolveResult.pluginData
    })) as ExtractedCssLoadResult;

    return {
      loadResult,
      resolveResult,
      scriptLoadResult
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves directory imports to index files", async () => {
    const { entryPath, root } = await createJsxCssPropFixture(
      "static-css-resolve-directory-"
    );

    const directoryPath = join(root, "src", "styles");
    const indexPath = join(directoryPath, "index.ts");
    await fs.promises.mkdir(directoryPath);
    await fs.promises.writeFile(indexPath, "export const button = {};", "utf8");

    try {
      expect(
        resolveStaticCssEvalImportFromFileSystem(entryPath, "./styles")
      ).toBe(indexPath);
    } finally {
      await fs.promises.rm(root, { force: true, recursive: true });
    }
  });

  describe("minchoEsbuildPlugin", () => {
    it("static css eval shared helpers normalize file ids and preserve source identity for esbuild", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "static-css-eval-shared-helper-identity-"
      );

      try {
        const rootRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(fixture.root)
        );

        const stylesRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(fixture.stylesPath)
        );

        const stat = await fs.promises.stat(stylesRealpath);
        const sourceIdentity = createStaticCssEvalSourceIdentity(stat);

        expect(
          normalizeStaticCssEvalFileId(
            `/@fs${stylesRealpath}?import#hash`,
            rootRealpath
          )
        ).toBe(stylesRealpath);
        expect(
          normalizeStaticCssEvalFileId(
            `ssr:/@fs${stylesRealpath}?used#hash`,
            rootRealpath
          )
        ).toBe(stylesRealpath);
        expect(sourceIdentity).toEqual({
          sourceHash: `mtime:${stat.mtimeMs}:size:${stat.size}`,
          version: stat.mtimeMs
        });
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("static css eval shared helpers watch real package and outside-root dependencies for esbuild", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "static-css-eval-shared-helper-boundary-"
      );

      try {
        const stylesRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(fixture.stylesPath)
        );

        const outsideRootFile = normalizeStaticCssEvalFileId(
          join(process.cwd(), "package.json")
        );

        const packagePath = join(fixture.root, "node_modules/pkg/styles.ts");
        await fs.promises.mkdir(dirname(packagePath), { recursive: true });
        await fs.promises.writeFile(
          packagePath,
          createImportedStyleSource("blue"),
          "utf8"
        );

        const packageRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(packagePath)
        );

        vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue(
          createBabelTransformFixture({
            code: fixture.entrySource,
            result: ["", ""],
            staticCssEval: {
              dependencyFiles: [
                stylesRealpath,
                "virtual:mincho-static-css-eval-test",
                packageRealpath,
                outsideRootFile
              ]
            }
          })
        );

        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true })
        });

        const scriptLoadResult = (await harness.loadScript({
          path: fixture.entryPath
        })) as ScriptLoadResult;

        expect(new Set(scriptLoadResult.watchFiles)).toEqual(
          new Set([stylesRealpath, packageRealpath, outsideRootFile])
        );
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("loads a TSX fixture with jsxCssProp enabled and registers extracted css sidecar content", async () => {
      const { entryPath, root } = await createJsxCssPropFixture(
        "jsx-css-prop-enabled-"
      );

      const babelTransformSpy = await spyOnSourceBabelTransform();
      const compileSpy = vi
        .spyOn(integrationHelpers, "compile")
        .mockResolvedValue({
          cssScopeOrigins: [],
          watchFiles: [],
          source: "compiled source"
        } as Awaited<ReturnType<typeof compile>>);

      vi.spyOn(
        integrationHelpers,
        "processDefineRulesPresetRegistryFile"
      ).mockResolvedValue(createRegistryResult("registered source"));

      try {
        const harness = createBuildHarness({
          plugin: minchoEsbuildPlugin({ jsxCssProp: true })
        });

        const scriptLoadResult = (await harness.loadScript({
          path: entryPath
        })) as ScriptLoadResult;

        const { file: sidecarFile, localNames: sidecarLocalNames } =
          extractCssPropSidecarImport(scriptLoadResult.contents);

        const cxImportMatch =
          /import \{ [^}]*\bcx(?: as ([A-Za-z_$][\w$]*))?[^}]*\} from "@mincho-js\/css\/classname";/.exec(
            scriptLoadResult.contents
          );

        const cxIdentifier = cxImportMatch?.[1] ?? "cx";
        const classNameMergeMatch =
          /className=\{([A-Za-z_$][\w$]*)\("base", ([A-Za-z_$][\w$]*)\)\}/.exec(
            scriptLoadResult.contents
          );

        expect(babelTransformSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            filename: entryPath,
            source: expect.any(String),
            loader: "tsx",
            babel: expect.objectContaining({
              jsxCssProp: true,
              staticCssEvalSourceProvider: expect.any(Object)
            })
          })
        );
        expect(scriptLoadResult.loader).toBe("tsx");
        expect(scriptLoadResult.contents).not.toContain(" css=");
        expect(scriptLoadResult.contents).not.toContain("css={{");
        expect(scriptLoadResult.contents).not.toContain('color: "red"');
        expect(cxImportMatch).not.toBeNull();
        expect(classNameMergeMatch).not.toBeNull();
        expect(classNameMergeMatch?.[1]).toBe(cxIdentifier);
        expect(sidecarLocalNames).toContain(classNameMergeMatch?.[2]);

        const resolveResult = (await harness.resolveExtractedCss({
          path: sidecarFile,
          importer: entryPath,
          pluginData: scriptLoadResult.pluginData
        })) as ResolvedExtractedCssResult;

        const loadResult = (await harness.loadExtractedCss({
          path: resolveResult.path,
          pluginData: resolveResult.pluginData
        })) as ExtractedCssLoadResult;

        const compileOptions = compileSpy.mock.calls[0]?.[0];

        if (compileOptions == null) {
          throw new Error("Expected extracted css sidecar to be compiled");
        }

        expect(resolveResult).toEqual({
          namespace: "extracted-css",
          path: join(entryPath, "..", sidecarFile),
          pluginData: {
            path: sidecarFile,
            mainFilePath: entryPath
          }
        });
        expect(compileOptions).toEqual(
          expect.objectContaining({
            filePath: resolveResult.path,
            originalPath: entryPath,
            contents: expect.any(String)
          })
        );
        expect(compileOptions.contents).toContain("@mincho-js/css");
        expect(compileOptions.contents).toMatch(
          /export var [A-Za-z_$][\w$]* = [A-Za-z_$][\w$]*css\(\{\s*color: "red"\s*\}\);/s
        );
        expect(loadResult.contents).toBe("registered source");
      } finally {
        await fs.promises.rm(root, { force: true, recursive: true });
      }
    });

    it("lowers v2 class-value component and pre-css spread css props with jsxCssProp enabled", async () => {
      const { entryPath, root } = await createJsxCssPropFixture(
        "jsx-css-prop-v2-class-value-",
        createJsxCssPropV2ClassValueFixtureSource()
      );

      const babelTransformSpy = await spyOnSourceBabelTransform();

      try {
        const harness = createBuildHarness({
          plugin: minchoEsbuildPlugin({ jsxCssProp: true })
        });

        const scriptLoadResult = (await harness.loadScript({
          path: entryPath
        })) as ScriptLoadResult;

        const cxIdentifier = extractCxIdentifierFromSource(
          scriptLoadResult.contents
        );

        const missingResolveResult = await harness.resolveExtractedCss({
          path: "extracted_missing.css.ts",
          importer: entryPath,
          pluginData: scriptLoadResult.pluginData
        });

        expect(babelTransformSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            filename: entryPath,
            source: expect.any(String),
            loader: "tsx",
            babel: expect.objectContaining({
              jsxCssProp: true,
              staticCssEvalSourceProvider: expect.any(Object)
            })
          })
        );
        expect(scriptLoadResult.loader).toBe("tsx");
        expect(scriptLoadResult.contents).not.toContain(" css=");
        expect(scriptLoadResult.contents).not.toContain("css={styleA}");
        expect(scriptLoadResult.contents).not.toContain("css={styleB}");
        expect(scriptLoadResult.contents).not.toContain("css(styleA)");
        expect(scriptLoadResult.contents).not.toContain("_css(styleA)");

        expectSourceToContainV2ClassValueCssPropLowering(
          scriptLoadResult.contents,
          cxIdentifier
        );

        expect(missingResolveResult).toBeUndefined();
      } finally {
        await fs.promises.rm(root, { force: true, recursive: true });
      }
    });

    it("forwards jsxCssProp through the exported plugin array", async () => {
      const { entryPath, root } = await createJsxCssPropFixture(
        "jsx-css-prop-plugin-array-",
        createJsxCssPropV2ClassValueFixtureSource()
      );

      const minchoPlugin = minchoEsbuildPlugins({ jsxCssProp: true })[0];
      const babelTransformSpy = await spyOnSourceBabelTransform();

      if (minchoPlugin == null) {
        throw new Error(
          "Expected exported plugin array to include Mincho plugin"
        );
      }

      try {
        const harness = createBuildHarness({ plugin: minchoPlugin });
        const scriptLoadResult = (await harness.loadScript({
          path: entryPath
        })) as ScriptLoadResult;

        const cxIdentifier = extractCxIdentifierFromSource(
          scriptLoadResult.contents
        );

        expect(babelTransformSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            filename: entryPath,
            source: expect.any(String),
            loader: "tsx",
            babel: expect.objectContaining({
              jsxCssProp: true,
              staticCssEvalSourceProvider: expect.any(Object)
            })
          })
        );
        expect(scriptLoadResult.contents).not.toContain(" css=");

        expectSourceToContainV2ClassValueCssPropLowering(
          scriptLoadResult.contents,
          cxIdentifier
        );
      } finally {
        await fs.promises.rm(root, { force: true, recursive: true });
      }
    });

    it("refreshes imported static css prop dependencies across esbuild rebuilds without stale CSS", async () => {
      const realEsbuild = await import("esbuild");
      const fixture = await createImportedCssPropEsbuildFixture(
        "jsx-css-prop-imported-rebuild-"
      );

      await spyOnSourceBabelTransform();

      const harness = createBuildHarness({
        absWorkingDir: fixture.root,
        plugin: minchoEsbuildPlugin({ jsxCssProp: true })
      });

      const scriptLoadResult = (await harness.loadScript({
        path: fixture.entryPath
      })) as ScriptLoadResult;

      const stylesRealpath = normalizeStaticCssEvalFileId(
        await fs.promises.realpath(fixture.stylesPath)
      );

      const context = await realEsbuild.context({
        absWorkingDir: fixture.root,
        bundle: true,
        entryPoints: [fixture.entryPath],
        external: ["@mincho-js/css"],
        format: "esm",
        minify: false,
        outdir: join(fixture.root, "dist"),
        plugins: minchoEsbuildPlugins({ jsxCssProp: true }),
        write: false
      });

      try {
        expect(scriptLoadResult.watchFiles).toContain(stylesRealpath);

        const redOutput = collectEsbuildOutputTexts(await context.rebuild());

        expectCssPropBuildOutputToContainColor(redOutput, "red");

        expect(redOutput.all).not.toContain("color: blue");

        await fs.promises.writeFile(
          fixture.stylesPath,
          createImportedStyleSource("blue"),
          "utf8"
        );

        const blueOutput = collectEsbuildOutputTexts(await context.rebuild());

        expectCssPropBuildOutputToContainColor(blueOutput, "blue");

        expect(blueOutput.all).not.toContain("color: red");
      } finally {
        await context.dispose();
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    }, 20000);

    it("supplies esbuild canonical resolver fields to the static css eval source provider", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "jsx-css-prop-provider-canonical-"
      );

      const captured: {
        loadedSource?: StaticCssEvalLoadedSource | null;
        resolution?: StaticCssEvalSourceResolution | null;
      } = {};

      try {
        vi.spyOn(integrationHelpers, "babelTransformSource").mockImplementation(
          async ({
            babel: options = {}
          }: Parameters<typeof babelTransformSource>[0]) => {
            const sourceProvider = options.staticCssEvalSourceProvider;

            if (!sourceProvider) {
              throw new Error(
                "Expected esbuild static css eval source provider"
              );
            }

            captured.resolution = await sourceProvider.resolve(
              fixture.entryPath,
              "./styles"
            );
            expect(
              await sourceProvider.resolve(
                `esbuild:fixture:${fixture.entryPath}?rev=2`,
                "./styles",
                { kind: "require" }
              )
            ).toEqual(captured.resolution);

            if (!captured.resolution?.normalizedPathKey) {
              throw new Error("Expected canonical esbuild source resolution");
            }

            captured.loadedSource = await sourceProvider.load(
              captured.resolution.normalizedPathKey
            );

            return createBabelTransformFixture({
              code: fixture.entrySource,
              result: ["", ""],
              staticCssEval: {
                dependencyFiles: [
                  captured.resolution.resolvedFile ??
                    captured.resolution.id ??
                    captured.resolution.normalizedPathKey
                ]
              }
            });
          }
        );

        const emptyResolveResult = createStaticCssEvalResolveResult("");
        const resolveStyles = vi.fn(async (source: string) =>
          source === "./styles"
            ? createStaticCssEvalResolveResult(
                `/@fs${fixture.stylesPath}?import#hmr`
              )
            : emptyResolveResult
        );
        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true }),
          resolve: resolveStyles
        });

        const scriptLoadResult = (await harness.loadScript({
          path: fixture.entryPath
        })) as ScriptLoadResult;

        const stylesRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(fixture.stylesPath)
        );

        const canonicalModuleId = `${stylesRealpath}?import#hmr`;
        for (const [namespace, kind] of [
          ["file", "import-statement"],
          ["fixture", "require-call"]
        ]) {
          expect(resolveStyles).toHaveBeenCalledWith("./styles", {
            importer: fixture.entryPath,
            namespace,
            kind,
            resolveDir: dirname(fixture.entryPath)
          });
        }
        const resolution = captured.resolution;
        const loadedSource = captured.loadedSource;

        if (!resolution || !loadedSource) {
          throw new Error(
            "Expected captured esbuild static css provider metadata"
          );
        }

        expect(resolution).toMatchObject({
          id: canonicalModuleId,
          resolvedFile: canonicalModuleId,
          canonicalModuleId,
          normalizedPathKey: canonicalModuleId,
          realpath: stylesRealpath,
          sourceIdentity: {
            sourceHash: expect.stringMatching(/^mtime:/)
          },
          resolverKind: "esbuild"
        });
        expect(loadedSource).toMatchObject({
          sourceText: fixture.styleSource,
          resolvedFile: canonicalModuleId,
          canonicalModuleId,
          normalizedPathKey: canonicalModuleId,
          realpath: stylesRealpath,
          sourceIdentity: {
            sourceHash: expect.stringMatching(/^mtime:/)
          },
          resolverKind: "esbuild"
        });
        expect(scriptLoadResult.watchFiles).toContain(stylesRealpath);
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("dedupes query, hash, /@fs, and SSR metadata variants to one watch key", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "jsx-css-prop-normalized-metadata-"
      );

      try {
        const stylesRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(fixture.stylesPath)
        );

        vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue(
          createBabelTransformFixture({
            code: fixture.entrySource,
            result: ["", ""],
            staticCssEval:
              createDuplicatedStaticCssEvalMetadataVariants(stylesRealpath)
          })
        );

        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true })
        });

        const scriptLoadResult = (await harness.loadScript({
          path: fixture.entryPath
        })) as ScriptLoadResult;

        expect(scriptLoadResult.watchFiles).toEqual([stylesRealpath]);
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("static css eval watch files include dependencies and caches clear on end", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "static-css-eval-watch-files-"
      );

      const stylesRealpath = normalizeStaticCssEvalFileId(
        await fs.promises.realpath(fixture.stylesPath)
      );

      const outsideRootFile = normalizeStaticCssEvalFileId(
        join(process.cwd(), "package.json")
      );

      const packagePath = join(fixture.root, "node_modules/pkg/styles.ts");
      await fs.promises.mkdir(dirname(packagePath), { recursive: true });
      await fs.promises.writeFile(
        packagePath,
        createImportedStyleSource("blue"),
        "utf8"
      );

      const packageRealpath = normalizeStaticCssEvalFileId(
        await fs.promises.realpath(packagePath)
      );

      let resolveCalls = 0;
      const loadedStyleSources: string[] = [];

      vi.spyOn(integrationHelpers, "babelTransformSource").mockImplementation(
        async ({
          babel: options = {}
        }: Parameters<typeof babelTransformSource>[0]) => {
          const sourceProvider = options.staticCssEvalSourceProvider;

          if (!sourceProvider) {
            throw new Error("Expected esbuild static css eval source provider");
          }

          const firstResolution = await sourceProvider.resolve(
            fixture.entryPath,
            "./styles"
          );

          const secondResolution = await sourceProvider.resolve(
            fixture.entryPath,
            "./styles"
          );

          expect(secondResolution).toBe(firstResolution);

          if (!firstResolution?.normalizedPathKey) {
            throw new Error("Expected esbuild static css eval resolution");
          }

          const firstLoadedSource = await sourceProvider.load(
            firstResolution.normalizedPathKey
          );

          const secondLoadedSource = await sourceProvider.load(
            firstResolution.normalizedPathKey
          );

          expect(secondLoadedSource).toBe(firstLoadedSource);

          loadedStyleSources.push(firstLoadedSource?.sourceText ?? "");

          return createBabelTransformFixture({
            code: fixture.entrySource,
            result: ["", ""],
            staticCssEval: {
              dependencyFiles: [
                stylesRealpath,
                "virtual:mincho-static-css-eval-test",
                outsideRootFile
              ],
              resolvedDependencies: [
                {
                  resolvedFile: "virtual:mincho-static-css-eval-provider",
                  canonicalModuleId: "virtual:mincho-static-css-eval-provider",
                  normalizedPathKey: "virtual:mincho-static-css-eval-provider",
                  watchFiles: [packageRealpath]
                }
              ]
            }
          });
        }
      );

      try {
        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true }),

          async resolve(
            source: string,
            options?: Parameters<PluginBuild["resolve"]>[1]
          ) {
            if (source !== "./styles") {
              return createStaticCssEvalResolveResult("");
            }

            resolveCalls += 1;

            return createStaticCssEvalResolveResult(
              resolveStaticCssEvalImportFromFileSystem(
                options?.importer ?? fixture.entryPath,
                source
              ) ?? ""
            );
          }
        });

        const firstLoadResult = (await harness.loadScript({
          path: fixture.entryPath
        })) as ScriptLoadResult;

        expect(new Set(firstLoadResult.watchFiles)).toEqual(
          new Set([stylesRealpath, packageRealpath, outsideRootFile])
        );
        expect(resolveCalls).toBe(1);
        expect(loadedStyleSources).toEqual([fixture.styleSource]);

        await fs.promises.writeFile(
          fixture.stylesPath,
          createImportedStyleSource("blue"),
          "utf8"
        );

        harness.endBuild();

        const secondLoadResult = (await harness.loadScript({
          path: fixture.entryPath
        })) as ScriptLoadResult;

        expect(new Set(secondLoadResult.watchFiles)).toEqual(
          new Set([stylesRealpath, packageRealpath, outsideRootFile])
        );
        expect(resolveCalls).toBe(2);
        expect(loadedStyleSources).toEqual([
          fixture.styleSource,
          createImportedStyleSource("blue")
        ]);
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("registers direct re-export dependency metadata without re-deriving provenance", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "jsx-css-prop-imported-watch-reexport-",
        {
          entrySource: createImportedCssPropEntrySource("./barrel")
        }
      );

      const barrelPath = join(fixture.srcRoot, "barrel.ts");
      const buttonPath = join(fixture.srcRoot, "button.ts");

      try {
        await fs.promises.writeFile(
          barrelPath,
          'export { button } from "./button";',
          "utf8"
        );
        await fs.promises.writeFile(
          buttonPath,
          'export const button = { color: "red" } as const;',
          "utf8"
        );

        const barrelRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(barrelPath)
        );

        const buttonRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(buttonPath)
        );

        vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue(
          createBabelTransformFixture({
            code: fixture.entrySource,
            result: ["", ""],
            staticCssEval: {
              dependencyFiles: [barrelRealpath],
              dependencies: [
                { file: barrelRealpath, kind: "reexported" },
                { file: buttonRealpath, kind: "reexported" }
              ],
              resolvedDependencies: [
                {
                  resolvedFile: barrelRealpath,
                  canonicalModuleId: `/@fs${barrelRealpath}?import`,
                  normalizedPathKey: barrelRealpath
                },
                {
                  resolvedFile: buttonRealpath,
                  canonicalModuleId: `ssr:/@fs${buttonRealpath}?import`,
                  normalizedPathKey: buttonRealpath
                }
              ],
              cacheKeys: [
                {
                  resolvedFile: buttonRealpath,
                  resolvedId: `/@fs${buttonRealpath}?import`
                }
              ],
              resolvedModuleIds: [
                `/@fs${barrelRealpath}?import`,
                `ssr:/@fs${buttonRealpath}?import`
              ]
            }
          })
        );

        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true })
        });

        const scriptLoadResult = (await harness.loadScript({
          path: fixture.entryPath
        })) as ScriptLoadResult;

        expect(new Set(scriptLoadResult.watchFiles)).toEqual(
          new Set([barrelRealpath, buttonRealpath])
        );
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("registers CommonJS require dependency metadata from Babel integration", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "jsx-css-prop-cjs-require-watch-",
        {
          entrySource: `
            const styles = require("./styles");

            function App() {
              return <div css={styles.button} />;
            }
          `,
          styleSource: `exports.button = { color: "red" };`
        }
      );

      try {
        await spyOnSourceBabelTransform();

        const stylesRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(fixture.stylesPath)
        );

        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true })
        });

        const scriptLoadResult = (await harness.loadScript({
          path: fixture.entryPath
        })) as ScriptLoadResult;

        expect(new Set(scriptLoadResult.watchFiles)).toEqual(
          new Set([stylesRealpath])
        );
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("refreshes export-star namespace member watch files when leaf and barrel targets change", async () => {
      const realEsbuild = await import("esbuild");
      const fixture = await createImportedCssPropEsbuildFixture(
        "jsx-css-prop-export-star-namespace-watch-",
        {
          entrySource: createNamespaceCssPropEntrySource()
        }
      );

      const barrelPath = join(fixture.srcRoot, "barrel.ts");
      const buttonPath = join(fixture.srcRoot, "button.ts");
      const primaryButtonPath = join(fixture.srcRoot, "primaryButton.ts");

      await spyOnSourceBabelTransform();
      await fs.promises.writeFile(
        barrelPath,
        'export * from "./button";',
        "utf8"
      );
      await fs.promises.writeFile(
        buttonPath,
        'export const button = { primary: { color: "red" } } as const;',
        "utf8"
      );
      await fs.promises.writeFile(
        primaryButtonPath,
        'export const button = { primary: { color: "green" } } as const;',
        "utf8"
      );

      const harness = createBuildHarness({
        absWorkingDir: fixture.root,
        plugin: minchoEsbuildPlugin({ jsxCssProp: true })
      });

      const context = await realEsbuild.context({
        absWorkingDir: fixture.root,
        bundle: true,
        entryPoints: [fixture.entryPath],
        external: ["@mincho-js/css"],
        format: "esm",
        minify: false,
        outdir: join(fixture.root, "dist"),
        plugins: minchoEsbuildPlugins({ jsxCssProp: true }),
        write: false
      });

      try {
        const barrelRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(barrelPath)
        );

        const buttonRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(buttonPath)
        );

        const primaryButtonRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(primaryButtonPath)
        );

        const firstWatchFiles = getScriptLoadWatchFiles(
          await harness.loadScript({
            path: fixture.entryPath
          })
        );

        expect(new Set(firstWatchFiles)).toEqual(
          new Set([barrelRealpath, buttonRealpath])
        );

        const redOutput = collectEsbuildOutputTexts(await context.rebuild());
        expectCssPropBuildOutputToContainColor(redOutput, "red");

        await fs.promises.writeFile(
          buttonPath,
          'export const button = { primary: { color: "blue" } } as const;',
          "utf8"
        );

        const blueOutput = collectEsbuildOutputTexts(await context.rebuild());
        expectCssPropBuildOutputToContainColor(blueOutput, "blue");

        expect(blueOutput.all).not.toContain("color: red");

        await fs.promises.writeFile(
          barrelPath,
          'export * from "./primaryButton";',
          "utf8"
        );

        const greenOutput = collectEsbuildOutputTexts(await context.rebuild());
        expectCssPropBuildOutputToContainColor(greenOutput, "green");

        expect(greenOutput.all).not.toContain("color: blue");

        harness.endBuild();

        const secondWatchFiles = getScriptLoadWatchFiles(
          await harness.loadScript({
            path: fixture.entryPath
          })
        );

        expect(new Set(secondWatchFiles)).toEqual(
          new Set([barrelRealpath, primaryButtonRealpath])
        );
        expect(secondWatchFiles).not.toContain(buttonRealpath);
      } finally {
        await context.dispose();
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    }, 20000);

    it("registers whole namespace export-star watch metadata from Babel integration", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "jsx-css-prop-whole-namespace-export-star-watch-",
        {
          entrySource: createNamespaceCssPropEntrySource("./barrel", "styles")
        }
      );

      const barrelPath = join(fixture.srcRoot, "barrel.ts");
      const resetPath = join(fixture.srcRoot, "reset.ts");
      const buttonPath = join(fixture.srcRoot, "button.ts");

      try {
        await fs.promises.writeFile(
          barrelPath,
          'export { default } from "./reset"; export * from "./button";',
          "utf8"
        );
        await fs.promises.writeFile(
          resetPath,
          "export default { margin: 0 } as const;",
          "utf8"
        );
        await fs.promises.writeFile(
          buttonPath,
          'export const button = { color: "red" } as const;',
          "utf8"
        );

        const barrelRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(barrelPath)
        );

        const resetRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(resetPath)
        );

        const buttonRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(buttonPath)
        );

        const transformResult: BabelTransformResult =
          createBabelTransformFixture({
            code: fixture.entrySource,
            result: ["", ""],
            staticCssEval: createExportStarStaticCssEvalMetadata({
              barrelPath: barrelRealpath,
              explicitDefaultPath: resetRealpath,
              terminalLeafPath: buttonRealpath
            })
          });

        vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue(
          transformResult
        );

        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true })
        });

        const watchFiles = getScriptLoadWatchFiles(
          await harness.loadScript({
            path: fixture.entryPath
          })
        );

        expect(new Set(watchFiles)).toEqual(
          new Set([barrelRealpath, resetRealpath, buttonRealpath])
        );
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("surfaces import-cycle static css eval diagnostics without hanging", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "jsx-css-prop-imported-cycle-",
        {
          entrySource: createImportedCssPropEntrySource("./barrel")
        }
      );

      const barrelPath = join(fixture.srcRoot, "barrel.ts");
      const buttonPath = join(fixture.srcRoot, "button.ts");

      try {
        await fs.promises.writeFile(
          barrelPath,
          'export { button } from "./button";',
          "utf8"
        );
        await fs.promises.writeFile(
          buttonPath,
          'export { button } from "./barrel";',
          "utf8"
        );

        const barrelRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(barrelPath)
        );

        const buttonRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(buttonPath)
        );

        const cycleStaticCssEval: StaticCssEvalMetadata = {
          dependencyFiles: [barrelRealpath, buttonRealpath],
          dependencies: [
            { file: barrelRealpath, kind: "reexported" },
            { file: buttonRealpath, kind: "reexported" }
          ],
          resolvedDependencies: [
            { resolvedFile: barrelRealpath },
            { resolvedFile: buttonRealpath }
          ],
          diagnostics: [
            {
              id: "STATIC_CSS_EVAL_IMPORT_CYCLE",
              dependency: { file: buttonRealpath }
            }
          ],
          resolvedModuleIds: [barrelRealpath, buttonRealpath]
        };

        const cycleError = new Error(
          "STATIC_CSS_EVAL_IMPORT_CYCLE: cyclic static css reference detected"
        ) as Error & { staticCssEval: StaticCssEvalMetadata };

        cycleError.staticCssEval = cycleStaticCssEval;

        vi.spyOn(integrationHelpers, "babelTransformSource").mockRejectedValue(
          cycleError
        );

        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true })
        });

        let thrownError: unknown;

        try {
          await harness.loadScript({ path: fixture.entryPath });
        } catch (error) {
          thrownError = error;
        }

        expect(thrownError).toBe(cycleError);
        expect(
          (
            thrownError as { staticCssEval?: StaticCssEvalMetadata }
          ).staticCssEval?.diagnostics?.map((diagnostic) => diagnostic.id)
        ).toContain("STATIC_CSS_EVAL_IMPORT_CYCLE");
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("scopes imported static css eval source caches to independent esbuild build contexts", async () => {
      const realEsbuild = await import("esbuild");
      const redFixture = await createImportedCssPropEsbuildFixture(
        "jsx-css-prop-cache-scope-red-",
        { styleSource: createImportedStyleSource("red") }
      );

      const blueFixture = await createImportedCssPropEsbuildFixture(
        "jsx-css-prop-cache-scope-blue-",
        { styleSource: createImportedStyleSource("blue") }
      );

      await spyOnSourceBabelTransform();

      const sharedMinchoPlugin = minchoEsbuildPlugin({ jsxCssProp: true });
      const redContext = await realEsbuild.context({
        absWorkingDir: redFixture.root,
        bundle: true,
        entryPoints: [redFixture.entryPath],
        external: ["@mincho-js/css"],
        format: "esm",
        minify: false,
        outdir: join(redFixture.root, "dist"),
        plugins: [sharedMinchoPlugin, vanillaExtractPlugin()],
        write: false
      });

      const blueContext = await realEsbuild.context({
        absWorkingDir: blueFixture.root,
        bundle: true,
        entryPoints: [blueFixture.entryPath],
        external: ["@mincho-js/css"],
        format: "esm",
        minify: false,
        outdir: join(blueFixture.root, "dist"),
        plugins: [sharedMinchoPlugin, vanillaExtractPlugin()],
        write: false
      });

      try {
        const redOutput = collectEsbuildOutputTexts(await redContext.rebuild());
        const blueOutput = collectEsbuildOutputTexts(
          await blueContext.rebuild()
        );

        expectCssPropBuildOutputToContainColor(redOutput, "red");

        expect(redOutput.all).not.toContain("color: blue");

        expectCssPropBuildOutputToContainColor(blueOutput, "blue");

        expect(blueOutput.all).not.toContain("color: red");
      } finally {
        await Promise.all([redContext.dispose(), blueContext.dispose()]);
        await Promise.all([
          fs.promises.rm(redFixture.root, { force: true, recursive: true }),
          fs.promises.rm(blueFixture.root, { force: true, recursive: true })
        ]);
      }
    }, 20000);

    it("supports static css eval package named default and namespace imports from esbuild file namespace packages", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "static-css-eval-package-file-namespace-",
        {
          entrySource: `
            import defaultButton, { button } from "@pkg/styles";
            import * as styles from "@pkg/styles";

            function App() {
              return <>
                <div css={button} />
                <div css={defaultButton} />
                <div css={styles.card} />
              </>;
            }

            export { App };
          `
        }
      );

      const packageRoot = join(fixture.root, "node_modules/@pkg/styles");
      const packageIndexPath = join(packageRoot, "index.ts");
      await spyOnSourceBabelTransform();

      try {
        await fs.promises.mkdir(packageRoot, { recursive: true });
        await fs.promises.writeFile(
          packageIndexPath,
          `
            export const button = { color: "red" } as const;
            export const card = { color: "green" } as const;
            export default { color: "orange" } as const;
          `,
          "utf8"
        );

        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true }),
          resolve: createMappedEsbuildResolve({
            "@pkg/styles": createStaticCssEvalResolveResult(packageIndexPath)
          })
        });

        const { scriptSource, sidecarSource } =
          await loadCssPropSidecarSourceFromHarness(harness, fixture.entryPath);

        expect(scriptSource).not.toContain("css={button}");
        expect(sidecarSource).toContain('color: "red"');
        expect(sidecarSource).toContain('color: "orange"');
        expect(sidecarSource).toContain('color: "green"');
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("supports static css eval package export-star barrels resolved by esbuild", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "static-css-eval-package-export-star-",
        {
          entrySource: createImportedCssPropEntrySource("@pkg/styles")
        }
      );

      const packageRoot = join(fixture.root, "node_modules/@pkg/styles");
      const packageIndexPath = join(packageRoot, "index.ts");
      const packageButtonPath = join(packageRoot, "button.ts");
      await spyOnSourceBabelTransform();

      try {
        await fs.promises.mkdir(packageRoot, { recursive: true });
        await fs.promises.writeFile(
          packageIndexPath,
          'export * from "./button";',
          "utf8"
        );
        await fs.promises.writeFile(
          packageButtonPath,
          createImportedStyleSource("blue"),
          "utf8"
        );

        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true }),
          resolve: createMappedEsbuildResolve({
            "@pkg/styles": createStaticCssEvalResolveResult(packageIndexPath)
          })
        });

        const { sidecarSource } = await loadCssPropSidecarSourceFromHarness(
          harness,
          fixture.entryPath
        );

        expect(sidecarSource).toContain('color: "blue"');
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("supports static css eval json default and named imports from esbuild packages", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "static-css-eval-json-package-",
        {
          entrySource: `
            import jsonStyles, { button } from "@pkg/styles/styles.json";

            function App() {
              return <>
                <div css={button} />
                <div css={jsonStyles.card} />
              </>;
            }
          `
        }
      );

      const packageRoot = join(fixture.root, "node_modules/@pkg/styles");
      const packageJsonPath = join(packageRoot, "styles.json");
      await spyOnSourceBabelTransform();

      try {
        await fs.promises.mkdir(packageRoot, { recursive: true });
        await fs.promises.writeFile(
          packageJsonPath,
          JSON.stringify({
            button: { color: "red" },
            card: { color: "green" }
          }),
          "utf8"
        );

        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true }),
          resolve: createMappedEsbuildResolve({
            "@pkg/styles/styles.json":
              createStaticCssEvalResolveResult(packageJsonPath)
          })
        });

        const { sidecarSource } = await loadCssPropSidecarSourceFromHarness(
          harness,
          fixture.entryPath
        );

        expect(sidecarSource).toContain('color: "red"');
        expect(sidecarSource).toContain('color: "green"');
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("supports static css eval raw string imports from esbuild package suffixes", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "static-css-eval-raw-package-",
        {
          entrySource: `
            import rawColor from "@pkg/styles/color.txt?raw";

            function App() {
              return <div css={{ color: rawColor }} />;
            }
          `
        }
      );

      const packageRoot = join(fixture.root, "node_modules/@pkg/styles");
      const rawColorPath = join(packageRoot, "color.txt");
      const captured: {
        loadedSource?: StaticCssEvalLoadedSource | null;
        resolution?: StaticCssEvalSourceResolution | null;
      } = {};

      try {
        await fs.promises.mkdir(packageRoot, { recursive: true });
        await fs.promises.writeFile(rawColorPath, "red", "utf8");
        vi.spyOn(integrationHelpers, "babelTransformSource").mockImplementation(
          async ({
            babel: options = {}
          }: Parameters<typeof babelTransformSource>[0]) => {
            const sourceProvider = options.staticCssEvalSourceProvider;

            if (!sourceProvider) {
              throw new Error(
                "Expected esbuild static css eval source provider"
              );
            }

            captured.resolution = await sourceProvider.resolve(
              fixture.entryPath,
              "@pkg/styles/color.txt?raw"
            );

            if (!captured.resolution?.normalizedPathKey) {
              throw new Error("Expected raw data source resolution");
            }

            captured.loadedSource = await sourceProvider.load(
              captured.resolution.normalizedPathKey
            );

            return createBabelTransformFixture({
              code: fixture.entrySource,
              result: ["", ""]
            });
          }
        );

        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true }),
          resolve: createMappedEsbuildResolve({
            "@pkg/styles/color.txt?raw": createSuffixedEsbuildResolveResult(
              rawColorPath,
              "?raw"
            )
          })
        });

        await harness.loadScript({ path: fixture.entryPath });

        const rawRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(rawColorPath)
        );

        expect(captured.resolution).toMatchObject({
          resolvedFile: `${rawRealpath}?raw`,
          canonicalModuleId: `${rawRealpath}?raw`,
          normalizedPathKey: `${rawRealpath}?raw`,
          realpath: rawRealpath,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [rawRealpath],
          resolverKind: "esbuild"
        });
        expect(captured.loadedSource).toMatchObject({
          sourceText: "red",
          resolvedFile: `${rawRealpath}?raw`,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [rawRealpath],
          resolverKind: "esbuild"
        });
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("supports static css eval wasm url string imports from esbuild package suffixes", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "static-css-eval-wasm-url-package-",
        {
          entrySource: `
            import wasmUrl from "@pkg/styles/icon.wasm?url";

            function App() {
              return <div css={{ backgroundImage: wasmUrl }} />;
            }
          `
        }
      );

      const packageRoot = join(fixture.root, "node_modules/@pkg/styles");
      const wasmPath = join(packageRoot, "icon.wasm");
      const captured: {
        loadedSource?: StaticCssEvalLoadedSource | null;
        resolution?: StaticCssEvalSourceResolution | null;
      } = {};

      try {
        await fs.promises.mkdir(packageRoot, { recursive: true });
        await fs.promises.writeFile(wasmPath, "wasm-init", "utf8");
        vi.spyOn(integrationHelpers, "babelTransformSource").mockImplementation(
          async ({
            babel: options = {}
          }: Parameters<typeof babelTransformSource>[0]) => {
            const sourceProvider = options.staticCssEvalSourceProvider;

            if (!sourceProvider) {
              throw new Error(
                "Expected esbuild static css eval source provider"
              );
            }

            captured.resolution = await sourceProvider.resolve(
              fixture.entryPath,
              "@pkg/styles/icon.wasm?url"
            );

            if (!captured.resolution?.normalizedPathKey) {
              throw new Error("Expected wasm url data source resolution");
            }

            captured.loadedSource = await sourceProvider.load(
              captured.resolution.normalizedPathKey
            );

            return createBabelTransformFixture({
              code: fixture.entrySource,
              result: ["", ""]
            });
          }
        );

        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          esbuild: await import("esbuild"),
          loader: { ".wasm": "file" },
          outdir: join(fixture.root, "out"),
          plugin: minchoEsbuildPlugin({ jsxCssProp: true }),
          resolve: createMappedEsbuildResolve({
            "@pkg/styles/icon.wasm?url": createSuffixedEsbuildResolveResult(
              wasmPath,
              "?url"
            )
          })
        });

        await harness.loadScript({ path: fixture.entryPath });

        const wasmRealpath = normalizeStaticCssEvalFileId(
          await fs.promises.realpath(wasmPath)
        );

        expect(captured.resolution).toMatchObject({
          resolvedFile: `${wasmRealpath}?url`,
          canonicalModuleId: `${wasmRealpath}?url`,
          normalizedPathKey: `${wasmRealpath}?url`,
          realpath: wasmRealpath,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [wasmRealpath],
          resolverKind: "esbuild"
        });
        expect(captured.loadedSource).toMatchObject({
          sourceText: expect.stringMatching(/^\.\/icon-[A-Z0-9]+\.wasm\?url$/),
          resolvedFile: `${wasmRealpath}?url`,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [wasmRealpath],
          resolverKind: "esbuild"
        });
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("rejects static css eval external no-source imports without filesystem fallback", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "static-css-eval-external-no-source-",
        {
          entrySource: createImportedCssPropEntrySource("@pkg/external")
        }
      );

      await spyOnSourceBabelTransform();

      try {
        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true }),
          resolve: createMappedEsbuildResolve({
            "@pkg/external": {
              ...createStaticCssEvalResolveResult("@pkg/external"),
              external: true
            }
          })
        });

        await expect(
          harness.loadScript({ path: fixture.entryPath })
        ).rejects.toThrow("Cannot statically evaluate css prop value");
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("rejects static css eval unsupported non-file namespace virtual imports", async () => {
      const fixture = await createImportedCssPropEsbuildFixture(
        "static-css-eval-unsupported-non-file-namespace-",
        {
          entrySource: createImportedCssPropEntrySource("virtual:styles")
        }
      );

      await spyOnSourceBabelTransform();

      try {
        const harness = createBuildHarness({
          absWorkingDir: fixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true }),
          resolve: createMappedEsbuildResolve({
            "virtual:styles": {
              ...createStaticCssEvalResolveResult("virtual:styles"),
              namespace: "virtual"
            }
          })
        });

        await expect(
          harness.loadScript({ path: fixture.entryPath })
        ).rejects.toThrow("Cannot statically evaluate css prop value");
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("rejects static css eval wasm runtime and direct imports from esbuild packages", async () => {
      const wasmCases = [
        {
          importPath: "@pkg/styles/icon.wasm?init",
          localName: "initWasm",
          prefix: "static-css-eval-wasm-runtime-package-",
          suffix: "?init"
        },
        {
          importPath: "@pkg/styles/icon.wasm",
          localName: "directWasm",
          prefix: "static-css-eval-wasm-direct-package-",
          suffix: ""
        }
      ] as const;

      for (const wasmCase of wasmCases) {
        const fixture = await createImportedCssPropEsbuildFixture(
          wasmCase.prefix,
          {
            entrySource: `
              import ${wasmCase.localName} from "${wasmCase.importPath}";

              function App() {
                return <div css={{ color: ${wasmCase.localName} }} />;
              }
            `
          }
        );

        const packageRoot = join(fixture.root, "node_modules/@pkg/styles");
        const wasmPath = join(packageRoot, "icon.wasm");
        await spyOnSourceBabelTransform();

        try {
          await fs.promises.mkdir(packageRoot, { recursive: true });
          await fs.promises.writeFile(wasmPath, "wasm-runtime", "utf8");

          const harness = createBuildHarness({
            absWorkingDir: fixture.root,
            plugin: minchoEsbuildPlugin({ jsxCssProp: true }),
            resolve: createMappedEsbuildResolve({
              [wasmCase.importPath]: createSuffixedEsbuildResolveResult(
                wasmPath,
                wasmCase.suffix
              )
            })
          });

          await expect(
            harness.loadScript({ path: fixture.entryPath })
          ).rejects.toThrow("Cannot statically evaluate css prop value");
        } finally {
          await fs.promises.rm(fixture.root, { force: true, recursive: true });
        }
      }
    });

    it("rejects virtual static css evaluation at esbuild boundaries", async () => {
      const fallbackFixture = await createJsxCssPropFixture(
        "jsx-css-prop-esbuild-boundary-fallback-",
        `
          import { button as virtualButton } from "virtual:styles";

          function App() {
            return <div css={virtualButton} />;
          }
        `
      );

      await spyOnSourceBabelTransform();

      try {
        const fallbackHarness = createBuildHarness({
          absWorkingDir: fallbackFixture.root,
          plugin: minchoEsbuildPlugin({ jsxCssProp: true })
        });

        await expect(
          fallbackHarness.loadScript({ path: fallbackFixture.entryPath })
        ).rejects.toThrow('import "virtual:styles" could not be resolved');
      } finally {
        await fs.promises.rm(fallbackFixture.root, {
          force: true,
          recursive: true
        });
      }
    });

    it("retransforms owners and drops stale CSS when an imported static dependency is deleted", async () => {
      const realEsbuild = await import("esbuild");
      const fixture = await createImportedCssPropEsbuildFixture(
        "jsx-css-prop-imported-deleted-dependency-"
      );

      await spyOnSourceBabelTransform();

      const context = await realEsbuild.context({
        absWorkingDir: fixture.root,
        bundle: true,
        entryPoints: [fixture.entryPath],
        external: ["@mincho-js/css"],
        format: "esm",
        minify: false,
        outdir: join(fixture.root, "dist"),
        plugins: minchoEsbuildPlugins({ jsxCssProp: true }),
        write: false
      });

      try {
        const redOutput = collectEsbuildOutputTexts(await context.rebuild());

        expectCssPropBuildOutputToContainColor(redOutput, "red");

        await fs.promises.rm(fixture.stylesPath, { force: true });

        await expect(context.rebuild()).rejects.toThrow(
          'import "./styles" could not be resolved'
        );
      } finally {
        await context.dispose();
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    }, 20000);

    it("leaves TSX css prop unchanged when jsxCssProp is omitted or false", async () => {
      const fixtureCases = [
        {
          prefix: "jsx-css-prop-default-",
          plugin: minchoEsbuildPlugin(),
          expectedBabelOptions: undefined
        },
        {
          prefix: "jsx-css-prop-false-",
          plugin: minchoEsbuildPlugin({ jsxCssProp: false }),
          expectedBabelOptions: { jsxCssProp: false }
        }
      ] as const;

      for (const fixtureCase of fixtureCases) {
        const { entryPath, root } = await createJsxCssPropFixture(
          fixtureCase.prefix
        );

        const babelTransformSpy = vi.spyOn(
          integrationHelpers,
          "babelTransformSource"
        );

        try {
          const harness = createBuildHarness({ plugin: fixtureCase.plugin });
          const scriptLoadResult = (await harness.loadScript({
            path: entryPath
          })) as ScriptLoadResult;

          const resolveResult = await harness.resolveExtractedCss({
            path: "extracted_missing.css.ts",
            importer: entryPath,
            pluginData: scriptLoadResult.pluginData
          });

          expect(babelTransformSpy).not.toHaveBeenCalled();
          expect(scriptLoadResult.loader).toBe("tsx");
          expect(scriptLoadResult.contents).toContain('className="base"');
          expect(scriptLoadResult.contents).toContain("css={{");
          expect(scriptLoadResult.contents).toContain('color: "red"');
          expect(scriptLoadResult.contents).not.toMatch(
            /className=\{[A-Za-z_$][\w$]*\("base", [A-Za-z_$][\w$]*\)\}/
          );
          expect(resolveResult).toBeUndefined();
        } finally {
          babelTransformSpy.mockRestore();
          await fs.promises.rm(root, { force: true, recursive: true });
        }
      }
    });

    it("builds a real esbuild fixture and emits defineRules preset registry artifact", async () => {
      const realEsbuild = await import("esbuild");
      const { entryPath, root } = await createLivePresetSmokeFixture(
        "define-rules-esbuild-smoke-"
      );

      try {
        const result = await realEsbuild.build({
          absWorkingDir: root,
          bundle: true,
          entryPoints: [entryPath],
          external: ["@mincho-js/css"],
          format: "esm",
          minify: false,
          outdir: join(root, "dist"),
          plugins: minchoEsbuildPlugins(),
          write: false
        });

        const jsOutput = result.outputFiles.find((outputFile) =>
          outputFile.path.endsWith(".js")
        );

        const cssOutput = result.outputFiles.find((outputFile) =>
          outputFile.path.endsWith(".css")
        );

        if (jsOutput == null) {
          throw new Error("Expected esbuild smoke build to emit a JS file");
        }
        if (cssOutput == null) {
          throw new Error("Expected esbuild smoke build to emit a CSS file");
        }

        const fillBlueClassName = extractFillBlueClassName(jsOutput.text);

        expect(jsOutput.text).not.toContain('background: "blue"');

        expectCssSourceToContainClassNames(cssOutput.text, fillBlueClassName);

        expect(cssOutput.text).toContain("background: blue;");

        vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue({
          code: 'import "extracted_rules.css.ts";\nexport { css, preset, fillBlue };',
          result: ["extracted_rules.css.ts", createLivePresetBuildSource()]
        });

        const harness = createBuildHarness({
          absWorkingDir: process.cwd(),
          esbuild: realEsbuild
        });

        const { loadResult } = await loadExtractedCssFromEntry(
          harness,
          join(process.cwd(), "packages/esbuild/src/registry-entry.ts")
        );

        const registryClassName = extractExportedStringValueFromBuildSource(
          loadResult.contents,
          "fillBlue"
        );

        expectSourceToContainPresetAtomClassName(
          loadResult.contents,
          registryClassName
        );
        expectSourceToContainPopulatedPresetAtom(loadResult.contents);
      } finally {
        await fs.promises.rm(root, { force: true, recursive: true });
      }
    });

    it.each([
      "registry-helper-wrapped-executed",
      "registry-iife-executed",
      "registry-nested-function-executed",
      "registry-multiple-instances",
      "registry-imported-helper-executed"
    ])("real esbuild registry builds %s", async (caseId: string) => {
      const fixtureCase = serializedRegistryFixtureCases.find(
        (candidate) => candidate.caseId === caseId
      );
      if (fixtureCase == null) {
        throw new Error(`Missing registry fixture case ${caseId}`);
      }

      const { registrySource } =
        await buildRealEsbuildRegistryFixture(fixtureCase);

      expect(registrySource).not.toBe("");

      expectSourceToContainV5PresetArtifact(registrySource);
      expectSourceToContainPopulatedPresetAtom(registrySource);

      if (fixtureCase.expectedRegistryInstances > 1) {
        const artifactCount = Array.from(
          registrySource.matchAll(
            /["']?schema["']?\s*:\s*["']mincho\.defineRulesPreset["']/g
          )
        ).length;

        expect(artifactCount).toBeGreaterThanOrEqual(
          fixtureCase.expectedRegistryInstances
        );
      }
    });

    it("real esbuild function-valued config build skips registry artifacts", async () => {
      const fixtureCase = registryFixtureMatrixCases.find(
        (candidate) => candidate.caseId === "registry-function-config-invalid"
      );
      if (fixtureCase == null) {
        throw new Error("Missing registry function config fixture case");
      }

      const { js, registrySource } =
        await buildRealEsbuildRegistryFixture(fixtureCase);

      expect(registrySource).not.toBe("");
      expect(countV5PresetArtifacts(registrySource)).toBe(0);
      expect(countV5PresetArtifacts(js)).toBe(0);
      expect(registrySource).toContain("rebeccapurple");
    });

    it("serializes live preset output through the esbuild registry path", async () => {
      const livePresetFixtureSource = createLivePresetBuildSource();
      expectSourceToContainSnippet(
        livePresetFixtureSource,
        "export const { css, preset } = defineRules({ properties: { background: true } });"
      );
      expectSourceToContainSnippet(
        livePresetFixtureSource,
        'export const fillBlue = css({ background: "blue" });'
      );

      const realEsbuild = await import("esbuild");
      const entryPath = join(
        process.cwd(),
        "packages/esbuild/src/live-preset-entry.ts"
      );

      vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";\nexport { css, preset, fillBlue };',
        result: ["extracted_rules.css.ts", livePresetFixtureSource]
      });

      const registrySpy = vi.spyOn(
        integrationHelpers,
        "processDefineRulesPresetRegistryFile"
      );

      const harness = createBuildHarness({
        absWorkingDir: process.cwd(),
        esbuild: realEsbuild
      });

      const { loadResult, resolveResult } = await loadExtractedCssFromEntry(
        harness,
        entryPath
      );

      const fillBlueInit = extractExportedVariableInitFromBuildSource(
        loadResult.contents,
        "fillBlue"
      );

      const fillBlueClassName = extractExportedStringValueFromBuildSource(
        loadResult.contents,
        "fillBlue"
      );

      const registeredSource = registrySpy.mock.calls[0]![0].source;
      expect(registrySpy).toHaveBeenCalledWith({
        cssScopeOrigins: [
          {
            fileScope: {
              filePath: "packages/esbuild/src/live-preset-entry.ts",
              packageName: "@mincho-js/esbuild"
            },
            origin: entryPath,
            runtime: await expectedScopeRuntime(registeredSource, entryPath)
          }
        ],
        source: registeredSource,
        filePath: resolveResult.path,
        outputCss: undefined,
        identOption: "debug",
        staticStyles: false
      });
      expect(registrySpy).toHaveBeenCalledTimes(1);
      expect(loadResult.loader).toBe("js");
      expect(loadResult.resolveDir).toBe(dirname(resolveResult.path));
      expect(fillBlueInit).toMatch(/^(?:"[^"]+"|'[^']+')$/);

      const fillBlueClassNames = splitClassNames(fillBlueClassName);

      expect(fillBlueClassNames.filter(isSegmentMarker)).toHaveLength(1);
      expect(
        fillBlueClassNames.filter((token) => !isSegmentMarker(token))
      ).toHaveLength(1);
      expect(
        hasCssCallWithStringProperty(loadResult.contents, "background", "blue")
      ).toBe(false);

      expectSourceToContainPresetAtomClassName(
        loadResult.contents,
        fillBlueClassName
      );
    });

    it("defineRules exported css skips function-valued registry artifacts", async () => {
      const functionValuedConfigBuildSource = `
        import { defineRules } from "@mincho-js/css";

        const invalid = defineRules({
          properties: {
            color(value: "brand" | "neutral") {
              return value === "brand" ? "blue" : "gray";
            }
          }
        });
        export const raw = invalid.css.raw({ color: "brand" });
      `;

      const realEsbuild = await import("esbuild");
      const entryPath = join(
        process.cwd(),
        "packages/esbuild/src/function-valued-config-entry.ts"
      );

      vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";\nexport { raw };',
        result: ["extracted_rules.css.ts", functionValuedConfigBuildSource]
      });

      const registrySpy = vi.spyOn(
        integrationHelpers,
        "processDefineRulesPresetRegistryFile"
      );

      const harness = createBuildHarness({
        absWorkingDir: process.cwd(),
        esbuild: realEsbuild
      });

      const scriptLoadResult = (await harness.loadScript({
        path: entryPath
      })) as ScriptLoadResult;

      const resolveResult = (await harness.resolveExtractedCss({
        path: "extracted_rules.css.ts",
        importer: entryPath,
        pluginData: scriptLoadResult.pluginData
      })) as ResolvedExtractedCssResult;

      const loadResult = (await harness.loadExtractedCss({
        path: resolveResult.path,
        pluginData: resolveResult.pluginData
      })) as ExtractedCssLoadResult;

      expect(registrySpy).toHaveBeenCalledTimes(1);
      expect(loadResult.loader).toBe("js");
      expect(countV5PresetArtifacts(loadResult.contents)).toBe(0);
      expect(loadResult.contents).toContain("blue");
    });

    it.each([false, true])(
      "routes extracted css through the registry wrapper with evaluation shortcuts opted in: %s",
      async (optIn: boolean) => {
        vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue({
          code: "export const app = {};",
          result: ["extracted_rules.css.ts", "resolver contents"]
        });

        const compileSpy = vi
          .spyOn(integrationHelpers, "compile")
          .mockResolvedValue({
            cssScopeOrigins: [],
            watchFiles: [],
            source: "compiled source"
          } as Awaited<ReturnType<typeof compile>>);

        const registryStepSpy = vi.spyOn(
          integrationHelpers,
          "runDefineRulesPresetRegistryStep"
        );

        const presetBuildSource = await createV5PresetBuildSource();
        const registrySpy = vi
          .spyOn(integrationHelpers, "processDefineRulesPresetRegistryFile")
          .mockResolvedValue({
            ...createRegistryResult(presetBuildSource.source),
            ancestorStyleSpecifiers: ["@scope/ancestor/style.css"]
          });

        const harness = createBuildHarness({
          plugin: minchoEsbuildPlugin({
            optimize: optIn
              ? { dependencyGraph: true, staticStyles: true }
              : undefined
          })
        });

        const { loadResult, resolveResult } =
          await loadExtractedCssFromEntry(harness);

        expect(resolveResult).toEqual({
          namespace: "extracted-css",
          path: "/workspace/src/extracted_rules.css.ts",
          pluginData: {
            path: "extracted_rules.css.ts",
            mainFilePath: "/workspace/src/app.ts"
          }
        });
        expect(compileSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            dependencyGraph: optIn,
            staticStyles: optIn
          })
        );
        expect(registryStepSpy).toHaveBeenCalledWith(expect.any(Function));
        expect(registryStepSpy).toHaveBeenCalledTimes(1);
        expect(registrySpy).toHaveBeenCalledWith({
          cssScopeOrigins: [],
          source: "compiled source",
          filePath: "/workspace/src/extracted_rules.css.ts",
          outputCss: undefined,
          identOption: "debug",
          staticStyles: optIn
        });
        expect(loadResult.loader).toBe("js");
        expect(loadResult.resolveDir).toBe("/workspace/src");
        expect(loadResult.contents).toContain(
          'import "@scope/ancestor/style.css";'
        );

        expectSourceToContainPresetAtomClassName(
          loadResult.contents,
          presetBuildSource.className
        );
      }
    );

    it("passes short identifiers to the registry wrapper when esbuild minifies", async () => {
      vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue({
        code: "export const app = {};",
        result: ["extracted_rules.css.ts", "resolver contents"]
      });
      vi.spyOn(integrationHelpers, "compile").mockResolvedValue({
        cssScopeOrigins: [],
        watchFiles: [],
        source: "compiled source"
      } as Awaited<ReturnType<typeof compile>>);

      const presetBuildSource = await createV5PresetBuildSource();
      const registrySpy = vi
        .spyOn(integrationHelpers, "processDefineRulesPresetRegistryFile")
        .mockResolvedValue(createRegistryResult(presetBuildSource.source));

      const harness = createBuildHarness({ minify: true });
      await loadExtractedCssFromEntry(harness);

      expect(registrySpy).toHaveBeenCalledWith({
        cssScopeOrigins: [],
        source: "compiled source",
        filePath: "/workspace/src/extracted_rules.css.ts",
        outputCss: undefined,
        identOption: "short",
        staticStyles: false
      });
    });

    it("serializes supported fixture matrix cases through the esbuild extracted-css registry path", async () => {
      for (const fixtureCase of serializedRegistryFixtureCases) {
        if (fixtureCase.caseId === "registry-imported-helper-executed") {
          continue;
        }

        vi.restoreAllMocks();

        const fixtureSource = readFixtureSource(fixtureCase.fixturePath);

        for (const expectedSourceSnippet of fixtureCase.expectedSourceSnippets) {
          expectSourceToContainSnippet(fixtureSource, expectedSourceSnippet);
        }

        vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue({
          code: 'import "extracted_rules.css.ts";\nexport { css, preset, shared };',
          result: ["extracted_rules.css.ts", "resolver contents"]
        });

        const compileFixtureSource = integrationHelpers.compile;
        vi.spyOn(integrationHelpers, "compile").mockImplementation(
          (options: Parameters<typeof compile>[0]) =>
            compileFixtureSource({
              ...options,
              contents: fixtureSource
            })
        );

        const registrySpy = vi.spyOn(
          integrationHelpers,
          "processDefineRulesPresetRegistryFile"
        );

        const realEsbuild = await import("esbuild");
        const harness = createBuildHarness({
          absWorkingDir: process.cwd(),
          esbuild: realEsbuild
        });

        const { loadResult, resolveResult } = await loadExtractedCssFromEntry(
          harness,
          join(process.cwd(), "packages/esbuild/src/app.ts")
        );

        const registeredSource = registrySpy.mock.calls[0]![0].source;
        expect(registrySpy).toHaveBeenCalledWith({
          cssScopeOrigins: [
            {
              fileScope: {
                filePath: "packages/esbuild/src/app.ts",
                packageName: "@mincho-js/esbuild"
              },
              origin: join(process.cwd(), "packages/esbuild/src/app.ts"),
              runtime: await expectedScopeRuntime(
                registeredSource,
                join(process.cwd(), "packages/esbuild/src/app.ts")
              )
            }
          ],
          source: registeredSource,
          filePath: resolveResult.path,
          outputCss: undefined,
          identOption: "debug",
          staticStyles: false
        });
        expect(registrySpy).toHaveBeenCalledTimes(1);
        expect(loadResult.loader).toBe("js");
        expect(loadResult.resolveDir).toBe(dirname(resolveResult.path));

        expectSourceToContainV5PresetArtifact(loadResult.contents);
      }
    });

    it("skips function-valued config fixture registry artifacts through the esbuild registry path", async () => {
      const fixtureCase = registryFixtureMatrixCases.find(
        (candidate) => candidate.caseId === "registry-function-config-invalid"
      );
      if (fixtureCase == null) {
        throw new Error("Missing registry function config fixture case");
      }

      const fixtureSource = readFixtureSource(fixtureCase.fixturePath);

      for (const expectedSourceSnippet of fixtureCase.expectedSourceSnippets) {
        expectSourceToContainSnippet(fixtureSource, expectedSourceSnippet);
      }

      vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";\nexport { raw };',
        result: ["extracted_rules.css.ts", "resolver contents"]
      });

      const compileFixtureSource = integrationHelpers.compile;
      vi.spyOn(integrationHelpers, "compile").mockImplementation(
        (options: Parameters<typeof compile>[0]) =>
          compileFixtureSource({
            ...options,
            filePath: fixtureCase.fixturePath,
            originalPath: fixtureCase.fixturePath,
            contents: fixtureSource
          })
      );

      const registrySpy = vi.spyOn(
        integrationHelpers,
        "processDefineRulesPresetRegistryFile"
      );

      const fixtureProjectRoot = resolvePath(
        dirname(fixtureCase.fixturePath),
        "../../../../../../.."
      );

      const fixtureAppPath = join(
        fixtureProjectRoot,
        "packages/esbuild/src/app.ts"
      );

      const realEsbuild = await import("esbuild");
      const harness = createBuildHarness({
        absWorkingDir: fixtureProjectRoot,
        esbuild: realEsbuild
      });

      const scriptLoadResult = (await harness.loadScript({
        path: fixtureAppPath
      })) as ScriptLoadResult;

      const resolveResult = (await harness.resolveExtractedCss({
        path: "extracted_rules.css.ts",
        importer: fixtureAppPath,
        pluginData: scriptLoadResult.pluginData
      })) as ResolvedExtractedCssResult;

      const loadResult = (await harness.loadExtractedCss({
        path: resolveResult.path,
        pluginData: resolveResult.pluginData
      })) as ExtractedCssLoadResult;

      expect(registrySpy).toHaveBeenCalledTimes(1);
      expect(loadResult.loader).toBe("js");
      expect(countV5PresetArtifacts(loadResult.contents)).toBe(0);
      expect(loadResult.contents).toContain("rebeccapurple");
    }, 20000);

    it("keeps root css alias reuse paired with the explicit css asset import when no local extraction is needed", async () => {
      const consumerFixtureSource = readFixtureSource(
        consumerFixturePath
      ).replaceAll(
        "__DEFINE_RULES_PRESET_SPECIFIER__",
        "@mincho-js-proof/define-rules-preset"
      );

      vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue({
        code: consumerFixtureSource,
        result: ["extracted_rules.css.ts", ""]
      });

      const harness = createBuildHarness();
      const loadResult = (await harness.loadScript({
        path: "/workspace/src/app.ts"
      })) as {
        contents: string;
        loader: string;
        pluginData: {
          mainFilePath: string;
        };
      };

      const resolveResult = await harness.resolveExtractedCss({
        path: "extracted_rules.css.ts",
        importer: "/workspace/src/app.ts",
        pluginData: loadResult.pluginData
      });

      expect(loadResult.contents).toBe(consumerFixtureSource);
      expect(loadResult.loader).toBe("ts");
      expect(resolveResult).toBeUndefined();
      expect(loadResult.contents).toContain(
        'import "@mincho-js-proof/define-rules-preset/shared-component.css";'
      );
      expect(loadResult.contents).toContain(
        '} from "@mincho-js-proof/define-rules-preset";'
      );
      expect(loadResult.contents).toContain("  css,");
      expect(loadResult.contents).toContain("export { importedShared };");
    });

    it("preserves the existing ReferenceError wrapping when extracted css evaluation fails", async () => {
      vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue({
        code: "export const app = {};",
        result: ["extracted_rules.css.ts", "resolver contents"]
      });
      vi.spyOn(integrationHelpers, "compile").mockResolvedValue({
        cssScopeOrigins: [],
        watchFiles: [],
        source: "compiled source"
      } as Awaited<ReturnType<typeof compile>>);

      const registrySpy = vi
        .spyOn(integrationHelpers, "processDefineRulesPresetRegistryFile")
        .mockRejectedValue(new ReferenceError("window is not defined"));

      const harness = createBuildHarness();
      const scriptLoadResult = (await harness.loadScript({
        path: "/workspace/src/app.ts"
      })) as ScriptLoadResult;

      const resolveResult = (await harness.resolveExtractedCss({
        path: "extracted_rules.css.ts",
        importer: "/workspace/src/app.ts",
        pluginData: scriptLoadResult.pluginData
      })) as ResolvedExtractedCssResult;

      const loadResult = (await harness.loadExtractedCss({
        path: resolveResult.path,
        pluginData: resolveResult.pluginData
      })) as {
        errors: Array<{
          text: string;
          detail: string;
        }>;
      };

      expect(registrySpy).toHaveBeenCalledWith({
        cssScopeOrigins: [],
        source: "compiled source",
        filePath: "/workspace/src/extracted_rules.css.ts",
        outputCss: undefined,
        identOption: "debug",
        staticStyles: false
      });
      expect(loadResult).toEqual({
        errors: [
          {
            text: "ReferenceError: window is not defined",
            detail:
              "This usually happens if you use a browser api at the top level of a file being imported."
          }
        ]
      });
    });

    it("cleans extracted-css resolvers on build end", async () => {
      vi.spyOn(integrationHelpers, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";\nexport const app = {};',
        result: ["extracted_rules.css.ts", "resolver contents"]
      });

      const harness = createBuildHarness();
      const scriptLoadResult = (await harness.loadScript({
        path: "/workspace/src/app.ts"
      })) as ScriptLoadResult;

      const resolveBeforeEnd = await harness.resolveExtractedCss({
        path: "extracted_rules.css.ts",
        importer: "/workspace/src/app.ts",
        pluginData: scriptLoadResult.pluginData
      });

      harness.endBuild();

      const resolveAfterEnd = await harness.resolveExtractedCss({
        path: "extracted_rules.css.ts",
        importer: "/workspace/src/app.ts",
        pluginData: scriptLoadResult.pluginData
      });

      expect(resolveBeforeEnd).toEqual({
        namespace: "extracted-css",
        path: "/workspace/src/extracted_rules.css.ts",
        pluginData: {
          path: "extracted_rules.css.ts",
          mainFilePath: "/workspace/src/app.ts"
        }
      });
      expect(resolveAfterEnd).toBeUndefined();
    });

    it("defineRules preset registry steps are queued so concurrent esbuild loads cannot overlap shared registry sessions", async () => {
      const firstDeferred = createDeferred<string>();
      const secondDeferred = createDeferred<string>();
      const processOrder: string[] = [];

      vi.spyOn(integrationHelpers, "babelTransformSource")
        .mockResolvedValueOnce({
          code: "export const appA = {};",
          result: ["extracted_a.css.ts", "resolver contents a"]
        })
        .mockResolvedValueOnce({
          code: "export const appB = {};",
          result: ["extracted_b.css.ts", "resolver contents b"]
        });
      vi.spyOn(integrationHelpers, "compile").mockImplementation(
        async (options: Parameters<typeof compile>[0]) =>
          ({
            cssScopeOrigins: [],
            watchFiles: [],
            source: `compiled source:${options.filePath}`
          }) as Awaited<ReturnType<typeof compile>>
      );

      const registrySpy = vi
        .spyOn(integrationHelpers, "processDefineRulesPresetRegistryFile")
        .mockImplementation(
          async (
            options: Parameters<typeof internalProcessManagedRegistryFile>[0]
          ) => {
            processOrder.push(`start:${options.filePath}`);

            if (options.filePath.endsWith("extracted_a.css.ts")) {
              const result = await firstDeferred.promise;
              processOrder.push(`end:${options.filePath}`);

              return createRegistryResult(result);
            }

            const result = await secondDeferred.promise;
            processOrder.push(`end:${options.filePath}`);

            return createRegistryResult(result);
          }
        );

      const harness = createBuildHarness();
      const scriptLoadResultA = (await harness.loadScript({
        path: "/workspace/src/app-a.ts"
      })) as ScriptLoadResult;

      const scriptLoadResultB = (await harness.loadScript({
        path: "/workspace/src/app-b.ts"
      })) as ScriptLoadResult;

      const resolveResultA = (await harness.resolveExtractedCss({
        path: "extracted_a.css.ts",
        importer: "/workspace/src/app-a.ts",
        pluginData: scriptLoadResultA.pluginData
      })) as ResolvedExtractedCssResult;

      const resolveResultB = (await harness.resolveExtractedCss({
        path: "extracted_b.css.ts",
        importer: "/workspace/src/app-b.ts",
        pluginData: scriptLoadResultB.pluginData
      })) as ResolvedExtractedCssResult;

      const firstLoadPromise = harness.loadExtractedCss({
        path: resolveResultA.path,
        pluginData: resolveResultA.pluginData
      }) as Promise<ExtractedCssLoadResult>;

      const secondLoadPromise = harness.loadExtractedCss({
        path: resolveResultB.path,
        pluginData: resolveResultB.pluginData
      }) as Promise<ExtractedCssLoadResult>;

      await vi.waitFor(() => {
        expect(processOrder).toEqual([
          "start:/workspace/src/extracted_a.css.ts"
        ]);
      });

      const firstPresetBuildSource = await createV5PresetBuildSource(
        "src/extracted_a.css.ts"
      );

      firstDeferred.resolve(firstPresetBuildSource.source);

      const firstLoadResult = await firstLoadPromise;

      await vi.waitFor(() => {
        expect(processOrder).toEqual([
          "start:/workspace/src/extracted_a.css.ts",
          "end:/workspace/src/extracted_a.css.ts",
          "start:/workspace/src/extracted_b.css.ts"
        ]);
      });

      const secondPresetBuildSource = await createV5PresetBuildSource(
        "src/extracted_b.css.ts"
      );

      secondDeferred.resolve(secondPresetBuildSource.source);

      const secondLoadResult = await secondLoadPromise;

      expect(processOrder).toEqual([
        "start:/workspace/src/extracted_a.css.ts",
        "end:/workspace/src/extracted_a.css.ts",
        "start:/workspace/src/extracted_b.css.ts",
        "end:/workspace/src/extracted_b.css.ts"
      ]);
      expect(registrySpy).toHaveBeenNthCalledWith(1, {
        cssScopeOrigins: [],
        source: "compiled source:/workspace/src/extracted_a.css.ts",
        filePath: "/workspace/src/extracted_a.css.ts",
        outputCss: undefined,
        identOption: "debug",
        staticStyles: false
      });
      expect(registrySpy).toHaveBeenNthCalledWith(2, {
        cssScopeOrigins: [],
        source: "compiled source:/workspace/src/extracted_b.css.ts",
        filePath: "/workspace/src/extracted_b.css.ts",
        outputCss: undefined,
        identOption: "debug",
        staticStyles: false
      });

      expectSourceToContainPresetAtomClassName(
        firstLoadResult.contents,
        firstPresetBuildSource.className
      );
      expectSourceToContainPresetAtomClassName(
        secondLoadResult.contents,
        secondPresetBuildSource.className
      );

      expect(firstPresetBuildSource.marker).not.toBe(
        secondPresetBuildSource.marker
      );
      expect(firstLoadResult.contents).not.toContain(
        secondPresetBuildSource.marker
      );
      expect(secondLoadResult.contents).not.toContain(
        firstPresetBuildSource.marker
      );
    });

    it.each([
      "/workspace/.yarn/cache/pkg/index.ts",
      String.raw`C:\workspace\.yarn\cache\pkg\index.ts`,
      String.raw`C:\workspace/.yarn\cache/pkg/index.ts`
    ])(
      "filters Yarn dependency scripts on either platform: %s",
      async (path: string) => {
        const transform = vi
          .spyOn(integrationHelpers, "babelTransformSource")
          .mockResolvedValue({
            code: "export {};",
            map: null,
            result: ["", ""]
          });

        for (const includeNodeModulesPattern of [undefined, /other-package/]) {
          const harness = createBuildHarness({
            plugin: minchoEsbuildPlugin({ includeNodeModulesPattern })
          });

          expect(await harness.loadScript({ path })).toBeUndefined();
        }

        expect(transform).not.toHaveBeenCalled();

        const included = createBuildHarness({
          plugin: minchoEsbuildPlugin({ includeNodeModulesPattern: /pkg/ })
        });
        expect(await included.loadScript({ path })).toBeDefined();
        expect(transform).toHaveBeenCalledTimes(1);
      }
    );

    it("counts V5 preset artifacts when schema and version property order differs", () => {
      expect(
        countV5PresetArtifacts(
          `{ version: 5, schema: "${DEFINE_RULES_PRESET_SCHEMA}" } { schema: "${DEFINE_RULES_PRESET_SCHEMA}", version: 5 }`
        )
      ).toBe(2);
    });
  });
}
