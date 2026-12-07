import { defineRules } from "@mincho-js/css";
import {
  dark as darkDefinition,
  system as systemDefinition,
  systemVars
} from "@mincho-js/preset-theme-ui";
import { darkPreset, systemPreset } from "@mincho-js/preset-theme-ui/presets";
import type { Adapter } from "@vanilla-extract/css";
import {
  mockAdapter,
  removeAdapter,
  setAdapter
} from "@vanilla-extract/css/adapter";
import { endFileScope, setFileScope } from "@vanilla-extract/css/fileScope";
import { $$styled } from "@mincho-js/react/runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compileComponents, createComponents } from "./components.js";
import { system } from "./index.js";

type CssEntry = Parameters<Adapter["appendCss"]>[0];

function isGlobalRule(
  entry: CssEntry
): entry is CssEntry & { selector: string; rule: object } {
  return entry.type === "global" && "selector" in entry && "rule" in entry;
}

function materialize<Component>(component: Component): Component {
  const serializer = Object.getOwnPropertyDescriptor(
    component,
    "__recipe__"
  )!.value;
  return $$styled(
    ...(serializer.args as Parameters<typeof $$styled>)
  ) as Component;
}

function definition() {
  return defineRules({
    properties: {
      color: {
        primary: "#111199",
        secondary: "#996600",
        text: "#171717",
        background: "#ffffff"
      },
      backgroundColor: { primary: "#111199", secondary: "#996600" },
      fontSize: { 2: 16, 3: 20 },
      fontWeight: { body: 400, heading: 700, display: 900 },
      paddingLeft: { 2: 8, 3: 16, 4: 32 },
      paddingRight: { 2: 8, 3: 16, 4: 32 }
    },
    shortcuts: { bg: "backgroundColor", px: ["paddingLeft", "paddingRight"] },
    conditions: { sm: { "@media": "(min-width: 40em)" } }
  });
}

