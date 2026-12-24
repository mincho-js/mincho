import type { NodePath, types as t } from "@babel/core";
import { referencesModuleExports } from "../commonjs/bindings.js";
import { isRulesExtractionCall } from "./rules.js";

const vanillaExtractAPIs = [
  "style",
  "styleVariants",
  "globalStyle",
  "createTheme",
  "createGlobalTheme",
  "createThemeContract",
  "createGlobalThemeContract",
  "createVar",
  "createGlobalVar",
  "fontFace",
  "globalFontFace",
  "keyframes",
  "globalKeyframes",
  "layer",
  "globalLayer",
  "createContainer",
  "createViewTransition",
  "generateIdentifier"
];

const sprinklesUtilityAPIs = ["createNormalizeValueFn", "createMapValueFn"];

// Match both the imported binding and its source. Runtime helpers such as
// assignInlineVars, composeStyles and calls to generated recipes stay in place.
export const builtInExtractionCalls: Readonly<
  Record<string, readonly string[]>
> = {
  "@mincho-js/css": [
    "mincho$",
    "css",
    "globalCss",
    "rules",
    ...vanillaExtractAPIs,
    // Preserve extraction of legacy Mincho re-exports.
    "assignVars",
    "fallbackVar",
    "recipe"
  ],
  "@mincho-js/css/compat": [...vanillaExtractAPIs, "recipe"],

  // Internal helper emitted only after the private class/owner proof. Keep it
  // in the shared extraction matcher so every adapter uses the same sidecar.
  "@mincho-js/css/defineRules/registry": ["compilePrivateDefineRulesClass"],
  // Emitted only by the layout JSX lowering.
  "@mincho-js/css/layout": [
    "box",
    "stack",
    "hstack",
    "vstack",
    "item",
    "stackLayout",
    "compileLayoutClass"
  ],
  "@mincho-js/layout/css": [
    "box",
    "stack",
    "hstack",
    "vstack",
    "item",
    "stackLayout",
    "compileLayoutClass"
  ],
  "@vanilla-extract/css": vanillaExtractAPIs,
  "@vanilla-extract/recipes": ["recipe"],
  "@vanilla-extract/sprinkles": [
    "defineProperties",
    "createSprinkles",
    ...sprinklesUtilityAPIs,
    "createAtomicStyles",
    "createAtomsFn"
  ],
  "@vanilla-extract/sprinkles/createUtils": sprinklesUtilityAPIs
};

export function isBuiltInExtractionCall(
  callee: NodePath<t.Node>,
  strict = false
): boolean {
  if (isRulesExtractionCall(callee, strict)) return true;

  return referencesModuleExports(callee, builtInExtractionCalls, strict);
}
