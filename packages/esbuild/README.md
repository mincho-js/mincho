# @mincho-js/esbuild

Use `minchoEsbuildPlugins()` to compile Mincho styles with esbuild. Set
`jsxCssProp: true` to enable the JSX `css` prop.

Calls from vanilla-extract CSS, Recipes and Sprinkles can also live in ordinary
source files and are extracted into CSS sidecars. See the
[supported APIs and runtime behavior](../../docs/vanilla-extract.md).
Additional package and local style factories can be registered with
[`extractCalls`](../../docs/extract-calls.md).

The plugin defaults to development unless an explicit `process.env.NODE_ENV`
definition or full esbuild minification selects production. This also applies
to context/watch builds. `buildWithMincho` is a production build API and defaults
to production explicitly. Set `optimizationMode` to override either behavior.
Production enables `pureFunctions`, `staticRecipes`, `styledComponents`, and
`runtimeCodegen`; development keeps `pureFunctions` enabled and disables the
other three switches by default.
Individual `optimize` switches override the profile. See
[compilation performance](../../docs/compilation-performance.md) for defaults,
cache behavior and the benchmark harness.
The [runtime optimization guide](../../docs/runtime-optimizations.md) covers
canonical recipe order, generated helpers and the experimental runtime options.

CSS identifiers follow the optimization profile: `short` in production and
`debug` in development. `identifiers: "short" | "debug"` overrides this for both
extracted Mincho styles and ordinary vanilla-extract CSS files, independently
of JavaScript minification.

With `jsx: "automatic"` and `jsxImportSource: "@mincho-js/react"`, production
builds use React's native JSX runtime for modules whose final JSX props are
proven to contain no `css` property. Explicit imports or `require()` calls of
Mincho's public JSX runtimes retain their guards. Unknown spreads and remaining
`css` props also retain the guards. Set `optimize.jsxRuntimeGuards: false` to
disable this optimization, or `true` to enable it in the development profile.

```ts
import { build } from "esbuild";
import { minchoEsbuildPlugins } from "@mincho-js/esbuild";

await build({
  entryPoints: ["src/app.tsx"],
  bundle: true,
  outdir: "dist",
  loader: { ".png": "file", ".svg": "dataurl" },
  assetNames: "assets/[name]-[hash]",
  publicPath: "/static",
  plugins: minchoEsbuildPlugins({ jsxCssProp: true }),
});
```

Static `?url` imports use the configured native `file` or `dataurl` loader.
The resulting value respects esbuild's `publicPath`, `assetNames`, output
directory and `outbase`. Assets referenced only by styles are included in
`outputFiles` when `write: false`, and written to the output directory when
`write: true`. They are also included in the metafile and watched for changes.

In both `css()` and JSX `css` styles, a CSS `url(...)` expression is resolved
from the original asset so esbuild can calculate its path relative to the CSS
output. A plain string, including a CSS custom property value, keeps the native
JavaScript loader's URL. `?raw` imports evaluate to the file's text contents.

Without `publicPath`, a native file URL can differ between entry and chunk
output directories. Mincho accepts an imported static file URL when those
directories produce the same string, including a single nested entry or code
splitting into the same directory. When the values differ, the build reports an
error asking for `publicPath` or a `dataurl` loader. This check also applies when
the imported value is later wrapped in `url(...)`; it is evaluated before
esbuild assigns modules to output files. CSS `url(...)` references written
directly in CSS continue to use esbuild's native processing.

This asset support applies to files handled by native esbuild loaders.
Assets provided by another plugin's virtual namespace need that plugin's own
static evaluation integration.

## Build transactions and package CSS order

`buildWithMincho` is an opt-in, one-shot bundling API. It analyzes native CSS
output ownership, combines preset package dependency graphs for each CSS output,
and adds ordered imports before native linking. Existing
`minchoEsbuildPlugins` calls continue to order each registry's imports; they do
not provide cross-module ordering.

```ts
import { buildWithMincho } from "@mincho-js/esbuild";

await buildWithMincho({
  entryPoints: ["src/index.ts"],
  outdir: "dist",
  format: "esm",
  splitting: true,
  tsconfig: "tsconfig.json",
  loader: { ".component": "tsx" },
  plugins: (phase) => [createSourcePlugin()],
});
```

