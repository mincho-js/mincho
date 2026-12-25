// @ts-expect-error Authoring preset data is available only from ./preset.
import type { preset } from "@mincho-js-proof/real-d" with {
  "resolution-mode": "import"
};
import type { preset as packedPreset } from "@mincho-js-proof/real-d/preset" with {
  "resolution-mode": "import"
};
import { defineRules, type CSSRule } from "@mincho-js/css";
import { styled, type PatternOptionsToProps } from "@mincho-js/react";
import { selectors } from "@mincho-js/css/selectors";
import { cx, type ClassValue } from "@mincho-js/css/classname";
import type { JSX as CompiledJSX } from "@mincho-js/react/compiled-jsx-runtime";
import type { JSX as CompiledDevJSX } from "@mincho-js/react/compiled-jsx-dev-runtime";
import type { DefineRulesRegistrySession } from "@mincho-js/css/defineRules/registry";
import {
  minchoBabelPlugin,
  type ExtractCalls,
  type PluginOptions
} from "@mincho-js/babel";
import {
  babelTransformSource,
  collectDefineRulesPackageGraph,
  getDefineRulesAncestorStyleSpecifiers,
  type BabelTransformSourceOptions,
  type ExtractCalls as IntegrationExtractCalls,
  type MinchoExecutionOptions as IntegrationExecutionOptions,
  type MinchoCacheOptions as IntegrationCacheOptions,
  type InternalStaticCssEvalSourceProvider
} from "@mincho-js/integration";
import {
  collectDefineRulesPackageGraph as collectPurePackageGraph,
  getDefineRulesPackageStyleSpecifiers,
  mergeDefineRulesPackageGraphs,
  type DefineRulesPackageGraph,
  type DefineRulesPackageGraphArtifact
} from "@mincho-js/integration/package-graph";
import {
  minchoEsbuildPlugins,
  type ExtractCalls as EsbuildExtractCalls,
  type MinchoExecutionOptions as EsbuildExecutionOptions,
  type MinchoCacheOptions as EsbuildCacheOptions
} from "@mincho-js/esbuild";
import { minchoVitePlugin } from "@mincho-js/vite";
import type {
  MinchoAppCssOptions,
  MinchoCssRoute,
  MinchoVitePluginOptions,
  ExtractCalls as ViteExtractCalls,
  MinchoExecutionOptions as ViteExecutionOptions,
  MinchoCacheOptions as ViteCacheOptions
} from "@mincho-js/vite";
import type { Plugin as EsbuildPlugin } from "esbuild";
import type { Plugin as VitePlugin } from "vite";

const extractCalls = {
  "./factory.ts": ["make"]
} satisfies ExtractCalls &
  IntegrationExtractCalls &
  EsbuildExtractCalls &
  ViteExtractCalls;

const cache = {
  type: "filesystem",
  maxBytes: 1024 * 1024,
  evaluationResults: false
} satisfies IntegrationCacheOptions & EsbuildCacheOptions & ViteCacheOptions;

const execution = {
  workers: 1,
  ioConcurrency: 2,
  evaluation: "auto"
} satisfies IntegrationExecutionOptions &
  EsbuildExecutionOptions &
  ViteExecutionOptions;

const babelOptions: PluginOptions = { result: ["", ""], extractCalls };

const options: BabelTransformSourceOptions = {
  babel: { extractCalls },
  filename: "/virtual/consumer.ts",
  source: "export const answer: number = 42;",
  loader: "ts",
  sourceMaps: true
};

const provider: InternalStaticCssEvalSourceProvider = {
  resolve: () => null,

  load: () => null
};

const babelPlugin = minchoBabelPlugin();
const esbuildPlugins: EsbuildPlugin[] = minchoEsbuildPlugins({
  cache,
  execution,
  extractCalls,
  jsxCssProp: true
});

const routes: readonly MinchoCssRoute[] = [
  { id: "home", entry: "src/home.tsx", layouts: ["src/layout.tsx"] }
];

const appCss: MinchoAppCssOptions = {
  mode: "dist-chunk",
  sharing: { minBoundaries: 2, minBytes: 4096 },
  routes
};

const viteOptions: MinchoVitePluginOptions = {
  cache,
  execution,
  extractCalls,
  jsxCssProp: true,
  appCss,
  libraryCss: { fileName: "style.css", analysis: "worker" }
};

const vitePlugin: VitePlugin = minchoVitePlugin(viteOptions);

