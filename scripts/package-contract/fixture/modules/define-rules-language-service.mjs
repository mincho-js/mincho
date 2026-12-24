import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = dirname(fileURLToPath(import.meta.url));
const property = ts.ScriptElementKind.memberVariableElement;
const literal = ts.ScriptElementKind.string;
function cursor(label, names, kind, excluded = []) {
  return { label, names, kind, excluded };
}

// Cursor interpolations record offsets in the exact source the editor sees.
function editorFile(parts, ...sites) {
  let source = parts[0];
  const completions = [];
  for (const [index, site] of sites.entries()) {
    if (typeof site === "string") source += site;
    else completions.push({ ...site, position: source.length });
    source += parts[index + 1];
  }
  return { source, completions };
}

// Use the declaration files an editor loads from an installed package. Valid
// source checks inference as well as the language service's completion list.
const defineRules = editorFile`
import { defineRules, rules as standaloneRules } from "@mincho-js/css";
const definitions = defineRules({
  properties: {
    color: { brand: "navy", muted: "gray" },
    display: ["flex", "block"],
    paddingLeft: { small: 4, large: 16 },
    paddingRight: { small: 4, large: 16 }
  },
  shortcuts: { px: ["paddingLeft", "paddingRight"], inline: { display: "flex" } },
  conditions: { hover: { selector: "&:hover" } },
  context: { tone: "brand" }
});
const { css, rules, cx } = definitions;
css({ ${cursor("css-keys", ["color", "px", "inline", "_hover"])} });
css({ color: "${cursor("css-token", ["brand", "muted"])}brand" });
css({ px: "${cursor("css-shortcut", ["small", "large"])}small" });
css("${cursor("css-boolean-shortcut", ["inline"])}inline");
css({ _hover: { color: "${cursor("css-nested-token", ["brand", "muted"])}brand" } });
css({ color: { _hover: "${cursor("css-property-condition", ["brand", "muted"])}brand" } });
css(context => ({ color: context.${cursor("css-context", ["tone"])}tone }));
css.raw({ color: "${cursor("css-raw", ["brand", "muted"])}brand" });
css.raw(context => ({ color: context.${cursor("css-raw-context", ["tone"])}tone }));

const standalone = standaloneRules({ variants: { size: { small: { color: "red" }, large: { color: "blue" } } } });
standalone({ size: "${cursor("standalone-selection", ["small", "large"])}large" });
rules({ ${cursor("rules-keys", ["color", "px", "base", "variants", "props", "defaultVariants", "compoundVariants"])} });
rules({ base: { color: "${cursor("rules-base", ["brand", "muted"])}brand" } });
rules({ variants: { size: { large: { ${cursor("rules-variant-keys", ["color", "px", "_hover"])} } } } });
const recipe = rules({
  variants: {
    size: {
      small: { color: "${cursor("rules-variant-token", ["brand", "muted"])}brand" },
      large: context => ({ color: context.${cursor("rules-variant-context", ["tone"])}tone })
    },
    active: { true: { inline: true }, false: { display: "block" } }
  },
  props: ["width"],
  defaultVariants: { size: "${cursor("rules-default", ["small", "large"])}small" },
  compoundVariants: variants => [{
    condition: [variants.size.${cursor("rules-compound", ["small", "large"])}large],
    style: context => ({ color: context.${cursor("rules-compound-context", ["tone"])}tone })
  }]
});
recipe({ ${cursor("recipe-keys", ["size", "active"])} });
recipe({ size: "${cursor("recipe-selection", ["small", "large"])}large", active: false });
recipe.props({ ${cursor("recipe-props", ["width"])} });
recipe.classNames.variants.${cursor("recipe-classes", ["size", "active"])}size;
const variantNames: Array<"size" | "active"> = recipe.variants();
const baseOnly = rules({ base: { color: "brand" } });
const baseVariantNames: never[] = baseOnly.variants();
const inherited = rules.extends(recipe, { base: { px: "small" } });
inherited({ size: "${cursor("extends-inherited-selection", ["small", "large"])}small" });
const baseWith = rules.with(style => ({ base: style }));
const withVariantNames: never[] = baseWith({ color: "brand" }).variants();
const callbacks = rules({
  variants: { tone: { strong: context => ({ color: context.tone }) } },
  defaultVariants: { tone: "strong" },
  compoundVariants: variants => [{ condition: [variants.tone.strong], style: { px: "small" } }]
});
callbacks({ tone: "${cursor("callback-only-selection", ["strong"])}strong" });
const contextualMixin = rules.with(style => ({
  base: style,
  variants: { tone: { strong: context => ({ color: context.tone }) } },
  defaultVariants: { tone: "strong" },
  compoundVariants: variants => [{ condition: [variants.tone.strong], style: { px: "small" } }]
}));
contextualMixin({ px: "small" })({ tone: "${cursor("with-callback-selection", ["strong"])}strong" });
const restricted = rules.with((style: { px: "small" | "large" }) => ({ base: style }));
restricted({ px: "${cursor("with-restricted-input", ["small", "large"])}small" });

const raw = rules.raw({
  variants: { size: { small: { px: "${cursor("rules-raw", ["small", "large"])}small" } } }
});
standaloneRules(raw)({ size: "small" });
const multiple = rules.multiple({
  action: {
    variants: { size: {
      small: { color: "brand" },
      large: context => ({ color: context.${cursor("multiple-context", ["tone"])}tone })
    } },
    props: ["width"],
    defaultVariants: { size: "${cursor("multiple-default", ["small", "large"])}small" },
    compoundVariants: variants => [{
      condition: [variants.size.${cursor("multiple-compound", ["small", "large"])}large],
      style: { px: "large" }
    }]
  },
  card: { variants: { tone: { neutral: { color: "muted" } } }, props: ["height"] }
});
multiple.${cursor("multiple-keys", ["action", "card"])}action;
multiple.action({ size: "${cursor("multiple-selection", ["small", "large"])}small" });
multiple.card.props({ ${cursor("multiple-props", ["height"])} });
const typed: { variants?: { active: { true: { color: "brand" } } }; props?: ["width"] } = {
  variants: { active: { true: { color: "brand" } } }, props: ["width"]
};
const optional = rules.multiple({ card: { base: { px: "small" } }, typed });
optional.typed({ active: true });
optional.typed.props({ width: 12 });
rules(typed)({ active: true });
standaloneRules(rules.raw(typed))({ active: true });

const withStyle = rules.with(style => ({
  base: { color: style.${cursor("with-style", ["color", "px", "_hover"])}color },
  variants: { tone: { strong: { color: "brand" }, soft: { color: "muted" } } }
}));
const fromWith = withStyle({ color: "${cursor("with-input", ["brand", "muted"])}brand" });
fromWith({ tone: "${cursor("with-selection", ["strong", "soft"])}strong" });
standaloneRules(withStyle.raw({ color: "brand" }))({ tone: "soft" });
withStyle.multiple({ compact: { color: "brand" } }).compact({ tone: "${cursor("with-multiple-selection", ["strong", "soft"])}strong" });
const withChild = withStyle.extends(recipe, { color: "brand" });
withChild({ size: "${cursor("with-extends-parent", ["small", "large"])}small", tone: "${cursor("with-extends-own", ["strong", "soft"])}soft" });
const extended = rules.extends(recipe, {
  variants: { size: { huge: context => ({ color: context.${cursor("extends-context", ["tone"])}tone }) } },
  defaultVariants: { size: "${cursor("extends-default", ["small", "large", "huge"])}huge" },
  compoundVariants: variants => [{
    condition: [variants.size.${cursor("extends-compound", ["small", "large", "huge"])}huge],
    style: { px: "large" }
  }]
});
extended({ size: "${cursor("extends-selection", ["small", "large", "huge"])}large" });
extended.props({ width: 24 });
const child = defineRules.extends(definitions, { properties: { color: { accent: "purple" } } });
child.css({ color: "${cursor("extended-css", ["brand", "muted", "accent"])}accent" });
child.rules({ base: { color: "${cursor("extended-rules", ["brand", "muted", "accent"])}accent" } });

const classes = cx.multiple({ card: recipe(), active: recipe({ active: true }) });
classes.${cursor("cx-multiple", ["card", "active"])}card;
const selected = cx.with<"card" | "active">();
selected("${cursor("cx-with", ["card", "active"])}card");
const classMixin = cx.with((tone: "strong" | "soft") => fromWith({ tone }));
classMixin("${cursor("cx-with-callback", ["strong", "soft"])}strong");

// Completion candidates alone must not hide inference widened to any or string.
// @ts-expect-error The context type must survive variant inference.
rules({ variants: { bad: { true: context => ({ color: context.missing }) } } });
// @ts-expect-error Only declared tokens are accepted.
rules({ variants: { bad: { true: { color: "unknown" } } } });
// @ts-expect-error Runtime selections retain exact variant values.
recipe({ size: "missing" });
// @ts-expect-error Boolean variants take boolean values.
recipe({ active: "true" });
// @ts-expect-error A recipe only owns its declared runtime props.
multiple.action.props({ height: 24 });
// @ts-expect-error Each multiple recipe keeps its own variant groups.
multiple.card({ size: "small" });
// @ts-expect-error Defaults are checked against the same recipe's variants.
rules.multiple({ action: { variants: { size: { small: { color: "brand" } } }, defaultVariants: { size: "missing" } } });
// @ts-expect-error Inference survives optional, annotated option fields.
optional.typed({ active: "true" });
// @ts-expect-error A with callback retains its recipe variant values.
fromWith({ tone: "missing" });
// @ts-expect-error Parent and child variants are a closed union.
extended({ size: "missing" });
// @ts-expect-error Adding only base styles must keep parent variant values closed.
inherited({ size: "missing" });
// @ts-expect-error A callback's explicit input type is preserved.
restricted({ color: "brand" });
// @ts-expect-error Context-only variant definitions keep exact value names.
contextualMixin({ px: "small" })({ tone: "missing" });
`;

