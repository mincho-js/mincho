import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { style, type ComplexStyleRule } from "@vanilla-extract/css";
import {
  mockAdapter,
  removeAdapter,
  setAdapter
} from "@vanilla-extract/css/adapter";
import { endFileScope, setFileScope } from "@vanilla-extract/css/fileScope";
import { transformCss } from "@vanilla-extract/css/transformCss";
import fc from "fast-check";
import { expect, it } from "vitest";
import { usesPixelUnits } from "./numericUnits.js";
import { transform } from "./transform.js";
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

function emit(rule: ComplexStyleRule) {
  const cssObjs: Parameters<typeof transformCss>[0]["cssObjs"] = [];
  setAdapter({ ...mockAdapter, appendCss: (entry) => cssObjs.push(entry) });
  setFileScope("numeric.css.ts", "mincho");
  try {
    const selector = style(rule, "numeric");
    const css = transformCss({
      localClassNames: [selector],
      cssObjs,
      composedClassLists: []
    });
    return { selector, css: css.join("\n") };
  } finally {
    endFileScope();
    removeAdapter();
  }
}

oracleProperty({
  id: "ordered-numeric-css-declarations",
  owns: ["src/transform-object/index.ts", "src/numericUnits.ts"],
  law: {
    statement:
      "Direct and referenced fallbacks emit every declaration in order with the destination property's units.",
    authority:
      "Mincho property references and fallback styles, CSS lengths, flex-grow and math-depth.",
    limits:
      "One local class with a length, a vendor flex alias and signed integer math depths."
  },
  histories: {
    arbitrary: fc.record({
      n: fc.integer({ min: 1, max: 64 }),
      reference: fc.boolean()
    }),
    fixed: [
      { name: "direct", history: { n: 2, reference: false } },
      { name: "reference", history: { n: 24, reference: true } }
    ],
    fixedSeeds: [478],
    runs: 32
  },
  model: ({ n }) => {
    const length = ["1rem", "0", `${n}px`];
    return emit({
      width: length,
      height: length,
      WebkitFlexGrow: [1, n],
      mathDepth: [-n, 0, n]
    }).css;
  },
  driver: ({ n, reference }, observe) => {
    const length = ["1rem", 0, n];
    observe(
      "css",
      emit(
        transform({
          width: length,
          height: reference ? "@width" : length,
          WebkitFlexGrow: [1, n],
          mathDepth: [-n, 0, n]
        })
      ).css
    );
  },
  check: (_history, trace, expected) =>
    differs("css", "ordered declarations", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "referenced height loses its unit",
      history: { fixed: "reference" },
      law: "ordered declarations",
      corrupt: (trace) =>
        trace.map((e) => ({
          ...e,
          value: String(e.value).replace("height: 24px;", "height: 24;")
        }))
    },
    {
      name: "flex fallback gains px",
      history: { fixed: "direct" },
      law: "ordered declarations",
      corrupt: (trace) =>
        trace.map((e) => ({
          ...e,
          value: String(e.value).replace(
            "-webkit-flex-grow: 2;",
            "-webkit-flex-grow: 2px;"
          )
        }))
    }
  ]
});

it("uses scoped source values and destination units for chained references and joins", () => {
  const { selector, css } = emit(
    transform({
      vars: { "--gap": "5px" },
      $step: "2",
      width: "@order",
      flexGrow: "@width",
      order: [1, 2],
      WebkitFlexGrow: 2,
      mathDepth: -2,
      msFlexPositive: 3,
      flex_: [1, 2, "3px"],
      fontFamily$: ["serif", "monospace"],
      transform_: ["scale(2)", ["rotate(10deg)", "rotate(20deg)"]],
      _hover: {
        marginLeft: ["auto", "@order"],
        order: [-2, -2, 4],
        "@media (min-width: 1px)": {
          margin: { Left: "@order", Right: "@Left" }
        }
      }
    })
  );
  expect(css).toBe(`.${selector} {
  --gap: 5px;
  --step: 2;
  width: 1px;
  width: 2px;
  flex-grow: 1;
  flex-grow: 2;
  order: 1;
  order: 2;
  -webkit-flex-grow: 2;
  math-depth: -2;
  -ms-flex-positive: 3;
  flex: 1 2 3px;
  font-family: serif, monospace;
  transform: scale(2) rotate(10deg);
  transform: scale(2) rotate(20deg);
}
.${selector}:hover {
  margin-left: auto;
  margin-left: -2px;
  margin-left: -2px;
  margin-left: 4px;
  order: -2;
  order: -2;
  order: 4;
}
@media (min-width: 1px) {
  .${selector}:hover {
    margin-left: -2px;
    margin-left: -2px;
    margin-left: 4px;
    margin-right: -2px;
    margin-right: -2px;
    margin-right: 4px;
  }
}`);
});

it("preserves numeric controls, zero and fallback arrays in the raw style", () => {
  expect(
    transformStyle({
      fontSizeAdjust: 0,
      aspectRatio: 0,
      width: 12,
      opacity: 0.5,
      padding: ["$gap", 4, "3px!"],
      margin: ["auto", "@padding"],
      "--ratio": "0.5",
      _hover: { aspectRatio: "@opacity", fontSizeAdjust: ["none", 0.75] }
    })
  ).toStrictEqual({
    fontSizeAdjust: 0,
    aspectRatio: 0,
    width: 12,
    opacity: 0.5,
    padding: ["var(--gap)", "4px", "3px !important"],
    margin: ["auto", "var(--gap)", "4px", "3px !important"],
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
    width: ["1rem", 0, 24],
    _hover: {
      fontSizeAdjust: ["none", 0.75],
      aspectRatio: [1.25, "16 / 9"],
      width: 24,
      lineHeight: ["normal", 1.5]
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
  width: 1rem;
  width: 0;
  width: 24px;
}`,
    `.sample:hover {
  font-size-adjust: none;
  font-size-adjust: 0.75;
  aspect-ratio: 1.25;
  aspect-ratio: 16 / 9;
  width: 24px;
  line-height: normal;
  line-height: 1.5;
}`
  ]);
});
