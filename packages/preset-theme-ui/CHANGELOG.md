# @mincho-js/preset-theme-ui

## 0.2.0

### Minor Changes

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

### Patch Changes

- [#477](https://github.com/mincho-js/mincho/pull/477) [`6863747`](https://github.com/mincho-js/mincho/commit/68637474727ae3844989ffbe6c47409c53123c35) Thanks [@black7375](https://github.com/black7375)! - Add scoped Theme UI JSX authoring and consumer-compiled semantic component factories. Preserve native Mincho token contracts, original preset variants and inheritance, and explicit CSS overrides through separate component cascade layers.

  Expose the original base, system, and dark source data through the existing preset data entry for build-time adapters.

- Updated dependencies [[`7396e4f`](https://github.com/mincho-js/mincho/commit/7396e4f8870b0959bb1ae99e279f3544def0180f), [`743384f`](https://github.com/mincho-js/mincho/commit/743384fe107bc2ce523f3b1879690e8e81dfdc24), [`90cde80`](https://github.com/mincho-js/mincho/commit/90cde801cc0133649869bfed9c2e053aa600f6db), [`60ebee5`](https://github.com/mincho-js/mincho/commit/60ebee56170b3b683b72eb721fdd26bfc46ce338), [`220729b`](https://github.com/mincho-js/mincho/commit/220729b9a8f72383d1856910712735072448652d), [`073824e`](https://github.com/mincho-js/mincho/commit/073824e0f9b8eece913fa5cde684620325d12663), [`00b3446`](https://github.com/mincho-js/mincho/commit/00b3446493ba1e06c1ab56991a7539b7338dfc1f), [`81d8ce2`](https://github.com/mincho-js/mincho/commit/81d8ce2bc8b789f1b0744e44d7c70d9a539aaa01), [`50145b3`](https://github.com/mincho-js/mincho/commit/50145b3eca703e9884113b58eecd0c6ecb8631d3), [`aafcd1c`](https://github.com/mincho-js/mincho/commit/aafcd1c4380d6778f7ee1864c08a56f46944ae91), [`1bb5010`](https://github.com/mincho-js/mincho/commit/1bb50106844d162d26f1f470ef0cae0565461708), [`d9445d5`](https://github.com/mincho-js/mincho/commit/d9445d541aae580053755bfc3a5f9e07620241d0), [`4a185b4`](https://github.com/mincho-js/mincho/commit/4a185b470a8d24ecc6badcb46ea4c0408e486a07), [`1ec6496`](https://github.com/mincho-js/mincho/commit/1ec64963bcfc62a16a1008ff762bfabbe092d08a), [`60ef013`](https://github.com/mincho-js/mincho/commit/60ef0135bab512e5439d5f9cd9c8c6af336df50d), [`6482954`](https://github.com/mincho-js/mincho/commit/6482954eb32b6a69037d45ba1f4f0da5b80a411c), [`c268326`](https://github.com/mincho-js/mincho/commit/c268326ae498f7c2d1f0504d517fd4d340a1169f), [`994d28b`](https://github.com/mincho-js/mincho/commit/994d28b3328834a4d05fd67f79c29ce75b0cf21c), [`9dd1566`](https://github.com/mincho-js/mincho/commit/9dd1566e067a106deba4e081298d8106321530c5), [`ee6e517`](https://github.com/mincho-js/mincho/commit/ee6e51736f26effa8bcb72d8d5cd907c2de629d8), [`34147d5`](https://github.com/mincho-js/mincho/commit/34147d54057a4b8e89c719a37c9340a2c4fda15b), [`2e8edb0`](https://github.com/mincho-js/mincho/commit/2e8edb0fdb25ec98466756317dcb4ca8c4ca37ff), [`df91f14`](https://github.com/mincho-js/mincho/commit/df91f148cf4c0db6a19f544fb993943cc1f50a70), [`d601036`](https://github.com/mincho-js/mincho/commit/d60103698a0cfe301d13a972de1d2ffdcc024fd2), [`4be9b2f`](https://github.com/mincho-js/mincho/commit/4be9b2f357c03add5b99b4cb943bc55b9de270e5), [`6f7b980`](https://github.com/mincho-js/mincho/commit/6f7b9801c216a3ae4d7a2359a78bbad6427aa63b), [`ba7f2b6`](https://github.com/mincho-js/mincho/commit/ba7f2b608a402a457be00d39c6f1fb6931c80cb4), [`9699f0d`](https://github.com/mincho-js/mincho/commit/9699f0d9628ec431f49dda9ef329d58516794189), [`0ee56d1`](https://github.com/mincho-js/mincho/commit/0ee56d1a3ca772e9aab023b46947ee7e7b415eb9), [`fe2a589`](https://github.com/mincho-js/mincho/commit/fe2a58979df78473a2b2f8e203f022d21b787076), [`fe68516`](https://github.com/mincho-js/mincho/commit/fe6851660fbbd8c09b6ba44fc1602a5e8416b447), [`f49ffb0`](https://github.com/mincho-js/mincho/commit/f49ffb064ad78879b1e7835808cd3f2d57ab2bbe), [`902fc4c`](https://github.com/mincho-js/mincho/commit/902fc4c53b167fcacf671977b9f45c0379ad4d17), [`089a50c`](https://github.com/mincho-js/mincho/commit/089a50c45d6807f6705acdf1165700fbb0dd7b14)]:
  - @mincho-js/css@1.0.0
  - @mincho-js/theme-ui@0.2.0