const explicit = editorFile`
import { defineRules, type CSSRule } from "@mincho-js/css";
type Options = { example?: { read?: () => string }; color?: "ink" | "paper" };
const { css } = defineRules({
  properties: {
    example: (options: { read?: () => string }) => ({ color: options.read?.() ?? "navy" }),
    color: { ink: "navy", paper: "white", accent: "red" }
  },
  context: { preferredColor: "ink" }
});

css<Options>({ ${cursor("explicit-css-keys", ["example", "color"], property)} });
css<Options>({ example: {}, color: "${cursor("explicit-css-color", ["ink", "paper"], literal, ["accent"])}ink" }) satisfies string;
css<Options>(context => ({
  example: {}, color: context.${cursor("explicit-css-context", ["preferredColor"], property)}preferredColor
})) satisfies string;

css.raw<Options>({ ${cursor("explicit-raw-keys", ["example", "color"], property)} });
css.raw<Options>({ example: {}, color: "${cursor("explicit-raw-color", ["ink", "paper"], literal, ["accent"])}paper" }) satisfies CSSRule;
css.raw<Options>(context => ({
  example: {}, color: context.${cursor("explicit-raw-context", ["preferredColor"], property)}preferredColor
})) satisfies CSSRule;

// @ts-expect-error The configured accent token is outside the caller's Options.
css<Options>({ color: "accent" });
// @ts-expect-error The raw callback receives only the configured context.
css.raw<Options>(context => ({ color: context.unknownColor }));
// @ts-expect-error The optional callback must be omitted from the supplied style.
css<Options>({ example: { read: () => "red" } });
// @ts-expect-error The same restriction applies to returned raw styles.
css.raw<Options>(() => ({ example: { read: () => "red" } }));
`;

