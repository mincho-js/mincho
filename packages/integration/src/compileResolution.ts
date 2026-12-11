import { parseSync, traverse, types as t } from "@babel/core";
import { cacheDigest } from "./compilationInputs.js";
import { effectiveLoader } from "./scriptLoaders.js";
import Module, { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
  sep
} from "node:path";
import defaultEsbuild, {
  type BuildOptions,
  type PluginBuild,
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
  | "define"
  | "esbuild"
  | "externals"
  | "filePath"
  | "format"
  | "loader"
  | "plugins"
  | "resolveHostPackage"
  | "resolveOnlyBundled"
  | "scriptOptions"
  | "readFile"
  | "readFileBytes"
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
  readonly nativeGraph?: string;
  /** Winning requests whose checked local graph was delegated to the Babel loader. */
  readonly babelChildren?: Record<string, string>;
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

function requiresChildScriptTransform(options: BuildOptions): boolean {
  return Boolean(
    options.drop?.length ||
    options.dropLabels?.length ||
    options.mangleProps ||
    options.pure?.length
  );
}

// An external data module only works if the output keeps its import attribute.
// Leave target-dependent lowering to esbuild unless the caller forces support.
function preservesImportAttributes(
  options: BuildOptions,
  kind: OnResolveArgs["kind"]
) {
  const latest = [options.target ?? []]
    .flat()
    .every((target) => target === "esnext");
  return (
    (options.supported?.["import-attributes"] ?? latest) &&
    (kind !== "dynamic-import" ||
      (options.supported?.["dynamic-import"] ?? latest))
  );
}

/** Compilation and proof replay must use the same native resolver settings. */
export function compilationResolutionOptions(
  options: ResolverOptions
): BuildOptions {
  // Standalone CommonJS and external SSR packages have a Node consumer. The implicit
  // "module" condition otherwise wins before both import and require. An SDK
  // or an explicit host mapping supplies a bundler resolution contract.
  const launch =
    !options.esbuild &&
    (options.resolveOnlyBundled ||
      (!options.plugins?.length && !options.resolveHostPackage)) &&
    !options.resolvedImports &&
    options.format !== "esm"
      ? nodeLaunch()
      : undefined;
  return {
    absWorkingDir: options.cwd ?? process.cwd(),
    platform: "node",
    ...(launch?.known && { conditions: launch.conditions }),
    // Preserve unspecified native defaults if a wrapper changes the platform.
    ...(options.format || isNativeChildCompiler(options)
      ? { format: options.format ?? "cjs" }
      : {}),
    external: [
      "@vanilla-extract",
      "@mincho-js/css",
      ...(options.externals ?? [])
    ],
    ...(options.define && { define: options.define }),
    ...options.scriptOptions,
    alias: options.alias,
    loader: options.loader
  };
}

export function mappedRequestKey(
  path: string,
  request: Pick<OnResolveArgs, "kind"> &
    Partial<
      Pick<OnResolveArgs, "importer" | "resolveDir" | "namespace" | "with">
    >
): string {
  return JSON.stringify([
    request.importer,
    request.resolveDir ?? "",
    request.namespace ?? "",
    request.kind,
    path,
    Object.entries(request.with ?? {}).sort(([a], [b]) => a.localeCompare(b))
  ]);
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

type IssuerPnpApi = {
  resolveToUnqualified(name: string, issuer: string): string | null;
  resolveRequest(name: string, issuer: string): string | null;
};
export const issuerPnpApi = (issuer: string) =>
  (
    Module as typeof Module & {
      findPnpApi?(issuer: string): IssuerPnpApi | null;
    }
  ).findPnpApi?.(issuer);

export const unknownFileScopeLaunch =
  "Mincho cannot determine the active Node export conditions for an automatic fileScope mapping. Keep NODE_OPTIONS stable in the compiler process and pass options with opaque quoting as discrete Node CLI arguments.";

let observedLaunchConditions: string | undefined;
let observedDependencySymlinks: boolean | undefined;
let observedDefaultModule: boolean | undefined;

// Node tokenizes NODE_OPTIONS before execArgv. Accept ordinary tokens and
// double-quoted segments; an unfamiliar escape cannot establish a native edge.
function nodeLaunch() {
  const env = process.env.NODE_OPTIONS ?? "";
  const args: string[] = [];
  if (env) {
    let word = "",
      quoted = false;
    for (const char of env) {
      if (char === "\\") return { known: false, conditions: [] };
      if (char === '"') quoted = !quoted;
      else if (/\s/.test(char) && !quoted) {
        if (word) args.push(word);
        word = "";
      } else word += char;
    }
    if (quoted) return { known: false, conditions: [] };
    if (word) args.push(word);
  }
  const { values, tokens } = parseArgs({
    tokens: true,
    args: [...args, ...process.execArgv],
    strict: false,
    allowPositionals: true,
    allowNegative: true,
    options: {
      conditions: { type: "string", short: "C", multiple: true },
      "experimental-default-type": { type: "string" },
      experimental_default_type: { type: "string" },
      addons: { type: "boolean", default: true },
      no_addons: { type: "boolean" },
      eval: { type: "string", short: "e" },
      print: { type: "string", short: "p" }
    }
  });
  // parseArgs preserves the launched order of both accepted Node spellings.
  let addons = true;
  let preserveSymlinks = false;
  for (const token of tokens) {
    if (
      token.kind === "option" &&
      /^(?:no[-_])?preserve[-_]symlinks$/.test(token.rawName.slice(2))
    )
      preserveSymlinks = !token.rawName.slice(2).startsWith("no");
    if (
      token.kind === "option" &&
      (token.name === "addons" ||
        token.name === "no_addons" ||
        token.name === "no-addons")
    )
      addons = token.rawName === "--addons";
  }
  const conditions = [
    ...(addons ? ["node-addons"] : []),
    ...(process.features.require_module ? ["module-sync"] : []),
    ...(values.conditions ?? []).filter(
      (v): v is string => typeof v === "string"
    )
  ];
  // Node keeps its initial export conditions. Edits before our first
  // observation are indistinguishable from the original launch.
  const signature = JSON.stringify([...new Set(conditions)].sort());
  observedLaunchConditions ??= signature;
  observedDependencySymlinks ??= preserveSymlinks;
  const defaultModule =
    values["experimental-default-type"] === "module" ||
    values.experimental_default_type === "module";
  observedDefaultModule ??= defaultModule;
  return {
    known: observedLaunchConditions === signature,
    conditions,
    defaultModule:
      observedDefaultModule === defaultModule ? defaultModule : undefined,
    preserveSymlinks:
      observedDependencySymlinks === preserveSymlinks
        ? preserveSymlinks
        : undefined
  };
}

// Probe the package export without the child compiler's external rule or host
// redirects. No module is loaded. The result may preserve an ESM external,
// but cannot grant the CommonJS evaluator a producer facade.
async function nativeFileScopeTargets(
  build: Parameters<Plugin["setup"]>[0],
  args: OnResolveArgs,
  nodeDefaults: boolean,
  launchOptions: ReturnType<typeof nodeLaunch>
) {
  const targets: { imported?: string; required?: string } = {};
  const launch = nodeDefaults ? launchOptions : undefined;
  const pnp = nodeDefaults && issuerPnpApi(args.importer);
  // The issuer's PnP require selection does not depend on this approximation.
  if (pnp) {
    try {
      targets.required =
        pnp.resolveRequest(args.path, args.importer) ?? undefined;
    } catch {
      /* No independently selected require target. */
    }
  }
  if (launch && !launch.known) return targets;
  const conditions = launch?.conditions ?? build.initialOptions.conditions;
  await build.esbuild.build({
    platform: "node",
    absWorkingDir: args.resolveDir,
    // An explicit conditions list suppresses esbuild's automatic "module"
    // condition; the native Node import and the bundler can select different
    // public files from the same conditional export.
    conditions,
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
            const select = async (kind: OnResolveArgs["kind"]) => {
              const result = await probe.resolve(args.path, {
                importer: args.importer,
                resolveDir: args.resolveDir,
                kind,
                namespace: "file"
              });
              if (
                !result.errors.length &&
                !result.external &&
                result.namespace === "file"
              )
                return result.path;
            };
            // Both Node condition sets share one isolated native context. A
            // child-specific "module" condition must never classify a require target.
            const selected = select(args.kind);
            [targets.imported, targets.required] = await Promise.all([
              selected,
              nodeDefaults && !pnp
                ? args.kind === "require-call"
                  ? selected
                  : select("require-call")
                : targets.required
            ]);
          });
        }
      }
    ]
  });
  return targets;
}

