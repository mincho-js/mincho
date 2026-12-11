# @mincho-js/vite

CSS identifiers follow `optimizationMode` (production for `vite build`, development
for the dev server), including custom modes such as `vite build --mode staging`.
Set `identifiers: "short" | "debug"` to override naming independently of the mode.

Compile Mincho styles with Vite using the plugin preset:

```ts
import { defineConfig } from "vite";
import { minchoVitePlugins } from "@mincho-js/vite";

export default defineConfig({
  plugins: [...minchoVitePlugins({ jsxCssProp: true })],
});
```

The preset adds automatic JSX runtime guard specialization after JSX lowering.
The compiler redirects an automatically generated runtime call to native React
only when it can prove that the call has no `css` prop. Explicit `jsx`/`jsxDEV`
imports and uncertain props retain the public runtime guard. Production mode
enables `optimize.jsxRuntimeGuards`; development mode disables it. The
`optimizationMode` profile and individual `optimize` overrides control this
behavior. The existing single `minchoVitePlugin` API remains available.

See [compilation performance](../../docs/compilation-performance.md),
[runtime optimizations](../../docs/runtime-optimizations.md),
[vanilla-extract support](../../docs/vanilla-extract.md), and
[additional extraction calls](../../docs/extract-calls.md) for other options.

## Imported style values

In a client production build, a Vite plugin can resolve a plain static import
such as `./palette.js` to `palette.js?flavor=blue`. When the application keeps
that import, Mincho reads the final JavaScript Vite published for the full ID.
The physical file can contain different values.

For a plugin-selected script with a custom query or fragment, use direct
`export const` or default literal exports without further imports. Mincho
reports the request, importer and selected ID if it cannot verify the data,
including re-exports whose dependencies depend on the variant. Plain scripts
and Vite's single `?v=…` transport suffix keep their existing behavior.

If TypeScript removes a relative named import used only in a style object,
Mincho follows the build transform and its watch files for direct property
values such as `color: tone` and member reads such as `color: palette.tone`.

## Application CSS

Choose CSS distribution and optional route-aware sharing independently:

```ts
export default defineConfig({
  plugins: minchoVitePlugins({
    appCss: {
      mode: "dist-chunk",
      sharing: { minBoundaries: 2, minBytes: 4096 },
      routes: [
        { id: "home", entry: "src/home.tsx", layouts: ["src/layout.tsx"] },
        { id: "admin", entry: "src/admin.tsx", layouts: ["src/layout.tsx"] },
      ],
    },
  }),
});
```

`mode: "native"` (default) preserves Vite configuration. `"single"` requests
one sheet. `"dist-chunk"` collects raw Mincho rules during evaluation and generates
CSS from style markers in each final output chunk, following UnoCSS's chunk-stage
model. It preserves file/cascade order and uses native Vite processing for
PostCSS, URL assets, lazy preloads, hashes, HTML and manifests. Conflicting explicit `build.cssCodeSplit`
settings are errors. Development serving, library builds and SSR are unchanged.

In production `dist-chunk` builds, `appCss.optimize.pruneRecipes` and
`pruneKeyframes` default on when `optimize` is omitted, `true`, or an options
object. Development-profile builds require explicit `true` flags. They remove
only compiler-owned resources whose private use is proven; public or dynamic
recipes and animation references remain.
Proof analysis runs after CSS capture and is skipped when there are no relevant
resources, or external CSS, runtime CSSOM access or opaque PostCSS prevents safe
removal. This is not a general selector purge. Set either flag to `false` to
disable it, or `appCss.optimize: false` to disable all IR passes. Conditional rule
merging and theme value interning also remain opt-in.

Generated custom-property pruning is opt-in with `appCss.optimize.pruneGenerated: true`.
The default whole-program CSSOM guard also observes dependencies such as React DOM;
their style reads/writes can disable pruning even when application code does not
access CSSOM. `scopedResourceAnalysis: true` enables finer reference analysis, but
unknown access and ordinary imported CSS still prevent an unsafe removal. Neither
setting guarantees unused CSS removal for a typical React application.

The private adapter supports Vite **7.3.3/7.3.7**, vanilla-extract integration
**8.0.10/8.0.11** and CSS **1.20.1/1.21.3**. Unsupported versions, Lightning CSS
transformation, or opaque third-party CSS transforms fail explicitly; use `native` for those
toolchains. Native PostCSS is supported, and JS-only plugins can declare a
CSS-excluding `transform.filter.id`.

