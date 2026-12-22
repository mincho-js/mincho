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
  "mathDepth",
  "WebkitFlexGrow",
  "flexGrow",
  "fontSize"
] as const;

oracleProperty({
  id: "numeric-css-units",
  owns: ["src/numericUnits.ts#usesPixelUnits"],
  law: {
    statement:
      "A positive numeric font size takes px. Ratios, font weights, math depths, flex grow factors and raw custom properties keep their numbers.",
    authority:
      "CSS Sizing Level 4 (aspect-ratio), CSS Fonts (https://drafts.csswg.org/css-fonts-5/#font-size-adjust-prop), MathML Core (math-depth), CSS Flexbox (flex-grow) and CSS Custom Properties (§2)",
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

function emit(rule: ComplexStyleRule | (() => ComplexStyleRule)) {
  const cssObjs: Parameters<typeof transformCss>[0]["cssObjs"] = [];
  setAdapter({ ...mockAdapter, appendCss: (entry) => cssObjs.push(entry) });
  setFileScope("numeric.css.ts", "mincho");
  try {
    const selector = style(
      typeof rule === "function" ? rule() : rule,
      "numeric"
    );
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
  owns: [
    "src/transform-object/index.ts",
    "src/transform-values/property-reference.ts",
    "src/numericUnits.ts"
  ],
  law: {
    statement:
      "Fallbacks keep declaration order and destination units. Embedded numbers keep the source property's units, including zero.",
    authority:
      "Mincho property references and fallback styles, CSS lengths, flex-grow and math-depth.",
    limits:
      "One local class with lengths, flex factors, a vendor alias and signed integer math depths."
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
      marginLeft: 0,
      marginTop: ["37px", `calc(0px + ${n}px)`],
      flexGrow: 0,
      flexShrink: `calc(0 + ${n})`,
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
          marginLeft: 0,
          marginTop: [37, `calc(@marginLeft + ${n}px)`],
          flexGrow: 0,
          flexShrink: `calc(@flexGrow + ${n})`,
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
      name: "a later fallback overrides the calculated margin",
      history: { fixed: "reference" },
      law: "ordered declarations",
      corrupt: (trace) =>
        trace.map((e) => ({
          ...e,
          value: String(e.value).replace(
            "margin-top: calc(0px + 24px);",
            "$&\n  margin-top: 37px;"
          )
        }))
    },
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
      gap_: [4, 8],
      flex_: [1, 2, "3px"],
      fontFamily$: ["serif", "monospace"],
      transform_: ["scale(2)", ["rotate(10deg)", "rotate(20deg)"]],
      _hover: {
        gap_: [["1rem", 4], 8],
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
  gap: 4px 8px;
  flex: 1 2 3px;
  font-family: serif, monospace;
  transform: scale(2) rotate(10deg);
  transform: scale(2) rotate(20deg);
}
.${selector}:hover {
  gap: 1rem 8px;
  gap: 4px 8px;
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
      mathDepth: 0,
      WebkitFlexGrow: [0, 2],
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
    mathDepth: 0,
    WebkitFlexGrow: [0, 2],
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

it("serializes numeric declarations in the class's anonymous keyframes", () => {
  const { selector, css } = emit(() =>
    transform({
      animationName: {
        from: { opacity: 0, fontSizeAdjust: 0.5, width: ["1rem", 4] },
        to: { opacity: 1, fontSizeAdjust: 1 }
      }
    })
  );
  const name = /animation-name: ([\w-]+);/.exec(css)?.[1];
  expect(name).toBeDefined();
  expect(css).toBe(`@keyframes ${name} {
  from {
    opacity: 0;
    font-size-adjust: 0.5;
    width: 1rem;
    width: 4px;
  }
  to {
    opacity: 1;
    font-size-adjust: 1;
  }
}
.${selector} {
  animation-name: ${name};
}`);
});

it("keeps literal @ in anonymous keyframes while resolving references", () => {
  const { selector, css } = emit(() =>
    transform({
      animationName: {
        from: {
          backgroundImage: 'url("/assets/icons@2x.svg")',
          color: "#1a2b3c",
          backgroundColor: "@color",
          opacity: 0.5
        },
        to: {
          backgroundImage: 'url("/assets/@2x.svg?label=@logo")',
          width: 8,
          height: "@width",
          marginLeft: [4, "calc(@width / 2)"],
          paddingLeft: "$gap",
          content: '"@width"'
        }
      }
    })
  );
  const name = /animation-name: ([\w-]+);/.exec(css)?.[1];
  expect(name).toBeDefined();
  expect(css).toBe(`@keyframes ${name} {
  from {
    background-image: url("/assets/icons@2x.svg");
    color: #1a2b3c;
    background-color: #1a2b3c;
    opacity: 0.5;
  }
  to {
    content: "@width";
    background-image: url("/assets/@2x.svg?label=@logo");
    width: 8px;
    height: 8px;
    margin-left: 4px;
    margin-left: calc(8px / 2);
    padding-left: var(--gap);
  }
}
.${selector} {
  animation-name: ${name};
}`);
});

it.each([
  {
    label: "a URL inserted by a property reference",
    declarations: {
      backgroundImage: 'url("/assets/$logo.svg")',
      maskImage: "$asset(@backgroundImage)"
    },
    expected: [
      'background-image: url("/assets/$logo.svg");',
      'mask-image: var(--asset, url("/assets/$logo.svg"));'
    ]
  },
  {
    label: "a variable inserted by a property reference",
    declarations: {
      color: "$accent(blue)",
      backgroundColor: "$foreground(@color)"
    },
    expected: [
      "color: var(--accent, blue);",
      "background-color: var(--foreground, var(--accent, blue));"
    ]
  },
  {
    label: "a live variable after a commented quoted URL",
    declarations: {
      background: `url("a.png" /* it's local */) $tint(red)`
    },
    expected: [`background: url("a.png" /* it's local */) var(--tint, red);`]
  },
  {
    label: "a commented quoted URL inserted into a fallback",
    declarations: {
      backgroundImage: `url("a.png" /* it's local */)`,
      background: "$image(@backgroundImage) center"
    },
    expected: [
      `background-image: url("a.png" /* it's local */);`,
      `background: var(--image, url("a.png" /* it's local */)) center;`
    ]
  },
  {
    label: "a closing parenthesis and references in a quoted URL comment",
    declarations: {
      width: 8,
      background: "url( 'a.png' /* ) @width $note */) @width"
    },
    expected: [
      "width: 8px;",
      "background: url( 'a.png' /* ) @width $note */) 8px;"
    ]
  },
  {
    label: "a literal comment opener in an unquoted URL",
    declarations: {
      width: 8,
      background: "url(/img/*$logo.svg) @width $tint(red)"
    },
    expected: [
      "width: 8px;",
      "background: url(/img/*$logo.svg) 8px var(--tint, red);"
    ]
  },
  {
    label: "unquoted URLs and escaped URL names",
    declarations: {
      width: 8,
      backgroundImage: [
        "url(/assets/$logo.svg)",
        String.raw`uRl(/assets/icon\)$logo.svg?x=@width)`,
        String.raw`u\72l(/assets/@width.svg)`,
        String.raw`\75rl(/assets/@width.svg)`,
        String.raw`\000075 RL(/assets/$logo.svg?x=@width)`
      ]
    },
    expected: [
      "width: 8px;",
      "background-image: url(/assets/$logo.svg);",
      String.raw`background-image: uRl(/assets/icon\)$logo.svg?x=@width);`,
      String.raw`background-image: u\72l(/assets/@width.svg);`,
      String.raw`background-image: \75rl(/assets/@width.svg);`,
      String.raw`background-image: \000075 RL(/assets/$logo.svg?x=@width);`
    ]
  },
  {
    label: "live references in $url and longer function names",
    declarations: {
      width: 8,
      height: "$url(@width)",
      paddingLeft: "--url($gap(4px), @width)"
    },
    expected: [
      "width: 8px;",
      "height: var(--url, 8px);",
      "padding-left: --url(var(--gap, 4px), 8px);"
    ]
  },
  {
    label: "quoted variables and escaped references",
    declarations: {
      content: '"item $name"',
      fontFamily: String.raw`'it\'s $name @width', \$name, \@width`
    },
    expected: [
      'content: "item $name";',
      String.raw`font-family: 'it\'s $name @width', \$name, \@width;`
    ]
  },
  {
    label: "quoted property names alongside live references",
    declarations: {
      content: '"@width"',
      width: 8,
      height: "calc(@width / 2)",
      paddingLeft: "$space(8px)",
      marginLeft: "calc($space + @width)",
      marginRight: "$space($inset(8px))"
    },
    expected: [
      'content: "@width";',
      "width: 8px;",
      "height: calc(8px / 2);",
      "padding-left: var(--space, 8px);",
      "margin-left: calc(var(--space) + 8px);",
      "margin-right: var(--space, var(--inset, 8px));"
    ]
  },
  {
    label: "comments next to live references",
    declarations: {
      width: 8,
      height: 'calc(/* " */ @width / 2)',
      paddingLeft: "calc(/* $space notes */ $space(8px) + @width)",
      paddingRight: "$space($gap/* $note */)",
      marginLeft: "calc($space/* @missing */ + @width)"
    },
    expected: [
      "width: 8px;",
      'height: calc(/* " */ 8px / 2);',
      "padding-left: calc(/* $space notes */ var(--space, 8px) + 8px);",
      "padding-right: var(--space, var(--gap)/* $note */);",
      "margin-left: calc(var(--space)/* @missing */ + 8px);"
    ]
  },
  {
    label: "literal parentheses inside fallbacks",
    declarations: {
      background: '$image(url("/img/a(b.svg")) center',
      padding: "$space(8px /* ( */) $gap(2px)"
    },
    expected: [
      'background: var(--image, url("/img/a(b.svg")) center;',
      "padding: var(--space, 8px /* ( */) var(--gap, 2px);"
    ]
  },
  {
    label: "plain URL fallback boundaries",
    declarations: {
      background: [
        '$image(url("/img/ab.svg")) center',
        "$image(url(/assets/logo.svg)) center"
      ]
    },
    expected: [
      'background: var(--image, url("/img/ab.svg")) center;',
      "background: var(--image, url(/assets/logo.svg)) center;"
    ]
  }
])("emits $label in rules and linked frames", ({ declarations, expected }) => {
  const rule = emit(transform(declarations));
  expect(rule.css).toBe(`.${rule.selector} {
  ${expected.join("\n  ")}
}`);

  const { selector, css } = emit(() =>
    transform({ animationName: { from: declarations, to: { opacity: 1 } } })
  );
  const name = /animation-name: ([\w-]+);/.exec(css)?.[1];
  expect(name).toBeDefined();
  expect(css).toBe(`@keyframes ${name} {
  from {
    ${expected.join("\n    ")}
  }
  to {
    opacity: 1;
  }
}
.${selector} {
  animation-name: ${name};
}`);
});

it.each([false, true])(
  "links numeric border lengths (references %s)",
  (reference) => {
    const { selector, css } = emit(
      transform({
        width: 4,
        height: 8,
        borderRadius_: reference ? ["@width", "@height"] : [4, 8],
        borderSpacing_: reference ? ["@width", "@height"] : [4, 8],
        gap_: [4, 8],
        flex_: [1, 2, "3px"],
        _hover: { borderRadius_: [0, "50%"], borderSpacing_: [0, 8] }
      })
    );
    expect(css).toBe(`.${selector} {
  width: 4px;
  height: 8px;
  border-radius: 4px 8px;
  border-spacing: 4px 8px;
  gap: 4px 8px;
  flex: 1 2 3px;
}
.${selector}:hover {
  border-radius: 0 50%;
  border-spacing: 0 8px;
}`);
  }
);

it("serializes joined lengths by property without changing factors or angles", () => {
  const { selector, css } = emit(
    transform({
      width: 2,
      border_: [2, "solid", "red"],
      outline_: ["solid", "@width", "blue"],
      objectPosition_: [8, 12],
      translate_: [0, -8],
      transformOrigin_: ["left", 4, 8],
      perspectiveOrigin_: [4, 8],
      columnRule_: [2, "solid", "red"],
      offsetAnchor_: [4, 0],
      offsetPosition_: [0, 8],
      backgroundPositionX$: [4, 8],
      backgroundPositionY$: [0, -8],
      backgroundPosition$: [4, "center"],
      backgroundSize$: [8, "cover"],
      maskPosition$: [4, "center"],
      maskSize$: [8, "contain"],
      containIntrinsicSize_: [8, 16],
      containIntrinsicInlineSize_: ["auto", 8],
      textIndent_: [8, "hanging"],
      overflowClipMargin_: ["content-box", 8],
      textDecoration_: ["underline", 2],
      WebkitTextStroke_: [1, "red"],
      scrollSnapDestination_: [0, 8],
      WebkitMaskPositionX$: [4, 0],
      animationRangeStart$: [4, "normal"],
      gridAutoRows$: [8],
      viewTimelineInset$: ["auto", 8],
      aspectRatio_: [16, "/", 9],
      columns_: ["auto", 2],
      animationIterationCount$: [2, 3],
      rotate_: ["x", "45deg"],
      flex_: [1, 2, "3px"]
    })
  );
  expect(css).toBe(`.${selector} {
  width: 2px;
  border: 2px solid red;
  outline: solid 2px blue;
  object-position: 8px 12px;
  translate: 0 -8px;
  transform-origin: left 4px 8px;
  perspective-origin: 4px 8px;
  column-rule: 2px solid red;
  offset-anchor: 4px 0;
  offset-position: 0 8px;
  background-position-x: 4px, 8px;
  background-position-y: 0, -8px;
  background-position: 4px, center;
  background-size: 8px, cover;
  mask-position: 4px, center;
  mask-size: 8px, contain;
  contain-intrinsic-size: 8px 16px;
  contain-intrinsic-inline-size: auto 8px;
  text-indent: 8px hanging;
  overflow-clip-margin: content-box 8px;
  text-decoration: underline 2px;
  -webkit-text-stroke: 1px red;
  scroll-snap-destination: 0 8px;
  -webkit-mask-position-x: 4px, 0;
  animation-range-start: 4px, normal;
  grid-auto-rows: 8px;
  view-timeline-inset: auto, 8px;
  aspect-ratio: 16 / 9;
  columns: auto 2;
  animation-iteration-count: 2, 3;
  rotate: x 45deg;
  flex: 1 2 3px;
}`);
});

it.each(["rule", "keyframe"])(
  "observes a referenced %s declaration once",
  (kind) => {
    let reads = 0;
    const declarations = {
      get width() {
        return ++reads;
      },
      height: "@width"
    };
    const { selector, css } = emit(() =>
      transform(
        kind === "rule"
          ? declarations
          : { animationName: { from: declarations } }
      )
    );
    const name = /animation-name: ([\w-]+);/.exec(css)?.[1];
    expect({ reads, css }).toEqual({
      reads: 1,
      css:
        kind === "rule"
          ? `.${selector} {
  width: 1px;
  height: 1px;
}`
          : `@keyframes ${name} {
  from {
    width: 1px;
    height: 1px;
  }
}
.${selector} {
  animation-name: ${name};
}`
    });
  }
);

it.each([8, 0, 0.5])(
  "renders padded numeric references with destination units (%s)",
  (width) => {
    const { selector, css } = emit(
      transform({
        width,
        lineHeight: " \t@width\r\n",
        height: " @width ",
        marginTop: "calc(@width / 2)"
      })
    );
    const declaration = width === 0 ? "0" : `${width}px`;
    expect(css).toBe(`.${selector} {
  width: ${declaration};
  line-height: ${width};
  height: ${declaration};
  margin-top: calc(${width}px / 2);
}`);
  }
);

it.each([8, 0, 0.5])(
  "renders important numeric references with destination units (%s)",
  (width) => {
    const { selector, css } = emit(
      transform({
        width,
        lineHeight: " \t@width !",
        height: "@width !important",
        flexGrow: 2,
        marginLeft: "@flexGrow!",
        paddingTop: "@flexGrow ! IMPORTANT ",
        marginTop: "calc(@width / 2)"
      })
    );
    const declaration = width === 0 ? "0" : `${width}px`;
    expect(css).toBe(`.${selector} {
  width: ${declaration};
  line-height: ${width} !important;
  height: ${declaration} !important;
  flex-grow: 2;
  margin-left: 2px !important;
  padding-top: 2px !important;
  margin-top: calc(${width}px / 2);
}`);
  }
);

it.each([8, 0])(
  "renders whole prioritized aliases with final destination units (%s)",
  (width) => {
    const { selector, css } = emit(
      transform({
        width,
        zIndex: "@width!",
        order: "@zIndex",
        height: "@order",
        flexGrow: 2,
        marginLeft: "@flexGrow !important",
        flexShrink: "@marginLeft",
        paddingTop: "@flexShrink",
        marginTop: "calc(@width / 2)"
      })
    );
    const length = width === 0 ? "0" : `${width}px`;
    expect(css).toBe(`.${selector} {
  width: ${length};
  z-index: ${width} !important;
  order: ${width} !important;
  height: ${length} !important;
  flex-grow: 2;
  margin-left: 2px !important;
  flex-shrink: 2 !important;
  padding-top: 2px !important;
  margin-top: calc(${width}px / 2);
}`);
  }
);

it.each([8, 0, 0.5, "8px", "0rem"] as const)(
  "renders embedded references in emitted CSS (%s)",
  (width) => {
    const { selector, css } = emit(
      transform({
        width,
        height: "@width",
        border: "@width solid red",
        margin: "calc(@height / 2)",
        boxShadow$: ["0 0 @width black", "inset 0 0 @width red"],
        lineHeight: 2,
        columnCount: 3,
        rotate: "15deg",
        transform_: ["scale(@lineHeight)", "rotate(@rotate)"],
        gridTemplateColumns: "repeat(@columnCount, 1fr)"
      })
    );
    const length = typeof width === "number" ? `${width}px` : width;
    const declaration = width === 0 ? "0" : length;
    expect(css).toBe(`.${selector} {
  width: ${declaration};
  height: ${declaration};
  border: ${length} solid red;
  margin: calc(${length} / 2);
  box-shadow: 0 0 ${length} black, inset 0 0 ${length} red;
  line-height: 2;
  column-count: 3;
  rotate: 15deg;
  transform: scale(2) rotate(15deg);
  grid-template-columns: repeat(3, 1fr);
}`);
  }
);

it("keeps reference dimensions across scopes and mixed calculations", () => {
  const { selector, css } = emit(
    transform({
      width: 0,
      height: "calc(@width + 4px)",
      marginLeft: -2.5,
      flexGrow: 0,
      paddingLeft: "max(@width, calc(4px - @marginLeft * @flexGrow))",
      _hover: {
        width: 8,
        height: "calc(@width + 4px)",
        marginTop: "calc(@marginLeft / 2)"
      }
    })
  );
  expect(css).toBe(`.${selector} {
  width: 0;
  height: calc(0px + 4px);
  margin-left: -2.5px;
  flex-grow: 0;
  padding-left: max(0px, calc(4px - -2.5px * 0));
}
.${selector}:hover {
  width: 8px;
  height: calc(8px + 4px);
  margin-top: calc(-2.5px / 2);
}`);
});

it.each([0, 2])("keeps nested flex factors unitless (%s)", (factor) => {
  expect(
    transformStyle({
      WebkitFlexGrow: 2,
      flex: {
        base: 0,
        Grow: factor,
        Shrink: "calc(@Grow + @base + @WebkitFlexGrow)",
        _hover: { Shrink: "calc(@Grow + 2)" }
      }
    })
  ).toStrictEqual({
    WebkitFlexGrow: "2",
    flex: 0,
    flexGrow: factor,
    flexShrink: `calc(${factor} + 0 + 2)`,
    selectors: { "&:hover": { flexShrink: `calc(${factor} + 2)` } }
  });
});
