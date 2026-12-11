import type { NodePath, PluginPass, types as t } from "@babel/core";
import type { Scope } from "@babel/traverse";
import type {
  ResolutionDependency,
  StaticCssEvalCacheKey,
  StaticCssEvalDiagnostic,
  StaticCssEvalProvider
} from "./staticCssEval/types.js";
import type { DefineRulesCxConditionsMetadata } from "./defineRulesCxConditionsTypes.js";
import type {
  ExtractCalls,
  PreparedExtractCalls
} from "./extractionCalls/types.js";

export type { ExtractCalls } from "./extractionCalls/types.js";

export interface MinchoCompilationMetadata {
  durationMs: number;
  extractedCalls: number;
  jsxCssProp: boolean;
  sidecar: string;
}

/** @internal A repeated read must be checked against the selected module. */
export interface RuleInput {
  source: string;
  name: string;
  keys: string[];
  spread?: string[];
  preset?: true;
  effects: string[];
}

export interface PluginOptions {
  /** @internal Integration validates these before publishing a sidecar. */
  ruleInputs?: RuleInput[];
  diagnostics?: boolean;
  /** @internal Hand optional authored runtime requests to the host normalizer. */
  stageCommonJsRuntimeRequests?: boolean;
  /** @internal Integration can reconcile stable dead imports after generation. */
  stageEsmGeneratorImports?: boolean;
  /** @internal Preserve authored declaration names in property-mangled sidecars. */
  preserveCssKeys?:
    | boolean
    | {
        mangleProps: readonly [source: string, flags: string];
        mangleQuoted?: boolean;
        reserveProps?: readonly [source: string, flags: string];
        unmangled: string[];
      };
  result: [string, string];

  /** Additional build-time calls; local files are relative to the Babel root. */
  extractCalls?: ExtractCalls;

  /** @internal Module identities and protected implementations from bundler analysis. */
  preparedExtractCalls?: PreparedExtractCalls;

  /** @internal Prepared pure helper results; values are fresh literal ASTs. */
  preparedPureFunctions?: import("./optimizations/pureFunctions.js").PreparedPureFunctions;
  jsxCssProp?: import("./jsxCssProp/options.js").JsxCssPropOptions;
  jsxCssPropTransformed?: boolean;
  bundleSize?: import("./bundleSize.js").BundleSizeOptions;
  optimize?: {
    compactRuntime?: boolean;
    compactMetadata?: boolean;
    sizeAware?: boolean;
    dependencyGraph?: boolean;
    staticStyles?: boolean;

    /** Bake proven immutable scoped cx calls using the serialized runtime. */
    staticScopedCx?: boolean;

    /** Reuse compiler-produced token references without reinterpreting their producer. */
    symbolicTokens?: boolean;
    defineRulesCxConditions?: boolean;
    pureFunctions?: boolean;
    staticRecipes?: boolean;
    /** Flatten proven styled and Layout components to intrinsic elements. */
    styledComponents?: boolean;
    runtimeCodegen?: boolean;
    jsxRuntimeGuards?: boolean;
  };
  experimental?: {
    nonInheritingCssVars?: boolean;

    /** Opt-in content identities inside proven private CSS cascade domains. */
    globalAtomicClasses?: boolean;

    /** Opt-in collapse of proven private static class combinations. */
    compileClass?: boolean;

    /** Compile complete JSX css branches to private CSS variable gates. */
    cssBooleanGates?: boolean;
  };

  /** @internal Prepared sync provider supplied by bundler prepasses only. */
  staticCssEvalProvider?: StaticCssEvalProvider;
}

export interface MinchoStaticCssEvalMetadata {
  dependencies: ResolutionDependency[];
  diagnostics: StaticCssEvalDiagnostic[];
  cacheKeys: StaticCssEvalCacheKey[];
  resolvedModuleIds: string[];
}

export interface MinchoBabelFileMetadata {
  /** Worker-local exact AST nodes; never serialized as host proof. */
  minchoOptionalCommonJsSites?: {
    declaration: t.VariableDeclarator;
    stagedShape: t.VariableDeclarator;
    /** When present only this local binding can be pruned. */
    property?: t.ObjectProperty;
    members: readonly (string | null)[];
    requests: t.CallExpression[];
    source: string;
  }[];
  minchoOptionalEsmImports?: {
    sites: t.ImportDeclaration[];
    requests: (
      t.ImportDeclaration | t.ExportNamedDeclaration | t.ExportAllDeclaration
    )[];
  };
  minchoCompilation?: MinchoCompilationMetadata;
  minchoStaticCssEval?: MinchoStaticCssEvalMetadata;
  minchoDefineRulesCxConditions?: DefineRulesCxConditionsMetadata;
  [key: string]: unknown;
}

export interface PluginState extends PluginPass {
  opts: PluginOptions;
  file: Omit<PluginPass["file"], "metadata"> & {
    metadata: MinchoBabelFileMetadata;
  };
}

export interface ProgramScope extends Scope {
  minchoData: {
    imports: Map<string, t.Identifier>;
    effectImports?: Set<string>;
    bindings: Array<NodePath<t.Node>>;
    nodes: Array<t.Node>;
    cssFile: string;
    filename?: string;
    ruleInputs?: RuleInput[];
    extractCalls?: PreparedExtractCalls;
    jsxCssPropImportSource?: string;
  };
}

export type MinchoNode = ProgramScope["minchoData"]["nodes"][number];
