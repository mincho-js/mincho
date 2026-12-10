import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { usesPixelUnits } from "./numericUnits.js";

const fontProperties = ["fontSizeAdjust", "fontWeight", "fontSize"] as const;

oracleProperty({
  id: "numeric-css-units",
  owns: ["src/numericUnits.ts#usesPixelUnits"],
  law: {
    statement:
      "A positive numeric font size takes px. A font-size-adjust ratio, font weight or raw custom property keeps its number.",
    authority:
      "CSS Fonts (https://drafts.csswg.org/css-fonts-5/#font-size-adjust-prop) and CSS Custom Properties (§2)",
    limits: "Classifies a bare positive number for the sampled properties."
  },
  histories: {
    arbitrary: fc.oneof(
      fc.constantFrom(...fontProperties),
      fc.stringMatching(/^--[a-zA-Z][a-zA-Z0-9-]{0,15}$/)
    ),
    fixed: fontProperties.map((property) => ({
      name: property,
      history: property
    })),
    fixedSeeds: [478],
    runs: 32
  },
  model: (property) => property === "fontSize",
  driver: (property, observe) => observe("uses px", usesPixelUnits(property)),
  check: (_property, trace, expected) =>
    differs("uses px", "numeric unit", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "font-size-adjust treated as a length",
      history: { fixed: "fontSizeAdjust" },
      law: "numeric unit",
      driver: (_property, observe) => observe("uses px", true)
    }
  ]
});
