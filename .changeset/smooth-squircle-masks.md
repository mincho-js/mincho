---
"@mincho-js/css": minor
"@mincho-js/squircle": minor
"@mincho-js/squircle-react": minor
---

Add the independent `@mincho-js/squircle` package with a fixed-size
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
