# @mincho-js/layout-react

## 0.1.0

### Minor Changes

- [#502](https://github.com/mincho-js/mincho/pull/502) [`1ec6496`](https://github.com/mincho-js/mincho/commit/1ec64963bcfc62a16a1008ff762bfabbe092d08a) Thanks [@black7375](https://github.com/black7375)! - Publish Layout as an independent package with pure core, CSS authoring and
  stylesheet entry points. Existing CSS Layout paths remain compatible; React
  components move to the independent `@mincho-js/layout-react` package and use
  the canonical core. The unreleased old React layout subpath is removed. The
  compiler recognizes the new public CSS and React paths without changing existing
  generated CSS imports.

### Patch Changes

- Updated dependencies [[`1ec6496`](https://github.com/mincho-js/mincho/commit/1ec64963bcfc62a16a1008ff762bfabbe092d08a)]:
  - @mincho-js/layout@0.1.0