Both phases use `write: false`. Input bytes, resolved module identities and
package graphs must stay stable. The API publishes native output bytes only
after validation, or returns them for `write: false`. Changed inputs require a
new build; there is no automatic retry. A failed transaction cannot populate the
next build's snapshot.

Each output is written to a temporary file in its destination directory, then
renamed into place so readers see a complete file. Existing file permissions
are preserved during both publication and rollback.
If writing an output fails, the API restores touched existing files and removes
newly written files, and reports published paths and any rollback failures.
This recovery is not a filesystem-wide atomic publication; empty directories
may remain after failure.

The plugin factory receives `"analyze"` and `"emit"` and must return fresh plugins
with equivalent resolution and transformation behavior. Exclude publishing
hooks and other external side effects from analysis: esbuild's `write: false`
does not prevent a third-party plugin from writing files itself. Two native
build passes add processing cost; this API does not promise transform reuse.
When there are no ordered CSS imports, CSS sharing, or caller plugin factories,
the validated analysis output is reused directly, avoiding the second build.

For `buildWithMincho`, finish compiler option changes during plugin setup.
With a plugin factory, Mincho reads the effective compiler options again at
the start of each phase, before caller `onStart` callbacks. Keep setup-installed
getters, list iteration and `tsconfigRaw` JSON serialization stable through
that read. CSS extraction and relinking use those values, including supplied
`mangleCache` entries. The returned cache can also contain names generated
by esbuild.

The snapshot covers Mincho-owned source, child-compilation and asset reads,
plugin load results and resolved identities, reported `watchFiles`, local input
source maps, the explicit `tsconfig`, and package/tsconfig/PnP configuration on
loaded files' ancestor paths. It does not discover arbitrary private plugin
reads or transitive `tsconfig` extensions outside those paths. Keep those inputs
stable between phases and report additional file dependencies in `watchFiles`.
If Babel cannot parse an input that needs no CSS prelude, esbuild handles it
unchanged. The snapshot cannot observe external source maps on that fallback
path; report them in `watchFiles` if they require validation.
Source insertion preserves the original loader and TypeScript/JSX syntax; native
esbuild still applies the requested compiler settings.

Sorting follows each actual native CSS bundle, including dynamic descendants
that esbuild already places in an entry CSS file. It does not combine unrelated
CSS outputs or control the loading order of independent stylesheets. Ambiguous
CSS ownership and package dependency cycles fail before publication. Preset
node graphs retain their existing atom precedence and validity rules.
Package `style.css` files must contain local styles. Import ancestor package CSS
through JavaScript; CSS `@import` between managed packages, including through
intermediate CSS files, fails before publication because native CSS import
ordering can override the JavaScript prelude. Imports of a package's own CSS
fragments remain supported.

## Plugins that select stylesheet inputs

An import used by both application code and extracted CSS must select the
same module in both places. For retained imports, esbuild's scanner runs the
resolvers and owns the winner's `watchFiles` and `watchDirs`. To observe the
selection, Mincho temporarily wraps the next plugin's writable own `setup`
method, restores it before calling it and waits for registration to finish
before moving to the next plugin. Plain, distinct plugin objects in a stable
list can use synchronous or asynchronous setup. Earlier callbacks that
decline the request are fine.

An earlier winner, an opaque registration (such as frozen `setup`), or a
pathless result can hide the selection. Mincho reports the affected shared
import and issuer before linking. Unrelated imports still use native
resolution. Use `buildWithMincho` when the selected input needs to be captured
across phases. Imports erased from the application have no scanner dispatch.
Private reads and undeclared dependencies do not acquire watches.

If another plugin supplies the contents, use `buildWithMincho` to capture the
winning load in each phase. This includes literal data behind a physical
re-export and files selected by a query suffix. A direct plugin cannot see
the bytes returned by an earlier loader or by a later loader after Mincho
declines a file. For a shared CSS dependency whose bytes cannot be verified,
the diagnostic identifies the import, issuer and selected file.

