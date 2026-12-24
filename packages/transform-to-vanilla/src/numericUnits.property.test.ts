import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { transformCss } from "@vanilla-extract/css/transformCss";
import fc from "fast-check";
import { expect, it } from "vitest";
import { usesPixelUnits } from "./numericUnits.js";
import { transformStyle } from "./transform-object/index.js";

const properties = [
  "aspectRatio",
  "fontSizeAdjust",
  "fontWeight",
  "fontSize"
] as const;

oracleProperty({
  id: "numeric-css-units",
  owns: ["src/numericUnits.ts#usesPixelUnits"],
  law: {
    statement:
      "A positive numeric font size takes px. Aspect ratios, font-size-adjust ratios, font weights and raw custom properties keep their numbers.",
    authority:
      "CSS Sizing Level 4 (aspect-ratio), CSS Fonts (https://drafts.csswg.org/css-fonts-5/#font-size-adjust-prop) and CSS Custom Properties (§2)",
    limits: "Classifies a bare positive number for the sampled properties."
  },
  histories: {
    arbitrary: fc.oneof(
      fc.constantFrom(...properties),
      fc.stringMatching(/^--[a-zA-Z][a-zA-Z0-9-]{0,15}$/)
    ),
    fixed: properties.map((property) => ({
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

it("preserves numeric controls, zero and fallback arrays in the raw style", () => {
  expect(
    transformStyle({
      fontSizeAdjust: 0,
      aspectRatio: 0,
      width: 12,
      opacity: 0.5,
      "--ratio": "0.5",
      _hover: { aspectRatio: "@opacity", fontSizeAdjust: ["none", 0.75] }
    })
  ).toStrictEqual({
    fontSizeAdjust: 0,
    aspectRatio: 0,
    width: 12,
    opacity: 0.5,
    vars: { "--ratio": "0.5" },
    selectors: {
      "&:hover": { aspectRatio: "0.5", fontSizeAdjust: ["none", 0.75] }
    }
  });
});

it("emits exact scalar and fallback declarations through vanilla-extract", () => {
  const rule = transformStyle({
    fontSizeAdjust: 0.5,
    aspectRatio: 1.5,
    fontSize: 12,
    fontWeight: 600,
    _hover: {
      fontSizeAdjust: ["none", 0.75],
      aspectRatio: [1.25, "16 / 9"],
      width: 24
    }
  });
  expect(
    transformCss({
      localClassNames: ["sample"],
      composedClassLists: [],
      cssObjs: [{ type: "local", selector: "sample", rule }]
    })
  ).toEqual([
    `.sample {
  font-size-adjust: 0.5;
  aspect-ratio: 1.5;
  font-size: 12px;
  font-weight: 600;
}`,
    `.sample:hover {
  font-size-adjust: none;
  font-size-adjust: 0.75;
  aspect-ratio: 1.25;
  aspect-ratio: 16 / 9;
  width: 24px;
}`
  ]);
});