const themeUI = editorFile`
import { defineRules, theme } from "@mincho-js/css";
import { themeSpec } from "@mincho-js/theme-ui";
const [, vars] = theme({
  colors: { surfaceQuiet: "#fff", inkStrong: "#123" },
  space: { cardInset: "4px", pageGutter: "16px" }
});
const { css } = defineRules(themeSpec(vars));
css({ ${cursor("theme-keys", ["color", "px", "_md"], property)} });
css({
  color: "${cursor("theme-color", ["surfaceQuiet", "inkStrong"], literal, ["pageGutter"])}surfaceQuiet",
  px: "${cursor("theme-px", ["cardInset", "pageGutter"], literal, ["inkStrong"])}cardInset"
});
// @ts-expect-error Horizontal padding accepts space tokens.
css({ px: "inkStrong" });
`;

const composition = editorFile`
import { css as standaloneCss, defineRules } from "@mincho-js/css";
import { defineRules as forReact, styled as globalStyled } from "@mincho-js/react";

const definition = defineRules({
  properties: { color: { ink: "navy", mist: "gray" }, padding: { snug: 4, roomy: 12 } },
  conditions: { hov: { selector: "&:hover" } },
  context: { defaultInk: "ink" }
});
const { css, rules, styled } = forReact(definition);
const surface = css({
  ${cursor("surface-keys", ["_hov", "padding"], property)}color: "${cursor("surface-color", ["ink", "mist"], literal)}ink"
});

// Standalone css.with accepts an existing class in its returned style list.
const outline = standaloneCss.with<{ outlineStyle: "solid" | "dashed" }>(style => [
  surface, { outlineStyle: style.${cursor("outline-style", ["outlineStyle"], property)}outlineStyle }
]);
const parent = rules({
  base: outline({ outlineStyle: "${cursor("outline-value", ["solid", "dashed"], literal, ["double"])}solid" }),
  variants: { tone: { muted: { color: "mist" }, strong: { color: "ink" } } }
});
const withDensity = rules.with(style => ({
  base: { padding: style.${cursor("density-style", ["padding", "_hov"], property)}padding },
  variants: { density: {
    compact: context => ({ color: context.${cursor("density-context", ["defaultInk"], property)}defaultInk }),
    spacious: { padding: "roomy" }
  } }
}));
const action = withDensity.extends(parent, {
  _hov: { padding: "${cursor("extended-padding", ["snug", "roomy"], literal)}snug" }
});

export const Button = styled.${cursor("styled-intrinsics", ["button", "a", "svg"], property)}button({
  base: action({
    ${cursor("inherited-groups", ["density"], property)}tone: "${cursor("inherited-tone", ["muted", "strong"], literal)}muted"
  }),
  variants: { intent: {
    primary: context => {
      // @ts-expect-error Recipe variants are absent from the configured context.
      context.tone;
      return { color: context.${cursor("button-context", ["defaultInk"], property, ["tone"])}defaultInk satisfies "ink" };
    },
    secondary: action({ density: "${cursor("inherited-density", ["compact", "spacious"], literal)}compact" })
  } },
  compoundVariants: selection => [{
    condition: [selection.${cursor("button-selector-group", ["intent"], property, ["tone"])}intent.${cursor("button-selector", ["primary", "secondary"], property)}primary],
    style: { _hov: { color: "${cursor("button-color", ["mist", "ink"], literal)}ink" } }
  }]
});

// The top-level styled factory can wrap a component using resolved recipe options.
export const ToolbarButton = globalStyled(Button, withDensity.raw({ padding: "snug" }));
// @ts-expect-error The standalone restriction survives the with callback.
outline({ outlineStyle: "double" });
// @ts-expect-error The inherited recipe retains its parent's variant vocabulary.
action({ tone: "compact" });
`;