The generic route list includes each route's entry and ancestor layouts. Paths
are relative to the Vite root or exact ids in the built graph. With this list,
sharing thresholds count distinct routes that statically use the candidate CSS;
nested dynamic imports retain their own boundaries. Without it, thresholds count
native entries and dynamic import targets. Routes do not create lazy JS imports
or load missing layouts; the router owns those dependencies. Missing route
modules skip sharing with a diagnostic.

Production `dist-chunk` builds enable guarded module-prefix sharing by default,
using two boundaries and 4,096 source bytes. Set `appCss.sharing: false` to disable
it. While sharing is enabled, a temporary build-end IR preview measures
eligibility; final CSS is always generated from output chunks. User
`manualChunks` still controls placement. `appCss.sharing` takes precedence over
`experimental.cssChunkSharing`, including `false`. All native consumers must
still agree on the shared prefix's order. This shares whole CSS modules rather
than deduplicating atoms or promoting lazy-only CSS into the initial page. See
[CSS bundling](../../docs/css-bundling.md) for the full contract and measurements.

## Library CSS ownership

Production split libraries link each chunk to its own CSS. Component subpaths
and ESM named imports from a pure barrel in Vite consumers can therefore retain
only the selected components' styles. Native esbuild consumers should use
subpaths: esbuild 0.27.7 retains CSS from unused barrel exports. JavaScript
dependencies provide their own styles first;
shared CSS-only chunks removed by Vite still have their CSS linked.

For multiple ESM/CJS library entries, Mincho defaults `build.cssCodeSplit` to
`true` unless you configure it, select `libraryCss.mode: "entry"`, or declare
`libraryCss.fileName`. Development and explicit entry mode retain entry-wide
aggregation. Use `"chunk"` to request chunk ownership explicitly. Mark published
CSS as side effects (`"sideEffects": ["**/*.css"]`) and expose component subpaths.
Single CSS builds still require a fixed `libraryCss.fileName` matching Vite's
output. See [CSS bundling](../../docs/css-bundling.md) for examples and measurements.

## Experimental CSS sharing

Application builds can share an identical prefix of whole CSS modules across
entries and dynamic import boundaries. Outside the production `dist-chunk`
default, enable sharing explicitly:

```ts
export default defineConfig({
  plugins: minchoVitePlugins({
    experimental: {
      cssChunkSharing: { minBoundaries: 2, minBytes: 4096 },
    },
  }),
});
```

`cssChunkSharing: true` uses the same thresholds. Vite owns CSS extraction,
asset URLs, source maps, content hashes, HTML links, manifest data and dynamic
import preloading. Shared CSS precedes each boundary's private CSS, and styles
used only by lazy modules remain lazy. CSS sharing uses Vite's normal HTML or
manifest without adding a Mincho-specific manifest or browser loader. For
opt-in SSR stylesheet selection and loading, use `appCss.ssrManifest` and
`@mincho-js/vite/css-loading`; see [SSR and RSC](../../docs/ssr-and-rsc.md).

Sharing can reduce combined CSS transfers when several boundaries are visited,
at the cost of an additional stylesheet request and build analysis. Only
class-owned CSS with an agreed module order is eligible. Global rules, custom
`manualChunks`, library/SSR builds, disabled CSS splitting and opaque CSS
transforms keep the native layout. A custom transform is allowed only when its
declared regular-expression hook filter excludes the build's CSS modules.
Plugin names alone do not establish that proof. React's production plugin
without a transform hook does not disable sharing. Native Vite splitting remains
the default: an extra shared chunk can increase compressed JavaScript without
reducing CSS.

### Development runtime observation

For the official Vite 7.3.3 and 7.3.7 client artifact (identical bytes), Mincho can
validate a narrowly scoped pattern-intrinsic effect summary. It applies only when
Mincho supplies the verified physical artifact after other loaders decline it and
the final transformed source differs solely by supported configuration literals
and the verified environment import. Custom loaders, modified runtime code, and
other artifact digests use ordinary conservative analysis. This fallback preserves
safety but may reject otherwise valid JSX extraction; it is not a compatibility
guarantee for every version in the peer range. The summary does not authorize
runtime execution, export evaluation, or general function purity.
