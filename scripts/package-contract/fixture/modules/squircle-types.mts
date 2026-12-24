import { getSquirclePath, type SquircleOptions } from "@mincho-js/squircle";
import { getSquircleStyle } from "@mincho-js/squircle/core";
import { squircle } from "@mincho-js/squircle/css";
import { getSquirclePath as legacyPath } from "@mincho-js/css/squircle/core";
import { squircle as legacyClass } from "@mincho-js/css/squircle";
import {
  SquircleMask,
  type SquircleMaskProps
} from "@mincho-js/squircle-react";

const options: SquircleOptions = { width: 80, height: 80 };
const anchor: SquircleMaskProps<"a"> = { as: "a", href: "/" };
const invalid: SquircleMaskProps<"button"> = {
  as: "button",
  // @ts-expect-error A button target does not accept href.
  href: "/"
};
const path: typeof legacyPath = getSquirclePath;
const authoring: typeof legacyClass = squircle;
void [
  path(options),
  getSquircleStyle(options),
  authoring,
  anchor,
  invalid,
  SquircleMask
];
