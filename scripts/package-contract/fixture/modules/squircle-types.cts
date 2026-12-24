import core = require("@mincho-js/squircle");
import explicitCore = require("@mincho-js/squircle/core");
import authoring = require("@mincho-js/squircle/css");
import react = require("@mincho-js/squircle/react");
import legacyReact = require("@mincho-js/react/squircle");

const options: core.SquircleOptions = { width: 80, height: 80 };
const anchor: react.SquircleMaskProps<"a"> = { as: "a", href: "/" };
const legacy: legacyReact.SquircleMaskProps<"a"> = anchor;
const invalid: react.SquircleMaskProps<"button"> = {
  as: "button",
  // @ts-expect-error A button target does not accept href.
  href: "/"
};
const component: typeof legacyReact.SquircleMask = react.SquircleMask;
void [
  core.getSquirclePath(options),
  explicitCore.getSquircleStyle(options),
  authoring.squircle,
  anchor,
  legacy,
  invalid,
  component
];
