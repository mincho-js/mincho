# @mincho-js/react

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

### Minor Changes

- [#486](https://github.com/mincho-js/mincho/pull/486) [`2abf22f`](https://github.com/mincho-js/mincho/commit/2abf22fcdc3409efc02d558efc2086e04256e4d8) Thanks [@black7375](https://github.com/black7375)! - Allow JSX CSS props to use a module's `defineRules()` CSS function through
  `jsxCssProp: { importSource }`. Register the same function with React's
  `CssPropConfig` interface to type-check the definition's properties and tokens
  directly in JSX. Styles remain compiled to static CSS.

  Allow dotted export paths such as `system.css` in `extractCalls` so presets
  can publish reusable extraction metadata for their named definitions.

  Share compile-time numeric unit classification with React's definition adapter.

- [#344](https://github.com/mincho-js/mincho/pull/344) [`06d761b`](https://github.com/mincho-js/mincho/commit/06d761b260f6fc5610cef26e76b11de661e41d64) Thanks [@black7375](https://github.com/black7375)! - Add optional React JSX `css` prop v2 support through scoped React JSX runtime exports and opt-in `jsxCssProp` transform, integration, Vite, and Esbuild options. Inline object `css` props compile through Mincho CSS-rule extraction, existing class values compile through `cx(...)`, and custom/member/custom-element targets rely on a `className` forwarding contract with runtime guards for missed transforms.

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

- [#477](https://github.com/mincho-js/mincho/pull/477) [`5c17b7d`](https://github.com/mincho-js/mincho/commit/5c17b7d7b73fbfc969992632b1175e8380f9bdce) Thanks [@black7375](https://github.com/black7375)! - Add a React `defineRules()` adapter that accepts a core CSS definition, keeps
  its `css`, `rules`, `cx`, and `preset`, and adds a typed `styled` factory for
  intrinsic elements. Components use the definition's tokens and compile to the
  existing styled runtime and static recipes.

  Dynamic length props convert numeric values to pixels. Unitless properties and
  explicit CSS strings retain their values; mixed length and unitless targets
  require an explicit string for nonzero values.

- [#477](https://github.com/mincho-js/mincho/pull/477) [`9cc0076`](https://github.com/mincho-js/mincho/commit/9cc007671649393194caf05b2e1f11debb524b5b) Thanks [@black7375](https://github.com/black7375)! - Provide `WithCssProp` for preset-specific JSX runtimes without global type
  augmentation. Export data-only `styledCalls` from `/config` so React presets can
  register callable and tagged `styled` APIs for build-time extraction.

- [#275](https://github.com/mincho-js/mincho/pull/275) [`4504956`](https://github.com/mincho-js/mincho/commit/4504956736658a23a6f0a5d9510bf066a43e614c) Thanks [@black7375](https://github.com/black7375)! - **styled**
  - Add `styled.div` like shorthand API

### Patch Changes

- [#252](https://github.com/mincho-js/mincho/pull/252) [`089a50c`](https://github.com/mincho-js/mincho/commit/089a50c45d6807f6705acdf1165700fbb0dd7b14) Thanks [@black7375](https://github.com/black7375)! - **type**
  - type safety export for `styled` function

- [#249](https://github.com/mincho-js/mincho/pull/249) [`9699f0d`](https://github.com/mincho-js/mincho/commit/9699f0d9628ec431f49dda9ef329d58516794189) Thanks [@black7375](https://github.com/black7375)! - **package**

  - Achieve all [Are the types wrong](https://github.com/arethetypeswrong/arethetypeswrong.github.io) using [vite-plugin-dts-build's dual mode](https://github.com/black7375/vite-plugin-dts-build#dual-module-support).

- Updated dependencies [[`7396e4f`](https://github.com/mincho-js/mincho/commit/7396e4f8870b0959bb1ae99e279f3544def0180f), [`743384f`](https://github.com/mincho-js/mincho/commit/743384fe107bc2ce523f3b1879690e8e81dfdc24), [`90cde80`](https://github.com/mincho-js/mincho/commit/90cde801cc0133649869bfed9c2e053aa600f6db), [`60ebee5`](https://github.com/mincho-js/mincho/commit/60ebee56170b3b683b72eb721fdd26bfc46ce338), [`220729b`](https://github.com/mincho-js/mincho/commit/220729b9a8f72383d1856910712735072448652d), [`073824e`](https://github.com/mincho-js/mincho/commit/073824e0f9b8eece913fa5cde684620325d12663), [`2abf22f`](https://github.com/mincho-js/mincho/commit/2abf22fcdc3409efc02d558efc2086e04256e4d8), [`00b3446`](https://github.com/mincho-js/mincho/commit/00b3446493ba1e06c1ab56991a7539b7338dfc1f), [`81d8ce2`](https://github.com/mincho-js/mincho/commit/81d8ce2bc8b789f1b0744e44d7c70d9a539aaa01), [`50145b3`](https://github.com/mincho-js/mincho/commit/50145b3eca703e9884113b58eecd0c6ecb8631d3), [`aafcd1c`](https://github.com/mincho-js/mincho/commit/aafcd1c4380d6778f7ee1864c08a56f46944ae91), [`1bb5010`](https://github.com/mincho-js/mincho/commit/1bb50106844d162d26f1f470ef0cae0565461708), [`d9445d5`](https://github.com/mincho-js/mincho/commit/d9445d541aae580053755bfc3a5f9e07620241d0), [`4a185b4`](https://github.com/mincho-js/mincho/commit/4a185b470a8d24ecc6badcb46ea4c0408e486a07), [`1ec6496`](https://github.com/mincho-js/mincho/commit/1ec64963bcfc62a16a1008ff762bfabbe092d08a), [`60ef013`](https://github.com/mincho-js/mincho/commit/60ef0135bab512e5439d5f9cd9c8c6af336df50d), [`6482954`](https://github.com/mincho-js/mincho/commit/6482954eb32b6a69037d45ba1f4f0da5b80a411c), [`c268326`](https://github.com/mincho-js/mincho/commit/c268326ae498f7c2d1f0504d517fd4d340a1169f), [`994d28b`](https://github.com/mincho-js/mincho/commit/994d28b3328834a4d05fd67f79c29ce75b0cf21c), [`9dd1566`](https://github.com/mincho-js/mincho/commit/9dd1566e067a106deba4e081298d8106321530c5), [`ee6e517`](https://github.com/mincho-js/mincho/commit/ee6e51736f26effa8bcb72d8d5cd907c2de629d8), [`34147d5`](https://github.com/mincho-js/mincho/commit/34147d54057a4b8e89c719a37c9340a2c4fda15b), [`8f5d1dd`](https://github.com/mincho-js/mincho/commit/8f5d1dd118ee50bc84519181a2a95d0025f8f9b3), [`2e8edb0`](https://github.com/mincho-js/mincho/commit/2e8edb0fdb25ec98466756317dcb4ca8c4ca37ff), [`df91f14`](https://github.com/mincho-js/mincho/commit/df91f148cf4c0db6a19f544fb993943cc1f50a70), [`d601036`](https://github.com/mincho-js/mincho/commit/d60103698a0cfe301d13a972de1d2ffdcc024fd2), [`4be9b2f`](https://github.com/mincho-js/mincho/commit/4be9b2f357c03add5b99b4cb943bc55b9de270e5), [`6f7b980`](https://github.com/mincho-js/mincho/commit/6f7b9801c216a3ae4d7a2359a78bbad6427aa63b), [`ba7f2b6`](https://github.com/mincho-js/mincho/commit/ba7f2b608a402a457be00d39c6f1fb6931c80cb4), [`9699f0d`](https://github.com/mincho-js/mincho/commit/9699f0d9628ec431f49dda9ef329d58516794189), [`0ee56d1`](https://github.com/mincho-js/mincho/commit/0ee56d1a3ca772e9aab023b46947ee7e7b415eb9), [`fe2a589`](https://github.com/mincho-js/mincho/commit/fe2a58979df78473a2b2f8e203f022d21b787076), [`fe68516`](https://github.com/mincho-js/mincho/commit/fe6851660fbbd8c09b6ba44fc1602a5e8416b447), [`f49ffb0`](https://github.com/mincho-js/mincho/commit/f49ffb064ad78879b1e7835808cd3f2d57ab2bbe), [`902fc4c`](https://github.com/mincho-js/mincho/commit/902fc4c53b167fcacf671977b9f45c0379ad4d17), [`0b49f8a`](https://github.com/mincho-js/mincho/commit/0b49f8a4a617273bd300879ab930d2303e53192d), [`089a50c`](https://github.com/mincho-js/mincho/commit/089a50c45d6807f6705acdf1165700fbb0dd7b14)]:
  - @mincho-js/css@1.0.0
  - @mincho-js/transform-to-vanilla@1.0.0

## 0.1.2

### Patch Changes

- Updated dependencies []:
  - @mincho-js/css@0.2.2

## 0.1.1

### Patch Changes

- Updated dependencies []:
  - @mincho-js/css@0.2.1

## 0.1.0

### Minor Changes

- [#182](https://github.com/mincho-js/mincho/pull/182) [`d840ee2`](https://github.com/mincho-js/mincho/commit/d840ee2979fe23a0ddd97b9e182638b94ccf0d98) Thanks [@black7375](https://github.com/black7375)! - **Big Changes**
  - co-location: [@sangkukbae](https://github.com/sangkukbae)'s work, It's still experimental.
  - packages: `node16` supports

### Patch Changes

- Updated dependencies [[`d840ee2`](https://github.com/mincho-js/mincho/commit/d840ee2979fe23a0ddd97b9e182638b94ccf0d98)]:
  - @mincho-js/css@0.2.0
