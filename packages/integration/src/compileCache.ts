import { parseSync, types as t } from "@babel/core";
import type { CssScopeOrigin } from "./fileScopeRuntime.js";
import { createRequire } from "node:module";
import { lstat, readlink, realpath, stat, open } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  resolve,
  sep
} from "node:path";
import esbuild, { type BuildOptions, type Loader, type Plugin } from "esbuild";
import { CompilationInputs, fileDigest } from "./compilationInputs.js";
import { effectiveLoader, isScriptLoader } from "./scriptLoaders.js";
import type { CompileOptions, ScopedDependencyOptions } from "./compile.js";
import { currentCompilationExecution } from "./compilationExecution.js";
import { cacheDigest } from "./compilationCache.js";
import { recordCompilationDiagnostic } from "./diagnostics.js";
import {
  compilationResolutionOptions,
  isNativeChildCompiler,
  issuerPnpApi,
  localGraphResolver,
  validateCompileResolutions,
  type CompileResolutionManifest
} from "./compileResolution.js";

export interface CompileCacheBridge {
  readonly plugin: Plugin;
  readonly key: string;

  /** The bridge can replay its captured data after a process restart. */
  readonly persistent?: boolean;

  capture(): {
    readonly files: readonly { path: string; digest: string }[];
    readonly data: unknown;
  };

  /** A built-in asset loader captures only the reads made by this build attempt. */
  createAttempt?(): Pick<CompileCacheBridge, "plugin" | "capture">;

  restore(data: unknown): Promise<boolean>;
}

type Compiled = {
  source: string;
  watchFiles: string[];
  watchDirs?: string[];
  pluginWatchFiles?: string[];
  cssScopeOrigins: CssScopeOrigin[];
  resolutions?: CompileResolutionManifest;
  consultedHost?: boolean;
};

type TsconfigRoot =
  { file: string; parents?: string[] } | { directory: string };
type TsconfigContext = Pick<
  BuildOptions,
  "absWorkingDir" | "platform" | "conditions" | "preserveSymlinks"
>;

type ConfigExport = {
  issuer: string;
  request: string;
  kind: "import-statement" | "require-call";
  absWorkingDir?: string;
  conditions: string[];
};
type ConfigInput =
  | { digest: string | null; physical?: string }
  | { missingExport: ConfigExport };

export type PrepareDirectoryTsconfig = (
  directory: string,
  action: "sample" | "select"
) => Promise<void>;

export interface CompileInputObservation {
  configureTsconfig?(
    child: BuildOptions
  ): Promise<PrepareDirectoryTsconfig | undefined>;
  readOwnedFile(file: string): Promise<Uint8Array>;
  readReceiptEvidence(file: string): Promise<Uint8Array | undefined>;
  beforeBabel(file: string): Promise<
    Pick<ScopedDependencyOptions, "babelFiles" | "babelrc"> & {
      incomplete?: boolean;
    }
  >;
  recordBabel(files: readonly (readonly [string, string])[]): Promise<void>;
  prepareConfig(
    file: string,
    digest?: string | null
  ): Promise<{
    present: boolean | undefined;
    adopt(recheck?: () => Promise<boolean>): void;
  }>;
  observeResolution(file: string, current: () => Promise<boolean>): void;
  observeSelection(file: string, physical: string): Promise<void>;
  jsonReaderLoader(
    file: string,
    loader: Loader | undefined,
    hasLaterPlugins: boolean | undefined,
    nativeBrowser?: boolean
  ): Promise<Loader | undefined>;
  ordinaryDataLoader(
    file: string,
    loader: Loader | undefined,
    attributeLoader: "text" | "binary" | undefined,
    hasLaterPlugins: boolean | undefined,
    nativeBrowser?: boolean
  ): Promise<Loader | undefined>;
  observeDelegatedFile(
    file: string,
    defer?: (adopt: () => void) => void
  ): Promise<void>;
  sessionReadsFiles: boolean;
  callerReadsBytes: boolean;
  callerReadsText: boolean;
}

type Compile = (
  options: CompileOptions,
  observation: CompileInputObservation
) => Promise<Compiled>;

export async function cachedCompile(
  options: CompileOptions,
  compile: Compile
): Promise<Compiled> {
  async function build(inputs: CompilationInputs) {
    const run = (fallback = false) =>
      compileWithInputs(options, compile, inputs, fallback);
    let result: Compiled;
    if (options.cache && options.cacheBridge) {
      const accepted = await inputs.tryReplay(async () => {
        const { restoreBridge, ...value } = await run();
        return !restoreBridge || (await restoreBridge()) ? value : false;
      });
      if (accepted === false) {
        options.cache.invalidate(options.originalPath);
        result = await run(true);
      } else result = accepted;
    } else result = await run();
    if (result.pluginWatchFiles?.length)
      result.watchFiles = [
        ...new Set([...result.watchFiles, ...result.pluginWatchFiles])
      ];
    if (result.resolutions?.records.length)
      inputs.observeResolutions(async () =>
        (await validateCompileResolutions(
          options,
          result.resolutions,
          inputs.hasCallerReader
        ))
          ? []
          : [options.originalPath]
      );
    return result;
  }
  if (options.cache) return options.cache.withInputs(build);
  const inputs = new CompilationInputs();
  try {
    const result = await build(inputs);
    const changed = await inputs.validate();
    if (changed.files.length)
      throw new Error(
        "Mincho inputs changed during compilation: " + changed.files.join(", ")
      );
    return result;
  } finally {
    inputs.close();
  }
}

let nativeWorkingDir: string | undefined;

async function explicitTsconfigFile(file: string, absWorkingDir?: string) {
  if (isAbsolute(file)) return resolve(file);
  if (absWorkingDir) return resolve(absWorkingDir, file);
  // A plugin can clear Mincho's working directory. The SDK then uses the
  // directory it captured at import, even after process.chdir(). Its in-memory
  // output path exposes that directory without reading a project config.
  if (!nativeWorkingDir) {
    const result = await esbuild.build({
      stdin: { contents: "" },
      outfile: "out.js",
      tsconfigRaw: {},
      write: false
    });
    nativeWorkingDir = dirname(result.outputFiles[0].path);
  }
  return resolve(nativeWorkingDir, file);
}

