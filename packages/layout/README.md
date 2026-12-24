# @mincho-js/layout

Intent-first layout using native CSS. The core has no React or Vanilla Extract
runtime dependency; only the corresponding entry points require those peers.

- `@mincho-js/layout` or `@mincho-js/layout/core`: layout types, normalization,
  diagnostics, and native CSS declarations.
- `@mincho-js/layout/css`: build-time `box`, `stack`, `hstack`, `vstack`,
  `item`, and `stackLayout` class patterns for Vanilla Extract.
- `@mincho-js/layout/react`: polymorphic `Box`, `Stack`, `HStack`, `VStack` and
  `Item` React components, including development layout inspection.
- `@mincho-js/layout/layout.css`: shared CSS for server-rendered React layouts.

```tsx
import { HStack, Item } from "@mincho-js/layout/react";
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

The legacy `@mincho-js/css/layout`, `@mincho-js/css/layout/core`,
`@mincho-js/css/layout.css`, and `@mincho-js/react/layout` entry points remain
compatible and share the same implementation. In applications using more than
one entry, use a single stylesheet import rather than importing both the old
and new CSS asset.

See the [layout reference](https://github.com/mincho-js/mincho/tree/main/packages/react/layout)
for the native layout model, supported props, diagnostics and examples.
