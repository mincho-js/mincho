# @mincho-js/layout

Intent-first layout using native CSS. The core has no framework or Vanilla
Extract runtime dependency; only the CSS authoring entry requires Vanilla
Extract. React components are available separately in `@mincho-js/layout-react`.

- `@mincho-js/layout` or `@mincho-js/layout/core`: layout types, normalization,
  diagnostics, and native CSS declarations.
- `@mincho-js/layout/css`: build-time `box`, `stack`, `hstack`, `vstack`,
  `item`, and `stackLayout` class patterns for Vanilla Extract.
- `@mincho-js/layout/layout.css`: shared CSS for server-rendered React layouts.

For the React example, install `@mincho-js/layout`,
`@mincho-js/layout-react` and React as direct application dependencies.

```tsx
import { HStack, Item } from "@mincho-js/layout-react";
import "@mincho-js/layout/layout.css";

export function Toolbar() {
  return (
    <HStack gap={8}>
      <Item width={40}>A</Item>
      <Item width="stretch">B</Item>
    </HStack>
  );
}
```

The legacy `@mincho-js/css/layout`, `@mincho-js/css/layout/core`, and
`@mincho-js/css/layout.css` remain compatible and forward to the canonical
implementation. The `@mincho-js/layout-react` adapter uses that same core.
In applications using more than one entry, use a single stylesheet import rather than importing both the old
and new CSS asset.

When compiling Layout JSX with a Mincho build adapter, also declare
`@mincho-js/css` and `@vanilla-extract/css` directly in the application: the
compiled output uses the legacy CSS entries. They are not needed for the
standalone React runtime example above.

See the [layout reference](https://github.com/mincho-js/mincho/tree/main/packages/layout-react)
for the native layout model, supported props, diagnostics and examples.