// esbuild accepts comments and trailing commas in tsconfig. Read only literal
// extends entries. The child compiler still owns JSX and diagnostics.
function tsconfigParents(contents: string): string[] {
  if (!contents.includes("extends") && !contents.includes("\\u")) return [];
  let ast;
  try {
    ast = parseSync("(" + contents + "\n)", {
      babelrc: false,
      configFile: false
    });
  } catch {
    return []; // Keep the native compiler's diagnostics for malformed input.
  }
  const expression = ast?.program.body[0];
  if (
    !t.isExpressionStatement(expression) ||
    !t.isObjectExpression(expression.expression)
  )
    return [];
  const field = [...expression.expression.properties]
    .reverse()
    .find(
      (p) =>
        t.isObjectProperty(p) && t.isStringLiteral(p.key, { value: "extends" })
    );
  if (!t.isObjectProperty(field)) return [];
  const values = t.isArrayExpression(field.value)
    ? field.value.elements
    : [field.value];
  return values.flatMap((value) =>
    t.isStringLiteral(value) ? [value.value] : []
  );
}

// tsconfig extends uses the active export conditions without JS browser replacements.
async function resolveConfigExport(lookup: ConfigExport) {
  const resolver = localGraphResolver({
    absWorkingDir: lookup.absWorkingDir,
    platform: "neutral",
    conditions: lookup.conditions,
    mainFields: [],
    resolveExtensions: [],
    tsconfigRaw: {},
    logLevel: "silent",
    preserveSymlinks: true
  });
  try {
    const result = await resolver.select(
      lookup.request,
      lookup.issuer,
      lookup.kind
    );
    if (
      !result.errors.length &&
      !result.external &&
      result.namespace === "file"
    )
      return result.path;
  } finally {
    await resolver.dispose();
  }
}

// A missing target is only a hint. If it appears, ask a fresh native resolver
// whether the export now wins over the independently selected fallback.
async function exportStillMissing(file: string, lookup: ConfigExport) {
  return (
    (await fileDigest(file)) === null || !(await resolveConfigExport(lookup))
  );
}

