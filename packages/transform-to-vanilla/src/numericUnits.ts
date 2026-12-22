import type { Properties } from "@mincho-js/csstype";

// Bare-number grammars in @mincho-js/csstype that vanilla-extract 1.21.3
// pixelifies as scalars. Include the vendor spellings declared by Properties.
const unitlessPropertiesMissingFromVanilla = new Set<string>([
  "aspectRatio",
  "fontSizeAdjust",
  "animation",
  "glyphOrientationVertical",
  "hyphenateLimitChars",
  "mathDepth",
  "strokeDasharray",
  "KhtmlBoxFlex",
  "KhtmlBoxFlexGroup",
  "KhtmlBoxOrdinalGroup",
  "KhtmlOpacity",
  "MozAnimation",
  "MozAnimationIterationCount",
  "MozBorderImage",
  "MozBoxFlex",
  "MozBoxOrdinalGroup",
  "MozColumnCount",
  "MozColumns",
  "MozForceBrokenImageIcon",
  "MozOpacity",
  "MozTabSize",
  "msFlex",
  "msFlexPositive",
  "msHyphenateLimitChars",
  "msHyphenateLimitLines",
  "msOrder",
  "OAnimation",
  "OAnimationIterationCount",
  "OBorderImage",
  "OTabSize",
  "WebkitAnimation",
  "WebkitAnimationIterationCount",
  "WebkitBorderImage",
  "WebkitBorderImageSlice",
  "WebkitBoxFlex",
  "WebkitBoxFlexGroup",
  "WebkitBoxOrdinalGroup",
  "WebkitColumnCount",
  "WebkitColumns",
  "WebkitFlex",
  "WebkitFlexGrow",
  "WebkitFlexShrink",
  "WebkitInitialLetter",
  "WebkitMaskBoxImage",
  "WebkitMaskBoxImageOutset",
  "WebkitMaskBoxImageSlice",
  "WebkitMaskBoxImageWidth",
  "WebkitOrder"
] satisfies (keyof Properties)[]);

// These properties accept bare numbers when passed through dynamic CSS variables.
// Compilers use this lookup to emit unit hints for runtime helpers.
const unitlessProperties = new Set([
  ...unitlessPropertiesMissingFromVanilla,
  "animationIterationCount",
  "borderImage",
  "borderImageOutset",
  "borderImageSlice",
  "borderImageWidth",
  "boxFlex",
  "boxFlexGroup",
  "boxOrdinalGroup",
  "columnCount",
  "columns",
  "flex",
  "flexGrow",
  "flexShrink",
  "fontWeight",
  "gridArea",
  "gridColumn",
  "gridColumnEnd",
  "gridColumnStart",
  "gridRow",
  "gridRowEnd",
  "gridRowStart",
  "initialLetter",
  "lineClamp",
  "lineHeight",
  "maxLines",
  "opacity",
  "order",
  "orphans",
  "scale",
  "tabSize",
  "WebkitLineClamp",
  "widows",
  "zIndex",
  "zoom",
  "fillOpacity",
  "floodOpacity",
  "maskBorder",
  "maskBorderOutset",
  "maskBorderSlice",
  "maskBorderWidth",
  "shapeImageThreshold",
  "stopOpacity",
  "strokeDashoffset",
  "strokeMiterlimit",
  "strokeOpacity",
  "strokeWidth"
]);

export function usesPixelUnits(property: string): boolean {
  return !property.startsWith("--") && !unitlessProperties.has(property);
}

// Inside a calculation even a zero length must carry its unit.
export function numberWithUnit(property: string, value: number) {
  return usesPixelUnits(property) ? `${value}px` : value;
}

export function serializeNumber(
  property: string,
  value: number,
  fallback: boolean
) {
  if (value === 0) return value;
  // Vanilla-extract pixelifies scalar lengths before expanding fallbacks.
  if (fallback) return numberWithUnit(property, value);
  return unitlessPropertiesMissingFromVanilla.has(property)
    ? String(value)
    : value;
}