describe("Theme UI component factories", () => {
  const emitted: CssEntry[] = [];

  beforeEach(() => {
    emitted.length = 0;
    setAdapter({ ...mockAdapter, appendCss: (entry) => emitted.push(entry) });
    setFileScope("theme-ui-components.css.ts", "@test/theme-ui-react");
  });

  afterEach(() => {
    endFileScope();
    removeAdapter();
  });

  it("preserves a live preset getter and does not compile components when binding", () => {
    expect(Object.getOwnPropertyDescriptor(system, "preset")?.get).toBeTypeOf(
      "function"
    );
    expect(emitted).toHaveLength(0);

    const initial = system.preset;
    system.css({ color: "primary" });
    expect(system.preset).toBe(systemDefinition.preset);
    expect(system.preset).not.toBe(initial);
    expect(JSON.stringify(emitted)).not.toContain("mincho-theme-ui-");
  });

  it("compiles semantic variants and retains element props without forwarding variant", () => {
    const { Button, Heading } = createComponents(definition(), {
      buttons: {
        primary: { color: "background", bg: "primary" },
        secondary: { variant: "buttons.primary", bg: "secondary" }
      },
      text: {
        display: { fontSize: { base: 2, _sm: 3 }, fontWeight: "display" }
      }
    });
    const RuntimeButton = materialize(Button);
    const RuntimeHeading = materialize(Heading);
    const html = renderToStaticMarkup(
      <>
        <RuntimeButton variant="secondary" type="submit">
          Save
        </RuntimeButton>
        <RuntimeHeading variant="display" as="h1">
          Title
        </RuntimeHeading>
      </>
    );

    expect(html).toContain("<button");
    expect(html).toContain('type="submit"');
    expect(html).toContain("<h1");
    expect(html).not.toContain("variant=");
    expect(JSON.stringify(emitted)).toContain('"backgroundColor":"#996600"');
    expect(JSON.stringify(emitted)).toContain('"color":"#ffffff"');
    expect(JSON.stringify(emitted)).toContain("(min-width: 40em)");
  });

  it("resolves a component group before a root fallback and keeps inheritance order", () => {
    compileComponents(
      definition(),
      {},
      {
        primary: { color: "secondary" },
        buttons: { primary: { color: "primary" } },
        text: {
          inherited: { color: "text", fontWeight: "heading" },
          before: { color: "secondary", variant: "text.inherited" },
          after: { variant: "text.inherited", color: "secondary" }
        }
      }
    );

    const css = JSON.stringify(emitted);
    expect(css).toContain('"color":"#111199"');
    expect(css).toContain('"color":"#171717","fontWeight":700');
    expect(css).toContain('"fontWeight":700,"color":"#996600"');
  });

  it("treats a forwarded optional inheritance path like omission", () => {
    const core = definition();
    function variants(variant?: string) {
      return createComponents(core, {
        text: {
          parent: { color: "primary" },
          omitted: { fontWeight: "body" },
          forwarded: { variant, fontWeight: "body" }
        }
      });
    }
    const Text = materialize(variants().Text);
    function appliedRules(variant: "omitted" | "forwarded") {
      const markup = renderToStaticMarkup(<Text variant={variant} />);
      const classes = /class="([^"]+)"/.exec(markup)![1].split(" ");
      return emitted
        .filter(isGlobalRule)
        .filter((rule) => classes.includes(rule.selector.slice(1)));
    }
    expect(appliedRules("omitted").length).toBeGreaterThan(0);
    expect(appliedRules("forwarded")).toEqual(appliedRules("omitted"));

    variants("text.parent");
    expect(JSON.stringify(emitted)).toContain(
      '"color":"#111199","fontWeight":400'
    );
    expect(() => variants("text.missing")).toThrow(/Unknown/);
    expect(() =>
      compileComponents(core, { text: { child: { variant: null } } })
    ).toThrow(/must be a string/);
  });

  it("keeps an inherited stock path when its override forwards undefined", () => {
    compileComponents(
      definition(),
      { text: { child: { variant: undefined, fontWeight: "body" } } },
      {
        text: {
          parent: { color: "primary" },
          child: { variant: "text.parent" }
        }
      }
    );
    expect(JSON.stringify(emitted)).toContain(
      '"color":"#111199","fontWeight":400'
    );
  });

  it("scopes each selector-list branch within a native condition", () => {
    const core = defineRules({
      properties: { color: { brand: "green" } },
      conditions: { wide: { "@media": "(min-width: 1px)" } }
    });
    createComponents(core, {
      text: {
        accent: {
          _wide: {
            ":hover, :focus": { color: "brand" },
            ":is(:hover, :focus), &[data-active]": { color: "brand" }
          }
        }
      }
    });
    const selectors = emitted
      .filter(isGlobalRule)
      .map((entry) => entry.selector);
    expect(selectors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^(\.[\w-]+):hover,\s*\1:focus$/),
        expect.stringMatching(
          /^(\.[\w-]+):is\(:hover,\s*:focus\),\s*\1\[data-active\]$/
        )
      ])
    );
  });

  it("expands shortcuts after positioning inherited and local declarations", () => {
    const { Box } = createComponents(definition(), {
      variants: {
        parent: { px: 2, paddingLeft: 3 },
        before: { paddingLeft: 2, variant: "variants.parent" },
        after: { variant: "variants.parent", paddingLeft: 2 },
        afterShortcut: { variant: "variants.parent", px: 4 }
      }
    });
    const RuntimeBox = materialize(Box);
    for (const [variant, left, right] of [
      ["parent", 16, 8],
      ["before", 16, 8],
      ["after", 8, 8],
      ["afterShortcut", 32, 32]
    ] as const) {
      const html = renderToStaticMarkup(<RuntimeBox variant={variant} />);
      const classes = /class="([^"]+)"/.exec(html)![1].split(" ");
      const selected = emitted
        .filter(isGlobalRule)
        .filter((entry) => classes.includes(entry.selector.slice(1)));
      expect(selected).toContainEqual(
        expect.objectContaining({
          rule: {
            "@layer": {
              "mincho-theme-ui-variants": {
                paddingLeft: left,
                paddingRight: right
              }
            }
          }
        })
      );
    }
  });

  it("keeps literal primitive defaults separate from authored and themed values", () => {
    const core = defineRules({
      properties: {
        margin: (value: string) => value.trim(),
        gap: { 3: "17px" }
      }
    });
    createComponents(core, { variants: { small: { margin: " 3px " } } });
    const css = JSON.stringify(emitted);
    expect(css).toContain('"margin":0');
    expect(css).toContain('"margin":"3px"');
    expect(css).toContain('"gap":"17px"');
  });

  it("applies inherited stock styles in the consumer's declared property order", () => {
    const { Heading } = system.components({
      text: {
        anchor: { fontWeight: "body" },
        heading: { variant: "text.anchor", fontWeight: "display" },
        newHeading: { variant: "text.anchor", fontWeight: "display" },
        reversed: { fontWeight: "display", variant: "text.anchor" }
      }
    });
    const RuntimeHeading = materialize(Heading);
    for (const [variant, weight] of [
      ["heading", systemVars.fontWeights.display],
      ["newHeading", systemVars.fontWeights.display],
      ["reversed", systemVars.fontWeights.body]
    ] as const) {
      const markup = renderToStaticMarkup(<RuntimeHeading variant={variant} />);
      const classes = /class="([^"]+)"/.exec(markup)![1].split(" ");
      expect(
        emitted
          .filter(isGlobalRule)
          .some(
            (entry) =>
              classes.includes(entry.selector.slice(1)) &&
              JSON.stringify(entry.rule).includes(
                '"fontWeight":' + JSON.stringify(weight)
              )
          )
      ).toBe(true);
    }
  });

  it("preserves stock fields while merging overrides and lowers stock responsive values", () => {
    compileComponents(
      systemDefinition,
      { text: { display: { color: "primary" } } },
      systemPreset
    );
    const css = JSON.stringify(emitted);

    expect(css).toContain(systemVars.fontWeights.display);
    expect(css).toContain(systemVars.fonts.heading);
    expect(css).toContain(systemVars.fontSizes[5]);
    expect(css).toContain(systemVars.fontSizes[6]);
    expect(css).toContain("min-width: 40em");
    expect(css).toContain('"fontWeight":');
    expect(css).toContain('"fontFamily":');
    expect(css).not.toContain('"variant":');
    expect(css).not.toContain('"fontSize":[5,6]');
  });

  it("resolves dark prism inheritance and scopes comma and nested selectors with tokens", () => {
    compileComponents(darkDefinition, {}, darkPreset);
    const globals = emitted.filter(isGlobalRule);
    const css = JSON.stringify(globals);

    expect(css).toContain(".comment");
    expect(css).toContain(".prolog");
    expect(css).toContain(" code");
    expect(css).toContain(" th");
    expect(css).toContain(" td");
    expect(css).toContain(":hover");
    expect(css).not.toMatch(/"color":"(?:primary|secondary|gray|purple)"/);
    expect(css).not.toContain('"variant":');
    for (const entry of globals) {
      expect(
        entry.selector
          .split(",")
          .every((selector) =>
            selector.trim().startsWith(".theme-ui-components")
          )
      ).toBe(true);
    }
  });

  it("shares compiled variant CSS across primitives and layers it below explicit native css", () => {
    const core = definition();
    // Generate explicit user CSS first, so precedence cannot depend on source order.
    core.css({ px: 4, bg: "secondary" });
    const { Button, Heading } = createComponents(core, {
      text: { display: { color: "primary", fontWeight: "display" } }
    });
    const RuntimeButton = materialize(Button);
    const RuntimeHeading = materialize(Heading);
    const button = renderToStaticMarkup(
      <RuntimeButton variant="text.display" />
    );
    const heading = renderToStaticMarkup(
      <RuntimeHeading variant="text.display" />
    );
    const buttonClasses = /class="([^"]+)"/.exec(button)![1].split(" ");
    const headingClasses = /class="([^"]+)"/.exec(heading)![1].split(" ");

    expect(
      buttonClasses.some((value) => value && headingClasses.includes(value))
    ).toBe(true);
    const globals = emitted.filter(isGlobalRule);
    expect(
      globals.filter((entry) =>
        JSON.stringify(entry.rule).includes('"fontWeight":900')
      )
    ).toHaveLength(1);
    expect(globals.every((entry) => "@layer" in entry.rule)).toBe(true);
  });

  it.each([
    { text: { display: { variant: "text.missing" } } },
    {
      text: {
        first: { variant: "text.second" },
        second: { variant: "text.first" }
      }
    }
  ])("rejects unresolved or cyclic inheritance", (groups) => {
    expect(() => compileComponents(definition(), groups)).toThrow(
      /Unknown|Circular/
    );
  });

  it("requires native condition objects for user groups", () => {
    expect(() =>
      compileComponents(definition(), {
        text: { display: { fontSize: [2, 3] } }
      })
    ).toThrow(/condition objects/);
  });
});