/** The independent inject must name the issuer's current public require implementation. */
export async function isInjectedFileScopeRuntime(
  build: Parameters<Plugin["setup"]>[0],
  importer: string,
  target: string
): Promise<boolean | undefined> {
  const args: OnResolveArgs = {
    path: "@vanilla-extract/css/fileScope",
    importer,
    resolveDir: dirname(importer),
    namespace: "file",
    kind: "require-call",
    with: {},
    pluginData: undefined
  };
  const launch = nodeLaunch();
  const { required } = await nativeFileScopeTargets(build, args, true, launch);
  if (!launch.known && required === undefined) return undefined;
  return required === target;
}

function* packageScopeDirectories(file: string) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (basename(dir) === "node_modules") break;
    yield dir;
    if (dir === dirname(dir)) break;
  }
}

// These candidates identify inputs for watches and publication. The native resolver decides whether
// the export selects the mapped file. Resolve the package from the issuer, even
// if its exported file is under a nested package scope or is itself a symlink.
export async function issuerPackageManifest(
  issuer: string,
  name: string,
  candidates?: Map<string, string | null | undefined>,
  readCandidate?: (file: string) => Promise<Buffer | undefined>
): Promise<string | undefined> {
  const pnp = issuerPnpApi(issuer);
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
  for (const dir of packageScopeDirectories(issuer)) {
    const file = join(dir, "package.json");
    const bytes = readCandidate
      ? (await readCandidate(file))?.toString("utf8")
      : await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR")
            candidates?.set(file, null);
          return undefined;
        });
    if (bytes !== undefined) {
      candidates?.set(file, cacheDigest(bytes));
      try {
        const pkg = JSON.parse(bytes.replace(/^\uFEFF/, ""));
        if (pkg.name === name && pkg.exports) return file;
      } catch {
        /* Native resolution supplies any diagnostic. */
      }
      break;
    }
  }
  for (const dir of createRequire(issuer).resolve.paths(name) ?? []) {
    const file = join(dir, name, "package.json");
    if (readCandidate) {
      if ((await readCandidate(file)) !== undefined) return file;
      continue;
    }
    try {
      if ((await stat(file)).isFile()) return file;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") candidates?.set(file, null);
    }
  }
}

// A changed package lookup hint only matters if replaying the actual stock
// file edge selects differently. The completed metafile supplies its winner.
export async function selectedPackageFileMatches(
  initialOptions: BuildOptions,
  request: OnResolveArgs,
  target: string,
  suffix: string,
  expected?: ResolutionIdentity
): Promise<boolean> {
  let probe!: Parameters<Plugin["setup"]>[0];
  const context = await defaultEsbuild.context({
    ...initialOptions,
    stdin: { contents: "" },
    write: false,
    logLevel: "silent",
    plugins: [
      {
        name: "mincho:recheck-package-file",
        setup(build) {
          probe = build;
        }
      }
    ]
  });
  try {
    const {
      path,
      kind,
      importer,
      resolveDir,
      namespace,
      with: attributes
    } = request;
    const selected = await probe.resolve(path, {
      kind,
      importer,
      resolveDir,
      namespace,
      with: attributes
    });
    if (expected)
      return (
        JSON.stringify(await resolutionIdentity(selected)) ===
        JSON.stringify(expected)
      );
    return (
      !selected.errors.length &&
      !selected.external &&
      selected.namespace === "file" &&
      selected.path === target &&
      selected.suffix === suffix
    );
  } finally {
    await context.dispose();
  }
}

