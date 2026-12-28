# @mincho-js/css

## 1.0.0

### Major Changes

- [#366](https://github.com/mincho-js/mincho/pull/366) [`81d8ce2`](https://github.com/mincho-js/mincho/commit/81d8ce2bc8b789f1b0744e44d7c70d9a539aaa01) Thanks [@black7375](https://github.com/black7375)! - **V5 Release: Strict Immutable Graph, Compact Scoped Runtime, and Sidecar Stylesheet Contract**

  This release introduces the complete V5 contract for defineRules preset serialization, package boundaries, and stylesheet compilation.

  ### Breaking Changes
  - **V5 Graph Schema**: Replaced the legacy V3/V4 flat preset metadata with a strict, immutable, content-addressed V5 node graph. Presets are composed of immutable parent nodes and local atoms, resolving class conflicts deterministically via last-parent-wins or local-wins Depth First Search (DFS). Legacy V3/V4 artifacts or custom mapping types are no longer supported and fail with direct validation errors.
  - **Authoring & Runtime Separation**: Established a clear package boundary split. Apps import runtime-safe, graph-free compiled exports from the package root `.`, while downstream library authoring `.css.ts` files import authoring preset nodes and types from `./preset`. Explicit full-package sidecars are accessed via `./style.css`.
  - **Compact Scoped cx**: Dynamic `cx` runtime output has been minimized to exclude the heavy V5 graph/provenance. It now carries only a compact `classWrites` lookup mapping valid classes to internal write IDs, plus optional marker `segments` for runtime state. Static `cx` emits static class name literals at build time with no runtime table.
  - **Sidecar Stylesheet Auto-Loading**: Pre-compiled package stylesheets containing own-atom rules are automatically resolved relative to the entry chunk. Hand-editing or manual stylesheet linking is no longer required, though `./style.css` remains as an explicit bundle escape hatch.

  ### Known Limitations
  - Published package stylesheets contain all defined component rules; pruning unused component declarations is not performed at the asset level.
  - Native Node.js runtimes cannot load `.css.ts` or CSS-importing root exports without a bundler integration.
  - Scoped style hydration is global to the active environment; per-export or partial-hydration models are not implemented.

  ### Migration Guidance

  Rebuild all providers using the V5 compiler and update downstream `.css.ts` style definitions to import the `./preset` subpath for authoring. Legacy V3/V4 preset compatibility is unsupported.

- [#387](https://github.com/mincho-js/mincho/pull/387) [`0ee56d1`](https://github.com/mincho-js/mincho/commit/0ee56d1a3ca772e9aab023b46947ee7e7b415eb9) Thanks [@black7375](https://github.com/black7375)! - Remove the `theme(contract, replacementTokens, debugId?)` form. Replace existing-contract themes with `theme.extends(...)`. `theme.with<T>()` handles now provide type-fixed `handle.extends(...)` support.

  Direct theme creation reserves the top-level `{ vars, values, cssVarByPath }` shape when all three fields are plain objects. Nest or rename token groups with this shape; the public input types now match the runtime contract check.

### Minor Changes

- [#308](https://github.com/mincho-js/mincho/pull/308) [`7396e4f`](https://github.com/mincho-js/mincho/commit/7396e4f8870b0959bb1ae99e279f3544def0180f) Thanks [@black7375](https://github.com/black7375)! - - `defineRules`: Properties and shortcuts

- [#267](https://github.com/mincho-js/mincho/pull/267) [`743384f`](https://github.com/mincho-js/mincho/commit/743384fe107bc2ce523f3b1879690e8e81dfdc24) Thanks [@black7375](https://github.com/black7375)! - **theme**
  - Add `theme()` `this.fallbackVar()` API

- [#219](https://github.com/mincho-js/mincho/pull/219) [`90cde80`](https://github.com/mincho-js/mincho/commit/90cde801cc0133649869bfed9c2e053aa600f6db) Thanks [@black7375](https://github.com/black7375)! - **Compatibility**

  - Separate vanilla extract API to `./compat` entry point for backward compatibility.

- [#227](https://github.com/mincho-js/mincho/pull/227) [`60ebee5`](https://github.com/mincho-js/mincho/commit/60ebee56170b3b683b72eb721fdd26bfc46ce338) Thanks [@black7375](https://github.com/black7375)! - **css**

  - Add `css.with()` API

- [#470](https://github.com/mincho-js/mincho/pull/470) [`073824e`](https://github.com/mincho-js/mincho/commit/073824e0f9b8eece913fa5cde684620325d12663) Thanks [@black7375](https://github.com/black7375)! - Add the `selectors` namespace with position and quantity conditions, selector
  composition, and filtered direct-child matching. Export the same 33 functions
  from the CSS package and the lightweight `@mincho-js/css/selectors` entry, with
  ESM tree shaking, CommonJS interoperability, and TypeScript declarations for
  Node10 and NodeNext resolution. Helpers evaluated in `.css.ts` leave standard
  CSS without selector utility JavaScript in application bundles.

- [#465](https://github.com/mincho-js/mincho/pull/465) [`00b3446`](https://github.com/mincho-js/mincho/commit/00b3446493ba1e06c1ab56991a7539b7338dfc1f) Thanks [@black7375](https://github.com/black7375)! - Add `defineRules.extends(parent, config)` to inherit configuration and preset snapshots, merge named values, and replace allowed-value arrays with child definitions.

  Preserve definition metadata through serialization, defer imported definition registration until CSS is used, and recognize extended definitions when optimizing scoped `cx` calls.

- [#271](https://github.com/mincho-js/mincho/pull/271) [`50145b3`](https://github.com/mincho-js/mincho/commit/50145b3eca703e9884113b58eecd0c6ecb8631d3) Thanks [@black7375](https://github.com/black7375)! - **theme**
  - Add `theme()` `this.raw()` API

- [#242](https://github.com/mincho-js/mincho/pull/242) [`aafcd1c`](https://github.com/mincho-js/mincho/commit/aafcd1c4380d6778f7ee1864c08a56f46944ae91) Thanks [@black7375](https://github.com/black7375)! - **css**

  - Add `rules.with()` API

- [#273](https://github.com/mincho-js/mincho/pull/273) [`1bb5010`](https://github.com/mincho-js/mincho/commit/1bb50106844d162d26f1f470ef0cae0565461708) Thanks [@Jeong-jj](https://github.com/Jeong-jj)! - **rules - compat**
  - Add `recipe` in the compat layer.
  - Separate `rules` implementation to `compat-impl.ts` to support compound object variants in `recipe`.

- [#246](https://github.com/mincho-js/mincho/pull/246) [`d9445d5`](https://github.com/mincho-js/mincho/commit/d9445d541aae580053755bfc3a5f9e07620241d0) Thanks [@black7375](https://github.com/black7375)! - **css**

  - Add `selector()` utility for computed property names

- [#272](https://github.com/mincho-js/mincho/pull/272) [`4a185b4`](https://github.com/mincho-js/mincho/commit/4a185b470a8d24ecc6badcb46ea4c0408e486a07) Thanks [@black7375](https://github.com/black7375)! - **theme**
  - Add `theme()` `this.fallbackVar()` API

- [#502](https://github.com/mincho-js/mincho/pull/502) [`1ec6496`](https://github.com/mincho-js/mincho/commit/1ec64963bcfc62a16a1008ff762bfabbe092d08a) Thanks [@black7375](https://github.com/black7375)! - Publish Layout as an independent package with pure core, CSS authoring and
  stylesheet entry points. Existing CSS Layout paths remain compatible; React
  components move to the independent `@mincho-js/layout-react` package and use
  the canonical core. The unreleased old React layout subpath is removed. The
  compiler recognizes the new public CSS and React paths without changing existing
  generated CSS imports.

- [#472](https://github.com/mincho-js/mincho/pull/472) [`60ef013`](https://github.com/mincho-js/mincho/commit/60ef0135bab512e5439d5f9cd9c8c6af336df50d) Thanks [@black7375](https://github.com/black7375)! - Remove the separate `toggles` option from `rules`, compatibility `recipe`, and
  `styled`. Define boolean states with ordinary `variants` instead:
  `variants: { active: { true: { opacity: 1 }, false: { opacity: 0.5 } } }`.

  Migrate each existing toggle style into its variant's `true` branch. Boolean
  selections, defaults, compound conditions and inheritance remain supported.
  When merging existing definitions, place the migrated boolean groups after the
  original variant groups to preserve their class ordering.

  Public generic types no longer take a separate toggle parameter:
  `PatternOptions<Variants, Props>`, `PatternOptionsToProps<Variants, Props>` and
  `StyledComponent<ComponentProps, Component, Variants, Props>`. The
  `ConditionalVariants` merge type is removed.

  Recipes without variants accept empty selections and defaults. Array selections
  ignore `__proto__` entries without inheriting their properties.

- [#265](https://github.com/mincho-js/mincho/pull/265) [`6482954`](https://github.com/mincho-js/mincho/commit/6482954eb32b6a69037d45ba1f4f0da5b80a411c) Thanks [@black7375](https://github.com/black7375)! - **theme**
  - Add `theme()` base usage and reference variables

- [#232](https://github.com/mincho-js/mincho/pull/232) [`c268326`](https://github.com/mincho-js/mincho/commit/c268326ae498f7c2d1f0504d517fd4d340a1169f) Thanks [@black7375](https://github.com/black7375)! - **css**

  - Add `rules.raw()` API

- [#465](https://github.com/mincho-js/mincho/pull/465) [`9dd1566`](https://github.com/mincho-js/mincho/commit/9dd1566e067a106deba4e081298d8106321530c5) Thanks [@black7375](https://github.com/black7375)! - Add `rules.extends(parent, options, debugId?)` and `rules.with(...).extends(parent, style, debugId?)`.

  Reuse inherited classes and prop variables while exposing child class references for added styles. Preserve extension metadata through serialization and retain ancestor CSS imports across packages.

  Preserve compiled and compact runtimes, private recipe pruning, compiler resource provenance, and cached package CSS dependency graphs.

- [#222](https://github.com/mincho-js/mincho/pull/222) [`ee6e517`](https://github.com/mincho-js/mincho/commit/ee6e51736f26effa8bcb72d8d5cd907c2de629d8) Thanks [@black7375](https://github.com/black7375)! - **css**

  - Add `css.multiple()` API

- [#472](https://github.com/mincho-js/mincho/pull/472) [`2e8edb0`](https://github.com/mincho-js/mincho/commit/2e8edb0fdb25ec98466756317dcb4ca8c4ca37ff) Thanks [@black7375](https://github.com/black7375)! - Return a scoped `rules` factory from `defineRules()` and `defineRules.extends()`.
  Recipe base, variant, and compound styles use the definition's properties,
  tokens, shortcuts, conditions, and authoring context. Keep the existing recipe
  runtime, boolean variant inference, dynamic props, and inheritance behavior.

  Support `raw`, `multiple`, `with`, and `extends` helpers and serialization of
  exported authoring factories. Generated recipes do not carry the scoped resolver
  into application runtime bundles.

  Preserve contextual typing and editor completions for scoped styles, callbacks,
  variant selections, and dynamic props across the authoring helpers, including
  independent recipes in `multiple()` and inherited variants in `extends()`.
  Use TypeScript 5.7 or newer for inference across all scoped recipe helpers;
  TypeScript 5.4–5.6 cannot infer some `rules.multiple()` compound callbacks.
  Loading the package's public root declarations now requires at least TypeScript
  5.4 due to the scoped recipe types' built-in `NoInfer` intrinsic. This also applies to
  consumers that only use `css` or standalone `rules`, and to packages such as
  `@mincho-js/react` that load these declarations.

- [#308](https://github.com/mincho-js/mincho/pull/308) [`d601036`](https://github.com/mincho-js/mincho/commit/d60103698a0cfe301d13a972de1d2ffdcc024fd2) Thanks [@black7375](https://github.com/black7375)! - - `defineRules` - functional properties and shortcuts

- [`4be9b2f`](https://github.com/mincho-js/mincho/commit/4be9b2f357c03add5b99b4cb943bc55b9de270e5) Thanks [@black7375](https://github.com/black7375)! - Add the independent `@mincho-js/squircle` package with a fixed-size
  `squircle()` class pattern and framework-independent squircle geometry helpers.
  Add the polymorphic React `SquircleMask` component in the independent
  `@mincho-js/squircle-react` package. Corners are
  clipped with `clip-path`: fixed sizes render an exact `path()` on the server
  without DOM measurement, and responsive sizes share a class rule with one
  size-independent CSS `shape()`, inserted on mount. A shared observer checks for
  size constraints; exact measured paths handle clamped corners, unsupported
  `shape()`, and blocked stylesheets. Server-rendered base styles preserve the
  border box and rounded fallback through hydration.

  The original CSS subpaths remain forwarding entrypoints to the same geometry
  and authoring implementation. The React adapter has a separate package entrypoint and consumes the independent
  core.

- [#176](https://github.com/mincho-js/mincho/pull/176) [`6f7b980`](https://github.com/mincho-js/mincho/commit/6f7b9801c216a3ae4d7a2359a78bbad6427aa63b) Thanks [@Jeong-jj](https://github.com/Jeong-jj)! - **rules**

  - Add `rules.multiple()` API

- [#273](https://github.com/mincho-js/mincho/pull/273) [`ba7f2b6`](https://github.com/mincho-js/mincho/commit/ba7f2b608a402a457be00d39c6f1fb6931c80cb4) Thanks [@Jeong-jj](https://github.com/Jeong-jj)! - **css - compat**
  - Add `styleVariants` in the compat layer.
  - Separate `css.multiple` implementation to `compat-impl.ts` to support mapping callback in `styleVariants`.

- [#343](https://github.com/mincho-js/mincho/pull/343) [`fe2a589`](https://github.com/mincho-js/mincho/commit/fe2a58979df78473a2b2f8e203f022d21b787076) Thanks [@black7375](https://github.com/black7375)! - Add defineRules.propertyValues for sharing property definitions across CSS properties.

### Patch Changes

- [#482](https://github.com/mincho-js/mincho/pull/482) [`220729b`](https://github.com/mincho-js/mincho/commit/220729b9a8f72383d1856910712735072448652d) Thanks [@black7375](https://github.com/black7375)! - Export the existing `mincho$` static block helper for styles authored beside
  components. Resolve extracted dependency styles within their own package scopes
  so published presets retain valid origins when used through co-location.

- [#427](https://github.com/mincho-js/mincho/pull/427) [`994d28b`](https://github.com/mincho-js/mincho/commit/994d28b3328834a4d05fd67f79c29ce75b0cf21c) Thanks [@black7375](https://github.com/black7375)! - Expose a pure ESM/CommonJS `@mincho-js/css/classname` entry and isolate recipe and
  scoped class runtime modules so unused generated helpers can be removed without
  dropping CSS authoring or registry effects. Babel imports generated class merging
  from the classname entry and removes unused compiler-owned imports. Babel
  requires the matching CSS release as a peer dependency so generated imports
  resolve the new runtime subpath. Update the CSS package alongside Babel.

- [#388](https://github.com/mincho-js/mincho/pull/388) [`34147d5`](https://github.com/mincho-js/mincho/commit/34147d54057a4b8e89c719a37c9340a2c4fda15b) Thanks [@black7375](https://github.com/black7375)! - Traverse deep preset dependency graphs without recursive calls.

  Handle deeply nested preset inputs and reject array cycles without recursive traversal.

  Avoid repeated canonical hash calculations and reuse privately verified immutable preset nodes.

  Order package CSS by dependency and accept preset artifacts and registry sessions across ESM/CJS declaration formats. Validate both formats against installed packages while keeping cold source type builds independent of release output.

  Serialize registry operations across ESM/CJS module instances.

- [#209](https://github.com/mincho-js/mincho/pull/209) [`df91f14`](https://github.com/mincho-js/mincho/commit/df91f148cf4c0db6a19f544fb993943cc1f50a70) Thanks [@black7375](https://github.com/black7375)! - **Types**

  - Add `VariantStyle` type for constrained variant styles
  - Allow nested selector in `globalCss` function

- [#249](https://github.com/mincho-js/mincho/pull/249) [`9699f0d`](https://github.com/mincho-js/mincho/commit/9699f0d9628ec431f49dda9ef329d58516794189) Thanks [@black7375](https://github.com/black7375)! - **package**

  - Achieve all [Are the types wrong](https://github.com/arethetypeswrong/arethetypeswrong.github.io) using [vite-plugin-dts-build's dual mode](https://github.com/black7375/vite-plugin-dts-build#dual-module-support).

- [#496](https://github.com/mincho-js/mincho/pull/496) [`fe68516`](https://github.com/mincho-js/mincho/commit/fe6851660fbbd8c09b6ba44fc1602a5e8416b447) Thanks [@black7375](https://github.com/black7375)! - Reduce TypeScript work for conditional styles passed to `defineRules`. Build Theme UI declarations from library sources and check the Theme UI tests in a separate TypeScript project.

- [#477](https://github.com/mincho-js/mincho/pull/477) [`f49ffb0`](https://github.com/mincho-js/mincho/commit/f49ffb064ad78879b1e7835808cd3f2d57ab2bbe) Thanks [@black7375](https://github.com/black7375)! - Add separate Theme UI contract and preset packages for Mincho. Provide token
  contract types, the shared `themeSpec(vars)` property mappings, and optional
  `normalizeTheme()` conversion for original Theme UI token values.

  Ship normalized preset values, compiled theme classes, color modes, variables,
  and an explicit static stylesheet. Each preset exposes native `css`, `rules`,
  `cx`, and `preset` APIs so consumers create their own component styles. Custom
  themes use native `theme()` and `defineRules()`.

  Preserve the upstream preset values and Theme Spec semantics with Mincho's CSS
  types. Use original Theme UI types only as development compatibility references.

  Resolve conditional token values before generating atomic styles, and decompose
  spacing shortcuts into directional properties for precise `cx()` composition.

  Allow optional condition maps in `defineRules()`, omitting undefined entries,
  so dynamically sized breakpoint maps do not promise missing condition keys.

- [#466](https://github.com/mincho-js/mincho/pull/466) [`902fc4c`](https://github.com/mincho-js/mincho/commit/902fc4c53b167fcacf671977b9f45c0379ad4d17) Thanks [@black7375](https://github.com/black7375)! - Update compiler and runtime dependencies to patched releases. Validate the
  dist-chunk and static-style adapters with Vite 7.3.7 and vanilla-extract CSS 1.21.3,
  and serialize MagicString source maps at the Rollup plugin boundary.

- [#252](https://github.com/mincho-js/mincho/pull/252) [`089a50c`](https://github.com/mincho-js/mincho/commit/089a50c45d6807f6705acdf1165700fbb0dd7b14) Thanks [@black7375](https://github.com/black7375)! - **export**
  - `PropDefinitionOutput` type
- Updated dependencies [[`2abf22f`](https://github.com/mincho-js/mincho/commit/2abf22fcdc3409efc02d558efc2086e04256e4d8), [`81d8ce2`](https://github.com/mincho-js/mincho/commit/81d8ce2bc8b789f1b0744e44d7c70d9a539aaa01), [`1ec6496`](https://github.com/mincho-js/mincho/commit/1ec64963bcfc62a16a1008ff762bfabbe092d08a), [`8f5d1dd`](https://github.com/mincho-js/mincho/commit/8f5d1dd118ee50bc84519181a2a95d0025f8f9b3), [`4be9b2f`](https://github.com/mincho-js/mincho/commit/4be9b2f357c03add5b99b4cb943bc55b9de270e5), [`9699f0d`](https://github.com/mincho-js/mincho/commit/9699f0d9628ec431f49dda9ef329d58516794189), [`902fc4c`](https://github.com/mincho-js/mincho/commit/902fc4c53b167fcacf671977b9f45c0379ad4d17), [`0b49f8a`](https://github.com/mincho-js/mincho/commit/0b49f8a4a617273bd300879ab930d2303e53192d)]:
  - @mincho-js/transform-to-vanilla@1.0.0
  - @mincho-js/layout@0.1.0
  - @mincho-js/squircle@0.1.0

## 0.2.2

### Patch Changes

- Updated dependencies [[`1c89ca9`](https://github.com/mincho-js/mincho/commit/1c89ca943c9d1495230145d47cf810d820aeddbb)]:
  - @mincho-js/transform-to-vanilla@0.2.2

## 0.2.1

### Patch Changes

- Updated dependencies [[`98a9c93`](https://github.com/mincho-js/mincho/commit/98a9c9335f84407717cd5fd7d62ce6c6070af284)]:
  - @mincho-js/transform-to-vanilla@0.2.1

## 0.2.0

### Minor Changes

- [#182](https://github.com/mincho-js/mincho/pull/182) [`d840ee2`](https://github.com/mincho-js/mincho/commit/d840ee2979fe23a0ddd97b9e182638b94ccf0d98) Thanks [@black7375](https://github.com/black7375)! - **Big Changes**
  - co-location: [@sangkukbae](https://github.com/sangkukbae)'s work, It's still experimental.
  - packages: `node16` supports

### Patch Changes

- Updated dependencies [[`d840ee2`](https://github.com/mincho-js/mincho/commit/d840ee2979fe23a0ddd97b9e182638b94ccf0d98)]:
  - @mincho-js/transform-to-vanilla@0.2.0

## 0.1.0

### Minor Changes

- [#164](https://github.com/mincho-js/mincho/pull/164) [`69b3b39`](https://github.com/mincho-js/mincho/commit/69b3b3990e3507da43ee68058a2d02ee28aef26a) Thanks [@black7375](https://github.com/black7375)! - Support `rules` known as variants

### Patch Changes

- [#167](https://github.com/mincho-js/mincho/pull/167) [`8cb8a01`](https://github.com/mincho-js/mincho/commit/8cb8a01e378ade3a881098e65f57509eaef0c8c2) Thanks [@dependabot](https://github.com/apps/dependabot)! - update dependencies

- Updated dependencies [[`69b3b39`](https://github.com/mincho-js/mincho/commit/69b3b3990e3507da43ee68058a2d02ee28aef26a)]:
  - @mincho-js/transform-to-vanilla@0.1.0

## 0.0.4

### Patch Changes

- [#116](https://github.com/mincho-js/mincho/pull/116) [`9d5f878`](https://github.com/mincho-js/mincho/commit/9d5f878754e216b21fa233e215b25523c822a9a7) Thanks [@black7375](https://github.com/black7375)! - Variant features

- Updated dependencies [[`9d5f878`](https://github.com/mincho-js/mincho/commit/9d5f878754e216b21fa233e215b25523c822a9a7)]:
  - @mincho-js/transform-to-vanilla@0.0.3

## 0.0.3

### Patch Changes

- [#84](https://github.com/mincho-js/mincho/pull/84) [`747fc29`](https://github.com/mincho-js/mincho/commit/747fc29ef35ad113981bb31ac2e7617dc280d05b) Thanks [@Jeong-jj](https://github.com/Jeong-jj)! - Edit logo image raw path

## 0.0.2

### Patch Changes

- [#66](https://github.com/mincho-js/mincho/pull/66) [`3db93f7`](https://github.com/mincho-js/mincho/commit/3db93f706ee39bd4365891e5c8fd25c66609a99f) Thanks [@black7375](https://github.com/black7375)! - First released

- Updated dependencies [[`3db93f7`](https://github.com/mincho-js/mincho/commit/3db93f706ee39bd4365891e5c8fd25c66609a99f)]:
  - @mincho-js/transform-to-vanilla@0.0.2
