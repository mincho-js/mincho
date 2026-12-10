export const unitlessPropertiesMissingFromVanilla: ReadonlySet<string> =
  new Set(["aspectRatio", "fontSizeAdjust"]);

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