function componentUse(extension) {
  return editorFile`
import { Button, ToolbarButton } from "./composition-editor.${extension === "mts" ? "mjs" : "cjs"}";
<Button ${cursor("button-attributes", ["intent", "disabled", "type"], property, ["tone", "density"])} />;
<Button intent="${cursor("button-intent", ["primary", "secondary"], literal)}secondary" />;
<ToolbarButton ${cursor("wrapped-attributes", ["density", "intent", "disabled"], property, ["tone"])} />;
<ToolbarButton
  intent="${cursor("wrapped-intent", ["primary", "secondary"], literal, ["compact"])}primary"
  density="${cursor("wrapped-density", ["compact", "spacious"], literal, ["primary"])}compact"
/>;
// @ts-expect-error A private recipe variant is not a component prop.
<Button density="compact" />;
// @ts-expect-error The wrapper preserves the original component's variant values.
<ToolbarButton intent="compact" />;
`;
}

function canonicalVirtualPath(
  filename,
  caseSensitive = ts.sys.useCaseSensitiveFileNames
) {
  const path = filename.replaceAll("\\", "/");
  return caseSensitive ? path : path.toLowerCase();
}

test("virtual source keys use consistent separators and host casing", () => {
  assert.equal(
    canonicalVirtualPath("C:\\Editor\\Button.mts", true),
    "C:/Editor/Button.mts"
  );
  assert.equal(
    canonicalVirtualPath("C:/Editor/Button.mts", false),
    "c:/editor/button.mts"
  );
  assert.equal(
    canonicalVirtualPath("C:\\Editor\\Button.mts", false),
    "c:/editor/button.mts"
  );
});