let textCapability: Promise<boolean> | undefined;
function supportsNativeText(): Promise<boolean> {
  if (textCapability) return textCapability;
  const sample =
    'export { default } from "data:text/plain,mincho-text" with { type: "text" };';
  const url = "data:text/javascript," + encodeURIComponent(sample);
  textCapability = import(/* @vite-ignore */ url).then(
    (value) => value.default === "mincho-text",
    () => false
  );
  return textCapability;
}

// Classify the incoming import before sharing a traversal of its backing file.
// A JSON or text leaf may share a filename with an import that needs esbuild.
function mappedEdgeMode(
  path: string,
  attributes: Record<string, string> | undefined,
  loaders: BuildOptions["loader"],
  readBytes: boolean
): "child" | "script" | "leaf" | "text" {
  const ext = extname(path);
  const chosen = effectiveLoader(path, loaders);
  const loader = chosen === "default" ? effectiveLoader(path) : chosen;
  const configured =
    chosen !== "default" &&
    loaders &&
    Object.keys(loaders).some((key) => path.endsWith(key));
  if (!attributes) return "child";
  const keys = Object.keys(attributes);
  if (keys.length) {
    if (keys.length !== 1 || readBytes) return "child";
    if (attributes.type === "json" && ext === ".json" && loader === "json")
      return "leaf";
    if (attributes.type === "text" && !configured) return "text";
    return "child";
  }
  if (configured && (loader !== "js" || ![".js", ".cjs", ".mjs"].includes(ext)))
    return "child";
  // Native TS stripping and esbuild's TS transform do not accept the same
  // programs. The child owns every script outside the proven JS formats.
  if (ext === ".cjs") return "script";
  if (!ext || ext === ".js" || ext === ".mjs") return "script";
  return "child";
}

function nonDefaultBinding(name: t.Identifier | t.StringLiteral) {
  return (t.isIdentifier(name) ? name.name : name.value) !== "default";
}

function localAttributes(
  node:
    | t.ImportDeclaration
    | t.ExportAllDeclaration
    | t.ExportNamedDeclaration
    | t.ImportExpression
) {
  if (!t.isImportExpression(node)) {
    return Object.fromEntries(
      (node.attributes ?? node.assertions ?? []).map((a) => [
        t.isIdentifier(a.key) ? a.key.name : a.key.value,
        a.value.value
      ])
    );
  }
  if (!node.options) return {};
  if (
    !t.isObjectExpression(node.options) ||
    node.options.properties.length !== 1
  )
    return;
  const [wrapper] = node.options.properties;
  if (
    !t.isObjectProperty(wrapper) ||
    wrapper.computed ||
    !(
      t.isIdentifier(wrapper.key, { name: "with" }) ||
      t.isStringLiteral(wrapper.key, { value: "with" })
    ) ||
    !t.isObjectExpression(wrapper.value)
  )
    return;
  const pairs: [string, string][] = [];
  for (const attr of wrapper.value.properties) {
    if (
      !t.isObjectProperty(attr) ||
      attr.computed ||
      !t.isStringLiteral(attr.value) ||
      !(t.isIdentifier(attr.key) || t.isStringLiteral(attr.key))
    )
      return;
    pairs.push([
      t.isIdentifier(attr.key) ? attr.key.name : attr.key.value,
      attr.value.value
    ]);
  }
  return Object.fromEntries(pairs);
}

// Only the stock resolver runs here. The original child owns matching host
// callbacks and runs them once if this native optimization declines the edge.
export function localGraphResolver(options: BuildOptions) {
  const contexts = new Map<
    boolean,
    { resolve: PluginBuild["resolve"]; dispose(): Promise<void> }
  >();
  return {
    async select(
      request: string,
      issuer: string,
      kind: OnResolveArgs["kind"],
      attributes: Record<string, string> = {},
      preserveSymlinks = !!options.preserveSymlinks
    ) {
      let probe = contexts.get(preserveSymlinks);
      if (!probe) {
        let resolve!: PluginBuild["resolve"];
        const ctx = await defaultEsbuild.context({
          ...options,
          entryPoints: undefined,
          stdin: { contents: "" },
          preserveSymlinks,
          write: false,
          plugins: [
            {
              name: "mincho:local-edge-selection",
              setup(build) {
                resolve = build.resolve;
              }
            }
          ]
        });
        probe = { resolve, dispose: () => ctx.dispose() };
        contexts.set(preserveSymlinks, probe);
      }
      return probe.resolve(request, {
        kind,
        with: attributes,
        importer: issuer,
        namespace: "file",
        resolveDir: dirname(issuer)
      });
    },
    dispose: () =>
      Promise.all([...contexts.values()].map((ctx) => ctx.dispose()))
  };
}

const parseBanner = (js: string) =>
  parseSync(js, { babelrc: false, configFile: false, sourceType: "module" })
    ?.program;
let createRequireBanner: t.Program | undefined;

// Native dependencies initialize before the banner. For the known Node shim,
// the graph walk checks whether a dependency can observe either local binding.
function independentBannerBindings(
  js: string
): ReadonlySet<string> | undefined {
  try {
    const program = parseBanner(js);
    if (!program) return;
    if (
      !program.body.length &&
      !program.directives.length &&
      !program.interpreter
    )
      return new Set();
    createRequireBanner ??= parseBanner(
      'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);'
    );
    if (
      createRequireBanner &&
      t.isNodesEquivalent(program, createRequireBanner)
    )
      return new Set(["createRequire", "require"]);
  } catch {
    // A banner can also be a fragment. Keep unproved setup in the child.
  }
}

// CommonJS exports its namespace as a unit. Check local tree shaking with
// the active compiler on the very bytes we watch, without executing a module
// or invoking another build's resolve/load hooks.
async function sameCommonJsCallOutput(build: PluginBuild, source: string) {
  const options = build.initialOptions;
  const print = (ignoreAnnotations: boolean) =>
    build.esbuild.transform(source, {
      platform: "node",
      format: "cjs",
      target: options.target,
      supported: options.supported,
      tsconfigRaw: options.tsconfigRaw,
      treeShaking: options.treeShaking ?? true,
      minify: options.minify,
      minifySyntax: options.minifySyntax,
      minifyIdentifiers: options.minifyIdentifiers,
      // Omit printed PURE markers when comparing the executable code.
      minifyWhitespace: true,
      keepNames: options.keepNames,
      ignoreAnnotations
    });
  const [honored, ignored] = await Promise.all([print(false), print(true)]);
  return honored.code === ignored.code;
}

