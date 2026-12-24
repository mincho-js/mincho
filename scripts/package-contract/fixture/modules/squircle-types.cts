import core = require("@mincho-js/squircle");
import explicitCore = require("@mincho-js/squircle/core");
import authoring = require("@mincho-js/squircle/css");
import legacyCore = require("@mincho-js/css/squircle/core");
import legacyAuthoring = require("@mincho-js/css/squircle");
import react = require("@mincho-js/squircle-react");

const options: core.SquircleOptions = { width: 80, height: 80 };
const anchor: react.SquircleMaskProps<"a"> = { as: "a", href: "/" };
const invalid: react.SquircleMaskProps<"button"> = {
  as: "button",
  // @ts-expect-error A button target does not accept href.
  href: "/"
};
const path: typeof legacyCore.getSquirclePath = core.getSquirclePath;
const className: typeof legacyAuthoring.squircle = authoring.squircle;
void [
  path(options),
  explicitCore.getSquircleStyle(options),
  className,
  anchor,
  invalid,
  react.SquircleMask
];