function checkCompletions(group, file, extension, options) {
  const files = new Map([[join(root, `${group}-editor.${extension}`), file]]);
  if (group === "composition") {
    files.set(join(root, "consumer.tsx"), componentUse(extension));
  }
  const virtualSources = new Map(
    [...files].map(([filename, editor]) => [
      canonicalVirtualPath(filename),
      editor.source
    ])
  );
  const readFile = (filename) =>
    virtualSources.get(canonicalVirtualPath(filename)) ??
    ts.sys.readFile(filename);
  const settings =
    group === "composition"
      ? { ...options, jsx: ts.JsxEmit.ReactJSX }
      : options;
  const host = {
    ...ts.sys,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getCompilationSettings: () => settings,
    getScriptFileNames: () => [...files.keys()],
    getScriptVersion: () => "0",
    getScriptSnapshot(file) {
      const text = readFile(file);
      return text === undefined
        ? undefined
        : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => root,
    getDefaultLibFileName: (settings) => ts.getDefaultLibFilePath(settings),
    readFile,
    fileExists: (file) =>
      virtualSources.has(canonicalVirtualPath(file)) || ts.sys.fileExists(file)
  };
  const service = ts.createLanguageService(host);
  try {
    let count = 0;
    for (const [filename, { completions }] of files) {
      const diagnostics = [
        ...service.getCompilerOptionsDiagnostics(),
        ...service.getSyntacticDiagnostics(filename),
        ...service.getSemanticDiagnostics(filename)
      ];
      assert.equal(
        diagnostics.length,
        0,
        ts.formatDiagnostics(diagnostics, {
          getCanonicalFileName: (file) => file,
          getCurrentDirectory: () => root,
          getNewLine: () => "\n"
        })
      );
      for (const { label, names, kind, excluded, position } of completions) {
        const result = service.getCompletionsAtPosition(filename, position, {});
        const entries = result?.entries ?? [];
        for (const name of names) {
          assert(
            entries.some(
              (entry) => entry.name === name && (!kind || entry.kind === kind)
            ),
            `${extension} ${label}: missing ${name}`
          );
        }
        for (const name of excluded) {
          assert(
            !entries.some((entry) => entry.name === name),
            `${extension} ${label}: unexpected ${name}`
          );
        }
      }
      count += completions.length;
    }
    console.log(
      `[${group} language service] ${extension}: inference and ${count} completion sites passed`
    );
  } finally {
    service.dispose();
  }
}

for (const [extension, module, moduleResolution] of [
  ["mts", ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext],
  ["cts", ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext],
  ["ts", ts.ModuleKind.CommonJS, ts.ModuleResolutionKind.Node10]
]) {
  const options = {
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module,
    moduleResolution,
    types: []
  };
  const groups = {
    "define-rules": defineRules,
    explicit,
    "theme-ui": themeUI,
    composition
  };
  for (const [group, file] of Object.entries(groups)) {
    if (extension === "ts" && group !== "define-rules") continue;
    test(`${group}.${extension}`, () => {
      checkCompletions(group, file, extension, options);
    });
  }
}
