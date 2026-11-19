# Memory compilation cache

Vite and esbuild enable validated memory caches by default. Disable them when
comparing output or investigating an integration:

```ts
minchoVitePlugin({ cache: false });
minchoEsbuildPlugin({ cache: false });
```

Each environment owns its transform and sidecar compilation results. Vite can
share immutable parser facts between its client and SSR environments, while
resolutions, dependency watches, registry sessions and generated CSS remain
specific to the environment. Mutable Babel ASTs and restored transform metadata
are copied before use.

Validated results can also be reused after a process restart through the
[filesystem compilation cache](./persistent-compilation-cache.md).

## Validation and lifetime

The cache shares pending work, source reads and content fingerprints within an
input session. A second caller validates its own inputs and resolver observations
before reusing a completed result. Builds validate their observed inputs before
publication. Standalone requests validate when they finish. Validation samples
each input independently. An observed mismatch or cancellation rejects the
request and removes entries it created.
Output-directory changes invalidate reuse without being treated as source edits.

Keys include source, loader, source maps, options and resolver environment.
Dependency contents, resolutions, source-provider policy and ancestor
configuration files are observed again before reuse. Configuration creation and
deletion are observable too. Failed operations are not retained, and an older
generation cannot publish its results into a newer generation.

Result and parser stores have independent limits of 512 entries and 64 MiB of
estimated retained payload by default, with least-recently-used eviction. These
estimates are cache accounting, not a bound on total process RSS. Closing the
owning plugin releases its results; shared parser facts are released after the
last active Vite environment closes.

Syntax-only analysis retains summaries rather than its temporary AST. Mutable
parser reads reuse small ASTs with an isolated copy that preserves source offsets
and comments; inputs above 8,192 UTF-16 code units are reparsed. Retained AST
accounting uses twice the V8-serialized size instead of source bytes. This policy and its
memory estimate should be recalibrated when parser/runtime behavior changes.

Custom Babel configuration, opaque plugins and synchronous value providers take
the normal uncached path when their inputs cannot be tracked safely. Transform
eligibility avoids running Mincho on ordinary modules, while the standalone
Babel API still emits JavaScript and validates syntax.

### Node conditions for mapped fileScope imports

An automatic `@vanilla-extract/css/fileScope` mapping needs the active Node
export conditions to identify a native ESM namespace or a transformed copy of
the official runtime. Keep `NODE_OPTIONS` stable in the compiler process. When
launching a different configuration, pass a separate child `env` object or
pass the options as discrete CLI arguments, for example
`['--conditions=paint', '--title=my "build"', script]`.
Changing `process.env.NODE_OPTIONS` before Mincho first observes it can look
identical to starting Node with those options. Automatic classification can then
choose a different namespace or record the official runtime as a CSS producer.

Opaque quoting or conflicting observed conditions can prevent automatic
selection, including when a compiled result is in the cache. A host choosing
native ESM uses `format: "esm"` for a static external file URL. It can omit this specifier from `resolvedImports` and use its declared
`CompileOptions.plugins` resolver to return the issuer-resolved URL with
`external: true` for the static and dynamic imports. Preserve the full URL,
including the query and fragment that identify its instance. For a transformed
child, use a stable launch so its reader and transforms still run.

For mapped scripts, the child compiler applies the project Babel options selected
for the loaded filename, TypeScript/JSX transforms, and host injection. This
includes annotation-only TypeScript and injects whose exports the mapped source
does not use. Plain executable JavaScript can retain its native identity when
the host and child agree on its relative dependencies. A free computed
`require` or a dependency symlink whose launch policy can split that identity
selects the child.

When a mapped script imports an external package, Mincho lets the child
linker emit the request. The runtime resolves it from the output module or
its host-provided `require`. Unchanged Node builtins can keep native identity.

When an SDK inserts an opaque resolver before Mincho, a detached
`build.resolve()` started in `onStart` can overlap an identical real mapped
import. If both have the same request fields and `pluginData`, the returned
URL alone cannot identify which operation selected it. Automatic watches for
that mapping can then be missing. An SDK needing those watches can await the
lookup in its start callback or pass distinct `pluginData` on the query.
Ordinary direct plugin use keeps its automatic watches.

### Child compiler JSON loaders

Register child loaders in `CompileOptions.plugins` when a host supplies JSON
independently of the source file. A loader that returns contents owns that
result. When it declines, later loaders and the native esbuild loader can run.

An SDK can also append a loader after Mincho. For a file import with
`with { type: "json" }`, a request using `CompilationCache` checks the readable
backing when Mincho's compiler configuration identifies a data loader. This
also applies when an SDK wrapper bypasses result reuse. A loader installed only
inside the wrapper does not establish that classification. Mincho samples the
backing at standalone completion or during an explicit `cache.end()`. A change
after that sample can precede completion of the output write. If it changes while
the final loader is unobserved, that request fails. This can also happen when
the SDK returned its own valid JSON and the edit was unrelated to that value.
A subsequent watch build runs the loaders again. The child result is ineligible
for memory and filesystem replay.

This additional check applies to data normally read by the managed compiler.
Unmanaged compilations, unknown data extensions and host-managed paths such
as a custom manifest reader or a separate declared plugin chain keep their
own publication behavior. For data handed to the native browser loader, including in an
uncached build, a physical input in the metafile retains its backing check. An input shown
only as disabled releases the check. Without a metafile, Mincho can retain
the check conservatively, even for an unknown extension. A loader may supply
valid JSON once and still see the request rejected after an independent edit
to its backing file. A fresh build runs the loader again. An explicit byte reader retains
the interpretation of the file's configured loader.

## Semantic dependencies and CSS effects

For a closed, declarative ESM dependency, an inspected export can retain its
consumer's transform when only unrelated exports change. The check includes
selected object members and their local captures. A changed used value, unknown
effect, mutable export, getter, CommonJS export or resolver-policy change keeps
full invalidation. Reused metadata is refreshed to the current provider source.

Cached sidecar compilation restores dependency watches and native asset output.
CSS evaluation and registry publication still run for each build. In Vite,
replacement CSS is staged until input validation completes and the owner
request is still current. Unchanged CSS remains available during an update;
deleted owners and failed current requests clear their generated artifacts.
A delayed older request cannot replace a newer owner's styles.

## Verification

The regression suites cover input edits with unchanged timestamps, concurrent
callers, failed-provider retry, parser immutability, environment isolation,
semantic export changes, asset replay and stale CSS publication.

The [compilation benchmark](./compilation-performance.md#reproducible-compilation-benchmark)
also has `logic-24`, `helpers-24`, `tokens-used-24`, `tokens-unused-24` and
`environments-24` workloads. Development edits call Vite's watcher hooks before
invalidating the module graph. Use an actual parent/candidate pair and record
uninstrumented timings separately from `--diagnostics` counters.

Measure your workload before choosing cache settings.