async function mappedLocalImports(
  entry: string,
  options: BuildOptions,
  resolveLocal: ReturnType<typeof localGraphResolver>["select"],
  readBytes: boolean,
  launch: ReturnType<typeof nodeLaunch>,
  keepsCommonJsCalls: (source: string) => Promise<boolean>,
  hostHook?: (kind: "resolve" | "load", path: string) => boolean
) {
  const preserveNativeLinks = launch.preserveSymlinks !== false;
  const watchDirs = new Set<string>();
  const links = new Map<string, string>();
  const files = new Map<string, string | null | undefined>();
  const scripts = new Set([entry]);
  const leaves = new Set<string>();
  const scriptFiles: string[] = [];
  const esmBindingTargets = new Set<string>();
  // Reading package metadata is not a visit to an imported module. Even the
  // same file must reach the load-ownership check on its incoming edge.
  const visited = new Set<string>();
  const admitted = new Set([entry]);
  function admit(file: string) {
    if (admitted.has(file)) return true;
    if (admitted.size === 128) return false;
    admitted.add(file);
    return true;
  }
  let remaining = 1024 * 1024;
  async function boundedBytes(file: string) {
    const info = await stat(file);
    if (!info.isFile()) {
      files.set(file, undefined);
      throw new Error("Unsupported native graph input");
    }
    if (info.size > remaining)
      throw new Error("Native graph byte budget exceeded");
    const bytes = await readFile(file);
    if (bytes.length > remaining)
      throw new Error("Native graph byte budget exceeded");
    remaining -= bytes.length;
    files.set(file, cacheDigest(bytes));
    return bytes;
  }
  const manifests = new Map<string, Buffer | undefined>();
  async function manifestBytes(file: string) {
    if (manifests.has(file)) return manifests.get(file);
    if (!admit(file)) throw new Error("Native graph path budget exceeded");
    try {
      const bytes = await boundedBytes(file);
      manifests.set(file, bytes);
      return bytes;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      manifests.set(file, undefined);
      files.set(file, null);
    }
  }
  const banner = options.banner?.js;
  const bannerBindings = banner ? independentBannerBindings(banner) : undefined;
  let needsChild = !!banner && !bannerBindings;
  // Node imposes the nearest explicit package type even when this script has
  // no require calls. Cache manifest lookup across scripts in this traversal.
  const packageTypes = new Map<
    string,
    "module" | "commonjs" | "unspecified" | null
  >();
  async function packageType(file: string) {
    for (const dir of packageScopeDirectories(file)) {
      const manifest = join(dir, "package.json");
      let type = packageTypes.get(manifest);
      if (type === undefined) {
        const bytes = await manifestBytes(manifest);
        if (!bytes) type = null;
        else {
          const parsed: unknown = JSON.parse(
            bytes.toString("utf8").replace(/^\uFEFF/, "")
          ).type;
          type =
            parsed === "commonjs" || parsed === "module"
              ? parsed
              : "unspecified";
        }
        packageTypes.set(manifest, type);
      }
      if (type !== null) return type;
    }
    return "unspecified";
  }
  async function scriptFormat(file: string) {
    const ext = extname(file);
    return ext === ".cjs"
      ? "commonjs"
      : ext === ".mjs"
        ? "module"
        : packageType(file);
  }
  // An unconditional public export has the same import/require target. Ask
  // the issuer for its actual file; let the child handle conditional, legacy
  // and pattern exports whose Node import edge this proof cannot establish.
  async function bareTarget(spec: string, issuer: string, commonjs: boolean) {
    const name = spec
      .split("/")
      .slice(0, spec.startsWith("@") ? 2 : 1)
      .join("/");
    const manifest = await issuerPackageManifest(
      issuer,
      name,
      undefined,
      manifestBytes
    );
    if (!manifest) return;
    const bytes = await manifestBytes(manifest);
    if (!bytes) return;
    const target = createRequire(issuer).resolve(spec);
    const exports = JSON.parse(
      bytes.toString("utf8").replace(/^\uFEFF/, "")
    ).exports;
    const subpath = spec.slice(name.length + 1);
    if (commonjs) {
      // Without an exports map Node probes the bare subpath just like a
      // relative require. A preferred extension can appear beside the winner.
      if (exports == null && subpath) {
        const candidate = resolve(dirname(manifest), subpath);
        watchDirs.add(dirname(candidate));
        if (target.startsWith(candidate + sep)) {
          watchDirs.add(candidate);
          await manifestBytes(join(candidate, "package.json"));
        }
      }
      return target;
    }
    const key = "." + spec.slice(name.length);
    const entry =
      typeof exports === "string" && key === "." ? exports : exports?.[key];
    if (typeof entry !== "string" || !entry.startsWith("./")) return;
    if (
      new URL(entry, pathToFileURL(manifest)).href !==
      pathToFileURL(target).href
    )
      return;
    return target;
  }

  // Visit scripts first so a second incoming script edge can promote a leaf
  // before its bytes are read. Both kinds share the same bounds and receipts.
  while ((scripts.size || leaves.size) && !needsChild) {
    const parse = scripts.size > 0;
    const pending = parse ? scripts : leaves;
    const path = pending.values().next().value!;
    pending.delete(path);
    visited.add(path);
    try {
      if (hostHook?.("load", path)) {
        needsChild = true;
        break;
      }
      const target = await realpath(path);
      if (target !== path) links.set(path, target);
      if (
        (parse && dirname(target) !== dirname(path)) ||
        (preserveNativeLinks && target !== path)
      ) {
        needsChild = true;
        break;
      }
      if (!parse && typeof files.get(path) === "string") continue;
      const bytes = await boundedBytes(path);
      if (!parse) continue;
      scriptFiles.push(target);
      const source = bytes.toString("utf8");
      const ast = parseSync(source, {
        babelrc: false,
        configFile: false,
        sourceType: "unambiguous",
        parserOpts: {
          createImportExpressions: true,
          allowReturnOutsideFunction: /\.c[jt]s$/.test(path),
          plugins: /[.][cm]?ts$/.test(path) ? ["typescript"] : []
        }
      });
      if (!ast) {
        needsChild = true;
        break;
      }
      const explicitFormat = await scriptFormat(path);
      const comments = options.ignoreAnnotations ? undefined : ast.comments;
      if (
        comments?.some((c) => /[@#]__NO_SIDE_EFFECTS__/.test(c.value)) ||
        (comments?.some((c) => /[@#]__PURE__/.test(c.value)) &&
          (ast.program.sourceType !== "script" ||
            explicitFormat === "module" ||
            (explicitFormat === "unspecified" &&
              launch.defaultModule !== false) ||
            !(await keepsCommonJsCalls(source))))
      ) {
        needsChild = true;
        break;
      }
      if (
        // Untyped .js can be interpreted as CJS when syntax detection is
        // disabled. Only an explicit ESM format guarantees this source loads.
        explicitFormat !== "module" &&
        ast.program.sourceType === "module"
      ) {
        needsChild = true;
        break;
      }
      let checkText = false;
      const enqueue = (
        local: string,
        attrs: Record<string, string> | undefined,
        requiresEsm = false
      ) => {
        const mode = mappedEdgeMode(local, attrs, options.loader, readBytes);
        if (mode === "text") checkText = true;
        if (mode === "child" || !admit(local)) {
          needsChild = true;
          return;
        }
        if (requiresEsm && mode === "script") esmBindingTargets.add(local);
        if (!visited.has(local)) {
          if (mode === "script") {
            leaves.delete(local);
            scripts.add(local);
          } else if (!scripts.has(local)) leaves.add(local);
        }
      };
      const imports = new Map<
        string,
        {
          spec: string;
          url?: URL;
          kind: OnResolveArgs["kind"];
          attrs: Record<string, string> | undefined;
          requiresEsm: boolean;
        }
      >();
      let checkRequire = false;
      t.traverseFast(ast.program, (node) => {
        if (
          t.isCallExpression(node) &&
          t.isIdentifier(node.callee, { name: "require" })
        ) {
          checkRequire = true;
          // The require check below proves that esbuild resolves these calls
          // inside the bundle. Their callee never reads a banner binding.
          if (
            bannerBindings?.size &&
            node.arguments.length === 1 &&
            t.isStringLiteral(node.arguments[0]) &&
            !Module.isBuiltin(node.arguments[0].value)
          )
            return t.traverseFast.skip;
        }
        // A matching identifier or direct eval may read the banner's scope.
        if (
          bannerBindings?.size &&
          t.isIdentifier(node) &&
          (bannerBindings.has(node.name) || node.name === "eval")
        ) {
          needsChild = true;
          return t.traverseFast.stop;
        }
        if (
          needsChild ||
          !(
            t.isImportDeclaration(node) ||
            t.isExportAllDeclaration(node) ||
            t.isExportNamedDeclaration(node) ||
            t.isImportExpression(node)
          )
        )
          return;
        if (
          (t.isImportDeclaration(node) && node.importKind === "type") ||
          ((t.isExportNamedDeclaration(node) ||
            t.isExportAllDeclaration(node)) &&
            node.exportKind === "type")
        )
          return;
        const spec = node.source;
        if (!spec) return;
        if (!t.isStringLiteral(spec)) {
          needsChild = true;
          return;
        }
        if (hostHook?.("resolve", spec.value)) {
          needsChild = true;
          return;
        }
        if (Module.isBuiltin(spec.value) && !options.alias) return;
        const kind = t.isImportExpression(node)
          ? "dynamic-import"
          : "import-statement";
        const attrs = localAttributes(node);
        const key = JSON.stringify([spec.value, kind, attrs]);
        const requiresEsm =
          imports.get(key)?.requiresEsm ||
          t.isExportAllDeclaration(node) ||
          t.isImportExpression(node) ||
          (t.isImportDeclaration(node) &&
            node.specifiers.some(
              (s) =>
                t.isImportNamespaceSpecifier(s) ||
                (t.isImportSpecifier(s) && nonDefaultBinding(s.imported))
            )) ||
          (t.isExportNamedDeclaration(node) &&
            node.specifiers.some(
              (s) =>
                t.isExportNamespaceSpecifier(s) ||
                (t.isExportSpecifier(s) && nonDefaultBinding(s.local))
            ));
        imports.set(key, {
          requiresEsm,
          spec: spec.value,
          url:
            /^(?:\.{1,2}\/|file:)/.test(spec.value) || isAbsolute(spec.value)
              ? new URL(spec.value, pathToFileURL(path))
              : undefined,
          kind,
          attrs
        });
        if (imports.size > 128) needsChild = true;
      });
      for (const { spec, url, kind, attrs, requiresEsm } of imports.values()) {
        if (needsChild) break;
        if (spec.startsWith("file:") && url) {
          enqueue(fileURLToPath(url), attrs, requiresEsm);
          continue;
        }
        // A bare external executes from the eventual output, while a native URL
        // would execute it from this source. Only builtins are issuer-independent.
        const selected = await resolveLocal(spec, path, kind, attrs);
        if (
          Module.isBuiltin(spec) &&
          !selected.errors.length &&
          selected.external &&
          selected.path === spec &&
          !selected.suffix
        )
          continue;
        if (
          selected.errors.length ||
          selected.external ||
          selected.namespace !== "file" ||
          selected.suffix !== (url ? url.search + url.hash : "") ||
          (!selected.sideEffects &&
            !options.ignoreAnnotations &&
            kind === "import-statement")
        ) {
          needsChild = true;
          break;
        }
        const local = url
          ? fileURLToPath(url)
          : await bareTarget(spec, path, false);
        if (
          !local ||
          (await realpath(local).catch(() => undefined)) !== selected.path
        ) {
          needsChild = true;
          break;
        }
        if (!options.ignoreAnnotations && kind === "import-statement")
          await packageType(local);
        enqueue(local, attrs, requiresEsm);
      }
      if (!needsChild && checkText && !(await supportsNativeText()))
        needsChild = true;
      if (!needsChild && checkRequire) {
        const esm =
          /\.m[jt]s$/.test(path) ||
          (!/\.c[jt]s$/.test(path) && ast.program.sourceType === "module");
        const requires = new Set<string>();
        let freeRequire = false;
        traverse(ast, {
          CallExpression(call) {
            const {
              callee,
              arguments: [spec]
            } = call.node;
            if (
              !t.isIdentifier(callee, { name: "require" }) ||
              call.scope.getBinding("require")
            )
              return;
            freeRequire = true;
            if (esm || !t.isStringLiteral(spec)) needsChild = true;
            else if (
              !Module.isBuiltin(spec.value) ||
              options.alias ||
              hostHook?.("resolve", spec.value)
            ) {
              requires.add(spec.value);
              if (requires.size > 128) needsChild = true;
            }
            if (needsChild) call.stop();
          }
        });
        if (
          freeRequire &&
          (explicitFormat === "module" ||
            (explicitFormat === "unspecified" &&
              launch.defaultModule !== false))
        )
          needsChild = true;
        const issuer = requires.size ? createRequire(path) : undefined;
        for (const spec of requires) {
          if (needsChild) break;
          if (hostHook?.("resolve", spec)) {
            needsChild = true;
            break;
          }
          const relative = /^\.{1,2}[/\\]/.test(spec) || isAbsolute(spec);
          const lexical = resolve(dirname(path), spec);
          // Directory membership can change the winner without modifying its bytes.
          if (relative && !extname(lexical)) watchDirs.add(dirname(lexical));
          const selected = await resolveLocal(spec, path, "require-call");
          if (
            Module.isBuiltin(spec) &&
            !selected.errors.length &&
            selected.external &&
            selected.path === spec &&
            !selected.suffix
          )
            continue;
          if (
            selected.errors.length ||
            selected.external ||
            selected.namespace !== "file" ||
            selected.suffix
          ) {
            needsChild = true;
            break;
          }
          const physical = await realpath(selected.path);
          if (
            !process.features.require_module &&
            extname(physical) !== ".json"
          ) {
            const format = await scriptFormat(physical);
            if (
              format === "module" ||
              (format === "unspecified" && launch.defaultModule !== false)
            ) {
              needsChild = true;
              break;
            }
          }
          if (!relative) {
            const local = await bareTarget(spec, path, true);
            if (!local || local !== selected.path) {
              needsChild = true;
              break;
            }
            enqueue(local, extname(local) === ".json" ? { type: "json" } : {});
            continue;
          }
          let spelling = lexical;
          if ((await realpath(lexical).catch(() => undefined)) !== physical) {
            // Extension and directory resolution may itself select a symlink.
            // Let esbuild return the winning spelling without canonicalizing it.
            const logical = await resolveLocal(
              spec,
              path,
              "require-call",
              {},
              true
            );
            if (
              logical.errors.length ||
              logical.external ||
              logical.namespace !== "file" ||
              (await realpath(logical.path).catch(() => undefined)) !== physical
            ) {
              needsChild = true;
              break;
            }
            if (
              extname(lexical) &&
              !(await lstat(lexical).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") throw error;
              }))
            ) {
              if (!admit(lexical)) {
                needsChild = true;
                break;
              }
              files.set(lexical, null);
            }
            spelling = logical.path;
            if (spelling.startsWith(lexical + sep)) {
              watchDirs.add(lexical);
              // Nested directory entry selection can consult additional manifests.
              if (dirname(spelling) !== lexical) {
                needsChild = true;
                break;
              }
              await manifestBytes(join(lexical, "package.json"));
            }
          }
          if (preserveNativeLinks && spelling !== physical) {
            needsChild = true;
            break;
          }
          links.set(spelling, physical);
          const local = issuer!.resolve(spec);
          if (local !== selected.path) {
            needsChild = true;
            break;
          }
          enqueue(local, extname(local) === ".json" ? { type: "json" } : {});
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!files.has(path) && (code === "ENOENT" || code === "ENOTDIR"))
        files.set(path, null);
      needsChild = true;
    }
  }
  // Named bindings and namespace properties can differ for a CommonJS leaf.
  // Check their format even when a default or side-effect import visited it first.
  if (!needsChild) {
    for (const file of esmBindingTargets) {
      const format = await scriptFormat(links.get(file) ?? file).catch(
        () => undefined
      );
      if (format !== "module") {
        needsChild = true;
        break;
      }
    }
  }
  return { files, needsChild, links, watchDirs, scriptFiles };
}

export interface MappedScopeSelection {
  result: OnResolveResult;
  publicExport: boolean;
  mapping: string;
  target: string;
  physical: boolean;
  localLinks?: ReadonlyMap<string, string>;
  nativeGraph?: string;
  nativeScripts?: readonly string[];
  freshRuntime?: () => Promise<boolean>;
  adoptInputs: readonly (() => void)[];
  fileScopeRuntime?: string;
}

/** A scoped transform changes graph ownership without changing the resolver's winner. */
export async function babelChildSelection(
  selection: MappedScopeSelection
): Promise<MappedScopeSelection> {
  return {
    ...selection,
    nativeGraph: undefined,
    result: { ...selection.result, path: selection.target, external: false },
    fileScopeRuntime: (await selection.freshRuntime?.())
      ? selection.target
      : undefined
  };
}

function standaloneRolePlugin(options: ResolverOptions): Plugin[] {
  if (
    options.esbuild ||
    options.resolveHostPackage ||
    options.resolveOnlyBundled ||
    options.plugins?.length ||
    options.format === "esm"
  )
    return [];
  return [
    {
      name: "mincho:bundled-variant-role",
      setup(build) {
        const conditions = build.initialOptions.conditions;
        if (!conditions || conditions.includes("module")) return;
        // A bundled recipe imports its own private implementation with the
        // bundler's module condition. Public Node import/require edges retain
        // the launch conditions of their runtime consumer.
        build.onResolve(
          { filter: /^#mincho-variant-role$/, namespace: "file" },
          async (args) => {
            const manifest = await issuerPackageManifest(
              args.importer,
              "@mincho-js/css"
            );
            if (!manifest || !args.importer.startsWith(dirname(manifest) + sep))
              return;
            const resolver = localGraphResolver({
              ...build.initialOptions,
              conditions: [...conditions, "module"]
            });
            try {
              const selected = await resolver.select(
                args.path,
                args.importer,
                args.kind,
                args.with
              );
              if (
                !selected.errors.length &&
                !selected.external &&
                selected.namespace === "file" &&
                selected.path.startsWith(dirname(manifest) + sep)
              ) {
                return {
                  path: selected.path,
                  suffix: selected.suffix,
                  sideEffects: selected.sideEffects
                };
              }
            } finally {
              await resolver.dispose();
            }
          }
        );
      }
    }
  ];
}

export function resolvedImportPlugin(
  options: ResolverOptions,
  officialFileScope?: (args: OnResolveArgs) => OnResolveResult | undefined,
  selectMappedScope?: (
    args: OnResolveArgs,
    selection: MappedScopeSelection
  ) => OnResolveResult | undefined | Promise<OnResolveResult | undefined>,
  readers = {
    callerReadsText: !!options.readFile,
    callerReadsBytes: !!options.readFileBytes,
    sessionReadsFiles: false
  },
  prepareConfig?: (
    file: string,
    digest?: string | null
  ) => Promise<{ adopt(): void } | undefined>,
  hostHook?: (kind: "resolve" | "load", path: string) => boolean,
  isOfficialInject?: (path: string) => boolean
): Plugin[] {
  if (!options.resolvedImports) return standaloneRolePlugin(options);
  let launchOptions: ReturnType<typeof nodeLaunch> | undefined;
  async function prepareInputs(
    files: ReadonlyMap<string, string | null | undefined>
  ) {
    const receipts = prepareConfig
      ? await Promise.all(
          [...files].map(([file, digest]) => prepareConfig(file, digest))
        )
      : [];
    return {
      files: [...files.keys()],
      adopt: receipts.flatMap((receipt) => (receipt ? [receipt.adopt] : []))
    };
  }
  async function manifestInputs(issuer: string) {
    const inputs = new Map<string, string | null | undefined>();
    const file = await issuerPackageManifest(
      issuer,
      "@vanilla-extract/css",
      inputs
    );
    if (file && !inputs.has(file)) inputs.set(file, undefined);
    return prepareInputs(inputs);
  }
  async function localInputs(
    path: string,
    buildOptions: BuildOptions,
    launch: ReturnType<typeof nodeLaunch>,
    keepsCommonJsCalls: (source: string) => Promise<boolean>
  ) {
    const resolver = localGraphResolver(buildOptions);
    const graph = await mappedLocalImports(
      path,
      buildOptions,
      resolver.select,
      readers.callerReadsBytes,
      launch,
      keepsCommonJsCalls,
      hostHook
    ).finally(() => resolver.dispose());
    return {
      needsChild: graph.needsChild,
      scriptFiles: graph.scriptFiles,
      links: graph.links,
      watchDirs: [...graph.watchDirs],
      // A public file URL can stay identical while its local dependencies move.
      nativeGraph: graph.needsChild
        ? undefined
        : cacheDigest(
            JSON.stringify([
              [...graph.files].sort(),
              [...graph.links].sort(),
              [...graph.watchDirs].sort()
            ])
          ),
      ...(await prepareInputs(graph.files))
    };
  }

  return [
    {
      name: "mincho:resolved-imports",
      setup(build) {
        // The build's proof probe and emitted edge must select the same target,
        // including when a host mapping points through a symlink.
        const targets = new Map<
          string,
          Promise<{ path: string; physical: boolean }>
        >();
        // The exact host mapping has one target for this API and entry.
        let manifest: ReturnType<typeof manifestInputs> | undefined;
        const requests = new Map<
          string,
          {
            native?: ReturnType<typeof nativeFileScopeTargets>;
            exported?: Promise<boolean>;
          }
        >();
        let localImports: ReturnType<typeof localInputs> | undefined;
        build.onStart(() => {
          manifest = undefined;
          launchOptions = undefined;
          requests.clear();
          localImports = undefined;
          targets.clear();
        });
        build.onResolve({ filter: /.*/ }, async (args) => {
          const mapping = entryImportMapping(options, args);
          if (mapping === undefined) return;
          let target = targets.get(mapping);
          if (!target) {
            target = realpath(mapping).then(
              (path) => ({ path, physical: true }),
              async (e: NodeJS.ErrnoException) => {
                if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
                return {
                  path: join(
                    await canonicalFilePath(dirname(mapping)),
                    basename(mapping)
                  ),
                  physical: false
                };
              }
            );
            targets.set(mapping, target);
          }
          const { path, physical } = await target;
          const scoped = args.path === "@vanilla-extract/css/fileScope";
          const metadata =
            scoped && args.kind !== "require-resolve"
              ? await (manifest ??= manifestInputs(args.importer))
              : undefined;
          let local: Awaited<ReturnType<typeof localInputs>> | undefined;
          const select = (
            result: OnResolveResult,
            publicExport = false,
            runtime = false
          ) => {
            const lexical = resolve(mapping);
            const watchFiles = [
              ...new Set([
                lexical,
                path,
                ...(metadata?.files ?? []),
                ...(local?.links.keys() ?? []),
                ...(local?.links.values() ?? []),
                ...(local?.files ?? [])
              ])
            ];
            const selection = {
              result: result.errors?.length
                ? result
                : { ...result, watchFiles, watchDirs: local?.watchDirs },
              nativeScripts: result.external ? local?.scriptFiles : undefined,
              freshRuntime:
                result.external && local
                  ? async () => path === (await getNativeTargets()).required
                  : undefined,
              localLinks: local?.links,
              nativeGraph: local?.nativeGraph,
              publicExport,
              mapping: lexical,
              target: path,
              physical,
              adoptInputs: [
                ...(metadata?.adopt ?? []),
                ...(local?.adopt ?? [])
              ],
              fileScopeRuntime: runtime ? path : undefined
            };
            return selectMappedScope
              ? selectMappedScope(args, selection)
              : selection.result;
          };
          if (args.kind === "require-resolve")
            return select({ path, external: true });
          if (!scoped) return select({ path });

          const imported =
            args.kind === "import-statement" || args.kind === "dynamic-import";
          const attributed = Object.keys(args.with ?? {}).length > 0;
          const launch = (launchOptions ??= nodeLaunch());
          const mode = mappedEdgeMode(
            path,
            args.with ?? {},
            build.initialOptions.loader,
            readers.callerReadsBytes
          );
          let child =
            imported &&
            (build.initialOptions.format === "esm"
              ? readers.callerReadsText ||
                readers.sessionReadsFiles ||
                build.initialOptions.platform !== "node" ||
                Object.keys(build.initialOptions.define ?? {}).length > 0 ||
                (mode === "script" &&
                  (requiresChildScriptTransform(build.initialOptions) ||
                    (resolve(mapping) !== path &&
                      launch.preserveSymlinks !== false) ||
                    build.initialOptions.inject?.some(
                      (file) => !isOfficialInject?.(file)
                    ))) ||
                (attributed &&
                  (!launch.known ||
                    !preservesImportAttributes(
                      build.initialOptions,
                      args.kind
                    ))) ||
                mode === "child" ||
                (mode === "text" && !(await supportsNativeText()))
              : attributed);
          // Node's resident require selection belongs to its native facade.
          // A fresh child classifies its own require export in the current build.
          const key = mappedRequestKey(args.path, args);
          const request = requests.get(key) ?? {};
          requests.set(key, request);
          const getNativeTargets = () =>
            (request.native ??= nativeFileScopeTargets(
              build,
              args,
              true,
              launch
            ));
          if (
            !launch.known &&
            imported &&
            build.initialOptions.format === "esm" &&
            !attributed
          ) {
            // A reader-backed child only needs the issuer's current require
            // selection. A native ESM edge needs independent import evidence.
            if (!child || !(await getNativeTargets()).required)
              return select({ errors: [{ text: unknownFileScopeLaunch }] });
          }
          let runtime =
            child && !attributed
              ? path === (await getNativeTargets()).required
              : isRuntimeFileScope(args, path);
          if (runtime) {
            if (!child && !attributed) {
              const facade = officialFileScope?.(args);
              if (facade) return select(facade);
              if (!imported) return select({ path, external: true });
            }
          } else {
            if (!imported || build.initialOptions.format !== "esm")
              return select({ path });
            request.exported ??= (async () =>
              path === (await getNativeTargets()).imported ||
              path ===
                (await nativeFileScopeTargets(build, args, false, launch))
                  .imported)();
            if (!(await request.exported)) return select({ path });
          }
          if (
            !child &&
            imported &&
            build.initialOptions.format === "esm" &&
            mode === "script"
          ) {
            local = await (localImports ??= localInputs(
              path,
              build.initialOptions,
              launch,
              async (source) => {
                if (!runtime) return false;
                const { imported, required } = await getNativeTargets();
                return (
                  imported === path &&
                  required === path &&
                  sameCommonJsCallOutput(build, source)
                );
              }
            ));
            child = local.needsChild;
            if (child) runtime = path === (await getNativeTargets()).required;
          }
          return child
            ? select({ path }, true, runtime && !attributed)
            : select({ path: pathToFileURL(path).href, external: true }, true);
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

export function createCompileResolutionObserver(
  options: ResolverOptions,
  beforeNativeLoad?: (file: string) => Promise<void> | undefined
) {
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
        // Replay builds with the standard transform options and no JS banner.
        if (
          signature(build.initialOptions) !== expectedContext ||
          requiresChildScriptTransform(build.initialOptions) ||
          build.initialOptions.banner?.js
        )
          unknown = true;
      });
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData === resolving || unknown) return;
        if (
          args.path === "@vanilla-extract/css/fileScope" &&
          options.resolvedImports?.[args.path] &&
          (build.initialOptions.ignoreAnnotations ||
            (Object.keys(args.with).length > 0 &&
              !preservesImportAttributes(build.initialOptions, args.kind)))
        ) {
          unknown = true;
          return;
        }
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
        // A native alias or package may first reveal its directory here.
        // Sample it before the real edge continues into any source reader.
        if (!identity.external) await beforeNativeLoad?.(identity.path);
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
      fileScopeRuntime?: string,
      nativeGraph?: string,
      babelChildren?: Record<string, string>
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
        ...(nativeGraph ? { nativeGraph } : {}),
        ...(babelChildren && Object.keys(babelChildren).length
          ? { babelChildren }
          : {}),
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
  sessionReadsFiles = false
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
    let nativeGraph: string | undefined;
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
          async (args, selected) => {
            const graph =
              manifest.babelChildren?.[mappedRequestKey(args.path, args)];
            if (graph !== undefined) {
              if (!selected.result.external || selected.nativeGraph !== graph)
                valid = false;
              else selected = await babelChildSelection(selected);
            }
            if (selected.nativeGraph) nativeGraph = selected.nativeGraph;
            if (selected.fileScopeRuntime)
              fileScopeRuntime = selected.fileScopeRuntime;
            return selected.result;
          },
          {
            callerReadsText: !!options.readFile,
            callerReadsBytes: !!options.readFileBytes,
            sessionReadsFiles
          }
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
    valid &&=
      fileScopeRuntime === manifest.fileScopeRuntime &&
      nativeGraph === manifest.nativeGraph;
    recordCompilationDiagnostic("compile-resolution-probes", {
      count: manifest.records.length,
      valid
    });
    return valid;
  });
}
