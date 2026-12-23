import type { BuildOptions } from "esbuild";

// esbuild reads each dictionary independently, even when setup aliases two
// options. Use the original receiver throughout enumeration, including when
// an inherited getter updates or deletes a later entry.
function dictionary<T>(source: Record<string, T> | undefined) {
  if (source === undefined) return;
  const copy: Record<string, T> = Object.create(null);
  for (const key in source) copy[key] = source[key]!;
  return copy;
}

function entries(source: BuildOptions["entryPoints"]) {
  if (source === undefined) return;
  const copy: (string | { in: string; out: string })[] = [];
  if (Array.isArray(source)) {
    // The binding uses indices here, unlike its string-list options.
    for (let i = 0, n = source.length; i < n; i++) {
      const entry = source[i]!;
      copy.push(
        typeof entry === "string" ? entry : { in: entry.in, out: entry.out }
      );
    }
  } else {
    // A flat record would reorder inherited integer-like output names.
    for (const out in source) copy.push({ in: source[out]!, out });
  }
  return copy;
}

function standardInput(source: BuildOptions["stdin"]) {
  if (!source) return;
  const { contents, resolveDir, sourcefile, loader } = source;
  return {
    contents:
      typeof contents === "string" ? contents : new Uint8Array(contents),
    resolveDir,
    sourcefile,
    loader
  };
}

function pattern(source: RegExp | undefined) {
  return source && new RegExp(source.source, source.flags);
}

function readExtensionOptions({ loader, outExtension }: BuildOptions) {
  return { loader, outExtension };
}

type PhaseOptions = Omit<BuildOptions, "plugins">;

// Mirror the named reads and value consumption in esbuild 0.28.2's
// pushLogFlags, pushCommonFlags and flagsForBuildOptions. Native validation
// has already run. Only detached values may survive the first onStart.
export function capturePhaseOptions(
  host: BuildOptions
): Readonly<PhaseOptions> {
  const common = {
    color: host.color,
    logLevel: host.logLevel,
    logLimit: host.logLimit,
    logStyle: host.logStyle,
    legalComments: host.legalComments,
    sourceRoot: host.sourceRoot,
    sourcesContent: host.sourcesContent,
    target: host.target,
    format: host.format,
    globalName: host.globalName,
    mangleProps: host.mangleProps,
    reserveProps: host.reserveProps,
    mangleQuoted: host.mangleQuoted,
    minify: host.minify,
    minifySyntax: host.minifySyntax,
    minifyWhitespace: host.minifyWhitespace,
    minifyIdentifiers: host.minifyIdentifiers,
    lineLimit: host.lineLimit,
    drop: host.drop,
    dropLabels: host.dropLabels,
    charset: host.charset,
    treeShaking: host.treeShaking,
    ignoreAnnotations: host.ignoreAnnotations,
    jsx: host.jsx,
    jsxFactory: host.jsxFactory,
    jsxFragment: host.jsxFragment,
    jsxImportSource: host.jsxImportSource,
    jsxDev: host.jsxDev,
    jsxSideEffects: host.jsxSideEffects,
    define: host.define,
    logOverride: host.logOverride,
    supported: host.supported,
    pure: host.pure,
    keepNames: host.keepNames,
    platform: host.platform,
    tsconfigRaw: host.tsconfigRaw,
    absPaths: host.absPaths
  };
  if (Array.isArray(common.target)) common.target = [...common.target];
  if (typeof common.tsconfigRaw === "object")
    common.tsconfigRaw = JSON.stringify(common.tsconfigRaw);
  if (common.drop) common.drop = [...common.drop];
  if (common.dropLabels) common.dropLabels = [...common.dropLabels];
  if (common.absPaths) common.absPaths = [...common.absPaths];
  common.mangleProps = pattern(common.mangleProps);
  common.reserveProps = pattern(common.reserveProps);
  common.define = dictionary(common.define);
  common.logOverride = dictionary(common.logOverride);
  common.supported = dictionary(common.supported);
  if (common.pure) common.pure = [...common.pure];

  const options = {
    ...common,
    sourcemap: host.sourcemap,
    bundle: host.bundle,
    splitting: host.splitting,
    preserveSymlinks: host.preserveSymlinks,
    metafile: host.metafile,
    outfile: host.outfile,
    outdir: host.outdir,
    outbase: host.outbase,
    tsconfig: host.tsconfig,
    resolveExtensions: host.resolveExtensions,
    nodePaths: host.nodePaths,
    mainFields: host.mainFields,
    conditions: host.conditions,
    external: host.external,
    packages: host.packages,
    alias: host.alias,
    ...readExtensionOptions(host),
    publicPath: host.publicPath,
    entryNames: host.entryNames,
    chunkNames: host.chunkNames,
    assetNames: host.assetNames,
    inject: host.inject,
    banner: host.banner,
    footer: host.footer,
    entryPoints: host.entryPoints,
    absWorkingDir: host.absWorkingDir,
    stdin: host.stdin,
    write: host.write,
    allowOverwrite: host.allowOverwrite,
    mangleCache: host.mangleCache
  } satisfies Record<keyof PhaseOptions, unknown>;
  if (options.resolveExtensions)
    options.resolveExtensions = [...options.resolveExtensions];
  if (options.mainFields) options.mainFields = [...options.mainFields];
  if (options.conditions) options.conditions = [...options.conditions];
  if (options.external) options.external = [...options.external];
  options.alias = dictionary(options.alias);
  options.banner = dictionary(options.banner);
  options.footer = dictionary(options.footer);
  if (options.inject) options.inject = [...options.inject];
  options.loader = dictionary(options.loader);
  options.outExtension = dictionary(options.outExtension);
  options.entryPoints = entries(options.entryPoints);
  options.stdin = standardInput(options.stdin);
  if (options.nodePaths) options.nodePaths = [...options.nodePaths];
  options.mangleCache = dictionary(options.mangleCache);
  return options;
}
