# Squircle

Framework-independent smoothed-corner geometry and fixed-size CSS authoring.
The construction follows the cubic–arc–cubic method described in Figma's
[corner smoothing article](https://www.figma.com/blog/desperately-seeking-squircles/).
It is a smoothed rounded rectangle rather than an exact superellipse.

## Geometry

Install `@mincho-js/squircle`. The root and `/core` entrypoints provide pure
geometry, style declarations, and cached mask assets. They need neither React,
DOM APIs, nor vanilla-extract.

```ts
import {
  getSquircleGeometry,
  getSquirclePath,
  getSquircleShape,
  getSquircleStyle
} from "@mincho-js/squircle";

const options = { width: 80, height: 80, radius: 20, smoothing: 0.6 };
const path = getSquirclePath(options);
const shape = getSquircleShape(options);
const geometry = getSquircleGeometry(options);
const style = getSquircleStyle(options);
```

Geometry records contain effective dimensions, radius and smoothing after
clamping. Shape and mask helpers return `null` when native rounded corners
suffice. `getSquircleMask` reuses a bounded cache, while `createSquircleMask`
computes an uncached asset. Both expose the path and lazily encoded image.

## CSS authoring

Install `@vanilla-extract/css` when using the `/css` entrypoint. A fixed-size
class pattern is available for `.css.ts` authoring:

```ts
import { squircle } from "@mincho-js/squircle/css";

export const avatar = squircle({ width: 80, height: 80, radius: 20 });
```

The class fixes the element's border box and `clip-path`. Generate a class
for each fixed size; do not resize it independently with another CSS rule.

The existing `@mincho-js/css/squircle` and `@mincho-js/css/squircle/core`
entrypoints remain compatibility re-exports of this package.

## React adapter

The responsive and fixed-size `SquircleMask` component continues to be supplied
by `@mincho-js/squircle-react`. It uses this package's geometry and cache.
See the full [React SquircleMask guide](../squircle-react/README.md) for sizing,
rendering, accessibility, ref forwarding, and supported browser fallbacks.
