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
  type PrepareDirectoryTsconfig,
  type CompileCacheBridge
} from "./compileCache.js";
import {
  compilationResolutionOptions,
  createCompileResolutionObserver,
  entryImportMapping,
  mappedRequestKey,
  localGraphResolver,
  babelChildSelection,
  issuerPackageManifest,
  isInjectedFileScopeRuntime,
  unknownFileScopeLaunch,
  selectedPackageFileMatches,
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
  internalVerifyRuleInput,
  internalIsRuntimeSourceReference
} from "@mincho-js/babel";
import { addFileScope } from "@vanilla-extract/integration";
import defaultEsbuild, {
  type BuildOptions,
  type Loader,
  type Message,
  type OnLoadResult,
  type OnResolveArgs,
  type Plugin,
  type PluginBuild
} from "esbuild";
import * as fs from "node:fs";
import Module, { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { AsyncResource } from "node:async_hooks";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep
} from "node:path";
import { jsxSyntaxPluginPath, typescriptPresetPath } from "./babelPreset.js";
import { effectiveLoader, isScriptLoader } from "./scriptLoaders.js";
import { internalStripStaticCssEvalRequestQuery } from "./staticCssEvalUtils.js";

export interface CompileOptions {
  /** @internal The sidecar may replay only these verified host reads. */
  ruleInputs?: import("./babel.js").BabelTransformResult["ruleInputs"];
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
  define?: BuildOptions["define"];
  /** @internal Parser settings of the esbuild application consuming this script. */
  scriptOptions?: Pick<
    BuildOptions,
    | "preserveSymlinks"
    | "nodePaths"
    | "resolveExtensions"
    | "jsx"
    | "jsxFactory"
    | "jsxFragment"
    | "jsxImportSource"
    | "jsxDev"
    | "jsxSideEffects"
    | "tsconfig"
    | "tsconfigRaw"
  >;
  /** @internal Host-owned literal replacements that require an injected binding. */
  defineSource?: string;
  /** @internal Only bundled SSR importers use application resolution.
   * "build" also confines application defines to the bundled role. */
  resolveOnlyBundled?: boolean | "build";
  /** @internal Resolve application scripts from their real issuer, including relative imports. */
  resolveApplicationImports?: boolean | "files";
  /** @internal Source of a bundled module in the current host graph. */
  readBundledSource?: (id: string) => Promise<string | null>;
  /** @internal Application resolution for a package import and its file-backed descendants. */
  resolveHostPackage?: (
    args: OnResolveArgs,
    possibleBrowserDisable?: boolean,
    publishedIssuer?: string
  ) => Promise<
    | {
        path: string;
        suffix?: string;
        sideEffects?: boolean;
        nativeJsx?: boolean;
        /** Published ESM for a retained application data dependency. */
        readSource?: () => Promise<string>;
      }
    | { nativeRequireError: Message }
    | { runtimeExternal: string }
    | { path: string; external: true; requireTarget?: string }
    | {
        path: string;
        empty: "native" | "default";
        suffix?: string;
        sideEffects?: boolean;
      }
    | undefined
  >;
  /**
   * Exact host mappings for entry imports. Dependencies keep local resolution.
   * A plain public fileScope ESM export can use Node's native module instance.
   * Child defines, import attributes and a source reader select the child graph.
   * TypeScript-family scripts (including erasable TS), an applicable project
   * Babel transform, or a host inject use the child graph. A declared file
   * resolver can also select the child when mapped and relative imports
   * must share state, or a bundled named import
   * needs a property created dynamically by CommonJS. Native file URLs retain
   * Node's namespace for the lifetime of the process, including after a watch event.
   * Keep resolution-affecting NODE_OPTIONS stable in the compiler process.
   * To launch a subprocess with other options, pass a separate env object.
   * Pass options with opaque quoting as discrete Node CLI arguments.
   * A host choosing native ESM may omit the fileScope mapping and return its
   * issuer-resolved URL (including its suffix) with external: true from a
   * declared resolver for both static and dynamic imports.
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
  compareProjectOptions = false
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
  // Babel exposes the selected .babelignore/.babelrc even for an ignored file.
  const discovery = { ...options, showIgnoredFiles: true };
  const configured =
    decorator || babelFiles ? loadPartialConfig(discovery) : undefined;
  // Use Babel's selected descriptors for this transform. Capture the files at
  // the configuration load site, including when this runs in a worker. Babel 7
  // may retain parsed options across a same-mtime edit until the mtime advances.
  // Babel 7 exposes partial.files; @types/babel__core omits this member.
  const selection = configured as
    { files?: ReadonlySet<string>; fileHandling?: string } | null | undefined;
  // A root config that ignores this file ends Babel's chain before it returns
  // a PartialConfig. This programmatic pass uses Babel's default project root.
  const selectedFiles =
    selection === null
      ? new Set(
          babelFiles?.filter(
            (file) =>
              dirname(file) === process.cwd() &&
              basename(file).startsWith("babel.config.")
          )
        )
      : selection?.files;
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
  // file. Compare Babel's flattened options against the programmatic defaults
  // without reloading project config or executing a transform.
  const hasProjectOptions =
    compareProjectOptions &&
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
  return {
    finalOptions,
    babelInputs,
    hasProjectOptions,
    ignored: configured === null || selection?.fileHandling === "ignored"
  };
}

export function transformScopedDependency(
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
  const { finalOptions, babelInputs, ignored } =
    selected ?? scopedBabelOptions(input);
  const transformed = ignored ? null : transformSync(source, finalOptions);
  const cssScopeOrigins: CssScopeOrigin[] = [];
  try {
    if (transformed?.ast)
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
    source: transformed ? transformed.code! : source,
    cssScopeOrigins,
    ...(babelInputs ? { babelInputs } : {})
  };
}

// Ownership searches skip non-files; ordinary input reads retain their errors.
function isAbsentPackageManifest(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}

function packageManifestInfo(contents: string | undefined) {
  if (contents === undefined) return;
  const { name, browser } = JSON.parse(contents.replace(/^\uFEFF/, ""));
  if (typeof name === "string" && name)
    return {
      name,
      possibleBrowserDisable:
        !!browser &&
        typeof browser === "object" &&
        Object.values(browser).includes(false)
    };
}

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
    const info = packageManifestInfo(contents);
    if (info) return { ...info, path, dirname: current };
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
    const info = packageManifestInfo(contents);
    if (info) return { ...info, path, dirname: current };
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

// esbuild interns a file before it resolves that file's imports. A bundled SSR
// instance therefore needs its own address even if Node selected the same file.
const bundledNamespace = "mincho-ssr-bundled";
const emptyNamespace = "mincho-host-empty";

/** @internal Parser and core ASTs share Babel's runtime node contract. */
export function literalData(value: unknown, objects: boolean): boolean {
  if (!t.isNode(value)) return false;
  return (
    t.isStringLiteral(value) ||
    (t.isTemplateLiteral(value) && !value.expressions.length) ||
    t.isNumericLiteral(value) ||
    (t.isUnaryExpression(value) &&
      (value.operator === "-" || value.operator === "+") &&
      t.isNumericLiteral(value.argument) &&
      Number.isFinite(value.argument.value)) ||
    t.isBooleanLiteral(value) ||
    t.isNullLiteral(value) ||
    (objects &&
      t.isArrayExpression(value) &&
      value.elements.every((element) => literalData(element, true))) ||
    (t.isObjectExpression(value) &&
      value.properties.every(
        (field) =>
          objects &&
          t.isObjectProperty(field) &&
          !field.computed &&
          ((t.isIdentifier(field.key) && field.key.name !== "__proto__") ||
            (t.isStringLiteral(field.key) && field.key.value !== "__proto__") ||
            t.isNumericLiteral(field.key)) &&
          literalData(field.value, true)
      ))
  );
}

function isInstalledPath(path: string) {
  return path.split(sep).includes("node_modules");
}

function inertPackageModule(
  source: string,
  allowCommonJs = false,
  published?: "js" | "ts" | "package"
) {
  let ast;
  try {
    ast = parseSync(source, {
      babelrc: false,
      configFile: false,
      sourceType: "unambiguous",
      ...(published === "ts" && { parserOpts: { plugins: ["typescript"] } })
    });
  } catch {
    return false;
  }
  const fileData = published === "js" || published === "ts";
  const locals = new Set<string>();
  // Only earlier const objects verified by literalData can supply an own
  // property. The module check excludes intervening writes and calls.
  const objects = new Map<string, t.ObjectExpression>();
  function readsOwnData(value: t.Expression | null | undefined) {
    if (
      !t.isMemberExpression(value, { computed: false }) ||
      !t.isIdentifier(value.object) ||
      !t.isIdentifier(value.property)
    )
      return false;
    const { name } = value.property;
    return objects
      .get(value.object.name)
      ?.properties.some(
        (field) =>
          t.isObjectProperty(field) &&
          (t.isIdentifier(field.key, { name }) ||
            t.isStringLiteral(field.key, { value: name }))
      );
  }
  const imports = new Set<string>();
  const forwarded = new Set<string>();
  const inert =
    !!ast &&
    ast.program.body.every((node) => {
      if (
        allowCommonJs &&
        t.isExpressionStatement(node) &&
        t.isAssignmentExpression(node.expression, { operator: "=" })
      ) {
        const { left, right } = node.expression;
        return (
          t.isMemberExpression(left, { computed: false }) &&
          t.isIdentifier(left.object, { name: "exports" }) &&
          t.isIdentifier(left.property) &&
          left.property.name !== "__proto__" &&
          t.isMemberExpression(right, { computed: false }) &&
          t.isIdentifier(right.property) &&
          t.isCallExpression(right.object) &&
          t.isIdentifier(right.object.callee, { name: "require" }) &&
          right.object.arguments.length === 1 &&
          t.isStringLiteral(right.object.arguments[0])
        );
      }
      if (fileData && t.isImportDeclaration(node)) {
        if (
          !node.specifiers.length ||
          node.importKind === "type" ||
          !(
            /^\.{1,2}[/\\]/.test(node.source.value) ||
            isAbsolute(node.source.value)
          )
        )
          return false;
        return node.specifiers.every((spec) => {
          if (
            t.isImportNamespaceSpecifier(spec) ||
            (t.isImportSpecifier(spec) && spec.importKind === "type")
          )
            return false;
          imports.add(spec.local.name);
          return true;
        });
      }
      if (fileData && t.isExportDefaultDeclaration(node))
        return literalData(node.declaration, true);
      if (
        t.isExportAllDeclaration(node) ||
        (t.isExportNamedDeclaration(node) && node.source)
      ) {
        // Package re-exports retain the bundled/external role checks below.
        const request = node.source!.value;
        if (
          published &&
          !(fileData && /^\.{1,2}[/\\]/.test(request)) &&
          !isAbsolute(request)
        )
          return false;
        return t.isExportAllDeclaration(node)
          ? fileData
          : node.specifiers.every((spec) => t.isExportSpecifier(spec));
      }
      if (fileData && t.isExportNamedDeclaration(node) && !node.declaration) {
        return node.specifiers.every((spec) => {
          if (!t.isExportSpecifier(spec)) return false;
          forwarded.add(spec.local.name);
          return true;
        });
      }
      const declaration = t.isExportNamedDeclaration(node)
        ? node.declaration
        : fileData
          ? node
          : undefined;
      return (
        t.isVariableDeclaration(declaration, { kind: "const" }) &&
        declaration.declarations.every(({ id, init }) => {
          if (!t.isIdentifier(id)) return false;
          // Vite's define pass can leave a closed conditional in the
          // published ESM. Neither arm may introduce executable code.
          if (
            !literalData(init, !!published) &&
            !(published === "js" && readsOwnData(init)) &&
            !(
              fileData &&
              t.isConditionalExpression(init) &&
              t.isBooleanLiteral(init.test) &&
              literalData(init.consequent, true) &&
              literalData(init.alternate, true)
            )
          )
            return false;
          if (published === "js" && t.isObjectExpression(init))
            objects.set(id.name, init);
          locals.add(id.name);
          return true;
        })
      );
    });
  // A single named re-export can pass a projection check to its actual
  // child. Any other statement could initialize or observe the same object.
  if (inert && fileData && ast?.program.body.length === 1) {
    const statement = ast.program.body[0];
    if (
      t.isExportNamedDeclaration(statement) &&
      statement.source &&
      /^\.{1,2}\//.test(statement.source.value) &&
      !statement.attributes?.length &&
      !statement.assertions?.length &&
      statement.specifiers.length === 1
    ) {
      const spec = statement.specifiers[0];
      if (
        t.isExportSpecifier(spec) &&
        t.isIdentifier(spec.exported, { name: spec.local.name })
      )
        return { name: spec.local.name, request: statement.source.value };
    }
  }
  // Lists may precede the bindings. Keep the published module as the
  // issuer only when every import is forwarded and every export accounted for.
  return (
    inert &&
    [...imports].every((name) => forwarded.has(name)) &&
    [...forwarded].every((name) => locals.has(name) || imports.has(name)) &&
    (imports.size ? "forwarding" : true)
  );
}

const loadKey = (
  path: string,
  suffix?: string,
  attributes?: Record<string, string>
) =>
  JSON.stringify([path, suffix ?? "", Object.entries(attributes ?? {}).sort()]);

function createCompileSourceSelection(
  readFile: CompileOptions["readFile"],
  callerReadsText: boolean,
  localPackage: string | undefined
) {
  const paths = new Map<string, string>();
  const hostFiles = new Map<string, string>();
  const applicationFiles = new Set<string>();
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
    hostFiles,
    publishedData: new Map<string, { source: string; forwarding: boolean }>(),
    applicationFiles,
    selectHostFile(file: string, importer: string) {
      if (!applicationFiles.has(file)) hostFiles.set(file, importer);
    },
    browserDisableIssuers: new Set<string>(),
    roleInputs: new Map<string, Promise<string>>(),
    // Only the actual scoped file loader can attest the bytes used by both roles.
    roleSources: new Map<string, string>(),
    observePackage(file: string, owner: string) {
      // A package redirect back into the client application ends this chain.
      if (owner === localPackage) {
        applicationFiles.add(file);
        hostFiles.delete(file);
      }
    },
    babelOptions: new Map<
      string,
      Promise<ReturnType<typeof scopedBabelOptions>>
    >(),
    loadedRuntimeInject: undefined as string | undefined,
    injectedRuntime: undefined as
      { path: string; official: boolean | undefined } | undefined,
    isFileScopeRuntime(
      load: {
        path: string;
        suffix?: string;
        with?: Record<string, string>;
      },
      compilerPhysicalPath?: string
    ) {
      if (load.suffix || Object.keys(load.with ?? {}).length) return false;
      const inject = this.injectedRuntime;
      if (
        compilerPhysicalPath === load.path &&
        inject?.path === load.path &&
        inject.official
      )
        this.loadedRuntimeInject = load.path;
      if (this.fileScopeRuntime === load.path) return true;
      if (compilerPhysicalPath !== load.path || inject?.path !== load.path)
        return false;
      if (inject.official === undefined)
        throw new Error(unknownFileScopeLaunch);
      return inject.official;
    },
    get: (file: string) => paths.get(resolve(file)),
    entries: () => paths.entries(),
    before: physicalSourcePath,
    after(file: string, physical: string) {
      assertSame(file, physical, physicalSourcePath(file));
      register(file, physical);
    },
    async read(file: string, bytes?: (file: string) => Promise<Uint8Array>) {
      const physical = physicalSourcePath(file);
      // A native read uses the selected physical path. A caller reader keeps
      // its agreed input path but cannot change the physical selection.
      const contents = bytes
        ? Buffer.from(await bytes(file)).toString("utf8")
        : readFile
          ? await readFile(callerReadsText ? file : physical)
          : await fs.promises.readFile(physical, "utf8");
      if (readFile || bytes)
        assertSame(file, physical, physicalSourcePath(file));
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
  fileScopeRuntime: boolean,
  sources: ReturnType<typeof createCompileSourceSelection>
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

  sources.observePackage(filePath, packageInfo.dirname);
  if (packageInfo.possibleBrowserDisable)
    sources.browserDisableIssuers.add(filePath);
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
  watches: Set<string>,
  define: BuildOptions["define"]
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
  if (define && Object.keys(define).length) {
    const transformed = await Promise.all([
      defaultEsbuild.transform(source, { sourcefile: file }),
      defaultEsbuild.transform(source, { sourcefile: file, define })
    ]).catch(() => undefined);
    if (!transformed || transformed[0].code !== transformed[1].code) return;
  }
  return `import {createRequire} from "node:module";
    const {variantRecipeSerializers,registryPrototypes} = createRequire(${JSON.stringify(canonical)})(${JSON.stringify(canonical)});
    export {variantRecipeSerializers,registryPrototypes};`;
}

type SuppliedFileLoader = { owner: "compiler" | "caller"; loader: Loader };

type RememberFileSpelling = (
  args: { path: string; suffix?: string; with?: Record<string, string> },
  build: PluginBuild,
  supplied?: SuppliedFileLoader
) => void;

// A global child define also rewrites Node-owned SSR dependencies. Apply the
// host transform only to the entry and files selected for the bundled role.
async function defineApplicationSource(
  source: string,
  file: string,
  loader: Loader,
  define: BuildOptions["define"]
) {
  if (!define) return source;
  return (
    await defaultEsbuild.transform(source, {
      loader,
      sourcefile: file,
      jsx: "preserve",
      define
    })
  ).code;
}

function createScopedOnLoadPlugin(
  entryPackage: { dirname: string; name: string },
  observation: CompileInputObservation,
  hasLaterPlugins: () => boolean | undefined,
  yieldBrowserData: (
    args: { path: string; suffix?: string; with?: Record<string, string> },
    build: PluginBuild
  ) => Promise<void>,
  rememberSpelling: RememberFileSpelling,
  sources: ReturnType<typeof createCompileSourceSelection>,
  readFileBytes?: (path: string) => Promise<Uint8Array>,
  graph?: () => EvaluationDependencyGraph | undefined,
  packageWatchFiles = new Set<string>(),
  cssScopeOrigins: CssScopeOrigin[] = [],
  parserPlugins?: CompileOptions["parserPlugins"],
  readPackageFile?: CompileOptions["readPackageFile"],
  observeAuthorSource: (source: string) => void = () => {},
  deferLoad: (path: string) => boolean = () => false,
  entry?: string,
  compilerLoaders?: BuildOptions["loader"],
  ssrRoles = false,
  applicationDefines?: BuildOptions["define"]
) {
  return {
    name: "mincho:custom-extract-scope",

    setup(build: PluginBuild) {
      const registerLoad: PluginBuild["onLoad"] = (options, load) => {
        build.onLoad(options, load);
        if (ssrRoles)
          build.onLoad({ ...options, namespace: bundledNamespace }, load);
      };
      registerLoad(
        { filter: /.*/, namespace: "file" },
        AsyncResource.bind(
          async (args: {
            path: string;
            namespace: string;
            suffix?: string;
            with?: Record<string, string>;
          }) => {
            // Attribute variants can also give a physical file multiple metafile keys.
            if (args.suffix || args.with?.type || /[?#]/.test(args.path))
              rememberSpelling(args, build);
            const supply = async (
              contents: string | Uint8Array,
              loader: Loader
            ) => {
              rememberSpelling(args, build, { owner: "compiler", loader });
              if (
                applicationDefines &&
                typeof contents === "string" &&
                isScriptLoader(loader) &&
                (args.namespace === bundledNamespace ||
                  sources.hostFiles.has(args.path) ||
                  sources.applicationFiles.has(args.path))
              )
                contents = await defineApplicationSource(
                  contents,
                  args.path,
                  loader,
                  applicationDefines
                );
              return { contents, loader, resolveDir: dirname(args.path) };
            };
            const published = sources.publishedData.get(
              loadKey(args.path, args.suffix, args.with)
            );
            if (published !== undefined) {
              observeAuthorSource(published.source);
              return supply(published.source, "js");
            }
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
              nativeBrowser &&
              !Object.keys(attributes).length &&
              isScriptLoader(loader) &&
              !isScriptLoader(effectiveLoader(args.path, compilerLoaders)) &&
              !observation.callerReadsText &&
              !observation.callerReadsBytes &&
              !observation.sessionReadsFiles
            ) {
              // The SDK selected this script loader. Supplying disk contents here
              // would execute the file even when native browser resolution disabled it.
              await yieldBrowserData(args, build);
              return;
            }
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
            let scriptBytes: typeof readFileBytes;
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
                if (observation.callerReadsBytes && isScriptLoader(loader))
                  scriptBytes = readFileBytes;
              }
            }
            // An extension without a compiler loader still belongs to the host
            // when its attribute can be handled by a later SDK loader.
            if (!loader && !callerReadsData && later !== false) return;
            for (const key of Object.keys(attributes).sort()) {
              if (key === "type" && attributes.type === "json") continue;
              if (
                !callerReadsData &&
                (later ||
                  (later === undefined &&
                    !observation.callerReadsText &&
                    !observation.sessionReadsFiles &&
                    (key !== "type" || !attributeLoader)))
              )
                return;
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
              return supply(await read(args.path), loader);
            }

            const prepared =
              !scriptBytes && !ssrRoles && !sources.hostFiles.has(args.path)
                ? graph?.()?.sources.get(args.path)
                : undefined;

            if (prepared !== undefined) {
              observeAuthorSource(prepared);
              recordCompilationDiagnostic("dependency-graph-scope-skip", {
                file: args.path
              });

              return supply(prepared, loader);
            }

            let selected =
              !args.suffix && !Object.keys(args.with ?? {}).length
                ? await sources.babelOptions.get(args.path)
                : undefined;
            let babel:
              Awaited<ReturnType<typeof observation.beforeBabel>> | undefined;
            if (
              deferLoad(args.path) &&
              !observation.callerReadsText &&
              !observation.sessionReadsFiles &&
              !scriptBytes
            ) {
              // An opaque SDK may append file loaders after ours. Keep the
              // native role available to them unless this script has a real
              // compiler reader or a configuration selected for its Babel pass.
              babel = await observation.beforeBabel(args.path);
              if (!babel.babelFiles?.length) return;
              selected = scopedBabelOptions(
                { filePath: args.path, ...babel, loader, parserPlugins },
                true
              );
              if (!selected.hasProjectOptions) {
                if (selected.babelInputs)
                  await observation.recordBabel(selected.babelInputs);
                return;
              }
            }
            const contents = await (sources.roleInputs.get(args.path) ??
              sources.read(args.path, scriptBytes));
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
              sources.isFileScopeRuntime(args, physical),
              sources
            );

            if (ssrRoles && loader === "js" && !input.babelFiles?.length)
              sources.roleSources.set(args.path, contents);

            if (
              entry &&
              !observation.callerReadsText &&
              build.initialOptions.platform === "node" &&
              !args.suffix &&
              !Object.keys(args.with ?? {}).length &&
              !build.initialOptions.inject?.some(
                (file) => sources.loadedRuntimeInject !== file
              ) &&
              !input.babelFiles?.length
            ) {
              const shared = await receiptStoreSource(
                args.path,
                physical,
                contents,
                entry,
                observation,
                packageWatchFiles,
                build.initialOptions.define
              );
              if (shared) return supply(shared, "js");
            }

            const transformed = selected
              ? transformScopedDependency(input, selected)
              : await executeScopedTransform(input, () =>
                  transformScopedDependency(input)
                );
            if (transformed.babelInputs)
              await observation.recordBabel(transformed.babelInputs);
            observeAuthorSource(transformed.source);
            cssScopeOrigins.push(...transformed.cssScopeOrigins);
            return supply(transformed.source, loader);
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
  rememberFileSpelling: RememberFileSpelling,
  observeLoadWatches: (result: OnLoadResult) => void,
  parserPlugins?: CompileOptions["parserPlugins"],
  readPackageFile?: CompileOptions["readPackageFile"],
  observeAuthorSource: (source: string) => void = () => {},
  onHookRegistered: (
    kind: "resolve" | "load",
    options: { filter: RegExp; namespace?: string }
  ) => void = () => {},
  trackLookup: (resolve: PluginBuild["resolve"]) => PluginBuild["resolve"] = (
    resolve
  ) => resolve,
  invokeResolver: (
    args: OnResolveArgs,
    callback: Parameters<PluginBuild["onResolve"]>[1],
    registration: object
  ) => ReturnType<Parameters<PluginBuild["onResolve"]>[1]> = (args, callback) =>
    callback(args)
): Plugin {
  return {
    ...plugin,
    setup(build) {
      return plugin.setup({
        ...build,
        resolve: trackLookup(build.resolve),
        onResolve(options, callback) {
          onHookRegistered("resolve", options);
          const registration = {};
          return build.onResolve(options, (args) =>
            invokeResolver(args, callback, registration)
          );
        },
        onLoad(options, callback) {
          onHookRegistered("load", options);
          build.onLoad(
            options,
            AsyncResource.bind(async (args) => {
              const physical =
                args.namespace === "file"
                  ? sources.before(args.path)
                  : undefined;
              const result = await callback(args);
              if (result) observeLoadWatches(result);
              if (result?.contents === undefined || result.errors?.length) {
                return result;
              }

              // An omitted loader means JS for plugin-provided contents;
              // an explicit "default" delegates to the configured extension.
              const loader =
                result.loader === "default"
                  ? effectiveLoader(args.path, build.initialOptions.loader)
                  : (result.loader ?? "js");
              const script = isScriptLoader(loader);
              // A caller can supply independent bytes at a file address. Its
              // script loader selects config inputs without claiming disk bytes.
              if (args.namespace === "file")
                rememberFileSpelling(
                  args,
                  build,
                  script ? { owner: "caller", loader } : undefined
                );
              if (!script) {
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
                sources.isFileScopeRuntime(args),
                sources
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
  const { source, watchFiles, watchDirs, cssScopeOrigins } =
    await cachedCompile(options, compileUncached);
  return {
    source,
    watchFiles,
    ...(watchDirs?.length ? { watchDirs } : {}),
    cssScopeOrigins: issueCssScopeRuntimeOrigins(source, cssScopeOrigins)
  };
}

// The direct program admits intrinsic imports, literal arguments and local
// aliases only. Environment member reads cannot occur in an admitted program.
// Invalid replacements still belong to esbuild's ordinary option validation.
function literalEnvDefine([key, value]: [string, string]): boolean {
  const envPath =
    /^(?:import\.meta\.(?:hot|env)|(?:(?:global|globalThis)\.)?process\.env)(?:\.[$A-Z_a-z][$\w]*)*$/;
  if (!envPath.test(key)) return false;
  if (value === "undefined") return true;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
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
    !options.ruleInputs?.length &&
    nativeBuild &&
    options.format !== "esm" &&
    !alias &&
    !options.defineSource &&
    Object.entries(options.define ?? {}).every(literalEnvDefine) &&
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
  const hostOwnsEntry =
    options.resolveOnlyBundled || isInstalledPath(originalPath);
  const sources = createCompileSourceSelection(
    readFile,
    observation.callerReadsText,
    hostOwnsEntry ? undefined : sourcePackageInfo.dirname
  );
  if (options.resolveHostPackage && hostOwnsEntry)
    sources.selectHostFile(filePath, originalPath);
  // A matching preliminary target preserves the lexical invalidation check
  // even when an SDK can redirect the request to the same file.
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
  const relativeEdges = new Map<
    string,
    {
      file: string;
      atTerminal: boolean;
      request: OnResolveArgs;
      nativeWinner?: boolean;
    } | null
  >();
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
  const bundledIssuer = {};
  const bundledFiles = new Map<string, { file: string; importer: string }>();
  const externalEdges = new Set<string>();
  const emptyFiles = new Map<string, "native" | "default">();
  let hasFileLoaders = false;
  let hasCallerResolvers = false;
  const localHooks = { resolve: [] as RegExp[], load: [] as RegExp[] };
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
  const pluginWatchFiles = new Set<string>();
  const mappedLinks = new Map<string, string>();
  const watchDirs = new Set<string>();
  let nativeGraph: string | undefined;
  const babelChildren: Record<string, string> = {};
  const selectedInputs = new Set<() => void>();
  // A declared resolver may ask esbuild about a mapping before returning its
  // own result. Keep those queries out of the publication transaction. Preserve
  // the actual caller options, including the identity of opaque pluginData.
  const mappedRuntime = resolvedImports?.["@vanilla-extract/css/fileScope"];
  let knownInjectionChain = false;
  let declaredOrder: Plugin["setup"][] = [];
  let knownResolverChain = false;
  let resolverPrefix: Plugin["setup"][] = [];
  const rememberResolverOrder = (ordered: Plugin[]) => {
    if (mappedRuntime || plugins.length)
      declaredOrder = ordered.map((p) => p.setup);
    if (!plugins.length || !resolvedImports) return ordered;
    resolverPrefix = ordered
      .slice(0, ordered.indexOf(runtimeFallbackPlugin) + 1)
      .map((p) => p.setup);
    return ordered;
  };
  const nativeQueries = new WeakMap<object, unknown>();
  type LookupGroup = {
    pending: number;
    total: number;
    fallthroughs: number;
    passed: Set<object>;
    outerDecline?: object;
    confirmed?: boolean;
    uncertain?: { args: OnResolveArgs; selection: MappedScopeSelection };
  };
  const lookups = new Map<string, Map<unknown, LookupGroup>>();
  const ambiguous = new Set<LookupGroup>();
  const opaqueLookup = (args: OnResolveArgs) =>
    lookups.size
      ? lookups.get(mappedRequestKey(args.path, args))?.get(args.pluginData)
      : undefined;
  const isLookup = (args: OnResolveArgs) =>
    resolution?.isProbe(args) ||
    nativeQueries.has(args.pluginData) ||
    !!opaqueLookup(args)?.pending;
  const isPackageLookup = (path: string) =>
    /^[a-zA-Z0-9_@-]/.test(path) &&
    !path.includes(":") &&
    !Module.isBuiltin(path);
  const trackLookup =
    (nativeResolve: PluginBuild["resolve"]): PluginBuild["resolve"] =>
    async (path, opts) => {
      if (!opts?.kind) return nativeResolve(path, opts);
      const mappedEntry =
        options.resolvedImports &&
        Object.hasOwn(options.resolvedImports, path) &&
        opts.importer === filePath &&
        (!opts.namespace || opts.namespace === "file");
      if (knownInjectionChain || (knownResolverChain && mappedEntry)) {
        // We control every declared resolver here. Keep a private identity for
        // this invocation, even if the caller leaves its query outstanding.
        const query = {};
        nativeQueries.set(query, opts.pluginData);
        const result = await nativeResolve(path, {
          ...opts,
          pluginData: query
        });
        return result.pluginData === query
          ? { ...result, pluginData: opts.pluginData }
          : result;
      }
      const key = mappedRequestKey(path, { ...opts, kind: opts.kind });
      const pending = lookups.get(key) ?? new Map<unknown, LookupGroup>();
      lookups.set(key, pending);
      const group: LookupGroup = pending.get(opts.pluginData) ?? {
        pending: 0,
        total: 0,
        fallthroughs: 0,
        passed: new Set()
      };
      pending.set(opts.pluginData, group);
      group.pending++;
      group.total++;
      try {
        return await nativeResolve(path, opts);
      } finally {
        if (!--group.pending && !group.outerDecline)
          pending.delete(opts.pluginData);
        if (!pending.size) lookups.delete(key);
      }
    };
  const babelByDirectory = new Map<
    string,
    ReturnType<typeof observation.beforeBabel>
  >();
  async function projectNeedsChild(
    selection: MappedScopeSelection,
    speculative: boolean
  ) {
    const entryCandidates = new Set<string>();
    for (const file of selection.nativeScripts ?? []) {
      const loader = effectiveLoader(file, childBuildOptions?.loader);
      if (!isScriptLoader(loader)) continue;
      const directory = dirname(file);
      let candidates = babelByDirectory.get(directory);
      if (!candidates) {
        candidates = observation.beforeBabel(file);
        babelByDirectory.set(directory, candidates);
      }
      const babel = await candidates;
      if (babel.incomplete) return true;
      if (!babel.babelFiles?.length) continue;
      // Only select executable project options for a real, winning edge.
      // A declared query can be forwarded; hand that file to its real load.
      if (speculative || !knownInjectionChain) return true;
      if (file === selection.nativeScripts?.[0]) {
        for (const candidate of babel.babelFiles)
          entryCandidates.add(candidate);
      } else if (
        babel.babelFiles.some((candidate) => !entryCandidates.has(candidate))
      ) {
        // A possible dependency may never load. Leave a newly discovered
        // config to its actual child loader, which can select and execute it.
        return true;
      }
      let selected = sources.babelOptions.get(file);
      if (!selected) {
        selected = Promise.resolve().then(() =>
          scopedBabelOptions(
            { filePath: file, ...babel, loader, parserPlugins },
            true
          )
        );
        sources.babelOptions.set(file, selected);
      }
      const scoped = await selected;
      if (scoped.babelInputs) await observation.recordBabel(scoped.babelInputs);
      if (scoped.hasProjectOptions || scoped.ignored) return true;
    }
    return false;
  }
  const selectMapping = async (
    args: OnResolveArgs,
    selection: MappedScopeSelection
  ) => {
    if (selection.result.errors?.length) return selection.result;
    const query = isLookup(args);
    if (
      selection.nativeScripts &&
      (await projectNeedsChild(selection, !!query))
    ) {
      if (!query && selection.nativeGraph)
        babelChildren[mappedRequestKey(args.path, args)] =
          selection.nativeGraph;
      selection = await babelChildSelection(selection);
    }
    const group = opaqueLookup(args);
    if (query) {
      if (!group?.outerDecline || group.confirmed)
        return {
          ...selection.result,
          watchFiles: undefined,
          watchDirs: undefined
        };
      // A nested lookup of the same edge has to pass the same declared callback.
      // Before that decline, only the real import can reach this fallback.
      group.fallthroughs++;
      if (
        group.passed.has(group.outerDecline) &&
        group.fallthroughs <= group.total
      ) {
        group.uncertain = { args, selection };
        ambiguous.add(group);
        return {
          ...selection.result,
          watchFiles: undefined,
          watchDirs: undefined
        };
      }
    }
    if (group) group.confirmed = true;
    for (const adopt of selection.adoptInputs) selectedInputs.add(adopt);
    if (selection.nativeGraph) nativeGraph = selection.nativeGraph;
    for (const [lexical, physical] of selection.localLinks ?? [])
      mappedLinks.set(lexical, physical);
    for (const dir of selection.result.watchDirs ?? []) watchDirs.add(dir);
    if (selection.physical)
      mappedLinks.set(selection.mapping, selection.target);
    for (const file of selection.result.watchFiles ?? [])
      pluginWatchFiles.add(file);
    if (selection.fileScopeRuntime)
      sources.fileScopeRuntime = selection.fileScopeRuntime;
    return selection.result;
  };
  const runtimeFallbackPlugin: Plugin = {
    name: "mincho:css-scope-runtime-fallback",
    setup(build) {
      build.onResolve(
        { filter: /^@vanilla-extract\/css\/fileScope$/ },
        (args) => {
          const mappedScope = mappedScopes.get(
            mappedRequestKey(args.path, args)
          );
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
  const nativeConfigEdges = new Map<string, string>();
  let implicitConfig: PrepareDirectoryTsconfig | undefined;
  const defineNamespace = "mincho-host-defines";
  const defineSource = options.defineSource;
  const defineId = defineSource && "mincho:define-" + cacheDigest(defineSource);
  let loadedDefines = false;
  const runtimePlugin: Plugin = {
    name: "mincho:css-scope-runtime",
    setup(build) {
      childBuildOptions = build.initialOptions;
      if (defineId && defineSource) {
        childBuildOptions.inject = [
          ...(childBuildOptions.inject ?? []),
          defineId
        ];
        build.onResolve({ filter: /^mincho:define-/ }, (args) =>
          args.kind === "entry-point" && args.path === defineId
            ? { path: defineId, namespace: defineNamespace }
            : undefined
        );
        build.onLoad({ filter: /.*/, namespace: defineNamespace }, (args) => {
          if (args.path !== defineId) return;
          loadedDefines = true;
          return { contents: defineSource, loader: "js" };
        });
      }
      if (options.resolveOnlyBundled) {
        // Forward the real request through the declared file hooks exactly once.
        // ResolveResult is sufficient here for the supported JS package sources.
        build.onResolve(
          { filter: /.*/, namespace: bundledNamespace },
          ({ path, ...args }) =>
            build.resolve(path, {
              importer: args.importer,
              resolveDir: args.resolveDir,
              kind: args.kind,
              with: args.with,
              namespace: "file",
              pluginData: bundledIssuer
            })
        );
      }
      build.onLoad({ filter: /.*/, namespace: emptyNamespace }, (args) => {
        const empty = emptyFiles.get(args.path);
        if (!empty) return;
        return empty === "default"
          ? { contents: "export default {}", loader: "js" }
          : { contents: "", loader: "empty" };
      });
      if (observation.configureTsconfig) {
        // With caller plugins we cannot probe the resolver chain. Sample the
        // actual script load before a reader can edit its project. Only native
        // fallthrough in the completed graph adopts this sample.
        if (nativeBuild && !trustedPlugins && options.readFile)
          build.onLoad(
            { filter: /.*/, namespace: "file" },
            AsyncResource.bind(async ({ path }) => {
              if (isScriptLoader(effectiveLoader(path, loader)))
                await implicitConfig?.(dirname(path), "sample");
              return undefined;
            })
          );
        // Sample before any nested build.resolve() can populate esbuild's
        // directory cache. Only a real load in the completed graph adopts it.
        build.onResolve(
          { filter: /.*/, namespace: "file" },
          AsyncResource.bind(async (args) => {
            if (!implicitConfig || !args.resolveDir) return;
            const directory =
              isAbsolute(args.path) || /^\.{1,2}[/\\]/.test(args.path)
                ? dirname(resolve(args.resolveDir, args.path))
                : args.resolveDir;
            await implicitConfig(directory, "sample");
            return undefined;
          })
        );
      }

      const ordered = build.initialOptions.plugins ?? [];
      knownResolverChain =
        resolverPrefix.length > 0 &&
        resolverPrefix.every((setup, i) => ordered[i]?.setup === setup);
      knownInjectionChain =
        declaredOrder.length === ordered.length &&
        declaredOrder.every((setup, i) => setup === ordered[i]?.setup);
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
  // Native aliases and tsconfig paths can select a different JSX project.
  // Sample that project before the reader runs even without cache replay.
  const resolution =
    (cache || alias || options.readFile) && nativeBuild && trustedPlugins
      ? createCompileResolutionObserver(
          options,
          AsyncResource.bind((file: string) =>
            isScriptLoader(effectiveLoader(file, loader))
              ? implicitConfig?.(dirname(file), "sample")
              : undefined
          )
        )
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
    attributes: Record<string, string>;
    supplied?: SuppliedFileLoader;
    adopt?: () => void;
  };
  // A suffix on a file-namespace load is separate from literal filename bytes.
  // Only a matching completed graph edge promotes its spelling to a watch.
  const spellings = new Map<string, FileLoad>();
  const loadSpelling = (
    args: { path: string; suffix?: string; with?: Record<string, string> },
    build: PluginBuild
  ): FileLoad => ({
    file: args.path,
    key:
      (build.initialOptions.absPaths?.includes("metafile")
        ? args.path
        : relative(
            build.initialOptions.absWorkingDir ?? process.cwd(),
            args.path
          )
      )
        .split(sep)
        .join("/") + (args.suffix ?? ""),
    attributes: args.with ?? {},
    suffix: args.suffix
  });
  const browserData: Array<FileLoad & { adopt: () => void }> = [];
  const pendingBrowser = new Map<string, FileLoad>();
  const rememberSpelling: RememberFileSpelling = (args, build, supplied) => {
    const id = loadKey(args.path, args.suffix, args.with);
    if (supplied || !spellings.has(id))
      spellings.set(id, { ...loadSpelling(args, build), supplied });
  };
  const captureBrowser = (load: FileLoad) =>
    observation.observeDelegatedFile(load.file, (adopt) =>
      browserData.push({ ...load, adopt })
    );
  type ConfigReceipt = Awaited<
    ReturnType<CompileInputObservation["prepareConfig"]>
  >;
  const packageProbes = new Map<string, Promise<ConfigReceipt | undefined>>();
  const pendingPackages = new Map<
    string,
    Map<string, { args: OnResolveArgs; receipt: ConfigReceipt }>
  >();

  const pendingReads = new Map(
    options.ruleInputs?.map(
      (input) => [input, { issuer: filePath, request: input.source }] as const
    )
  );
  async function selectHostFile(args: OnResolveArgs, build: PluginBuild) {
    if (
      !options.resolveHostPackage ||
      (options.resolveOnlyBundled &&
        args.pluginData !== bundledIssuer &&
        !sources.publishedData.has(loadKey(args.importer)) &&
        !sources.hostFiles.has(args.importer)) ||
      !["import-statement", "dynamic-import", "require-call"].includes(
        args.kind
      )
    )
      return;
    consultedHost = true;
    const issuer = sources.publishedData.get(loadKey(args.importer));
    const selected = await options.resolveHostPackage(
      args.importer === filePath
        ? {
            ...args,
            importer: originalPath,
            resolveDir:
              args.resolveDir === dirname(filePath)
                ? dirname(originalPath)
                : args.resolveDir
          }
        : args.pluginData === bundledIssuer
          ? { ...args, pluginData: undefined }
          : args,
      args.importer === filePath
        ? sourcePackageInfo.possibleBrowserDisable
        : sources.browserDisableIssuers.has(args.importer),
      issuer?.source
    );
    if (!selected) return;
    if ("nativeRequireError" in selected) {
      // Leave a shared native miss to the child scanner. It knows whether the
      // original require is guarded. A host miss cannot authorize a different
      // child winner (for example, a Node-only conditional package export).
      const error = selected.nativeRequireError;
      if (
        args.kind === "require-call" &&
        args.resolveDir === dirname(args.importer)
      ) {
        const resolver = localGraphResolver(build.initialOptions);
        try {
          const native = await resolver.select(
            args.path,
            args.importer,
            args.kind,
            args.with
          );
          if (!native.path && isDeepStrictEqual(native.errors, [error])) return;
        } finally {
          await resolver.dispose();
        }
      }
      return { errors: [error] };
    }
    if ("runtimeExternal" in selected) {
      packageWatchFiles.add(selected.runtimeExternal);
      return { path: selected.runtimeExternal, external: true };
    }
    if ("external" in selected) {
      if (selected.path !== args.path)
        throw new Error(
          `Unsupported redirected CSS runtime external ${args.path} from ${args.importer}: ${selected.path}`
        );
      externalEdges.add(
        edgeKey(args.importer, args.kind, args.path, args.with)
      );
      // Retain this role in the completed graph, including intersection checks.
      if (selected.requireTarget) return { path: selected.requireTarget };
      return;
    }
    if ("empty" in selected) {
      const { empty, ...identity } = selected;
      emptyFiles.set(identity.path, empty);
      return { ...identity, namespace: emptyNamespace };
    }
    const { readSource, nativeJsx, ...file } = selected;
    if (nativeJsx) {
      // A plugin-returned path bypasses per-file JSX settings. Fall through
      // only when the child will natively select the same file instance.
      const { path, ...request } = args;
      const local = await trackLookup(build.resolve)(path, request);
      if (
        !local.external &&
        !local.errors.length &&
        local.namespace === "file" &&
        local.path === file.path &&
        local.suffix === (file.suffix ?? "")
      )
        return;
    }
    if (readSource) {
      const source = await readSource();
      const installed = isInstalledPath(file.path);
      // Only data and static re-exports can cross from the published graph.
      // Keep the actual ESM as the issuer for each subsequent host lookup.
      const data = inertPackageModule(
        source,
        false,
        installed ? "package" : "js"
      );
      for (const [input, edge] of pendingReads) {
        if (edge.issuer !== args.importer || edge.request !== args.path)
          continue;
        if (
          args.importer === filePath &&
          typeof data === "object" &&
          data.name === input.name &&
          !input.preset &&
          !file.suffix &&
          !Object.keys(args.with).length
        ) {
          // Leave the obligation pending until the host supplies the leaf.
          pendingReads.set(input, { issuer: file.path, request: data.request });
          continue;
        }
        if (!internalVerifyRuleInput(input, file.path, source))
          throw new Error(
            "initializer cannot be safely repeated for " +
              args.path +
              " from " +
              originalPath +
              " (" +
              file.path +
              ")"
          );
        pendingReads.delete(input);
      }
      if (data) {
        const key = loadKey(file.path, file.suffix, args.with);
        const previous = sources.publishedData.get(key);
        if (previous !== undefined && previous.source !== source)
          throw new Error("Conflicting host inputs for " + file.path);
        sources.publishedData.set(key, {
          source,
          forwarding: data === "forwarding"
        });
        packageWatchFiles.add(file.path);
        return file;
      }
      const disk = await sources.read(file.path);
      if (
        source !== disk ||
        inertPackageModule(
          disk,
          false,
          installed
            ? "package"
            : effectiveLoader(file.path, loader) === "ts"
              ? "ts"
              : "js"
        )
      )
        throw new Error(
          "Cannot evaluate transformed CSS data dependency " + file.path
        );
    }
    return selectFileInstance(file, args);
  }

  async function selectFileInstance(
    selected: { path: string; suffix?: string; sideEffects?: boolean },
    args: OnResolveArgs
  ) {
    if (
      options.resolveOnlyBundled &&
      !hasFileLoaders &&
      !selected.suffix &&
      !observation.callerReadsBytes &&
      !observation.callerReadsText &&
      !observation.sessionReadsFiles &&
      effectiveLoader(selected.path, loader) === "js" &&
      !Object.keys(args.with).length &&
      selected.path !== filePath
    ) {
      // Only the native scoped loader owns this read. Reuse the same snapshot
      // when it loads the instance. Other programs retain normal file semantics.
      let input = sources.roleInputs.get(selected.path);
      if (!input) {
        input = sources.read(selected.path);
        sources.roleInputs.set(selected.path, input);
      }
      if (inertPackageModule(await input)) {
        bundledFiles.set(bundledNamespace + ":" + selected.path, {
          file: selected.path,
          importer: args.importer
        });
        return { ...selected, namespace: bundledNamespace };
      }
    }
    sources.selectHostFile(selected.path, args.importer);
    return selected;
  }

  // Extension and index resolution can select a different lexical file and
  // config directory. Ask stock esbuild with the child's settings before any
  // source read, without calling SDK hooks. Only a completed edge can adopt it.
  async function sampleNativeRelative(args: OnResolveArgs) {
    if (
      !nativeBuild ||
      args.resolveDir !== dirname(args.importer) ||
      options.resolveHostPackage
    )
      return;
    const request = internalStripStaticCssEvalRequestQuery(args.path);
    // A missing spelling may select a substituted extension or index.
    // Let the pinned resolver determine which substitutions exist.
    if (
      extname(request) &&
      (await observeRelativeTarget(resolve(args.resolveDir, request)))
    )
      return;
    const key = edgeKey(args.importer, args.kind, args.path, args.with);
    const sample = relativeEdges.get(key);
    if (!sample?.atTerminal) return;
    const resolver = localGraphResolver(childBuildOptions!);
    try {
      const selected = await resolver.select(
        args.path,
        args.importer,
        args.kind,
        args.with,
        true
      );
      if (
        selected.errors.length ||
        selected.external ||
        selected.namespace !== "file" ||
        !selected.path
      )
        return;
      const physical = await observeRelativeTarget(selected.path);
      if (!physical) return;
      sample.file = selected.path + selected.suffix;
      sample.nativeWinner = true;
      await implicitConfig?.(dirname(physical), "sample");
    } finally {
      await resolver.dispose();
    }
  }

  function registerRelativeInputs(build: PluginBuild, atTerminal: boolean) {
    if (terminalKnown !== atTerminal) return;
    build.onResolve(
      { filter: /^(?:\.{1,2}[/\\]|[/\\]|[a-zA-Z]:[/\\])/, namespace: "file" },
      async (args) => {
        if (!args.resolveDir || !args.importer || isLookup(args))
          return undefined;
        const file = resolve(args.resolveDir, args.path);
        const key = edgeKey(args.importer, args.kind, args.path, args.with);
        const previous = relativeEdges.get(key);
        if (previous === undefined)
          relativeEdges.set(key, { file, atTerminal, request: args });
        else if (
          previous &&
          (previous.file !== file || previous.atTerminal !== atTerminal)
        )
          relativeEdges.set(key, null);
        await observeRelativeTarget(file);
        if (atTerminal) await sampleNativeRelative(args);
        const suffix = args.path.search(/[?#]/);
        if (suffix > 0) {
          // The winning load distinguishes a literal delimiter from a suffix.
          await observeRelativeTarget(
            resolve(args.resolveDir, args.path.slice(0, suffix))
          );
        }
        return undefined;
      }
    );
  }

  let consultedHost = false;
  let terminalKnown = false;
  const terminal: Plugin = {
    name: "mincho:native-load-observer",
    async setup(build) {
      // Declared plugins have finalized the options, and native config
      // resolution starts only after setup returns.
      if (observation.configureTsconfig)
        implicitConfig = await observation.configureTsconfig(
          build.initialOptions
        );
      // Only a real, unqualified absolute inject that reached native file resolution
      // can identify this runtime ahead of the mapped import. A caller's load
      // still owns its own contents; do not adopt the later mapping's watches here.
      if (
        knownInjectionChain &&
        mappedRuntime &&
        build.initialOptions.inject?.includes(mappedRuntime) &&
        build.initialOptions.platform === "node" &&
        isAbsolute(mappedRuntime)
      ) {
        build.onResolve({ filter: /.*/, namespace: "file" }, async (args) => {
          if (
            args.kind === "entry-point" &&
            !args.importer &&
            args.path === mappedRuntime &&
            args.pluginData == null &&
            !Object.keys(args.with).length &&
            !resolution?.isProbe(args)
          )
            sources.injectedRuntime = {
              path: args.path,
              official: await isInjectedFileScopeRuntime(
                build,
                filePath,
                args.path
              )
            };
          return undefined;
        });
      }
      // Sample lexical links before asking the host. Only a matching real
      // link can back a host edge; a stock child replay cannot certify it.
      registerRelativeInputs(build, true);
      if (options.resolveHostPackage && terminalKnown && nativeBuild) {
        build.onResolve(
          {
            filter: /^(?:\.{1,2}[/\\]|#|[/\\]|[a-zA-Z]:[/\\])/,
            namespace: "file"
          },
          async (args) => {
            // A package import uses its issuer's manifest even inside the app.
            const files = options.resolveApplicationImports === "files";
            const path = files
              ? internalStripStaticCssEvalRequestQuery(args.path)
              : args.path;
            const selectedLoader = effectiveLoader(path, loader);
            const applicationImport =
              (args.path.startsWith("#") ||
                (options.resolveApplicationImports &&
                  (files || !/[?#]/.test(args.path)) &&
                  (!extname(path) ||
                    isScriptLoader(selectedLoader) ||
                    (files &&
                      (selectedLoader === "json" ||
                        selectedLoader === "text" ||
                        args.with.type === "json" ||
                        args.with.type === "text"))))) &&
              (args.importer === filePath ||
                sources.applicationFiles.has(args.importer));
            if (
              (!applicationImport &&
                !sources.publishedData.has(loadKey(args.importer)) &&
                !sources.hostFiles.has(args.importer) &&
                args.pluginData !== bundledIssuer) ||
              !args.resolveDir ||
              (args.pluginData != null && args.pluginData !== bundledIssuer) ||
              isLookup(args)
            )
              return;
            const selected = await selectHostFile(args, build);
            if (selected) {
              const sample = relativeEdges.get(
                edgeKey(args.importer, args.kind, args.path, args.with)
              );
              if (sample) sample.atTerminal = false;
            }
            return selected;
          }
        );
      }
      // Observe stock package selection after declared resolvers have declined.
      // This receipt is only used for a completed, internal file edge.
      build.onResolve(
        { filter: /^[a-zA-Z0-9_@-]/, namespace: "file" },
        async (args) => {
          if (
            !terminalKnown ||
            !nativeBuild ||
            isLookup(args) ||
            (args.pluginData != null && args.pluginData !== bundledIssuer) ||
            !args.importer ||
            !args.resolveDir ||
            !isPackageLookup(args.path)
          )
            return;
          const parts = args.path.split("/");
          const name = args.path.startsWith("@")
            ? parts.slice(0, 2).join("/")
            : parts[0];
          if (!name || build.initialOptions.external?.includes(name)) return;
          const key = JSON.stringify([args.resolveDir, name]);
          let probe = packageProbes.get(key);
          if (!probe) {
            probe = issuerPackageManifest(
              join(args.resolveDir, "package.json"),
              name
            ).then((file) =>
              file ? observation.prepareConfig(file) : undefined
            );
            packageProbes.set(key, probe);
          }
          const receipt = await probe;
          if (!args.path.startsWith("@vanilla-extract/")) {
            const selected = await selectHostFile(args, build);
            if (selected) {
              // Only the application can decide whether a changed manifest
              // still selects this target. Pin its revision for this build.
              receipt?.adopt();
              return selected;
            }
          }
          if (receipt?.present) {
            const edge = edgeKey(
              args.importer,
              args.kind,
              args.path,
              args.with
            );
            const invocations =
              pendingPackages.get(edge) ??
              new Map<
                string,
                { args: OnResolveArgs; receipt: ConfigReceipt }
              >();
            invocations.set(mappedRequestKey(args.path, args), {
              args,
              receipt
            });
            pendingPackages.set(edge, invocations);
          }
          return undefined;
        }
      );
      // A resolver returning a file path bypasses native parser settings,
      // even if it returns the same path as esbuild. Only fallthrough reaches
      // this last hook. Nested resolution queries never own a graph edge.
      if (implicitConfig && terminalKnown)
        build.onResolve({ filter: /.*/, namespace: "file" }, (args) => {
          if (!isLookup(args) && args.resolveDir)
            nativeConfigEdges.set(
              edgeKey(args.importer, args.kind, args.path, args.with),
              args.resolveDir
            );
          return undefined;
        });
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
  const applicationDefines =
    options.resolveOnlyBundled === "build" ? options.define : undefined;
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
    rememberSpelling,
    sources,
    readFileBytes,
    () => graph,
    packageWatchFiles,
    cssScopeOrigins,
    parserPlugins,
    readPackageFile,
    observeAuthorSource,
    (path) => deferredRoleLoads.has(path),
    originalPath,
    loader,
    !!options.resolveOnlyBundled,
    applicationDefines
  );
  const entrySource = await defineApplicationSource(
    source,
    filePath,
    "tsx",
    applicationDefines
  );
  const suppliedFallbackSetup = scopedFallback.setup;
  const result = await measureCompilationPhase("esbuild", () =>
    esbuild.build({
      ...compilationResolutionOptions(options),
      ...(applicationDefines && { define: undefined }),
      stdin: {
        contents: entrySource,
        loader: "tsx",
        resolveDir: dirname(filePath),
        sourcefile: basename(filePath)
      },
      metafile: true,
      bundle: true,
      // Decorators accepted by Babel must be lowered before VM evaluation.
      supported: { decorators: false },
      write: false,
      plugins: rememberResolverOrder([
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
              (!selection.publicExport && !selection.result.errors?.length) ||
              !hasCallerResolvers ||
              !preservesNativeScopeImport(args)
            )
              return selectMapping(args, selection);
            mappedScopes.set(mappedRequestKey(args.path, args), selection);
            return undefined;
          },
          observation,
          observation.prepareConfig,
          (kind, path) => localHooks[kind].some((filter) => filter.test(path)),
          (path) => sources.loadedRuntimeInject === path
        ),
        ...plugins.map((plugin) => {
          const scoped: Plugin = scopeLoadedDependencies(
            plugin,
            sourcePackageInfo,
            sources,
            packageWatchFiles,
            cssScopeOrigins,
            observation,
            rememberSpelling,
            (result) => {
              for (const file of result.watchFiles ?? [])
                pluginWatchFiles.add(file);
              for (const dir of result.watchDirs ?? []) watchDirs.add(dir);
            },
            parserPlugins,
            readPackageFile,
            observeAuthorSource,
            (kind, hook) => {
              if (kind === "resolve") hasCallerResolvers = true;
              if (
                kind === "load" &&
                (!hook.namespace || hook.namespace === "file")
              )
                hasFileLoaders = true;
              if (
                mappedRuntime &&
                (!hook.namespace || hook.namespace === "file")
              )
                localHooks[kind].push(hook.filter);
            },
            trackLookup,
            async (args, callback, registration) => {
              const queryAtEntry = isLookup(args);
              const result = await callback(
                args.pluginData === bundledIssuer
                  ? { ...args, pluginData: undefined }
                  : nativeQueries.has(args.pluginData)
                    ? {
                        ...args,
                        pluginData: nativeQueries.get(args.pluginData)
                      }
                    : args
              );
              const group = opaqueLookup(args);
              if (
                group?.pending &&
                !result?.path &&
                !result?.external &&
                !result?.errors?.length
              ) {
                if (queryAtEntry) group.passed.add(registration);
                else group.outerDecline = registration;
              }
              if (result && !result.errors?.length && !queryAtEntry) {
                for (const file of result.watchFiles ?? [])
                  pluginWatchFiles.add(file);
                for (const dir of result.watchDirs ?? []) watchDirs.add(dir);
              }
              if (
                options.resolveOnlyBundled &&
                !queryAtEntry &&
                result?.path &&
                isAbsolute(result.path) &&
                !result.external &&
                !result.errors?.length &&
                !result.pluginData &&
                (!result.namespace || result.namespace === "file") &&
                (args.pluginData === bundledIssuer ||
                  sources.hostFiles.has(args.importer))
              ) {
                return {
                  ...result,
                  ...(await selectFileInstance(
                    { ...result, path: result.path },
                    args
                  ))
                };
              }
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
                        build: options.resolveApplicationImports
                          ? { ...build, resolve: trackLookup(build.resolve) }
                          : build,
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
            registerRelativeInputs(build, false);
          }
        },
        scopedFallback,
        terminal
      ])
    })
  );

  // We supplied no bytes for these modules. A disabled-only edge cannot read
  // this file through esbuild's native loader, even when another plugin runs.
  // A physical input or an incomplete child receipt keeps the check.
  const inputs = result.metafile?.inputs;
  if (ambiguous.size) {
    const base = childBuildOptions?.absWorkingDir ?? process.cwd();
    const owner = Object.entries(inputs ?? {}).find(
      ([id]) => resolve(base, id) === filePath
    )?.[1];
    for (const group of ambiguous) {
      const { args, selection } = group.uncertain!;
      if (group.confirmed && !selection.fileScopeRuntime) continue;
      // The emitted graph can exclude a different external, never prove which
      // callback returned the same address. Do not publish an unproved receipt.
      if (
        !selection.result.external ||
        !owner ||
        owner.imports.some(
          (edge) =>
            edge.external &&
            edge.kind === args.kind &&
            edge.path === selection.result.path &&
            isDeepStrictEqual(edge.with ?? {}, args.with ?? {})
        )
      )
        throw new Error(
          "Await the outstanding mapped build.resolve lookup or supply distinct pluginData before declining this edge."
        );
    }
  }
  const dataFiles = new Map<string, FileLoad | null>();
  const imported = new Set<string>();
  if (
    (browserData.length || spellings.size || childBuildOptions?.define) &&
    inputs
  ) {
    for (const input of Object.values(inputs))
      for (const edge of input.imports)
        if (
          !edge.external &&
          isDeepStrictEqual(inputs[edge.path]?.with ?? {}, edge.with ?? {})
        )
          imported.add(edge.path);
  }
  for (const load of [...browserData, ...spellings.values()]) {
    const { key, attributes } = load,
      type = attributes.type;
    // esbuild qualifies the input name only when attribute variants collide.
    // Confirm the structured attributes on the actual input in either spelling.
    const find = (name: string) => {
      for (const id of type
        ? [name, name + " with { type: '" + type + "' }"]
        : [name])
        if (
          imported.has(id) &&
          inputs?.[id] &&
          isDeepStrictEqual(inputs[id].with ?? {}, attributes)
        )
          return id;
    };
    const physical = find(key),
      disabled = find("(disabled):" + key);
    const compilerSupplied = load.supplied?.owner === "compiler";
    if (disabled) dataFiles.set(disabled, compilerSupplied ? load : null);
    if (!inputs && compilerSupplied) packageWatchFiles.add(load.file);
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
    ...(loadedDefines ? [defineNamespace + ":" + defineId] : []),
    ...[...emptyFiles.keys()].map((id) => emptyNamespace + ":" + id),
    ...[...runtimeOrigins.keys()].map((id) => runtimeNamespace + ":" + id)
  ]);
  // esbuild lists injected object/array definitions as metafile inputs, even
  // when unused. A real module can have exactly that filename on POSIX.
  if (nativeBuild && childBuildOptions?.define && inputs) {
    const fileLoads = new Set([...spellings.values()].map((load) => load.key));
    const entries = new Set(
      Object.values(result.metafile!.outputs).map((out) => out.entryPoint)
    );
    for (const [key, value] of Object.entries(childBuildOptions.define)) {
      const id = `<define:${key}>`;
      if (
        /^\s*[[{]/.test(value) &&
        Object.hasOwn(inputs, id) &&
        !fileLoads.has(id) &&
        !imported.has(id) &&
        !entries.has(id)
      ) {
        generatedInputs.add(id);
      }
    }
  }
  // Opaque, external or intercepted loads cannot authorize a repeated Get.
  for (const read of pendingReads.keys())
    throw new Error(
      "Cannot verify selected producer " +
        read.source +
        " from " +
        originalPath +
        " before repeating its initializer"
    );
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

  // Detect a real intersection in the completed graph, before the evaluator
  // runs either initializer. Unrelated runtime externals keep their normal path.
  if (inputs && externalEdges.size) {
    const base = childBuildOptions?.absWorkingDir ?? cwd;
    const runtime = new Map<string, Set<string>>();
    const walk = (id: string, root: string) => {
      const roots = runtime.get(id) ?? new Set<string>();
      if (roots.has(root)) return;
      roots.add(root);
      runtime.set(id, roots);
      for (const edge of authorMetafile?.inputs[id]?.imports ?? [])
        if (!edge.external) walk(edge.path, root);
    };
    for (const [id, input] of Object.entries(inputs)) {
      const issuer = bundledFiles.get(id)?.file ?? resolve(base, id);
      for (const edge of input.imports)
        if (
          !edge.external &&
          edge.original &&
          externalEdges.has(
            edgeKey(issuer, edge.kind, edge.original, edge.with)
          )
        )
          walk(edge.path, edge.path);
    }
    const verifyBundled = new Set<string>();
    for (const [id, roots] of runtime) {
      const file = resolve(base, id);
      const bundled = bundledFiles.get(bundledNamespace + ":" + file);
      if (!bundled && !sources.hostFiles.has(file)) continue;
      const checked = new Set<string>();
      const inert = (target: string): boolean => {
        if (checked.has(target)) return true;
        checked.add(target);
        const instance = bundledFiles.get(target);
        if (instance) verifyBundled.add(instance.file);
        const path = instance?.file ?? resolve(base, target);
        const bytes = sources.roleSources.get(path);
        return (
          bytes !== undefined &&
          inertPackageModule(bytes, !bundledFiles.has(target)) &&
          (inputs[target]?.imports ?? []).every(
            (edge) =>
              (edge.path === "<runtime>" && edge.external && !edge.original) ||
              generatedInputs.has(edge.path) ||
              (!edge.external && inert(edge.path))
          )
        );
      };
      if (
        !bundled ||
        ![...roots].every(inert) ||
        !inert(bundledNamespace + ":" + file)
      )
        throw new Error(
          `Cannot evaluate shared SSR CSS dependency ${file} across bundled and external initializers (${bundled?.importer ?? sources.hostFiles.get(file)} and ${[...roots].join(", ")})`
        );
    }
    if (options.readBundledSource) {
      for (const file of verifyBundled) {
        const host = await options.readBundledSource(file);
        if (host?.trim() !== sources.roleSources.get(file)?.trim())
          throw new Error(
            `Cannot verify the bundled source of shared SSR CSS dependency ${file}`
          );
      }
    }
  }
  for (const [id, { file }] of bundledFiles)
    if (inputs?.[id]) dataFiles.set(id, { file, key: id, attributes: {} });
  const selectedSources = [...sources.entries()];
  const graphCwd = childBuildOptions?.absWorkingDir ?? cwd;
  const graphFiles = getWatchFiles(
    graphCwd,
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
  const proof = resolution?.finish(
    authorMetafile,
    sources.fileScopeRuntime,
    nativeGraph,
    babelChildren
  );
  const packageResults = new Map<
    string,
    NonNullable<typeof proof>["records"][number]["result"]
  >();
  for (const { request, result } of proof?.records ?? []) {
    packageResults.set(mappedRequestKey(request.specifier, request), result);
  }
  // Keep the spelling of a selected file link as an invalidation input.
  // The completed edge supplies the target for the publication check.
  const configDirectories = new Set<string>();
  for (const [issuer, input] of Object.entries(authorMetafile?.inputs ?? {})) {
    for (const edge of input.imports) {
      if (edge.external || !edge.original) continue;
      const key = edgeKey(
        bundledFiles.get(issuer)?.file ?? resolve(graphCwd, issuer),
        edge.kind,
        edge.original,
        edge.with
      );
      const loaded = dataFiles.get(edge.path);
      const resolveDir = nativeConfigEdges.get(key);
      if (resolveDir) {
        if (loaded && isScriptLoader(loaded.supplied?.loader))
          configDirectories.add(dirname(loaded.file));
        // Bare imports can use paths/baseUrl from the issuer even for stdin.
        if (!isAbsolute(edge.original) && !/^\.{1,2}[/\\]/.test(edge.original))
          configDirectories.add(resolveDir);
      }
      const packages = pendingPackages.get(key);
      if (packages) {
        const file = dataFiles.get(edge.path);
        if (file !== null)
          for (const [id, pkg] of packages) {
            const target = file?.file ?? resolve(graphCwd, edge.path);
            const suffix = file?.suffix ?? "";
            const record = packageResults.get(id);
            const expected =
              record?.path === target && record.suffix === suffix
                ? record
                : undefined;
            if (packages.size > 1 && record && !expected) continue;
            // With multiple real resolveDirs and no resolution proof, the
            // metafile cannot pair an invocation with a target. Keep the actual
            // manifests stable instead of authorizing a changed one via a peer.
            pkg.receipt.adopt(
              packages.size > 1 && !expected
                ? undefined
                : () =>
                    selectedPackageFileMatches(
                      childBuildOptions!,
                      pkg.args,
                      target,
                      suffix,
                      expected
                    )
            );
          }
      }
      const data = dataFiles.get(edge.path);
      if (data === null) continue;
      const target = data?.file ?? resolve(graphCwd, edge.path);
      const sample = relativeEdges.get(key);
      if (!sample) continue;
      let lexical = sample.file;
      if (data?.suffix && edge.original.endsWith(data.suffix))
        lexical = lexical.slice(0, -data.suffix.length);
      if (!lexical || !graphPaths.has(target)) continue;
      const physical = await relativeTargets.get(lexical);
      // A stable winning file does not imply a stable extensionless request.
      // Recheck only completed native selections missing a cache manifest.
      if (sample.nativeWinner && sample.atTerminal && physical === target) {
        // Watch the request directory even when the file winner lives in
        // a subdirectory. A sibling can replace an index or extension.
        const request = internalStripStaticCssEvalRequestQuery(
          sample.request.path
        );
        if (!extname(request)) {
          watchDirs.add(dirname(resolve(sample.request.resolveDir, request)));
          // An earlier extension can also appear beside the selected index.
          watchDirs.add(dirname(lexical));
        }
        if (!cache || !proof)
          observation.observeResolution(lexical, () =>
            selectedPackageFileMatches(
              { ...childBuildOptions!, preserveSymlinks: true },
              sample.request,
              lexical,
              data?.suffix ?? ""
            )
          );
      }
      if (lexical === target) continue;
      // A preliminary match can invalidate even if an opaque resolver selected
      // the same file. Only terminal fallthrough can recover a mismatched sample.
      if (physical !== target) {
        if (!sample.atTerminal) continue;
        const current = await fs.promises
          .realpath(lexical)
          .catch(() => undefined);
        if (current !== target) {
          // A substituted extension or directory entry can have another lexical
          // winner. Only adopt this spelling when the stock file resolver selects it.
          if (
            !physical ||
            !(await selectedPackageFileMatches(
              { ...childBuildOptions!, preserveSymlinks: true },
              sample.request,
              lexical,
              data?.suffix ?? ""
            ))
          )
            continue;
        }
      }
      packageWatchFiles.add(lexical);
      await observation.observeSelection(lexical, target);
    }
  }
  if (implicitConfig)
    for (const directory of configDirectories)
      await implicitConfig(directory, "select");
  for (const adopt of selectedInputs) adopt();
  for (const [mapping, target] of mappedLinks)
    await observation.observeSelection(mapping, target);
  return {
    source: compiledSource,
    cssScopeOrigins: [
      ...new Map(
        cssScopeOrigins.map((entry) => [JSON.stringify(entry), entry])
      ).values()
    ].sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right))
    ),
    resolutions: cache ? proof : undefined,
    consultedHost,
    pluginWatchFiles: [...pluginWatchFiles],
    watchDirs: [...watchDirs],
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