A resolver that explicitly returns the native path bypasses esbuild's
implicit per-file tsconfig. Mincho distinguishes that result from a chain
of declines. When the parser settings cannot be verified, specify the JSX
settings explicitly or use a verifiable resolver chain.

For Node CommonJS output, deploy relative external `.cjs` files where the
emitted `require` will find them. Mincho resolves preserved requests from
`outfile` or the output directory of a single flat entry. A context watches
the CommonJS dependencies it loads for CSS and refreshes changed modules and
their importing parents, including changes to required JSON files. Modules
already cached by other code stay under that code's ownership.

For editable palettes and tokens, bundle the palette with esbuild or keep its
external dependencies in CommonJS or JSON. Node keeps a separate cache for
ES modules loaded by `require()`. **Start the build in a fresh Node process
with stable inputs and no preloaded ESM dependencies.** An earlier `import()`
can leave a stale namespace outside the CommonJS cache. Mincho cannot verify
freshness on first use in that situation.

An external `.cjs` file can require a synchronous ESM data leaf (`.mjs` or
module-format `.js`) with named `export const` literal values. Unchanged
rebuilds reuse it. Mincho reports an error if the leaf changes, disappears,
was already cached without a verified load, or has imports or executable
initializers whose dependencies it cannot track. ESM that exports a custom
`"module.exports"` value hides the namespace and is unsupported, including
in `.js` files where Node detects ESM from syntax.

Watch stays active after an error. Restore the original bytes of a verified
leaf or switch the CommonJS parent to a supported dependency to recover in
place. To use edited ESM bytes, restart the Node process. Creating another
esbuild context in the same process retains Node's ESM cache.

## Experimental CSS sharing

`buildWithMincho` can emit a shared stylesheet for an identical prefix of whole
CSS modules used by multiple entries. Sharing is opt-in because the consumer
must load the stylesheet list from the manifest. Without it, native CSS output
is retained and no sharing replay is performed. Set `experimental.cssChunkSharing: true`
to require at least two boundaries and 4,096 source bytes, or supply thresholds:

```ts
const result = await buildWithMincho({
  entryPoints: ["src/account.ts", "src/settings.ts"],
  outdir: "dist",
  metafile: true,
  mincho: {
    experimental: {
      cssChunkSharing: { minBoundaries: 2, minBytes: 4096 },
    },
  },
});

// Use this ordered list when generating HTML or rendering on the server.
const stylesheets = result.minchoCssManifest?.entries["account.js"]?.css;
```

The same data is written to `mincho-css-manifest.json`. Paths are relative to
the output directory. Load the entry's `css` array in order: shared CSS first,
then private CSS. The original native `cssBundle` is retained as
`fallbackCssBundle` for integrations that do not consume this manifest. Use
either the ordered array or the fallback stylesheet; loading both duplicates
rules and can change the cascade.

Automatic sharing produces no extra CSS or manifest when no eligible prefix
exists. Explicit `true` or threshold options retain the fallback manifest even
without a shared group. Existing integrations loading the native `cssBundle`
continue to work; transfer savings require consuming the ordered manifest.

When a later writing build no longer emits a manifest, it retires the previous
v1 manifest and its referenced Mincho shared/private CSS, maps and license files
in the publication transaction. Native fallback CSS and unrelated files remain.
Failed publication restores retired files; `write: false` never removes them.

This option adds a native CSS-only build from captured inputs after the two
existing passes. User plugins still run only for `analyze` and `emit`; URLs,
source maps and content hashes are produced by esbuild. Additional outputs and
the manifest participate in the same input validation and publication rollback.
Dynamic descendants retain esbuild's existing entry CSS loading boundary.

Sharing trades additional build work and published fallback files for smaller
combined CSS transfers across entries. A first entry may need an extra CSS
request. Global rules, CSS `@import`, unknown plugin provenance, CSS banners and
footers, and conflicting module order keep the native output. Standalone
`minchoEsbuildPlugins` and context/watch builds cannot enable this option.
There is no browser CSS loader or additional lazy CSS boundary. See
[CSS bundling](../../docs/css-bundling.md) for the application/library distinction
and the reproducible benchmark.