export {
  options,
  provider,
  babelPlugin,
  babelOptions,
  esbuildPlugins,
  vitePlugin
};

export const transform = () => babelTransformSource(options);

export const runtimeClasses = (value: ClassValue): string => cx("base", value);

export const compiledJsxProps: CompiledJSX.IntrinsicElements["div"] = {
  css: { color: "red" }
};

export const compiledDevJsxProps: CompiledDevJSX.IntrinsicElements["div"] =
  compiledJsxProps;

const callbackProperties = {
  example: (options: { read?: () => string }) => ({
    color: options.read?.() ?? "blue"
  })
};
type CallbackStyleInput = import("@mincho-js/css").DefineRulesComplexCssInput<
  typeof callbackProperties,
  {},
  {}
>;
type Options = { example?: { read?: () => string } };

export function checkCallbackStyleInput(style: CallbackStyleInput) {
  const { css } = defineRules({
    properties: callbackProperties,
    context: { tone: "blue" }
  });
  css({ example: {} }) satisfies string;
  css<Options>({ example: {} }) satisfies string;
  css<Options>((context) => {
    context.tone satisfies "blue";
    // @ts-expect-error The callback receives only the configured context.
    context.missing;
    return { example: {} };
  }) satisfies string;
  css.raw<Options>({ example: {} }) satisfies CSSRule;
  css.raw<Options>(() => ({ example: {} })) satisfies CSSRule;

  // @ts-expect-error The configured input can contain a nested callback.
  css(style);
  // @ts-expect-error Explicit type arguments must preserve callback validation.
  css<unknown>({ example: { read: () => "red" } });
  // @ts-expect-error An inferred style cannot supply the nested callback.
  css({ example: { read: () => "red" } });
  // @ts-expect-error The explicit payload supplies the nested callback.
  css<Options>({ example: { read: () => "red" } });
  // @ts-expect-error The returned payload supplies the nested callback.
  css<Options>(() => ({ example: { read: () => "red" } }));
  // @ts-expect-error The raw payload supplies the nested callback.
  css.raw<Options>({ example: { read: () => "red" } });
  // @ts-expect-error The raw callback returns the nested callback.
  css.raw<Options>(() => ({ example: { read: () => "red" } }));
}

// Direct API artifacts must cross either conditional declaration format.
export function collectDirectPreset() {
  const preset = defineRules({ properties: { color: true } }).preset;

  return {
    graph: collectDefineRulesPackageGraph([preset]),
    pureGraph: collectPurePackageGraph([preset]),
    styles: getDefineRulesAncestorStyleSpecifiers({
      instances: [{ getPresetSnapshot: () => preset }]
    })
  };
}

export function collectRegistryStyles(session: DefineRulesRegistrySession) {
  return getDefineRulesAncestorStyleSpecifiers(session);
}

export function collectPackedPreset(preset: typeof packedPreset) {
  return collectDefineRulesPackageGraph([preset]);
}

export function collectPackedPackageGraph(preset: typeof packedPreset): {
  graph: DefineRulesPackageGraph;
  styles: readonly string[];
} {
  const artifact: DefineRulesPackageGraphArtifact = preset;
  const graph = mergeDefineRulesPackageGraphs([
    collectPurePackageGraph([artifact]),
    collectDefineRulesPackageGraph([preset])
  ]);

  return { graph, styles: getDefineRulesPackageStyleSpecifiers(graph) };
}

// SSR helpers remain separate from the Node-only Vite plugin entry.
import {
  resolveSsrStylesheets,
  createSsrCssCollector,
  type MinchoSsrCssManifest
} from "@mincho-js/vite/ssr";
import { Stylesheets } from "@mincho-js/react/stylesheets";

const ssrCss: MinchoSsrCssManifest = {
  version: 1,
  base: "/",
  entries: {},
  modules: {},
  routes: { home: ["home.css"] }
};

const sheets = resolveSsrStylesheets(ssrCss, { routes: ["home"] });
Stylesheets({ stylesheets: sheets });

const collector = createSsrCssCollector(ssrCss);
collector.collect({ routes: ["home"] });
collector.flush();

// @ts-expect-error Event handlers disable React stylesheet resource handling.
Stylesheets({ stylesheets: sheets, onLoad: () => {} });

import { loadStylesheets } from "@mincho-js/vite/css-loading";

const browserStylesheetLoader: typeof loadStylesheets = loadStylesheets;
void browserStylesheetLoader;

