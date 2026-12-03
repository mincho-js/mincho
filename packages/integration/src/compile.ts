import { getVerifiedFileScopeRequire } from "./fileScopeNamespace.js";
import {
  scopedFileScopeRuntime,
  CSS_SCOPE_RUNTIME_PREFIX,
  issueCssScopeRuntimeOrigins,
  type CssScopeOrigin
} from "./fileScopeRuntime.js";
import { canonicalFilePath } from "./canonicalPath.js";
import {
  measureCompilationPhase,
  recordCompilationDiagnostic
} from "./diagnostics.js";
import {
  currentCompilationExecution,
  executeScopedTransform
} from "./compilationExecution.js";
import { createStaticStyleSource } from "./staticStyles.js";
import {
  prepareEvaluationDependencyGraph,
  type EvaluationDependencyGraph
} from "./evaluationDependencyGraph.js";
import { cacheDigest } from "./compilationCache.js";
import type { CompilationCache } from "./compilationCache.js";
import {
  cachedCompile,
  type CompileInputObservation,
  type CompileCacheBridge
} from "./compileCache.js";
import {
  compilationResolutionOptions,
  createCompileResolutionObserver,
  entryImportMapping,
  isNativeChildCompiler,
  deferHostRoleLoads,
  resolvedImportPlugin,
  type MappedScopeSelection
} from "./compileResolution.js";
import {
  loadPartialConfig,
  parseSync,
  traverse,
  types as t,
  transformSync,
  type NodePath,
  type TransformOptions
} from "@babel/core";
import {
  minchoStyledComponentPlugin,
  internalIsRuntimeSourceReference
} from "@mincho-js/babel";
import { addFileScope } from "@vanilla-extract/integration";
import defaultEsbuild, {
  type BuildOptions,
  type OnResolveArgs,
  type OnResolveResult,
  type Plugin,
  type PluginBuild
} from "esbuild";
import * as fs from "node:fs";
import Module, { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { AsyncResource } from "node:async_hooks";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { jsxSyntaxPluginPath, typescriptPresetPath } from "./babelPreset.js";
import { effectiveLoader, isScriptLoader } from "./scriptLoaders.js";
import { internalStripStaticCssEvalRequestQuery } from "./staticCssEvalUtils.js";

export interface CompileOptions {
  /** @internal Environment-owned compilation cache and native asset replay. */
  cache?: CompilationCache;
  cacheBridge?: CompileCacheBridge;
  dependencyGraph?: boolean;
  staticStyles?: boolean;
  esbuild?: PluginBuild["esbuild"];
  /** Native child output. The CSS evaluator consumes CommonJS. */
  format?: "cjs" | "esm";
  filePath: string;
  contents: string;
  cwd?: string;
  externals?: Array<string>;
  loader?: BuildOptions["loader"];
  alias?: BuildOptions["alias"];
  /**
   * Exact host mappings for entry imports. Dependencies keep local resolution.
   * A plain public fileScope ESM export can use Node's native module instance.
   * Child defines, import attributes and a source reader select the child graph.
   * For TypeScript that Node cannot execute (including installed .ts files),
   * select the child loader with `loader: { ".ts": "ts" }` or return the file
   * from a declared resolver. Return that file in the child graph as well when
   * mapped and relative imports must share state, or a bundled named import
   * needs a property created dynamically by CommonJS. Native file URLs retain
   * Node's namespace for the lifetime of the process, including after a watch event.
   */
  resolvedImports?: Readonly<Record<string, string>>;
  /**
   * Register child resolve/load hooks here, in host order. They see the SDK's
   * effective build options in setup. A declined load reaches Mincho's scoped
   * script transform or data reader. For hooks placed after this chain by
   * SDK.build, the SDK can supply unclaimed data. When wrapped plugin order is
   * unknown for a configured data loader, or for managed attributed JSON,
   * changing the readable backing during compilation may reject that request
   * even when a later loader supplied independent contents. Register role loaders
   * and onEnd hooks here to validate native role reads before publication. A
   * plugin appended by an SDK after the final observer has no loader receipt.
   */
  plugins?: BuildOptions["plugins"];
  parserPlugins?: NonNullable<TransformOptions["parserOpts"]>["plugins"];

  /** Transaction-owned input reader used by multi-pass build integrations. */
  readFile?: (path: string) => Promise<string>;
  readFileBytes?: (path: string) => Promise<Uint8Array>;
  /** @internal Transaction-owned manifest bytes and observed absence. */
  readPackageFile?: (path: string) => Promise<string | undefined>;
  resolverCache: Map<string, string>;
  originalPath: string;
}

// Scope paths are logical identifiers, never a way to recover physical files.
// Encode segments reversibly so out-of-root producers cannot become traversal
// paths or collide with literal percent-escaped directory names.
function logicalScopePath(rootPath: string, filePath: string): string {
  return relative(rootPath, filePath)
    .split(sep)
    .map((segment) =>
      segment === "." || segment === ".."
        ? segment.replaceAll(".", "%2E")
        : encodeURIComponent(segment)
    )
    .join("/");
}

function addLogicalFileScope(
  options: Parameters<typeof addFileScope>[0]
): string {
  return addFileScope({
    ...options,
    filePath: resolve(
      options.rootPath,
      logicalScopePath(options.rootPath, options.filePath)
    )
  });
}

function addScopedSource(options: Parameters<typeof addFileScope>[0]): string {
  const source = addLogicalFileScope(options);

  // File scopes stack, but vanilla-extract's reference counter resets at every
  // scope boundary. Restore the parent's counter without hoisting its requires.
  // The public API has no setter, so restoration costs one increment per prior
  // parent identifier. Closure locals add no bindings to the caller's source.

  // Upgrade standard generated boilerplate even when the source arrived scoped.
  // Custom scope wrappers with renamed bindings are not rewritten.
  return source
    .replace(
      /^import \{ setFileScope, endFileScope \} from "@vanilla-extract\/css\/fileScope";/,
      `const { setFileScope, endFileScope } = ${scopedFileScopeRuntime};`
    )
    .replace(
      /^const __vanilla_filescope__ = require\("@vanilla-extract\/css\/fileScope"\);/,
      `const __vanilla_filescope__ = ${scopedFileScopeRuntime};`
    );
}

const scopedSourceInputs = new WeakMap<
  Map<string, string>,
  Map<string, string>
>();

function getScopedSourceWithCache({
  contents,
  originalPath,
  packageName,
  rootPath,
  resolverCache
}: {
  contents: string;
  originalPath: string;
  packageName: string;
  rootPath: string;
  resolverCache: Map<string, string>;
}) {
  const inputs =
    scopedSourceInputs.get(resolverCache) ?? new Map<string, string>();

  scopedSourceInputs.set(resolverCache, inputs);

  const fingerprint = cacheDigest(
    JSON.stringify([contents, packageName, rootPath])
  );
  if (
    resolverCache.has(originalPath) &&
    inputs.get(originalPath) === fingerprint
  ) {
    return resolverCache.get(originalPath)!;
  }

  const source = addScopedSource({
    source: contents,
    filePath: originalPath,
    rootPath,
    packageName
  });

  resolverCache.set(originalPath, source);
  inputs.set(originalPath, fingerprint);

  return source;
}

export interface ScopedDependencyOptions {
  contents: string;
  filePath: string;
  /** Physical scope producer; filePath still controls Babel configuration. */
  physicalFilePath?: string;
  /** The selected implementation of the issuer’s public fileScope runtime. */
  fileScopeRuntime?: boolean;
  /** Configuration candidates discovered before dispatching this transform. */
  babelFiles?: readonly string[];
  /** File-relative config discovery is empty for the observed package. */
  babelrc?: false;
  loader: "js" | "jsx" | "ts" | "tsx";
  packageName: string;
  rootPath: string;
  parserPlugins?: CompileOptions["parserPlugins"];
}

export interface ScopedDependencyResult {
  babelInputs?: readonly (readonly [string, string])[];
  source: string;
  cssScopeOrigins: CssScopeOrigin[];
}

export function transformScopedDependencySource(
  input: ScopedDependencyOptions
): string {
  return transformScopedDependency(input).source;
}

function scopedBabelOptions(
  {
    filePath,
    babelFiles,
    babelrc,
    loader,
    parserPlugins
  }: Pick<
    ScopedDependencyOptions,
    "filePath" | "babelFiles" | "babelrc" | "loader" | "parserPlugins"
  >,
  checkRoleOptions = false
) {
  const isDecorator = (
    plugin: NonNullable<CompileOptions["parserPlugins"]>[number]
  ) => {
    const name = typeof plugin === "string" ? plugin : plugin[0];
    return name === "decorators" || name === "decorators-legacy";
  };
  const decorator = parserPlugins?.find(isDecorator);
  // Child presets have already configured their parser when parserOverride runs.
  // Only the decorator grammar used by scoped dependencies can come from the owner.
  const dependencyDecorator = () => ({
    visitor: {},
    parserOverride(
      _code: string,
      parser: NonNullable<TransformOptions["parserOpts"]>
    ) {
      const local = (parser.plugins ??= []);
      if (decorator && !local.some(isDecorator)) local.push(decorator);
    }
  });
  const options: TransformOptions = {
    filename: filePath,
    babelrc,
    plugins: [
      ...(loader === "jsx" || loader === "tsx" ? [jsxSyntaxPluginPath] : []),
      minchoStyledComponentPlugin()
    ],
    presets:
      loader === "ts" || loader === "tsx"
        ? [
            [
              typescriptPresetPath,
              { allExtensions: true, isTSX: loader === "tsx" }
            ]
          ]
        : [],
    sourceMaps: false,
    ast: true
  };
  const configured =
    decorator || babelFiles ? loadPartialConfig(options) : undefined;
  // Use Babel's selected descriptors for this transform. Capture the files at
  // the configuration load site, including when this runs in a worker. Babel 7
  // may retain parsed options across a same-mtime edit until the mtime advances.
  // Babel 7 exposes partial.files; @types/babel__core omits this member.
  const selectedFiles = (
    configured as { files?: ReadonlySet<string> } | null | undefined
  )?.files;
  // If a config present at discovery vanished while Babel chose its chain,
  // its absence can itself select a different transform. Babel exposes the
  // files it used, not every path it searched for a missing config.
  const vanished = babelFiles?.find(
    (file) => !selectedFiles?.has(file) && !fs.existsSync(file)
  );
  if (vanished)
    throw new Error(
      "Mincho inputs changed during compilation: " +
        vanished +
        " (Babel configuration disappeared during selection)"
    );
  const babelInputs =
    babelFiles &&
    [...(selectedFiles ?? [])].map((file): [string, string] => {
      try {
        return [file, cacheDigest(fs.readFileSync(file))];
      } catch (cause) {
        throw new Error("Mincho inputs changed during compilation: " + file, {
          cause
        });
      }
    });
  // All child manipulateOptions hooks have run when Babel calls parserOverride.
  // Contribute missing syntax before any child parser override, then leave
  // parsing to Babel and the original preset passes.
  const finalOptions = configured
    ? {
        ...configured.options,
        plugins: decorator
          ? [dependencyDecorator, ...(configured.options.plugins ?? [])]
          : configured.options.plugins
      }
    : options;
  // A project config can be selected even when every override excludes the
  // role. Compare Babel's flattened options against the programmatic defaults
  // without reloading project config or executing a transform.
  const appliesToRole =
    checkRoleOptions &&
    !!configured &&
    !!babelInputs?.length &&
    !isDeepStrictEqual(
      configured.options,
      loadPartialConfig({
        ...options,
        babelrc: false,
        configFile: false
      })?.options
    );
  return { finalOptions, babelInputs, appliesToRole };
}

export function transformScopedDependency(input: ScopedDependencyOptions) {
  return transformWithScopedBabel(input);
}

function transformWithScopedBabel(
  input: ScopedDependencyOptions,
  selected?: ReturnType<typeof scopedBabelOptions>
) {
  const { contents, filePath, physicalFilePath, rootPath, packageName } = input;
  const source = input.fileScopeRuntime
    ? contents
    : addScopedSource({
        source: contents,
        filePath: physicalFilePath ?? filePath,
        rootPath,
        packageName
      });
  const { finalOptions, babelInputs } = selected ?? scopedBabelOptions(input);
  const transformed = transformSync(source, finalOptions)!;
  const cssScopeOrigins: CssScopeOrigin[] = [];
  try {
    recordTransformedCssScopes(
      cssScopeOrigins,
      transformed.ast as t.File,
      filePath,
      physicalFilePath
    );
  } catch {
    /* Runtime receipts, not these compatibility hints, establish artifact origins. */
  }
  return {
    source: transformed.code!,
    cssScopeOrigins,
    ...(babelInputs ? { babelInputs } : {})
  };
}

// Ownership searches skip non-files; ordinary input reads retain their errors.
function isAbsentPackageManifest(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}

function packageManifestName(contents: string | undefined) {
  if (contents === undefined) return;
  const manifest = JSON.parse(contents.replace(/^\uFEFF/, "")) as {
    name?: unknown;
  };
  return typeof manifest.name === "string" && manifest.name
    ? manifest.name
    : undefined;
}

// Package boundaries can change during a dev-server process. Do not use
// vanilla-extract's process-global directory/require cache for ownership.
export function currentPackageInfo(directory: string, watchFiles: Set<string>) {
  const start = resolve(directory);
  let current = start;
  while (true) {
    const path = join(current, "package.json");
    watchFiles.add(path);
    let contents: string | undefined;
    try {
      contents = fs.readFileSync(path, "utf8");
    } catch (error) {
      if (!isAbsentPackageManifest(error)) throw error;
    }
    const name = packageManifestName(contents);
    if (name) return { name, path, dirname: current };
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error(
    `Couldn't find parent package.json with a name field from '${start}'`
  );
}

async function snapshotPackageInfo(
  directory: string,
  watchFiles: Set<string>,
  readPackageFile?: CompileOptions["readPackageFile"]
) {
  if (!readPackageFile) return currentPackageInfo(directory, watchFiles);
  const start = resolve(directory);
  let current = start;
  while (true) {
    const path = join(current, "package.json");
    watchFiles.add(path);
    let contents: string | undefined;
    try {
      contents = await readPackageFile(path);
    } catch (error) {
      if (!isAbsentPackageManifest(error)) throw error;
    }
    const name = packageManifestName(contents);
    if (name) return { name, path, dirname: current };
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error(
    `Couldn't find parent package.json with a name field from '${start}'`
  );
}

function physicalSourcePath(filePath: string): string {
  const path = resolve(filePath);
  try {
    return fs.realpathSync(path);
  } catch {
    // A caller's declared file-namespace source need not exist on disk.
    return path;
  }
}

function createCompileSourceSelection(
  readFile: CompileOptions["readFile"],
  callerReadsText: boolean
) {
  const paths = new Map<string, string>();
  const assertSame = (file: string, previous: string, current: string) => {
    if (previous !== current)
      throw new Error(
        `Mincho source producer changed during compilation: ${file}`
      );
  };
  const register = (file: string, physical: string) => {
    const key = resolve(file);
    const previous = paths.get(key);
    if (previous !== undefined) assertSame(file, previous, physical);
    paths.set(key, physical);
  };
  return {
    // Each child has a single entry mapping for fileScope. Set this only
    // after that mapping wins a real, unqualified file edge.
    fileScopeRuntime: undefined as string | undefined,
    isFileScopeRuntime(load: {
      path: string;
      suffix?: string;
      with?: Record<string, string>;
    }) {
      return (
        this.fileScopeRuntime === load.path &&
        !load.suffix &&
        !Object.keys(load.with ?? {}).length
      );
    },
    get: (file: string) => paths.get(resolve(file)),
    entries: () => paths.entries(),
    before: physicalSourcePath,
    after(file: string, physical: string) {
      assertSame(file, physical, physicalSourcePath(file));
      register(file, physical);
    },
    async read(file: string) {
      const physical = physicalSourcePath(file);
      // A native read uses the selected physical path. A caller reader keeps
      // its agreed input path but cannot change the physical selection.
      const contents = readFile
        ? await readFile(callerReadsText ? file : physical)
        : await fs.promises.readFile(physical, "utf8");
      if (readFile) assertSame(file, physical, physicalSourcePath(file));
      register(file, physical);
      return contents;
    }
  };
}

function recordCssScopeOrigin(
  origins: CssScopeOrigin[],
  filePath: string,
  rootPath: string,
  packageName: string,
  origin: string
) {
  origins.push({
    fileScope: {
      filePath: logicalScopePath(rootPath, filePath),
      packageName
    },
    origin
  });
}

// Published bundles can contain several preserved vanilla-extract scopes.
// Their logical paths are identifiers, not files to resolve: the exact module
// read by the host is the physical producer for every declared scope here.
function recordDeclaredCssScopes(
  origins: CssScopeOrigin[],
  contents: string,
  filePath: string,
  rootPath: string,
  packageName: string,
  origin: string,
  parserPlugins?: CompileOptions["parserPlugins"],
  loader: ScopedDependencyOptions["loader"] = "tsx"
) {
  const api = "@vanilla-extract/css/fileScope";
  if (!contents.includes(api)) return;
  const scoped = addLogicalFileScope({
    source: contents,
    filePath,
    rootPath,
    packageName
  });
  const plugins = [...(parserPlugins ?? [])];
  const hasPlugin = (name: string) =>
    plugins.some(
      (plugin) => (Array.isArray(plugin) ? plugin[0] : plugin) === name
    );
  if (
    (loader === "ts" || loader === "tsx") &&
    !hasPlugin("typescript") &&
    !hasPlugin("flow")
  )
    plugins.push("typescript");
  if ((loader === "jsx" || loader === "tsx") && !hasPlugin("jsx"))
    plugins.push("jsx");
  const program = parseSync(scoped, {
    filename: filePath,
    babelrc: false,
    configFile: false,
    parserOpts: { plugins }
  });
  if (!program)
    throw new Error(`Cannot inspect CSS file scopes in ${filePath}`);
  recordTransformedCssScopes(origins, program, filePath, origin);
}

function recordTransformedCssScopes(
  origins: CssScopeOrigin[],
  program: t.File,
  filePath: string,
  origin = physicalSourcePath(filePath)
) {
  const api = "@vanilla-extract/css/fileScope";
  const fail = () => {
    throw new Error(
      `Cannot establish CSS scope provenance in ${filePath}: fileScope API must use immutable bindings and direct calls with literal scope arguments.`
    );
  };
  const isRequire = (path: NodePath<t.Node>): boolean =>
    path.isCallExpression() &&
    path.get("callee").isIdentifier({ name: "require" }) &&
    !path.scope.getBinding("require") &&
    path.node.arguments.length === 1 &&
    t.isStringLiteral(path.node.arguments[0], { value: api });
  const namespaceSource = (path: NodePath<t.Node>): boolean =>
    !!getVerifiedFileScopeRequire(path);
  const sourceBinding = (
    path: NodePath<t.Node>
  ): "namespace" | "set" | undefined => {
    if (isRequire(path)) return "namespace";
    if (!path.isIdentifier()) return;
    const binding = path.scope.getBinding(path.node.name);
    if (!binding || !internalIsRuntimeSourceReference(binding.path)) return;
    const declaration = binding.path;
    let kind: "namespace" | "set" | undefined;
    if (
      declaration.isImportNamespaceSpecifier() &&
      declaration.parentPath.isImportDeclaration() &&
      declaration.parentPath.node.source.value === api
    )
      kind = "namespace";
    if (
      declaration.isImportSpecifier() &&
      declaration.parentPath.isImportDeclaration() &&
      declaration.parentPath.node.source.value === api &&
      t.isIdentifier(declaration.node.imported, { name: "setFileScope" })
    )
      kind = "set";
    if (
      declaration.isVariableDeclarator() &&
      namespaceSource(declaration.get("init") as NodePath<t.Node>)
    ) {
      if (t.isIdentifier(declaration.node.id)) kind = "namespace";
      else if (
        t.isObjectPattern(declaration.node.id) &&
        declaration.node.id.properties.some(
          (property) =>
            t.isObjectProperty(property) &&
            !property.computed &&
            t.isIdentifier(property.key, { name: "setFileScope" }) &&
            t.isIdentifier(property.value, { name: path.node.name })
        )
      )
        kind = "set";
    }
    if (kind && !binding.constant) fail();
    return kind;
  };
  const callOf = (
    path: NodePath<t.Node>
  ): NodePath<t.CallExpression> | undefined => {
    let target = path;
    if (
      target.parentPath?.isSequenceExpression() &&
      target.parentPath.node.expressions.at(-1) === target.node &&
      target.parentPath.node.expressions
        .slice(0, -1)
        .every((item) => t.isNumericLiteral(item, { value: 0 }))
    )
      target = target.parentPath;
    return target.parentPath?.isCallExpression() &&
      target.parentPath.node.callee === target.node
      ? target.parentPath
      : undefined;
  };
  const record = (path: NodePath<t.Node>) => {
    const call = callOf(path);
    if (
      !call ||
      call.node.arguments.length < 1 ||
      call.node.arguments.length > 2 ||
      !t.isStringLiteral(call.node.arguments[0]) ||
      (call.node.arguments[1] && !t.isStringLiteral(call.node.arguments[1]))
    )
      return fail();
    origins.push({
      fileScope: {
        filePath: call.node.arguments[0].value,
        ...(t.isStringLiteral(call.node.arguments[1])
          ? { packageName: call.node.arguments[1].value || undefined }
          : {})
      },
      origin
    });
  };
  traverse(program, {
    ReferencedIdentifier(path) {
      if (!internalIsRuntimeSourceReference(path)) return;
      const kind = sourceBinding(path);
      if (kind === "set") record(path);
      if (kind === "namespace") {
        const parent = path.parentPath;
        if (
          !parent.isMemberExpression() ||
          parent.node.object !== path.node ||
          parent.node.computed ||
          !t.isIdentifier(parent.node.property)
        )
          return fail();
        if (parent.node.property.name === "setFileScope") record(parent);
        else if (
          ![
            "endFileScope",
            "hasFileScope",
            "getFileScope",
            "getAndIncrementRefCounter"
          ].includes(parent.node.property.name) ||
          !callOf(parent)
        )
          fail();
      }
    },
    CallExpression(path) {
      if (!internalIsRuntimeSourceReference(path) || !isRequire(path)) return;
      if (path.parentPath.isVariableDeclarator()) return;
      if (
        path.parentPath.isCallExpression() &&
        namespaceSource(path.parentPath)
      )
        return;
      const parent = path.parentPath;
      if (
        parent.isMemberExpression() &&
        !parent.node.computed &&
        t.isIdentifier(parent.node.property, { name: "setFileScope" })
      )
        record(parent);
      else fail();
    }
  });
}

async function scopedDependencyOptions(
  contents: string,
  filePath: string,
  physicalFilePath: string,
  loader: ScopedDependencyOptions["loader"],
  fallbackRootPath: string,
  entryPackage: { dirname: string; name: string },
  packageWatchFiles: Set<string>,
  cssScopeOrigins: CssScopeOrigin[],
  parserPlugins: CompileOptions["parserPlugins"],
  readPackageFile: CompileOptions["readPackageFile"],
  babel: Awaited<ReturnType<CompileInputObservation["beforeBabel"]>>,
  fileScopeRuntime: boolean
): Promise<ScopedDependencyOptions> {
  const directory = dirname(physicalFilePath);
  let packageInfo: ReturnType<typeof currentPackageInfo>;

  try {
    packageInfo = await snapshotPackageInfo(
      directory,
      packageWatchFiles,
      readPackageFile
    );
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.message !==
        `Couldn't find parent package.json with a name field from '${directory}'`
    ) {
      throw error;
    }

    // Generated dependencies may have no owning package. Retain their original
    // path in the build scope; do not disguise an escaping preset producer path.
    packageInfo = {
      ...(await snapshotPackageInfo(
        fallbackRootPath,
        packageWatchFiles,
        readPackageFile
      )),
      dirname: fallbackRootPath
    };
  }

  // All generated scopes under an emitted package name share one base.
  // An independently installed copy with the entry's name must not use
  // a second base, which could give its files the entry's logical scopes.
  const rootPath =
    packageInfo.name === entryPackage.name
      ? entryPackage.dirname
      : fallbackRootPath;
  if (!fileScopeRuntime)
    recordCssScopeOrigin(
      cssScopeOrigins,
      physicalFilePath,
      rootPath,
      packageInfo.name,
      physicalFilePath
    );
  return {
    contents,
    filePath,
    physicalFilePath,
    fileScopeRuntime,
    loader,
    ...babel,
    rootPath,
    packageName: packageInfo.name,
    parserPlugins
  };
}

// A receipt is shared only at the compiler's normal file-load boundary. The
// public constructor, the private role and every relative program stay on the
// host graph. Never execute a constructor to discover its installation.
async function receiptStoreSource(
  file: string,
  selected: string,
  source: string,
  entry: string,
  observation: CompileInputObservation,
  watches: Set<string>
): Promise<string | undefined> {
  if (!/[\\/]runtime[\\/]variantRoleRegistry[.](?:mjs|cjs)$/.test(file)) return;
  const format = file.endsWith(".mjs") ? "esm" : "cjs";
  const root = dirname(dirname(dirname(file)));
  // The runtime subdirectory has its own sideEffects manifest. Resolve the
  // package self-reference from the release whose store is being verified.
  const requireHere = createRequire(join(dirname(root), "package.json"));
  let owner: string;
  try {
    const pkg = requireHere.resolve("@mincho-js/css");
    owner = createRequire(pkg).resolve("#mincho-variant-role");
    if (owner !== join(dirname(pkg), "runtime/variantRole.cjs")) return;
    const packageRoot = dirname(dirname(pkg));
    const pnp = (
      Module as typeof Module & {
        findPnpApi?: (issuer: string) => {
          resolveVirtual(path: string): string | null;
          findPackageLocator(
            path: string
          ): { name: string; reference: string } | null;
        } | null;
      }
    ).findPnpApi?.(entry);
    if (pnp) {
      const sourceId = pnp.findPackageLocator(file);
      const ownerId = pnp.findPackageLocator(owner);
      if (
        !sourceId ||
        !ownerId ||
        sourceId.name !== ownerId.name ||
        sourceId.reference !== ownerId.reference
      )
        return;
      // A projected path can belong to another virtual dependency instance.
      // Only the host-selected logical owner may lend its native store.
      if (pnp.resolveVirtual(file) === null) {
        const application = createRequire(entry).resolve("@mincho-js/css");
        if (
          createRequire(application).resolve("#mincho-variant-role") !== owner
        )
          return;
      }
    }
    if (
      root !== packageRoot ||
      fs.realpathSync(file) !== fs.realpathSync(selected)
    )
      return;
  } catch {
    return;
  }
  const canonical = join(dirname(owner), "variantRoleRegistry.cjs");
  const attest = async (
    family: string,
    path: string,
    bytes: Uint8Array | string
  ) => {
    const manifest = join(root, family, "variantIssuers.json");
    watches.add(manifest);
    const raw = await observation.readReceiptEvidence(manifest);
    if (!raw) return false;
    try {
      const stamp = JSON.parse(Buffer.from(raw).toString("utf8"));
      return (
        stamp?.file === relative(root, path).split(sep).join("/") &&
        stamp?.digest === cacheDigest(bytes)
      );
    } catch {
      return false;
    }
  };
  if (observation.sessionReadsFiles) {
    const diskBacked = await observation.readReceiptEvidence(file);
    if (!diskBacked || cacheDigest(diskBacked) !== cacheDigest(source)) return;
  }
  if (!(await attest(format, file, source))) return;
  watches.add(canonical);
  if (file !== canonical) {
    const counterpart = await observation.readReceiptEvidence(canonical);
    if (!counterpart || !(await attest("cjs", canonical, counterpart))) return;
  }
  return `import {createRequire} from "node:module";
    const {variantRecipeSerializers} = createRequire(${JSON.stringify(canonical)})(${JSON.stringify(canonical)});
    export {variantRecipeSerializers};`;
}

function createScopedOnLoadPlugin(
  entryPackage: { dirname: string; name: string },
  observation: CompileInputObservation,
  hasLaterPlugins: () => boolean | undefined,
  yieldBrowserData: (
    args: { path: string; suffix?: string; with?: Record<string, string> },
    build: PluginBuild
  ) => Promise<void>,
  rememberSpelling: (
    args: { path: string; suffix?: string; with?: Record<string, string> },
    build: PluginBuild
  ) => void,
  sources: ReturnType<typeof createCompileSourceSelection>,
  readFileBytes?: (path: string) => Promise<Uint8Array>,
  graph?: () => EvaluationDependencyGraph | undefined,
  packageWatchFiles = new Set<string>(),
  cssScopeOrigins: CssScopeOrigin[] = [],
  parserPlugins?: CompileOptions["parserPlugins"],
  readPackageFile?: CompileOptions["readPackageFile"],
  observeAuthorSource: (source: string) => void = () => {},
  deferLoad: (path: string) => boolean = () => false,
  entry?: string
) {
  return {
    name: "mincho:custom-extract-scope",

    setup(build: PluginBuild) {
      build.onLoad(
        { filter: /.*/, namespace: "file" },
        AsyncResource.bind(
          async (args: {
            path: string;
            suffix?: string;
            with?: Record<string, string>;
          }) => {
            if (args.suffix || /[?#]/.test(args.path))
              rememberSpelling(args, build);
            let loader = effectiveLoader(
              args.path,
              build.initialOptions.loader
            );

            // Returning file contents bypasses native import-attribute handling.
            // Respect a later SDK's load before interpreting attributes on bytes
            // supplied by our own reader.
            const attributes = args.with ?? {};
            const later = hasLaterPlugins();
            let callerReadsData = observation.callerReadsBytes;
            const attributeLoader =
              attributes.type === "text"
                ? "text"
                : attributes.type === "bytes"
                  ? "binary"
                  : undefined;
            const nativeBrowser =
              (build.initialOptions.platform ?? "browser") === "browser" &&
              (Object.keys(attributes).length === 0 ||
                (Object.keys(attributes).length === 1 &&
                  (!!attributeLoader || attributes.type === "json")));
            if (
              attributes.type !== "json" &&
              !callerReadsData &&
              (!isScriptLoader(loader) || attributeLoader)
            ) {
              const snapshot = await observation.ordinaryDataLoader(
                args.path,
                loader,
                attributeLoader,
                later,
                nativeBrowser
              );
              if (snapshot) {
                loader = snapshot;
                callerReadsData = true;
              } else if (nativeBrowser) {
                if (loader || attributeLoader)
                  await yieldBrowserData(args, build);
                return;
              } else if (later === undefined) return;
            }
            if (attributes.type === "json") {
              // Metafile keys may include import attributes. Keep the actual
              // selected file spelling as a watch, even if a later host loads it.
              if (!nativeBrowser) packageWatchFiles.add(args.path);
              if (!(isScriptLoader(loader) && observation.callerReadsText)) {
                loader = await observation.jsonReaderLoader(
                  args.path,
                  loader,
                  later,
                  nativeBrowser
                );
                if (!loader) {
                  if (nativeBrowser) await yieldBrowserData(args, build);
                  return;
                }
                callerReadsData = true;
              }
            }
            // An extension without a compiler loader still belongs to the host
            // when its attribute can be handled by a later SDK loader.
            if (!loader && !callerReadsData && later !== false) return;
            for (const key of Object.keys(attributes).sort()) {
              if (key === "type" && attributes.type === "json") continue;
              if (later && !callerReadsData) return;
              if (key !== "type")
                return {
                  errors: [
                    {
                      text: `Importing with the ${JSON.stringify(key)} attribute is not supported`
                    }
                  ]
                };
              switch (attributes.type) {
                case "bytes":
                  loader = "binary";
                  break;
                case "text":
                  loader = "text";
                  break;
                default:
                  return {
                    errors: [
                      {
                        text: `Importing with a type attribute of ${JSON.stringify(attributes.type)} is not supported`
                      }
                    ]
                  };
              }
            }
            if (!isScriptLoader(loader)) {
              if (!loader || (later && !callerReadsData)) return;

              const read = readFileBytes ?? observation.readOwnedFile;
              return {
                contents: await read(args.path),
                loader,
                resolveDir: dirname(args.path)
              };
            }

            const prepared = graph?.()?.sources.get(args.path);

            if (prepared !== undefined) {
              observeAuthorSource(prepared);
              recordCompilationDiagnostic("dependency-graph-scope-skip", {
                file: args.path
              });

              return {
                contents: prepared,
                loader,
                resolveDir: dirname(args.path)
              };
            }

            let selected: ReturnType<typeof scopedBabelOptions> | undefined;
            let babel:
              Awaited<ReturnType<typeof observation.beforeBabel>> | undefined;
            if (deferLoad(args.path) && !observation.callerReadsText) {
              // An opaque SDK may append file loaders after ours. Keep the
              // native role available to them unless this script has a real
              // compiler reader or a configuration selected for its Babel pass.
              babel = await observation.beforeBabel(args.path);
              if (!babel.babelFiles?.length) return;
              selected = scopedBabelOptions(
                { filePath: args.path, ...babel, loader, parserPlugins },
                true
              );
              if (!selected.appliesToRole) {
                if (selected.babelInputs)
                  await observation.recordBabel(selected.babelInputs);
                return;
              }
            }
            const contents = await sources.read(args.path);
            const physical = sources.get(args.path)!;
            observeAuthorSource(contents);

            const input = await scopedDependencyOptions(
              contents,
              args.path,
              physical,
              loader,
              build.initialOptions.absWorkingDir!,
              entryPackage,
              packageWatchFiles,
              cssScopeOrigins,
              parserPlugins,
              readPackageFile,
              babel ?? (await observation.beforeBabel(args.path)),
              sources.isFileScopeRuntime(args)
            );

            if (
              entry &&
              !observation.callerReadsText &&
              build.initialOptions.platform === "node" &&
              !args.suffix &&
              !Object.keys(args.with ?? {}).length &&
              !input.babelFiles?.length
            ) {
              const shared = await receiptStoreSource(
                args.path,
                physical,
                contents,
                entry,
                observation,
                packageWatchFiles
              );
              if (shared)
                return {
                  contents: shared,
                  loader: "js",
                  resolveDir: dirname(args.path)
                };
            }

            const transformed = selected
              ? transformWithScopedBabel(input, selected)
              : await executeScopedTransform(input, () =>
                  transformScopedDependency(input)
                );
            if (transformed.babelInputs)
              await observation.recordBabel(transformed.babelInputs);
            observeAuthorSource(transformed.source);
            cssScopeOrigins.push(...transformed.cssScopeOrigins);
            return {
              contents: transformed.source,
              loader,
              resolveDir: dirname(args.path)
            };
          }
        )
      );
    }
  };
}

function scopeLoadedDependencies(
  plugin: Plugin,
  entryPackage: { dirname: string; name: string },
  sources: ReturnType<typeof createCompileSourceSelection>,
  packageWatchFiles: Set<string>,
  cssScopeOrigins: CssScopeOrigin[],
  observation: CompileInputObservation,
  parserPlugins?: CompileOptions["parserPlugins"],
  readPackageFile?: CompileOptions["readPackageFile"],
  observeAuthorSource: (source: string) => void = () => {},
  onResolveRegistered: () => void = () => {},
  observeResolved: (
    args: OnResolveArgs,
    result: OnResolveResult | null | undefined
  ) => OnResolveResult | null | undefined = (_args, result) => result
): Plugin {
  return {
    ...plugin,
    setup(build) {
      return plugin.setup({
        ...build,
        onResolve(options, callback) {
          onResolveRegistered();
          return build.onResolve(options, async (args) =>
            observeResolved(args, await callback(args))
          );
        },
        onLoad(options, callback) {
          build.onLoad(
            options,
            AsyncResource.bind(async (args) => {
              const physical =
                args.namespace === "file"
                  ? sources.before(args.path)
                  : undefined;
              const result = await callback(args);
              if (result?.contents === undefined || result.errors?.length) {
                return result;
              }

              // An omitted loader means JS for plugin-provided contents;
              // an explicit "default" delegates to the configured extension.
              const loader =
                result.loader === "default"
                  ? effectiveLoader(args.path, build.initialOptions.loader)
                  : (result.loader ?? "js");
              if (!isScriptLoader(loader)) {
                return result;
              }

              observeAuthorSource(
                typeof result.contents === "string"
                  ? result.contents
                  : Buffer.from(result.contents).toString("utf8")
              );
              // Hygiene covers every caller-provided script namespace; only
              // physical files participate in package/scope transformation.
              if (physical === undefined) return result;
              sources.after(args.path, physical);
              const input = await scopedDependencyOptions(
                typeof result.contents === "string"
                  ? result.contents
                  : Buffer.from(result.contents).toString("utf8"),
                args.path,
                physical,
                loader,
                build.initialOptions.absWorkingDir!,
                entryPackage,
                packageWatchFiles,
                cssScopeOrigins,
                parserPlugins,
                readPackageFile,
                await observation.beforeBabel(args.path),
                sources.isFileScopeRuntime(args)
              );

              const transformed = await executeScopedTransform(input, () =>
                transformScopedDependency(input)
              );
              if (transformed.babelInputs)
                await observation.recordBabel(transformed.babelInputs);
              observeAuthorSource(transformed.source);
              cssScopeOrigins.push(...transformed.cssScopeOrigins);
              return {
                ...result,
                contents: transformed.source
              };
            })
          );
        }
      });
    }
  };
}

function assertSingleChildCompilationOutput(
  outputFiles?: Array<{ text: string }>
) {
  if (!outputFiles || outputFiles.length !== 1) {
    throw new Error("Invalid child compilation result");
  }

  return outputFiles[0].text;
}

function getWatchFiles(
  cwd: string,
  metafile?: { inputs?: Record<string, unknown> },
  physicalScopes: ReadonlySet<string> = new Set(),
  dataFiles: ReadonlyMap<string, { file: string } | null> = new Map()
) {
  return [
    ...new Set(
      Object.keys(metafile?.inputs || {}).flatMap((filePath) => {
        if (dataFiles.has(filePath)) return dataFiles.get(filePath)?.file ?? [];
        const exact = resolve(cwd, filePath);
        return physicalScopes.has(exact)
          ? exact
          : resolve(cwd, internalStripStaticCssEvalRequestQuery(filePath));
      })
    )
  ];
}

/** Retain cssScopeOrigins alongside source and pass it to CSS evaluation.
 * It identifies physical asset producers, not executable source authority. */
export async function compile(options: CompileOptions) {
  // Resolve before cache lookup so retargeted workspace symlinks cannot reuse
  // results whose old canonical dependencies still exist unchanged.
  const [cwd, filePath, originalPath] = await Promise.all([
    canonicalFilePath(options.cwd ?? process.cwd()),
    canonicalFilePath(options.filePath),
    canonicalFilePath(options.originalPath ?? options.filePath)
  ]);
  options = { ...options, cwd, filePath, originalPath };
  const { source, watchFiles, cssScopeOrigins } = await cachedCompile(
    options,
    compileUncached
  );
  return {
    source,
    watchFiles,
    cssScopeOrigins: issueCssScopeRuntimeOrigins(source, cssScopeOrigins)
  };
}

async function compileUncached(
  options: CompileOptions,
  observation: CompileInputObservation
) {
  const {
    esbuild = defaultEsbuild,
    filePath,
    contents,
    cwd = process.cwd(),
    loader,
    alias,
    resolvedImports,
    plugins = [],
    parserPlugins,
    cache,
    cacheBridge,
    dependencyGraph = false,
    staticStyles = false,
    readFile,
    readFileBytes,
    readPackageFile,
    resolverCache = new Map(),
    originalPath
  } = options;
  const packageWatchFiles = new Set<string>();
  const cssScopeOrigins: CssScopeOrigin[] = [];
  const sourcePackageInfo = await snapshotPackageInfo(
    dirname(originalPath),
    packageWatchFiles,
    readPackageFile
  );
  // compile() pinned this path before reading the package manifest. The
  // supplied entry text belongs to that producer, not a later link target.
  const entryOrigin = originalPath;
  recordCssScopeOrigin(
    cssScopeOrigins,
    originalPath,
    sourcePackageInfo.dirname,
    sourcePackageInfo.name,
    entryOrigin
  );
  try {
    recordDeclaredCssScopes(
      cssScopeOrigins,
      contents,
      originalPath,
      sourcePackageInfo.dirname,
      sourcePackageInfo.name,
      entryOrigin,
      parserPlugins
    );
  } catch {
    /* Exact runtime producer receipts replace unsupported static hints. */
  }
  const nativeBuild = isNativeChildCompiler(options);
  const trustedPlugins =
    !plugins.length ||
    (plugins.length === 1 && plugins[0] === cacheBridge?.plugin);

  if (
    staticStyles &&
    nativeBuild &&
    options.format !== "esm" &&
    !alias &&
    !resolvedImports &&
    currentCompilationExecution()?.evaluation !== "fresh" &&
    trustedPlugins
  ) {
    const direct = createStaticStyleSource({
      contents,
      originalPath,
      filePath,
      scopeFilePath: logicalScopePath(sourcePackageInfo.dirname, originalPath),
      packageName: sourcePackageInfo.name,
      rootPath: sourcePackageInfo.dirname
    });

    if (direct) {
      recordCompilationDiagnostic("static-styles-compile", {
        avoided: "esbuild"
      });

      return {
        source: direct,
        cssScopeOrigins,
        watchFiles: [...packageWatchFiles],
        resolutions: { version: 1 as const, records: [] }
      };
    }

    recordCompilationDiagnostic("static-styles-bypass", {
      reason: "unproved-literal-program"
    });
  }

  // Stable before bundling, including inline source-map sourcesContent. Authority
  // comes from the source-bound compiler seal, not identifier entropy.
  const factoryName =
    "__mincho_css_scope_factory_" +
    cacheDigest(
      JSON.stringify([filePath, originalPath ?? filePath, contents])
    ).slice(0, 48);
  const observeAuthorSource = (source: string) => {
    // Reserve decoded ASCII spelling too: esbuild can decode escaped identifiers
    // even on paths that do not pass through the configured Babel transform.
    const decoded = source.replace(
      /\\u(?:([0-9a-fA-F]{4})|\{([0-9a-fA-F]+)\})/g,
      (escape, fixed: string | undefined, braced: string | undefined) => {
        const point = Number.parseInt(fixed ?? braced!, 16);
        return point < 128 ? String.fromCharCode(point) : escape;
      }
    );
    if (decoded.includes(factoryName))
      throw new Error(
        "Compiler CSS scope capability identifier collides with author source"
      );
  };
  observeAuthorSource(contents);
  const sources = createCompileSourceSelection(
    readFile,
    observation.callerReadsText
  );
  // A resolver can redirect a relative request. Pin its lexical link only if
  // the completed host graph confirms the physical target observed here.
  const relativeTargets = new Map<string, Promise<string | undefined>>();
  function observeRelativeTarget(file: string) {
    let target = relativeTargets.get(file);
    if (!target) {
      target = fs.promises.realpath(file).catch(() => undefined);
      relativeTargets.set(file, target);
    }
    return target;
  }
  // A file loader can select a resolveDir different from its own directory.
  const relativeEdges = new Map<string, string | null>();
  const edgeKey = (
    issuer: string,
    kind: string,
    original: string,
    attributes?: Record<string, string>
  ) =>
    JSON.stringify([
      issuer,
      kind,
      original,
      Object.entries(attributes ?? {}).sort(([a], [b]) => a.localeCompare(b))
    ]);
  const runtimeOrigins = new Map<string, string>();
  const runtimeNamespace = "mincho-css-scope-proxy";
  let hasCallerResolvers = false;
  let childBuildOptions: BuildOptions | undefined;
  const preservesNativeScopeImport = (args: OnResolveArgs) =>
    childBuildOptions?.format === "esm" &&
    (args.kind === "import-statement" || args.kind === "dynamic-import");
  const hasNativeFileScopeAlias = () => {
    const aliases = childBuildOptions?.alias;
    if (!aliases) return false;
    const moduleId = "@vanilla-extract/css/fileScope";
    const packageId = "@vanilla-extract/css";
    // esbuild prefers the exact fileScope alias to its package prefix.
    // A no-op alias still names the official API and needs its normal receipt.
    return Object.hasOwn(aliases, moduleId)
      ? aliases[moduleId] !== moduleId
      : Object.hasOwn(aliases, packageId) && aliases[packageId] !== packageId;
  };
  const resolveRuntimeApi = (args: OnResolveArgs, mappedOfficial = false) => {
    // The registered evaluator executes CommonJS scripts. Leave native ESM
    // imports of the public API external instead of lowering them to require.
    if (
      preservesNativeScopeImport(args) ||
      (!mappedOfficial && hasNativeFileScopeAlias())
    )
      return;
    // A resolution-only query uses the native external edge. Let the normal
    // resolution observer record it without creating an executable facade.
    if (args.kind === "require-resolve") return;
    // Unowned virtual modules retain the public API, but receive no producer
    // facade or artifact authority. Evaluation enforces provenance on emitted CSS.
    if (!args.importer || (args.namespace && args.namespace !== "file"))
      return { path: args.path, external: true };
    const origin =
      resolve(args.importer) === resolve(filePath)
        ? entryOrigin
        : sources.get(args.importer);
    if (origin === undefined) return { path: args.path, external: true };
    const id = CSS_SCOPE_RUNTIME_PREFIX + cacheDigest(origin);
    runtimeOrigins.set(id, origin);
    return { path: id, namespace: runtimeNamespace, external: false };
  };
  // For an official mapped ESM entry, declared resolvers get the final choice.
  // A decline preserves either the selected source loader or a native external.
  const mappedScopes = new Map<string, MappedScopeSelection>();
  const mappedKey = (args: OnResolveArgs) =>
    edgeKey(args.importer, args.kind, args.path, args.with);
  const externalWatches = new Set<string>();
  const selectMapping = (
    args: OnResolveArgs,
    { result, fileScopeRuntime }: MappedScopeSelection
  ) => {
    if (resolution?.isProbe(args)) return { ...result, watchFiles: undefined };
    if (fileScopeRuntime) sources.fileScopeRuntime = fileScopeRuntime;
    for (const file of result.watchFiles ?? []) externalWatches.add(file);
    return result;
  };
  const runtimeFallbackPlugin: Plugin = {
    name: "mincho:css-scope-runtime-fallback",
    setup(build) {
      build.onResolve(
        { filter: /^@vanilla-extract\/css\/fileScope$/ },
        (args) => {
          const mappedScope = mappedScopes.get(mappedKey(args));
          if (
            mappedScope &&
            preservesNativeScopeImport(args) &&
            entryImportMapping(options, args) !== undefined
          )
            return selectMapping(args, mappedScope);
          return resolveRuntimeApi(args);
        }
      );
    }
  };
  const runtimePlugin: Plugin = {
    name: "mincho:css-scope-runtime",
    setup(build) {
      childBuildOptions = build.initialOptions;
      const ordered = build.initialOptions.plugins ?? [];
      terminalKnown = ordered.at(-1)?.setup === terminalSetup;
      const actual = ordered.filter(
        (plugin) => plugin !== terminal && plugin.setup !== terminalSetup
      );
      const originalIndex = actual.indexOf(scopedFallback);
      const observerPresent = actual.length !== ordered.length;
      const observerSetupKnown = ordered.some(
        (plugin) => plugin.setup === terminalSetup
      );
      const knownTail =
        observerPresent &&
        originalIndex >= 0 &&
        originalIndex < actual.length - 1;
      const setupIndex = actual.findIndex(
        (plugin) => plugin.setup === suppliedFallbackSetup
      );
      // A later plugin can supply bytes even if the SDK wrapped our setup.
      // A terminal object alone cannot prove the original setup is terminal.
      laterPlugins =
        knownTail ||
        (setupIndex < 0 || !observerSetupKnown
          ? undefined
          : setupIndex < actual.length - 1);
      build.onResolve({ filter: /^mincho:css-scope-runtime:/ }, () => ({
        errors: [
          {
            text: "Private CSS scope runtime modules cannot be imported by author source"
          }
        ]
      }));
      build.onResolve(
        { filter: /^@vanilla-extract\/css\/fileScope$/ },
        (args) => {
          if (args.namespace === runtimeNamespace)
            return { path: args.path, external: true };
          if (
            hasCallerResolvers ||
            entryImportMapping(options, args) !== undefined
          )
            return;
          return resolveRuntimeApi(args);
        }
      );
      build.onLoad(
        { filter: /.*/, namespace: runtimeNamespace },
        ({ path: id }) => ({
          loader: "js",
          contents: `const original = require("@vanilla-extract/css/fileScope");
          module.exports=typeof ${factoryName} === "function" ? ${factoryName}(${JSON.stringify(id)}) : original;`
        })
      );
    }
  };
  let graph: EvaluationDependencyGraph | undefined;
  const resolution =
    cache && nativeBuild && trustedPlugins
      ? createCompileResolutionObserver(options)
      : undefined;
  const source = getScopedSourceWithCache({
    contents,
    originalPath,
    packageName: sourcePackageInfo.name,
    rootPath: sourcePackageInfo.dirname,
    resolverCache
  });

  type FileLoad = {
    file: string;
    key: string;
    suffix?: string;
    type?: string;
  };
  // A suffix on a file-namespace load is separate from literal filename bytes.
  // Only a matching completed graph edge promotes its spelling to a watch.
  const spellings: (FileLoad & { adopt?: () => void })[] = [];
  const loadSpelling = (
    args: { path: string; suffix?: string; with?: Record<string, string> },
    build: PluginBuild
  ): FileLoad => ({
    file: args.path,
    key:
      relative(build.initialOptions.absWorkingDir ?? process.cwd(), args.path)
        .split(sep)
        .join("/") + (args.suffix ?? ""),
    type: args.with?.type,
    suffix: args.suffix
  });
  const browserData: Array<FileLoad & { adopt: () => void }> = [];
  const pendingBrowser = new Map<string, FileLoad>();
  const loadKey = (
    path: string,
    suffix?: string,
    attributes?: Record<string, string>
  ) =>
    JSON.stringify([
      path,
      suffix ?? "",
      Object.entries(attributes ?? {}).sort()
    ]);
  const captureBrowser = (load: FileLoad) =>
    observation.observeDelegatedFile(load.file, (adopt) =>
      browserData.push({ ...load, adopt })
    );
  let terminalKnown = false;
  const terminal: Plugin = {
    name: "mincho:native-load-observer",
    setup(build) {
      build.onLoad(
        { filter: /.*/, namespace: "file" },
        AsyncResource.bind(async (args) => {
          if (!terminalKnown) return;
          const load = pendingBrowser.get(
            loadKey(args.path, args.suffix, args.with)
          );
          if (load) await captureBrowser(load);
          else if (deferredRoleLoads.has(args.path))
            await observation.observeDelegatedFile(args.path);
          return undefined;
        })
      );
    }
  };
  const terminalSetup = terminal.setup;
  let laterPlugins: boolean | undefined = false;
  const deferredRoleLoads = new Set<string>();
  const scopedFallback = createScopedOnLoadPlugin(
    sourcePackageInfo,
    observation,
    () => laterPlugins,
    async (args, build) => {
      const load = loadSpelling(args, build);
      if (terminalKnown)
        pendingBrowser.set(loadKey(args.path, args.suffix, args.with), load);
      else await captureBrowser(load);
    },
    (args, build) => spellings.push(loadSpelling(args, build)),
    sources,
    readFileBytes,
    () => graph,
    packageWatchFiles,
    cssScopeOrigins,
    parserPlugins,
    readPackageFile,
    observeAuthorSource,
    (path) => deferredRoleLoads.has(path),
    originalPath
  );
  const suppliedFallbackSetup = scopedFallback.setup;
  const result = await measureCompilationPhase("esbuild", () =>
    esbuild.build({
      ...compilationResolutionOptions(options),
      stdin: {
        contents: source,
        loader: "tsx",
        resolveDir: dirname(filePath),
        sourcefile: basename(filePath)
      },
      metafile: true,
      bundle: true,
      // Decorators accepted by Babel must be lowered before VM evaluation.
      supported: { decorators: false },
      write: false,
      plugins: [
        runtimePlugin,
        ...(resolution ? [resolution.plugin] : []),
        ...resolvedImportPlugin(
          options,
          (args) =>
            resolution?.isProbe(args)
              ? undefined
              : resolveRuntimeApi(args, true),
          (args, selection) => {
            if (
              !selection.publicExport ||
              !hasCallerResolvers ||
              !preservesNativeScopeImport(args)
            )
              return selectMapping(args, selection);
            mappedScopes.set(mappedKey(args), selection);
            return undefined;
          },
          observation.callerReadsText || observation.sessionReadsFiles
        ),
        ...plugins.map((plugin) => {
          const scoped = scopeLoadedDependencies(
            plugin,
            sourcePackageInfo,
            sources,
            packageWatchFiles,
            cssScopeOrigins,
            observation,
            parserPlugins,
            readPackageFile,
            observeAuthorSource,
            () => {
              hasCallerResolvers = true;
            },
            (args, result) => {
              if (result?.external && !resolution?.isProbe(args))
                for (const file of result.watchFiles ?? [])
                  externalWatches.add(file);
              // Respect the caller's chosen edge. Only an unchanged official
              // API external gets the producer facade; redirects remain opaque.
              if (
                args.path !== "@vanilla-extract/css/fileScope" ||
                args.kind === "require-resolve" ||
                !args.importer ||
                (args.namespace && args.namespace !== "file") ||
                !result?.external ||
                (result.path !== undefined &&
                  result.path !== "" &&
                  result.path !== args.path) ||
                (result.namespace && result.namespace !== "file") ||
                result.suffix ||
                result.errors?.length
              )
                return result;
              return { ...result, ...resolveRuntimeApi(args) };
            }
          );
          return resolution ? resolution.observePlugin(scoped) : scoped;
        }),
        ...(dependencyGraph && nativeBuild && trustedPlugins
          ? [
              {
                name: "mincho:evaluation-dependency-graph",

                setup(build: PluginBuild) {
                  build.onStart(
                    AsyncResource.bind(async () => {
                      graph = await prepareEvaluationDependencyGraph({
                        // The runtime counter wrapper adds a compiler-owned
                        // require. Prove user dependencies against the standard
                        // scope scaffold while compiling the full wrapper above.
                        source: addLogicalFileScope({
                          source: contents,
                          filePath: originalPath,
                          rootPath: sourcePackageInfo.dirname,
                          packageName: sourcePackageInfo.name
                        }),
                        filePath,
                        cwd,
                        build,
                        readFile: sources.read,
                        parser: cache?.parser,

                        loaderForFile: (file) => effectiveLoader(file, loader)
                      });
                    })
                  );
                }
              }
            ]
          : []),
        runtimeFallbackPlugin,
        deferHostRoleLoads(
          () => laterPlugins !== false,
          (file) => deferredRoleLoads.add(file)
        ),
        {
          name: "mincho:relative-file-inputs",
          setup(build) {
            build.onResolve(
              { filter: /^\.{1,2}[/\\]/, namespace: "file" },
              async (args) => {
                if (!args.resolveDir || resolution?.isProbe(args)) return;
                const file = resolve(args.resolveDir, args.path);
                const key = edgeKey(
                  args.importer,
                  args.kind,
                  args.path,
                  args.with
                );
                const previous = relativeEdges.get(key);
                relativeEdges.set(
                  key,
                  previous === undefined || previous === file ? file : null
                );
                await observeRelativeTarget(file);
                const suffix = args.path.search(/[?#]/);
                if (suffix > 0) {
                  // The native load determines whether the delimiter was part
                  // of the physical filename or an import suffix.
                  await observeRelativeTarget(
                    resolve(args.resolveDir, args.path.slice(0, suffix))
                  );
                }
                return undefined;
              }
            );
          }
        },
        scopedFallback,
        terminal
      ]
    })
  );

  // We supplied no bytes for these modules. A disabled-only edge cannot read
  // this file through esbuild's native loader, even when another plugin runs.
  // A physical input or an incomplete child receipt keeps the check.
  const inputs = result.metafile?.inputs;
  const dataFiles = new Map<string, FileLoad | null>();
  const imported = new Set<string>();
  if ((browserData.length || spellings.length) && inputs) {
    for (const input of Object.values(inputs))
      for (const edge of input.imports)
        if (
          !edge.external &&
          isDeepStrictEqual(inputs[edge.path]?.with ?? {}, edge.with ?? {})
        )
          imported.add(edge.path);
  }
  for (const load of [...spellings, ...browserData]) {
    const { key, type } = load;
    // esbuild qualifies the input name only when attribute variants collide.
    // Confirm the structured attributes on the actual input in either spelling.
    const find = (name: string) => {
      for (const id of type
        ? [name, name + " with { type: '" + type + "' }"]
        : [name])
        if (
          imported.has(id) &&
          inputs?.[id] &&
          isDeepStrictEqual(inputs[id].with ?? {}, type ? { type } : {})
        )
          return id;
    };
    const physical = find(key),
      disabled = find("(disabled):" + key);
    if (disabled) dataFiles.set(disabled, null);
    if (physical) dataFiles.set(physical, load);
    if (physical || !disabled) load.adopt?.();
  }
  const compiledSource = assertSingleChildCompilationOutput(result.outputFiles);

  // Only compiler-generated unbound typeof/call sites receive the lexical capability.
  // Scan the caller’s emitted ESM assertion and phase syntax without rewriting it.
  const program = parseSync(compiledSource, {
    babelrc: false,
    configFile: false,
    sourceType: "unambiguous",
    parserOpts: {
      allowReturnOutsideFunction: true,
      plugins: [
        "jsx",
        "decorators",
        "deprecatedImportAssert",
        "deferredImportEvaluation",
        "sourcePhaseImports"
      ]
    }
  })!;
  const seenIds = new Set<string>();
  traverse(program, {
    ReferencedIdentifier(path) {
      if (path.node.name !== factoryName) return;
      if (path.scope.getBinding(factoryName))
        throw new Error("Shadowed compiler CSS scope capability");
      const parent = path.parentPath;
      if (
        parent.isUnaryExpression({ operator: "typeof" }) &&
        parent.node.argument === path.node
      )
        return;
      if (
        parent.isCallExpression() &&
        parent.node.callee === path.node &&
        parent.node.arguments.length === 1 &&
        t.isStringLiteral(parent.node.arguments[0]) &&
        runtimeOrigins.has(parent.node.arguments[0].value)
      ) {
        seenIds.add(parent.node.arguments[0].value);
        return;
      }
      throw new Error("Invalid compiler CSS scope capability site");
    }
  });
  // Every newly compiled producer is runtime-only, even if its official API
  // acquisition was dynamic or tree-shaken. Missing calls cannot fall back to
  // old static scope hints to authorize artifacts.
  for (const entry of cssScopeOrigins)
    runtimeOrigins.set(
      CSS_SCOPE_RUNTIME_PREFIX + cacheDigest(entry.origin),
      entry.origin
    );
  const hintsByOrigin = new Map<string, CssScopeOrigin[]>();
  for (const entry of cssScopeOrigins) {
    const hints = hintsByOrigin.get(entry.origin) ?? [];
    hints.push(entry);
    hintsByOrigin.set(entry.origin, hints);
  }
  for (const [id, origin] of runtimeOrigins) {
    const existing = hintsByOrigin.get(origin);
    if (existing?.length)
      for (const entry of existing)
        Object.assign(entry, { runtime: { id, sourceHash: "", factoryName } });
    else
      cssScopeOrigins.push({
        fileScope: { filePath: origin },
        origin,
        runtime: { id, sourceHash: "", factoryName }
      });
  }

  // These exact virtual inputs/edges were created above, not resolved from user
  // imports. Keep every physical and unknown virtual edge in the cache proof.
  const generatedInputs = new Set([
    ...[...runtimeOrigins.keys()].map((id) => runtimeNamespace + ":" + id)
  ]);
  const authorMetafile = result.metafile && {
    ...result.metafile,
    inputs: Object.fromEntries(
      Object.entries(result.metafile.inputs)
        .filter(([id]) => !generatedInputs.has(id))
        .map(([id, input]) => [
          id,
          {
            ...input,
            imports: input.imports.filter(
              (edge) => !generatedInputs.has(edge.path)
            )
          }
        ])
    )
  };

  const selectedSources = [...sources.entries()];
  const graphFiles = getWatchFiles(
    cwd,
    authorMetafile,
    new Set([
      ...selectedSources.flat(),
      ...cssScopeOrigins.map(({ origin }) => origin)
    ]),
    dataFiles
  );
  const graphPaths = new Set(graphFiles);
  // A preliminary load is not a published input. Extend the native watch
  // list only for selected files that the actual build reported loading.
  const pinnedFiles = selectedSources.flatMap(([pathname, physical]) =>
    graphPaths.has(pathname) && pathname !== physical ? [physical] : []
  );
  // Keep the spelling of a real relative link as an invalidation input.
  // The winning native import supplies the target. This only adds a watch.
  for (const [issuer, input] of Object.entries(authorMetafile?.inputs ?? {})) {
    for (const edge of input.imports) {
      if (
        edge.external ||
        !edge.original ||
        !/^\.{1,2}[/\\]/.test(edge.original)
      )
        continue;
      const data = dataFiles.get(edge.path);
      if (data === null) continue;
      const target = data?.file ?? resolve(cwd, edge.path);
      let lexical = relativeEdges.get(
        edgeKey(resolve(cwd, issuer), edge.kind, edge.original, edge.with)
      );
      if (lexical && data?.suffix && edge.original.endsWith(data.suffix))
        lexical = lexical.slice(0, -data.suffix.length);
      if (!lexical || lexical === target || !graphPaths.has(target)) continue;
      const physical = await relativeTargets.get(lexical);
      if (physical !== target) continue;
      packageWatchFiles.add(lexical);
      await observation.observeSelection(lexical, physical);
    }
  }
  const proof = resolution?.finish(authorMetafile, sources.fileScopeRuntime);
  return {
    source: compiledSource,
    cssScopeOrigins: [
      ...new Map(
        cssScopeOrigins.map((entry) => [JSON.stringify(entry), entry])
      ).values()
    ].sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right))
    ),
    resolutions: proof,
    externalWatches: [...externalWatches],
    watchFiles: [
      ...new Set([
        ...graphFiles,
        ...pinnedFiles,
        ...packageWatchFiles,
        ...(graph?.watchFiles ?? [])
      ])
    ]
  };
}

// @ts-expect-error error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
if (import.meta.vitest) {
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
  const { afterEach, describe, expect, it, vi } = import.meta.vitest;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createChildEsbuildStub(
    options: {
      metafileInputs?: Record<string, unknown>;
      outputFiles?: Array<{ text: string }>;
    } = {}
  ) {
    const buildCalls: Array<BuildOptions> = [];

    const esbuild = {
      async build(buildOptions: BuildOptions) {
        buildCalls.push(buildOptions);

        return {
          outputFiles: options.outputFiles ?? [
            { text: buildOptions.stdin!.contents! }
          ],
          metafile: {
            inputs: Object.fromEntries(
              Object.entries(options.metafileInputs ?? {}).map(
                ([id, input]) => [id, { imports: [], ...(input as object) }]
              )
            )
          }
        };
      }
    };

    return {
      buildCalls,
      esbuild: esbuild as unknown as PluginBuild["esbuild"]
    };
  }

  describe("compile", () => {
    it("compile refreshes changed resolver inputs and returns watch files", async () => {
      vi.spyOn(fs.promises, "readFile").mockResolvedValue(
        'export const child = "ok";'
      );

      const { buildCalls, esbuild } = createChildEsbuildStub({
        metafileInputs: {
          "src/dependency.tsx": {},
          "src/dependency.tsx?url#asset": {},
          "nested/child.ts": {},
          [resolve(process.cwd(), "nested/child.ts")]: {}
        }
      });

      const resolverCache = new Map<string, string>();
      const cwd = process.cwd();
      const originalPath = `${cwd}/source.css.ts`;

      const first = await compile({
        esbuild,
        filePath: `${cwd}/child.tsx`,
        contents: "export const one = 1;",
        cwd,
        resolverCache,
        originalPath
      });

      const second = await compile({
        esbuild,
        filePath: `${cwd}/child.tsx`,
        contents: "export const two = 2;",
        cwd,
        resolverCache,
        originalPath
      });

      expect(buildCalls).toHaveLength(2);
      expect(buildCalls[0]!.stdin!.contents).not.toBe(
        buildCalls[1]!.stdin!.contents
      );
      expect(first.source).not.toBe(second.source);
      expect(resolverCache.get(originalPath)).toBe(second.source);
      expect(first.watchFiles).toEqual([
        join(cwd, "src/dependency.tsx"),
        join(cwd, "nested/child.ts"),
        join(cwd, "package.json")
      ]);
    });

    it("compile throws Invalid child compilation result", async () => {
      vi.spyOn(fs.promises, "readFile").mockResolvedValue(
        'export const child = "ok";'
      );

      const { esbuild } = createChildEsbuildStub({
        outputFiles: []
      });

      const cwd = process.cwd();

      await expect(
        compile({
          esbuild,
          filePath: `${cwd}/child.tsx`,
          contents: "export const value = 1;",
          cwd,
          resolverCache: new Map(),
          originalPath: `${cwd}/source.css.ts`
        })
      ).rejects.toThrow("Invalid child compilation result");
    });
  });
}
