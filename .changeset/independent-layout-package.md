---
"@mincho-js/layout": minor
"@mincho-js/layout-react": minor
"@mincho-js/css": minor
"@mincho-js/react": minor
"@mincho-js/babel": patch
---

Publish Layout as an independent package with pure core, CSS authoring and
stylesheet entry points. Existing CSS Layout paths remain compatible; React
components move to the independent `@mincho-js/layout-react` package and use
the canonical core. The unreleased old React layout subpath is removed. The
compiler recognizes the new public CSS and React paths without changing existing
generated CSS imports.