import {
  createThemeController,
  type MinchoThemePersistence
} from "@mincho-js/vite/themes";
import { resolveSsrTheme } from "@mincho-js/vite/ssr";
const themeControllerFactory: typeof createThemeController =
  createThemeController;
const ssrThemeResolver: typeof resolveSsrTheme = resolveSsrTheme;
const themeStorage: MinchoThemePersistence = {
  read: () => null,
  write: (_preference: string) => {}
};
void themeControllerFactory;
void ssrThemeResolver;
void themeStorage;

import {
  hstack as layoutPattern,
  type Padding as LayoutPadding
} from "@mincho-js/css/layout";
import {
  HStack as LayoutStack,
  Item as LayoutItem,
  type BoxProps as LayoutBoxProps
} from "@mincho-js/layout-react";
import { normalizeStack as normalizeLayoutStack } from "@mincho-js/css/layout/core";
const layoutPadding: LayoutPadding = { inline: 16, block: 8 };
const layoutAnchor: LayoutBoxProps<"a"> = { as: "a", href: "/", width: 100 };
// @ts-expect-error Layout padding forms are exclusive.
const mixedLayoutPadding: LayoutPadding = { inline: 16, top: 8 };
void [
  layoutPattern,
  LayoutStack,
  LayoutItem,
  normalizeLayoutStack,
  layoutPadding,
  layoutAnchor,
  mixedLayoutPadding
];

const selectorCondition: selectors.Condition = selectors.countBetween(2, 4);
const selectedChildren: string = selectors.children(
  ".list",
  ".item",
  selectorCondition
);
void selectedChildren;

// These declarations must preserve the same boolean inference in ESM and CJS.
function checkBooleanVariantProps() {
  const Button = styled.button({
    props: ["width"],
    variants: {
      size: { small: { padding: 4 }, large: { padding: 12 } },
      active: { true: { opacity: 1 }, false: { opacity: 0.5 } }
    },
    defaultVariants: { active: true },
    compoundVariants: ({ size, active }) => [
      { condition: [size.small, active.false], style: { color: "gray" } }
    ]
  });

  Button({ active: false, size: "small", width: 120 });
  Button({ as: "a", href: "/", active: true });
  // @ts-expect-error Boolean variant selections are booleans, not key strings.
  Button({ active: "true" });
  // @ts-expect-error Only declared size values are accepted.
  Button({ size: "medium" });

  const props: PatternOptionsToProps<
    { active: { true: { opacity: 1 } } },
    ["width"]
  > = { active: false, width: 120 };
  Button(props);
}
void checkBooleanVariantProps;

// Scoped recipes retain their token vocabulary and boolean selections in both module formats.
function checkScopedRecipes() {
  const { rules } = defineRules({
    properties: {
      color: { brand: "navy", muted: "gray" },
      paddingLeft: { small: 4 },
      paddingRight: { small: 4 }
    },
    shortcuts: { px: ["paddingLeft", "paddingRight"] },
    conditions: { hov: { selector: "&:hover" } }
  });
  const button = rules({
    base: { px: "small" },
    variants: {
      active: { true: { color: "brand" }, false: { color: "muted" } }
    },
    defaultVariants: { active: true },
    compoundVariants: ({ active }) => [
      {
        condition: [active.true],
        style: { _hov: { px: "small" } }
      }
    ]
  });
  const className: string = button({ active: false });
  // @ts-expect-error Unknown tokens must not become ordinary CSS values.
  rules({ base: { color: "missing" } });
  // @ts-expect-error Boolean selection is inferred from the variant branches.
  button({ active: "true" });
  const Button = styled.button(rules.raw({ base: { px: "small" } }));
  return { className, Button };
}

// Both independent entries and legacy paths expose the same layout contract.
import { normalizeStack as independentNormalizeStack } from "@mincho-js/layout";
import {
  normalizeStack as independentCoreNormalizeStack,
  type BoxOptions as IndependentBoxOptions
} from "@mincho-js/layout/core";
import { hstack as independentHStackPattern } from "@mincho-js/layout/css";
import {
  HStack as CanonicalLayoutHStack,
  type BoxProps as CanonicalLayoutBoxProps
} from "@mincho-js/layout-react";

const independentBox: CanonicalLayoutBoxProps<"a"> = {
  as: "a",
  href: "/",
  width: 100
};
const independentCoreBox: IndependentBoxOptions = independentBox;
void [
  independentNormalizeStack,
  independentCoreNormalizeStack,
  independentHStackPattern,
  CanonicalLayoutHStack,
  independentBox,
  independentCoreBox
];
