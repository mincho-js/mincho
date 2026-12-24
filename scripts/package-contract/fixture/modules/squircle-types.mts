import { getSquirclePath, type SquircleOptions } from "@mincho-js/squircle";
import { getSquircleStyle } from "@mincho-js/squircle/core";
import { squircle } from "@mincho-js/squircle/css";
import {
  SquircleMask,
  type SquircleMaskProps
} from "@mincho-js/squircle/react";
import {
  SquircleMask as LegacyMask,
  type SquircleMaskProps as LegacyProps
} from "@mincho-js/react/squircle";

const options: SquircleOptions = { width: 80, height: 80 };
const anchor: SquircleMaskProps<"a"> = { as: "a", href: "/" };
const legacy: LegacyProps<"a"> = anchor;
const invalid: SquircleMaskProps<"button"> = {
  as: "button",
  // @ts-expect-error A button target does not accept href.
  href: "/"
};
const component: typeof LegacyMask = SquircleMask;
void [
  getSquirclePath(options),
  getSquircleStyle(options),
  squircle,
  anchor,
  legacy,
  invalid,
  component
];
