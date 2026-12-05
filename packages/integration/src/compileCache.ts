import type { CssScopeOrigin } from "./fileScopeRuntime.js";
import {
  lstat,
  readlink,
  realpath,
  stat,
  readFile as readConfig
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  resolve,
  sep
} from "node:path";
import type { Loader, Plugin } from "esbuild";
import { CompilationInputs, fileDigest } from "./compilationInputs.js";
import { effectiveLoader, isScriptLoader } from "./scriptLoaders.js";
import type { CompileOptions, ScopedDependencyOptions } from "./compile.js";
import { currentCompilationExecution } from "./compilationExecution.js";
import { cacheDigest } from "./compilationCache.js";
import { recordCompilationDiagnostic } from "./diagnostics.js";
import {
  isNativeChildCompiler,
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

  restore(data: unknown): Promise<boolean>;
}

type Compiled = {
  source: string;
  watchFiles: string[];
  externalWatches?: string[];
  cssScopeOrigins: CssScopeOrigin[];
  resolutions?: CompileResolutionManifest;
};

export interface CompileInputObservation {
  readOwnedFile(file: string): Promise<Uint8Array>;
  readReceiptEvidence(file: string): Promise<Uint8Array | undefined>;
  beforeBabel(
    file: string
  ): Promise<Pick<ScopedDependencyOptions, "babelFiles" | "babelrc">>;
  recordBabel(files: readonly (readonly [string, string])[]): Promise<void>;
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
    const result = await compileWithInputs(options, compile, inputs);
    if (result.externalWatches?.length)
      result.watchFiles = [
        ...new Set([...result.watchFiles, ...result.externalWatches])
      ];
    if (result.resolutions?.records.length)
      inputs.observeResolutions(async () =>
        (await validateCompileResolutions(
          options,
          result.resolutions,
          !!options.readFile || inputs.hasCallerReader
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

/** All builds observe compiler-owned inputs. Only reproducible hosts may reuse output. */
async function compileWithInputs(
  options: CompileOptions,
  compile: Compile,
  inputs: CompilationInputs
): Promise<Compiled> {
  const { cache, cacheBridge, plugins = [] } = options;
  // Babel reads physical configuration even when compilation source comes
  // from a session overlay. Discovery remains provisional until selection.
  const babelDisk = inputs.hasCallerReader ? new CompilationInputs() : inputs;
  const configurations = new Map<string, string | null>();
  const observed = new Map<string, string | null>();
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
  const cacheProbes = new Map<string, Promise<boolean>>();
  async function cacheFingerprint(files: readonly string[]) {
    const complete = await Promise.all(
      files.map((file) => {
        let probe = cacheProbes.get(file);
        if (!probe) {
          const observation = isBabelCandidate(file)
            ? babelDisk.probeFile(file).then(({ digest }) => {
                configurations.set(file, digest);
              })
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
  const nativeDataWatches = new Set<string>();
  const babelSelections = new Map<
    string,
    { digest: string; revision?: string }
  >();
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
      const start = await revision(path);
      let data: Uint8Array;
      try {
        data = await readConfig(path);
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
    await cacheFingerprint(inputs.configurationFiles([file]));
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
      const files = inputs.configurationFiles([
        options.originalPath,
        babelRoot
      ]);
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
  const compileObserved = async (managedData = false) => {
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
        readFile,
        readPackageFile,
        readFileBytes:
          options.readFileBytes || cache ? readFileBytes : undefined
      },
      {
        readOwnedFile,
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
        async observeSelection(file, physical) {
          inputs.observeFileRevision(
            file,
            async () =>
              (await realpath(file).catch(() => undefined)) === physical
          );
          await fingerprint([file]);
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
            later !== undefined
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
          const observation = { babelFiles: active };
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
              inputs.observeFileRevision(file, matches);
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
    return babelSelections.size || nativeDataWatches.size
      ? {
          ...result,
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
  await babelCandidates(babelPaths([options.originalPath, babelRoot]));
  if (!cache) return compileObserved();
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
  if (await babelDisk.hasExternalBabelConfiguration(configurations)) {
    recordCompilationDiagnostic("cache-bypass", {
      reason: "external-babel-configuration"
    });
    return compileObserved();
  }

  await cacheFingerprint(
    inputs.configurationFiles([options.originalPath, babelRoot])
  );
  if (!cacheable) return compileObserved();

  const cwd = options.cwd ?? process.cwd();
  // Older entries may contain a different child grammar or module identity.
  const key = `compile-v22-mapped-runtime:${cacheDigest(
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
      options.alias,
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

        const bridge = cacheBridge?.capture();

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
            !configurations.has(dependency)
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
        let publicationResolutions = compiled.resolutions;
        const inputsMatch = await cache.unchanged(observed).catch(() => false);
        if (inputsMatch) {
          const resolutionsMatch = await validateCompileResolutions(
            options,
            compiled.resolutions,
            !!options.readFile || inputs.hasCallerReader
          ).catch(() => false);
          // Return the child output even when its selection already failed
          // replay. Publication still checks the independently observed inputs.
          if (!resolutionsMatch) publicationResolutions = undefined;
        }
        if (!inputsMatch || !publicationResolutions) cacheable = false;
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
          resolutions: publicationResolutions,
          watchFiles: [
            ...new Set([
              ...compiled.watchFiles,
              ...(compiled.externalWatches ?? []),
              ...watches,
              ...(bridge?.files.map((file) => file.path) ?? [])
            ])
          ],
          callerReads,
          bridge: bridge?.data
        };

        return {
          value,
          owner: options.originalPath,
          dependencies: [options.originalPath, ...fingerprints.keys()],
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
        for (const { file, reader, digest } of value.callerReads) {
          const current = await options[reader]?.(file);
          if (current === undefined || cacheDigest(current) !== digest)
            return false;
        }
        return validateCompileResolutions(
          options,
          value.resolutions,
          !!options.readFile || inputs.hasCallerReader
        );
      }
    );

  // A bridge can still decline a valid compiler manifest. Keep its replay
  // reads provisional until both the compiler and bridge accept the result.
  const result = cacheBridge
    ? await inputs.tryReplay(async () => {
        const value = await run();
        return (await cacheBridge.restore(value.bridge)) ? value : false;
      })
    : await run();
  if (!result) {
    cache.invalidate(options.originalPath);
    collectForReuse = false;

    return compileObserved();
  }

  return {
    resolutions: result.resolutions,
    source: result.source,
    cssScopeOrigins: structuredClone(result.cssScopeOrigins),
    watchFiles: [...result.watchFiles]
  };
}