/** All builds observe compiler-owned inputs. Only reproducible hosts may reuse output. */
async function compileWithInputs(
  options: CompileOptions,
  compile: Compile,
  inputs: CompilationInputs,
  fallback: boolean
): Promise<Compiled & { restoreBridge?: () => Promise<boolean> }> {
  const { cache, cacheBridge, plugins = [] } = options;
  // Babel reads physical configuration even when compilation source comes
  // from a session overlay. Discovery remains provisional until selection.
  const babelDisk = inputs.hasCallerReader ? new CompilationInputs() : inputs;
  const configurations = new Map<string, string | null>();
  const observed = new Map<string, string | null>();
  const tsconfigInputs = new Map<string, ConfigInput>();
  const sameTarget = async (file: string, physical: string) =>
    (await realpath(file).catch(() => undefined)) === physical;
  function observeConfig(file: string, input: ConfigInput) {
    if ("missingExport" in input) {
      inputs.observeFileRevision(file, () =>
        exportStillMissing(file, input.missingExport)
      );
      return;
    }
    const { digest, physical } = input;
    inputs.observePhysicalDigest(file, digest);
    if (physical)
      inputs.observeFileRevision(file, () => sameTarget(file, physical));
  }
  const callerReads: Array<{
    file: string;
    reader: "readFile" | "readFileBytes";
    digest: string;
  }> = [];
  let collectForReuse = false;
  let cacheable = true;
  async function fingerprint(files: readonly string[]) {
    const missing = files.filter((file) => !configurations.has(file));
    for (const [file, digest] of await inputs.fingerprint(missing))
      configurations.set(file, digest);
  }
  const babelRoot = join(process.cwd(), "babel.config.js");
  const isBabelCandidate = (path: string) =>
    basename(path) === "package.json" ||
    /^(?:[.]babel|babel[.]config[.])/.test(basename(path));
  const babelPaths = (files: readonly string[]) =>
    inputs.configurationFiles(files).filter(isBabelCandidate);
  // The child has a nearest-project lookup. The generic ancestor list also
  // includes shadowed tsconfigs and cannot describe jsconfig or inheritance.
  const metadataPaths = (files: readonly string[]) =>
    inputs
      .configurationFiles(files)
      .filter((path) => basename(path) !== "tsconfig.json");
  const cacheProbes = new Map<string, Promise<boolean>>();
  async function cacheFingerprint(files: readonly string[]) {
    const complete = await Promise.all(
      files.map((file) => {
        let probe = cacheProbes.get(file);
        if (!probe) {
          const observation = isBabelCandidate(file)
            ? (async () => {
                const info = await stat(file).catch(
                  (error: NodeJS.ErrnoException) => {
                    if (error.code !== "ENOENT" && error.code !== "ENOTDIR")
                      throw error;
                    return undefined;
                  }
                );
                if (info && !info.isFile())
                  throw new Error("Not a regular Babel candidate");
                configurations.set(
                  file,
                  info ? (await babelDisk.probeFile(file)).digest : null
                );
              })()
            : fingerprint([file]);
          probe = observation.then(
            () => true,
            () => {
              // Native compilation can proceed when cache discovery cannot read
              // metadata. Reads actually selected by the compiler stay mandatory.
              cacheable = false;
              collectForReuse = false;
              return false;
            }
          );
          cacheProbes.set(file, probe);
        }
        return probe;
      })
    );
    return complete.every(Boolean);
  }
  const revisions = new Map<string, Promise<string | undefined>>();
  async function revision(path: string, follow = true) {
    try {
      const value = follow
        ? await stat(path, { bigint: true })
        : await lstat(path, { bigint: true });
      // Virtual archive entries may expose synthetic, constant stat fields.
      return value.ino && value.dev
        ? [value.dev, value.ino, value.ctimeNs].join("/")
        : undefined;
    } catch {
      return undefined;
    }
  }
  // Candidate paths only supply an early observation. Babel's actual files set
  // decides which configuration the transform consumed.
  const extended = new Map<string, { digest: string; revision?: string }>();
  const scanned = new Set<string>();
  async function observeDeclarativeExtends(file: string, bytes: Uint8Array) {
    if (scanned.has(file)) return;
    scanned.add(file);
    let config;
    try {
      config = JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch {
      return;
    }
    if (basename(file) === "package.json") config = config?.babel;
    const collect = (value: unknown): string[] => {
      if (!value || typeof value !== "object") return [];
      const obj = value as {
        extends?: unknown;
        env?: Record<string, unknown>;
        overrides?: unknown[];
      };
      return [
        ...(typeof obj.extends === "string" ? [obj.extends] : []),
        ...Object.values(obj.env ?? {}).flatMap(collect),
        ...(Array.isArray(obj.overrides) ? obj.overrides.flatMap(collect) : [])
      ];
    };
    for (const request of collect(config)) {
      if (
        !isAbsolute(request) &&
        !request.startsWith("./") &&
        !request.startsWith("../")
      )
        continue;
      const path = resolve(dirname(file), request);
      if (scanned.has(path)) continue;
      let data: Uint8Array;
      let start: string | undefined;
      try {
        if (!(await stat(path)).isFile()) continue;
        const handle = await open(path, "r");
        try {
          const selected = await handle.stat({ bigint: true });
          if (!selected.isFile()) continue;
          data = await handle.readFile();
          start =
            selected.ino && selected.dev
              ? [selected.dev, selected.ino, selected.ctimeNs].join("/")
              : undefined;
        } finally {
          await handle.close();
        }
      } catch {
        continue;
      }
      extended.set(path, { digest: cacheDigest(data), revision: start });
      await observeDeclarativeExtends(path, data);
    }
  }
  async function babelCandidates(paths: string[]) {
    const complete = await cacheFingerprint(paths);
    const active: string[] = [];
    for (const path of paths) {
      const digest = configurations.get(path);
      if (
        digest &&
        !digest.startsWith("directory:") &&
        (await babelDisk.hasExternalBabelConfiguration(
          new Map([[path, digest]])
        ))
      ) {
        active.push(path);
        if (!revisions.has(path)) revisions.set(path, revision(path));
        if (!scanned.has(path)) {
          const { bytes } = await babelDisk.probeFile(path);
          if (bytes) await observeDeclarativeExtends(path, bytes);
        }
      }
    }
    await Promise.all(active.map((path) => revisions.get(path)));
    return { complete, active };
  }
  const observe = async (
    file: string,
    bytes: string | Uint8Array,
    reader?: "readFile" | "readFileBytes"
  ) => {
    if (!collectForReuse) return;
    const digest = cacheDigest(bytes);
    if (observed.has(file) && observed.get(file) !== digest) cacheable = false;
    observed.set(file, digest);
    if (reader && options[reader]) callerReads.push({ file, reader, digest });
    await cacheFingerprint(metadataPaths([file]));
  };
  const nativeRead = cache
    ? cache.bindInputs((file: string) => cache.readFile(file))
    : (file: string) => inputs.readFile(file);
  const readOwnedFile = async (file: string) => {
    const bytes = await nativeRead(file);
    await observe(file, bytes);
    return bytes;
  };
  const observeReaderBacking = async (file: string) => {
    // The caller owns the contents. An unreadable backing cannot certify reuse.
    if (!(await inputs.observeCallerBacking(file).catch(() => false)))
      cacheable = false;
  };
  const readFile = async (file: string) => {
    if (options.readFile) await observeReaderBacking(file);
    const contents = options.readFile
      ? await options.readFile(file)
      : Buffer.from(await nativeRead(file)).toString("utf8");
    await observe(file, contents, "readFile");
    return contents;
  };
  const readFileBytes = async (file: string) => {
    if (!options.readFileBytes) return readOwnedFile(file);
    await observeReaderBacking(file);
    const bytes = await options.readFileBytes(file);
    await observe(file, bytes, "readFileBytes");
    return bytes;
  };
  const nativeReadOptional = cache
    ? cache.bindInputs((file: string) => cache.readOptionalFile(file))
    : (file: string) => inputs.readOptionalFile(file);
  const readOptionalInput = async (file: string) => {
    const bytes = await nativeReadOptional(file);
    if (cache) await fingerprint([file]);
    return bytes;
  };
  const readPackageFile =
    options.readPackageFile ??
    (async (file: string) => {
      const bytes = await readOptionalInput(file);
      return bytes === undefined
        ? undefined
        : Buffer.from(bytes).toString("utf8");
    });
  // A custom resolver/configuration can place data loading entirely with the
  // host. Only a managed filesystem fallback can guard a later unknown loader.
  // Probe the cache configuration lazily without adopting unused inputs.
  let managedConfig: Promise<boolean> | undefined;
  async function canReadManagedData() {
    try {
      const files = metadataPaths([options.originalPath, babelRoot]);
      const digests = await Promise.all(
        files.map(
          async (file) => [file, (await inputs.probeFile(file)).digest] as const
        )
      );
      return !(await inputs.hasExternalBabelConfiguration(new Map(digests)));
    } catch {
      return false;
    }
  }
  // Resolution may offer a manifest to a host that redirects the edge. Keep
  // physical configuration provisional until the consumer actually selects it.
  async function prepareConfig(file: string, observedDigest?: string | null) {
    const initialRevision =
      observedDigest === undefined ? await revision(file) : undefined;
    const digest =
      observedDigest !== undefined
        ? observedDigest
        : await fileDigest(file).catch(() => undefined);
    return {
      present: digest === undefined ? undefined : digest !== null,
      adopt(recheck?: () => Promise<boolean>) {
        if (digest === undefined) cacheable = false;
        else {
          let accepted = digest;
          let acceptedRevision = initialRevision;
          if (recheck)
            inputs.observeResolutions(async () => {
              const before = await revision(file);
              const current = await fileDigest(file);
              if (
                (before !== initialRevision || current !== digest) &&
                !(await recheck())
              )
                return [file];
              accepted = current;
              acceptedRevision = before;
              return [];
            });
          inputs.observeFileRevision(
            file,
            async () =>
              (!recheck || (await revision(file)) === acceptedRevision) &&
              (await fileDigest(file)) === accepted
          );
        }
      }
    };
  }
  let attemptReceipt: ReturnType<CompileCacheBridge["capture"]> | undefined;
  const compileObserved = async (managedData = false) => {
    const registeredBridge =
      cacheBridge && plugins.includes(cacheBridge.plugin)
        ? cacheBridge
        : undefined;
    const attempt =
      plugins.length === 1 ? registeredBridge?.createAttempt?.() : undefined;
    const nativeDataWatches = new Set<string>();
    const configWatchDirs = new Set<string>();
    const babelSelections = new Map<
      string,
      { digest: string; revision?: string }
    >();
    // Implicit directory candidates are provisional until a completed script
    // load selects them. Only a pre-resolution sample can guard publication.
    // A directory at a file candidate can be replaced by a regular file. Changes
    // to entries inside the directory do not affect that choice.
    const directoryCandidate = Symbol("directory candidate");
    type ConfigInputs = Map<string, ConfigInput | typeof directoryCandidate>;
    const exportSelections = new Map<string, Promise<string | undefined>>();
    function configConditions({
      platform = "browser",
      conditions
    }: TsconfigContext) {
      return [
        ...(platform === "neutral" ? [] : [platform]),
        ...(conditions ?? (platform === "neutral" ? [] : ["module"]))
      ];
    }
    function configExport(lookup: ConfigExport) {
      const key = JSON.stringify(lookup);
      let selected = exportSelections.get(key);
      if (!selected) {
        selected = resolveConfigExport(lookup);
        exportSelections.set(key, selected);
      }
      return selected;
    }
    // The resolver has no filename to return when the export target is missing.
    // Use the first matching condition as a watch hint; configExport still
    // decides whether creating that file actually changed the selection.
    function configExportHint(
      value: unknown,
      conditions: readonly string[]
    ): string | null | undefined {
      // A matching null blocks later conditions. Arrays can still try another
      // element, and a branch with no matching condition falls through.
      if (typeof value === "string" || value === null) return value;
      if (typeof value !== "object") return;
      if (Array.isArray(value)) {
        let blocked = value.length === 0;
        for (const target of value) {
          const hint = configExportHint(target, conditions);
          if (typeof hint === "string") return hint;
          if (hint === null) blocked = true;
        }
        return blocked ? null : undefined;
      }
      for (const [key, target] of Object.entries(value)) {
        if (key === "default" || conditions.includes(key)) {
          const hint = configExportHint(target, conditions);
          if (hint !== undefined) return hint;
        }
      }
    }
    function configExportPath(
      dir: string,
      literal: string | null | undefined,
      match: string | undefined
    ) {
      if (!literal?.startsWith("./")) return;
      const target =
        match === undefined ? literal : literal.split("*").join(match);
      // Export targets are URL paths. Decode once after wildcard substitution,
      // without turning an encoded separator into another path component.
      if (/%(?:2f|5c)/i.test(target)) return;
      let decoded: string;
      try {
        decoded = decodeURIComponent(target);
      } catch (error) {
        if (error instanceof URIError) return;
        throw error;
      }
      const candidate = resolve(dir, decoded);
      if (candidate.startsWith(resolve(dir) + sep)) return candidate;
    }
    async function tsconfigChain(root: TsconfigRoot, context: TsconfigContext) {
      const files: ConfigInputs = new Map();

      async function probe(file: string) {
        const input = await babelDisk.probeFile(file);
        if (input.readError) {
          if ((input.readError as NodeJS.ErrnoException).code !== "EISDIR")
            throw input.readError;
          files.set(file, directoryCandidate);
        } else files.set(file, { digest: input.digest });
        return input;
      }
      const visited = new Set<string>();
      async function include(file: string): Promise<boolean> {
        if (visited.has(file)) return true;
        let input;
        try {
          input = await probe(file);
        } catch {
          return true; // Keep the native diagnostic for an unreadable file.
        }
        const { bytes, digest } = input;
        if (!bytes) return false;
        visited.add(file);
        if (!context.preserveSymlinks) {
          // Native resolves extends from the physical config, including when
          // only a directory on its path is a link. Guard the selected issuer
          // as well as its bytes if the spelling is retargeted during the build.
          const physical = await realpath(file);
          files.set(file, { digest, physical });
          if (file !== physical) {
            if (!files.has(physical)) files.set(physical, { digest });
            if (visited.has(physical)) return true;
            visited.add(physical);
            file = physical;
          }
        }
        await includeParents(
          file,
          tsconfigParents(Buffer.from(bytes).toString("utf8"))
        );
        return true;
      }
      async function includeParents(file: string, parents: string[]) {
        for (const request of parents) {
          if (request === "." || request === "..") {
            await include(resolve(dirname(file), request, "tsconfig.json"));
          } else if (isAbsolute(request) || /^\.{1,2}[/\\]/.test(request)) {
            await includeWithExtension(resolve(dirname(file), request));
          } else {
            await includePackage(file, request);
          }
        }
      }
      async function includeWithExtension(file: string) {
        return (await include(file)) || (await include(file + ".json"));
      }
      async function includePackage(issuer: string, request: string) {
        const match = /^(@[^/]+\/[^/]+|[^./@][^/]*)(?:\/(.*))?$/.exec(request);
        if (!match) return;
        const [, name, subpath = ""] = match;
        const api = issuerPnpApi(issuer);
        let directories: string[];
        if (api) {
          // Preserve the declaring workspace's virtual peer and dependency map.
          try {
            const pkg = api.resolveToUnqualified(name, issuer);
            directories = pkg ? [pkg] : [];
          } catch {
            return;
          }
        } else {
          const ancestors = new Set<string>();
          for (let dir = dirname(issuer); ; dir = dirname(dir)) {
            ancestors.add(dir);
            if (dir === dirname(dir)) break;
          }
          directories = (createRequire(issuer).resolve.paths(name) ?? [])
            .filter((dir) => ancestors.has(dirname(dir)))
            .map((dir) => join(dir, name));
        }
        for (const dir of directories) {
          const manifest = join(dir, "package.json");
          let pkg;
          try {
            const { bytes } = await probe(manifest);
            pkg =
              bytes &&
              JSON.parse(
                Buffer.from(bytes)
                  .toString("utf8")
                  .replace(/^\uFEFF/, "")
              );
          } catch {
            return;
          }
          if (pkg?.exports != null) {
            // Let the stock resolver interpret condition order and subpath maps.
            // esbuild's npm tsconfig lookup uses require conditions; its PnP
            // lookup uses import conditions. Neither runs child plugin callbacks.
            const lookup: ConfigExport = {
              issuer,
              request,
              kind: api ? "import-statement" : "require-call",
              absWorkingDir: context.absWorkingDir,
              conditions: configConditions(context)
            };
            const selected = await configExport(lookup);
            if (selected) {
              if (!selected.startsWith(resolve(dir) + sep)) return;
              if (await include(selected)) return;
            } else {
              // esbuild does not return a backing for a missing export. A
              // literal path is a watch hint; if it appears, ask the stock
              // resolver whether it actually superseded the fallback.
              const exports = pkg.exports;
              const subpaths =
                typeof exports === "object" &&
                Object.keys(exports).some((key) => key.startsWith("."));
              const key = subpath ? "./" + subpath : ".";
              let match: string | undefined;
              let hint = subpaths
                ? exports[key]
                : subpath
                  ? undefined
                  : exports;
              if (subpaths && !Object.hasOwn(exports, key)) {
                // Exact keys win, then the longest prefix before the star and
                // the longest matching suffix. The result is only a watch hint.
                const patterns = Object.keys(exports)
                  .filter(
                    (pattern) =>
                      pattern.startsWith("./") &&
                      pattern.indexOf("*") >= 0 &&
                      pattern.indexOf("*") === pattern.lastIndexOf("*")
                  )
                  .sort(
                    (a, b) =>
                      b.indexOf("*") - a.indexOf("*") || b.length - a.length
                  );
                for (const pattern of patterns) {
                  const [prefix, suffix] = pattern.split("*");
                  if (
                    key.length <= prefix.length + suffix.length ||
                    !key.startsWith(prefix) ||
                    !key.endsWith(suffix)
                  )
                    continue;
                  match = key.slice(prefix.length, key.length - suffix.length);
                  hint = exports[pattern];
                  break;
                }
              }
              const literal = configExportHint(hint, [
                ...lookup.conditions,
                api ? "import" : "require"
              ]);
              const candidate = configExportPath(dir, literal, match);
              if (
                candidate &&
                (await babelDisk.probeFile(candidate).catch(() => undefined))
                  ?.digest === null
              ) {
                files.set(candidate, { missingExport: lookup });
              }
            }
            if (api) return;
          }
          const file = join(dir, subpath);
          // esbuild resolves the PnP request to its unqualified path. Its npm
          // tsconfig field and directory default only apply to node_modules lookup.
          if (api) {
            await includeWithExtension(file);
            return;
          }
          const candidate =
            typeof pkg?.tsconfig === "string" && pkg.tsconfig
              ? resolve(dir, pkg.tsconfig)
              : file;
          if (
            (await include(join(candidate, "tsconfig.json"))) ||
            (await includeWithExtension(candidate))
          )
            return;
        }
      }
      let projectDir: string | undefined;
      if ("file" in root) {
        if (root.parents) await includeParents(root.file, root.parents);
        else await include(root.file);
      }
      // Native skips implicit project config lookup for installed dependencies.
      else if (!root.directory.split(sep).includes("node_modules")) {
        for (let dir = root.directory; ; dir = dirname(dir)) {
          if (
            (await include(join(dir, "tsconfig.json"))) ||
            (await include(join(dir, "jsconfig.json")))
          ) {
            projectDir = dir;
            break;
          }
          if (dir === dirname(dir)) break;
        }
      }
      return (timing: "before-resolution" | "watch-only") => {
        for (const [path, input] of files) {
          // Vite can resolve a file watch as an import. For ordinary implicit
          // misses, watch candidate creation without publishing missing modules.
          if (
            "directory" in root &&
            !externalBabel &&
            (input === directoryCandidate ||
              ("digest" in input && input.digest === null))
          ) {
            const dir = dirname(path);
            const cwd = options.cwd ?? process.cwd();
            // A workspace sibling can acquire a closer config too. Avoid
            // subscribing to broad ancestor directories above the project.
            if (
              dir === cwd ||
              (dir !== dirname(dir) &&
                (!cwd.startsWith(dir + sep) ||
                  (projectDir &&
                    (dir === projectDir || dir.startsWith(projectDir + sep)))))
            )
              configWatchDirs.add(dir);
          } else nativeDataWatches.add(path);
          if (timing === "watch-only") {
            cacheable = false;
            continue;
          }
          if (input !== directoryCandidate) {
            observeConfig(path, input);
            if (collectForReuse) tsconfigInputs.set(path, input);
          } else {
            cacheable = false;
            inputs.observeFileRevision(path, async () => {
              try {
                return !(await stat(path)).isFile();
              } catch (error) {
                return ["ENOENT", "ENOTDIR"].includes(
                  (error as NodeJS.ErrnoException).code ?? ""
                );
              }
            });
          }
        }
      };
    }
    async function configureTsconfig(child: BuildOptions) {
      const { absWorkingDir, platform, conditions, preserveSymlinks } = child;
      const context = { absWorkingDir, platform, conditions, preserveSymlinks };
      if (child.tsconfigRaw !== undefined) {
        const raw = child.tsconfigRaw;
        const field =
          typeof raw === "object" && raw
            ? Object.getOwnPropertyDescriptor(raw, "extends")?.value
            : undefined;
        const parents =
          typeof raw === "string"
            ? tsconfigParents(raw)
            : typeof field === "string"
              ? [field]
              : Array.isArray(field)
                ? field.filter(
                    (value): value is string => typeof value === "string"
                  )
                : [];
        if (parents.length) {
          const file = await explicitTsconfigFile(
            "<tsconfig.json>",
            absWorkingDir
          );
          const receipt = await tsconfigChain({ file, parents }, context);
          receipt("before-resolution");
        }
        return;
      }
      if (child.tsconfig) {
        const file = await explicitTsconfigFile(child.tsconfig, absWorkingDir);
        const receipt = await tsconfigChain({ file }, context);
        receipt("before-resolution");
        return;
      }
      const directories = new Map<string, ReturnType<typeof tsconfigChain>>();
      const prepareDirectory: PrepareDirectoryTsconfig = async (
        directory,
        action
      ) => {
        let chain = directories.get(directory);
        const early = !!chain;
        if (!chain) {
          chain = tsconfigChain({ directory }, context);
          if (action === "sample") directories.set(directory, chain);
        }
        const receipt = await chain;
        if (action === "select")
          receipt(early ? "before-resolution" : "watch-only");
      };
      const directory = child.stdin?.resolveDir;
      if (directory === dirname(options.filePath))
        await prepareDirectory(directory, "sample");
      return prepareDirectory;
    }
    let rootAbsences: Promise<unknown> | undefined;
    async function managedDataLoader(file: string) {
      const fallback = effectiveLoader(file, options.loader);
      if (!managedData || !fallback || isScriptLoader(fallback)) return;
      managedConfig ??= canReadManagedData();
      if (await managedConfig) return fallback;
    }
    async function snapshotDataLoader(
      file: string,
      loader: Loader | undefined,
      hasLaterPlugins: boolean | undefined
    ) {
      if (!inputs.hasCallerReader) return;
      // A known later loader keeps its historical priority unless the session
      // itself owns the data fallback. With unknown order preserve the caller's
      // configured reader, just as for a transparent SDK wrapper.
      if (hasLaterPlugins) return managedDataLoader(file);
      return loader && !isScriptLoader(loader) ? loader : undefined;
    }
    async function observeNativeBacking(
      file: string,
      reason?: string,
      defer?: (adopt: () => void) => void
    ): Promise<boolean> {
      const revisions = [] as {
        path: string;
        before: string;
        follow: boolean;
      }[];
      // PnP archive entries may have synthetic stat fields. A regular
      // archive on their filesystem path is itself an observable input.
      for (let backing = file; ; backing = dirname(backing)) {
        const info = await stat(backing, { bigint: true }).catch(
          () => undefined
        );
        if (!info) break;
        // The browser may disable this path. Probe bytes only for a regular
        // file, including an entry whose archive provides the physical revision.
        if (defer && backing === file && !info.isFile()) return true;
        if (info.dev && info.ino) {
          if (info.isFile()) {
            const before = [info.dev, info.ino, info.ctimeNs].join("/");
            revisions.push({ path: backing, before, follow: true });
          }
          break;
        }
        if (backing === dirname(backing)) break;
      }
      // With preserveSymlinks, native opens the logical name. Replacing
      // a link and restoring it can leave the target's inode untouched.
      let physical = await realpath(file).catch(() => undefined);
      // An archive-aware filesystem can fail realpath on a regular OS input
      // containing link/.. while stat, lstat and readlink still describe it.
      if (
        physical !== file &&
        (physical || revisions.some((r) => r.path === file && r.follow))
      ) {
        const expanding = new Set<string>();
        async function walk(base: string, payload: string): Promise<string> {
          const { root } = parse(payload);
          let current = root ? resolve(base, root) : base;
          const rest = payload.slice(root.length);
          const segments = sep === "/" ? rest : rest.replaceAll("/", sep);
          for (const part of segments.split(sep)) {
            if (!part || part === ".") continue;
            if (part === "..") {
              current = dirname(current);
              continue;
            }
            current = join(current, part);
            const info = await lstat(current, { bigint: true });
            if (!info.isSymbolicLink()) continue;
            const link = current;
            if (expanding.has(link))
              throw new Error(
                "Mincho inputs changed during compilation: " + link
              );
            expanding.add(link);
            revisions.push({
              path: link,
              before: [info.dev, info.ino, info.ctimeNs].join("/"),
              follow: false
            });
            current = await walk(dirname(link), await readlink(link));
            expanding.delete(link);
          }
          return current;
        }
        // Resolve each component before interpreting the next "..".
        const walked = await walk("", file);
        physical ??= walked;
      }
      let digest: string | null | undefined;
      if (reason) {
        if (!defer && !revisions.some((record) => record.follow))
          return !physical;
        digest = await fileDigest(file).catch(() => undefined);
        if (!defer && (digest == null || digest.startsWith("directory:")))
          return true;
      } else {
        await inputs.observeCallerBacking(file);
      }
      const adopt = () => {
        for (const { path } of revisions) nativeDataWatches.add(path);
        if (physical && physical !== file) nativeDataWatches.add(physical);
        inputs.observeFileRevision(
          file,
          async () => {
            for (const { path, before, follow } of revisions) {
              if ((await revision(path, follow)) !== before) return false;
            }
            return digest === undefined || (await fileDigest(file)) === digest;
          },
          reason
        );
      };
      if (defer) defer(adopt);
      else adopt();
      return true;
    }
    const result = await compile(
      {
        ...options,
        ...(attempt &&
          cacheBridge && {
            plugins: [attempt.plugin],
            cacheBridge: { ...cacheBridge, ...attempt }
          }),
        readFile,
        readPackageFile,
        readFileBytes:
          options.readFileBytes || cache ? readFileBytes : undefined
      },
      {
        readOwnedFile,
        ...(isNativeChildCompiler(options) && { configureTsconfig }),
        prepareConfig,
        async readReceiptEvidence(file) {
          // Sharing a store is optional. Adopt the snapshot only if its bytes
          // can participate in the installation proof.
          const input = await inputs.probeFile(file).catch(() => undefined);
          if (
            !input ||
            input.readError ||
            (inputs.hasCallerReader &&
              (await fileDigest(file).catch(() => undefined)) !== input.digest)
          ) {
            cacheable = false;
            return;
          }
          return readOptionalInput(file);
        },
        observeResolution(file, current) {
          inputs.observeResolutions(async () =>
            (await current()) ? [] : [file]
          );
        },
        async observeSelection(file, physical) {
          inputs.observeFileRevision(
            file,
            async () =>
              (await realpath(file).catch(() => undefined)) === physical
          );
          if (file !== physical) await fingerprint([file]);
        },
        async observeDelegatedFile(file, defer) {
          cacheable = false;
          const reason = defer
            ? "native browser data backing changed before publication"
            : "native role backing changed before publication";
          try {
            await observeNativeBacking(
              file,
              reason,
              defer ?? ((adopt) => adopt())
            );
          } catch (error) {
            if (!defer) throw error;
            defer(() => {
              throw error;
            });
          }
        },
        async ordinaryDataLoader(
          file,
          loader,
          attributeLoader,
          later,
          nativeBrowser
        ) {
          const readerLoader =
            loader || nativeBrowser ? (attributeLoader ?? loader) : undefined;
          const owned = await snapshotDataLoader(file, readerLoader, later);
          // An attribute can hand a script or an unregistered file to the host.
          // Only a configured or built-in data fallback can claim its backing.
          if (
            owned ||
            !loader ||
            isScriptLoader(loader) ||
            nativeBrowser ||
            later !== undefined ||
            !cache
          )
            return owned;
          cacheable = false;
          const mayDefer = await observeNativeBacking(
            file,
            "backing changed while the data loader was unobserved"
          );
          return mayDefer ? undefined : loader;
        },
        async jsonReaderLoader(file, loader, hasLaterPlugins, nativeBrowser) {
          const opaque = hasLaterPlugins !== false;
          cacheable = false;
          if (options.readFileBytes && (loader || opaque)) return loader;
          const snapshot = await snapshotDataLoader(
            file,
            loader,
            hasLaterPlugins
          );
          if (snapshot || nativeBrowser) return snapshot;
          if (opaque && !(await managedDataLoader(file))) return;
          recordCompilationDiagnostic("cache-bypass", {
            reason: opaque ? "opaque-json-backing" : "native-json-read",
            file
          });
          await observeNativeBacking(
            file,
            opaque
              ? "backing changed while the JSON loader was unobserved"
              : undefined
          );
        },
        sessionReadsFiles: inputs.hasCallerReader,
        callerReadsBytes: !!options.readFileBytes,
        callerReadsText: !!options.readFile,
        async beforeBabel(file) {
          const paths = babelPaths([file, babelRoot]);
          const { complete, active } = await babelCandidates(paths);
          const observation = { babelFiles: active, incomplete: !complete };
          // Babel 7 parses the nearest package.json during .babelrc discovery
          // even when it has no Babel options. esbuild accepts its UTF-8 BOM.
          // Keep project config and every actual local config under Babel.
          if (!complete || !active.length) return observation;
          const manifest = paths.find(
            (path) =>
              basename(path) === "package.json" && configurations.get(path)
          );
          if (!manifest || !active.includes(manifest)) return observation;
          const scope = join(dirname(manifest), sep);
          if (
            !file.startsWith(scope) ||
            active.some(
              (path) =>
                basename(path).startsWith(".babel") &&
                path.startsWith(scope) &&
                file.startsWith(join(dirname(path), sep))
            )
          )
            return observation;
          const text = Buffer.from(await babelDisk.readFile(manifest)).toString(
            "utf8"
          );
          if (!text.startsWith("\uFEFF")) return observation;
          try {
            const pkg = JSON.parse(text.slice(1));
            if (
              pkg &&
              typeof pkg === "object" &&
              !Array.isArray(pkg) &&
              !Object.hasOwn(pkg, "babel")
            ) {
              const digest = configurations.get(manifest);
              if (babelDisk !== inputs)
                inputs.observeFileRevision(
                  manifest,
                  async () => (await fileDigest(manifest)) === digest
                );
              return { ...observation, babelrc: false };
            }
          } catch {
            // Preserve Babel's diagnostic for malformed package metadata.
          }
          return observation;
        },
        async recordBabel(files) {
          // Babel always checks its working directory for a project config.
          // An absent root config participates only after a real child transform.
          rootAbsences ??= (async () => {
            const absent = babelPaths([babelRoot]).filter(
              (file) =>
                dirname(file) === dirname(babelRoot) &&
                basename(file).startsWith("babel.config.") &&
                configurations.get(file) === null
            );
            if (babelDisk === inputs) await inputs.fingerprint(absent);
            else
              for (const file of absent)
                inputs.observeFileRevision(
                  file,
                  async () => (await fileDigest(file)) === null
                );
          })();
          await rootAbsences;
          if (!files.length) return;
          for (const [file, digest] of files) {
            const extra = extended.get(file);
            const initial = (await revisions.get(file)) ?? extra?.revision;
            // Babel opens its configuration through the physical filesystem,
            // including when the session reader declines or overlays that file.
            const selectedRevision = await revision(file);
            const previous = babelSelections.get(file);
            const matches = async () =>
              (await fileDigest(file)) === digest &&
              (selectedRevision === undefined ||
                (await revision(file)) === selectedRevision);
            if (
              (previous &&
                (previous.digest !== digest ||
                  previous.revision !== selectedRevision)) ||
              !(await matches()) ||
              (configurations.has(file) &&
                configurations.get(file) !== digest) ||
              (extra !== undefined && digest !== extra.digest) ||
              (initial !== undefined && selectedRevision !== initial)
            )
              throw new Error(
                "Mincho inputs changed during compilation: " + file
              );
            if (!previous) {
              inputs.observePhysicalDigest(file, digest);
              if (selectedRevision !== undefined)
                inputs.observeFileRevision(
                  file,
                  async () => (await revision(file)) === selectedRevision
                );
              babelSelections.set(file, { digest, revision: selectedRevision });
            }
            // For a config first learned from Babel's completed selection, only
            // its watch target is known. No output fingerprint represents the
            // bytes used before that first observation.
            if (initial === undefined) {
              cacheable = false;
              recordCompilationDiagnostic("cache-bypass", {
                reason: "late-babel-selection",
                file
              });
              continue;
            }
            configurations.set(file, digest);
          }
        }
      }
    );
    attemptReceipt = (attempt ?? registeredBridge)?.capture();
    for (const { path, digest } of attemptReceipt?.files ?? []) {
      nativeDataWatches.add(path);
      inputs.observePhysicalDigest(path, digest);
    }
    return babelSelections.size ||
      nativeDataWatches.size ||
      configWatchDirs.size
      ? {
          ...result,
          watchDirs: [
            ...new Set([...(result.watchDirs ?? []), ...configWatchDirs])
          ],
          watchFiles: [
            ...new Set([
              ...result.watchFiles,
              ...babelSelections.keys(),
              ...nativeDataWatches
            ])
          ]
        }
      : result;
  };
  // The native child may configure Babel after an asynchronous host hook.
  const { active } = await babelCandidates(
    babelPaths([options.originalPath, babelRoot])
  );
  const externalBabel = active.length > 0;
  if (fallback || !cache) return compileObserved();
  if (
    options.readPackageFile ||
    (plugins.length &&
      (plugins.length !== 1 || plugins[0] !== cacheBridge?.plugin))
  ) {
    recordCompilationDiagnostic("cache-bypass", {
      reason: "opaque-compile-plugin"
    });
    return compileObserved();
  }
  if (!isNativeChildCompiler(options)) {
    recordCompilationDiagnostic("cache-bypass", {
      reason: "opaque-child-compiler"
    });
    return compileObserved(true);
  }
  if (externalBabel) {
    recordCompilationDiagnostic("cache-bypass", {
      reason: "external-babel-configuration"
    });
    return compileObserved();
  }

  await cacheFingerprint(metadataPaths([options.originalPath, babelRoot]));
  if (!cacheable) return compileObserved();

  const cwd = options.cwd ?? process.cwd();
  // Older entries may contain a different child grammar or module identity.
  const key = `compile-v38-native-config:${cacheDigest(
    JSON.stringify([
      "host-selected-runtime-with-issued-receipts-v1",
      options.format ?? "cjs",
      Boolean(options.readFile),
      inputs.hasCallerReader,
      Boolean(options.readFileBytes),
      options.originalPath,
      options.filePath,
      options.contents,
      cwd,
      options.externals,
      options.loader,
      options.parserPlugins,
      options.ruleInputs,
      options.alias,
      options.define,
      options.defineSource,
      Boolean(options.resolveHostPackage),
      options.resolveApplicationImports ?? false,
      ...(options.scriptOptions ? [options.scriptOptions] : []),
      options.resolveOnlyBundled ?? false,
      compilationResolutionOptions(options).conditions,
      options.resolvedImports,
      options.dependencyGraph,
      options.staticStyles,
      currentCompilationExecution()?.evaluation,
      cacheBridge?.key,
      process.env.NODE_ENV,
      process.env.BABEL_ENV
    ])
  )}`;

  const run = () =>
    cache.run(
      key,
      async () => {
        collectForReuse = true;
        const compiled = await compileObserved();

        // A native resolver replay cannot establish the application's selection.
        if (compiled.consultedHost) cacheable = false;
        const bridge = attemptReceipt;

        for (const file of bridge?.files ?? [])
          observed.set(file.path, file.digest);

        const synthetic = new Set([
          resolve(options.filePath),
          resolve(cwd, basename(options.filePath))
        ]);

        for (const dependency of compiled.watchFiles)
          if (
            !synthetic.has(dependency) &&
            !observed.has(dependency) &&
            !configurations.has(dependency) &&
            !tsconfigInputs.has(dependency)
          ) {
            cacheable = false;
            recordCompilationDiagnostic("cache-bypass", {
              reason: "unobserved-watch-file",
              file: dependency
            });
          }

        const fingerprints = new Map([...configurations, ...observed]);

        // Configuration probes already came from this snapshot. Only bytes
        // independently supplied to the build need a comparison on a fresh run.
        // Replaying the result validates the complete manifest below.
        const inputsMatch = await cache.unchanged(observed).catch(() => false);
        const resolutionsMatch =
          compiled.resolutions &&
          (await validateCompileResolutions(
            options,
            compiled.resolutions,
            inputs.hasCallerReader
          ).catch(() => false));
        if (!inputsMatch || !resolutionsMatch) cacheable = false;
        if (!compiled.resolutions)
          recordCompilationDiagnostic("cache-bypass", {
            reason: "unverifiable-resolution"
          });

        // A source transform supplied by an external Babel configuration can read
        // arbitrary inputs. Its execution is deliberately not memoized.
        if (await babelDisk.hasExternalBabelConfiguration(configurations)) {
          cacheable = false;
          recordCompilationDiagnostic("cache-bypass", {
            reason: "external-babel-configuration"
          });
        }

        const watches = [...configurations]
          .filter(
            ([file, value]) =>
              value !== null &&
              !value.startsWith("directory:") &&
              file.startsWith(cwd + "/")
          )
          .map(([file]) => file);

        const value = {
          source: compiled.source,
          cssScopeOrigins: compiled.cssScopeOrigins,
          // Publication must still compare the child selection when cache admission fails.
          resolutions: compiled.resolutions,
          watchDirs: compiled.watchDirs,
          watchFiles: [
            ...new Set([
              ...compiled.watchFiles,
              ...(compiled.pluginWatchFiles ?? []),
              ...watches,
              ...(bridge?.files.map((file) => file.path) ?? [])
            ])
          ],
          physicalConfigs: [...tsconfigInputs],
          callerReads,
          bridge: bridge?.data
        };

        return {
          value,
          owner: options.originalPath,
          dependencies: [
            options.originalPath,
            ...fingerprints.keys(),
            ...tsconfigInputs.keys()
          ],
          bytes: cacheable
            ? Buffer.byteLength(JSON.stringify(value))
            : Infinity,
          ...(cacheable && (!cacheBridge || cacheBridge.persistent)
            ? { manifest: { fingerprints: [...fingerprints] } }
            : {}),

          valid: () => cache.unchanged(fingerprints)
        };
      },
      async (value) => {
        for (const [file, input] of value.physicalConfigs) {
          if ("missingExport" in input) {
            if (!(await exportStillMissing(file, input.missingExport)))
              return false;
          } else if (
            (await babelDisk.probeFile(file)).digest !== input.digest ||
            (input.physical && !(await sameTarget(file, input.physical)))
          )
            return false;
          observeConfig(file, input);
        }
        for (const { file, reader, digest } of value.callerReads) {
          const current = await options[reader]?.(file);
          if (current === undefined || cacheDigest(current) !== digest)
            return false;
        }
        return validateCompileResolutions(
          options,
          value.resolutions,
          inputs.hasCallerReader
        );
      }
    );

  // A bridge can still decline a valid compiler manifest. Keep its replay
  // reads provisional until both the compiler and bridge accept the result.
  const result = await run();

  return {
    ...(cacheBridge
      ? { restoreBridge: () => cacheBridge.restore(result.bridge) }
      : {}),
    resolutions: result.resolutions,
    source: result.source,
    cssScopeOrigins: structuredClone(result.cssScopeOrigins),
    watchDirs: result.watchDirs && [...result.watchDirs],
    watchFiles: [...result.watchFiles]
  };
}
