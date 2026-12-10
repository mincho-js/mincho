import type { NodePath, types as t } from "@babel/core";
import type {
  ResolutionDependency,
  StaticCssEvalCacheKey,
  StaticCssEvalDiagnostic,
  StaticCssEvalProvider
} from "../staticCssEval/types.js";

export type CssPropValueClassification =
  | "css-rule"
  | "branch-css-rule"
  | "class-value"
  | "unsupported-dynamic-css-rule"
  | "unsupported-array-spread"
  | "unsupported-function";

export type CssRuleLoweringClassification = Extract<
  CssPropValueClassification,
  "css-rule" | "branch-css-rule"
>;

export type UnsupportedCssPropValueClassification = Extract<
  CssPropValueClassification,
  | "unsupported-dynamic-css-rule"
  | "unsupported-array-spread"
  | "unsupported-function"
>;

export type CssPropSidecarHoistability =
  | {
      readonly kind: "hoistable";
      readonly cssValueClassification: CssRuleLoweringClassification;
    }
  | { readonly kind: "unsafe" }
  | { readonly kind: "not-candidate" };

export type CssPropLoweringMode =
  | {
      readonly kind: "ast-static-rule";
      readonly cssValueClassification: CssRuleLoweringClassification;
    }
  | {
      readonly kind: "sidecar-build-time-rule";
      readonly cssValueClassification: CssRuleLoweringClassification;
    }
  | {
      readonly kind: "dynamic-leaf-rule";
      readonly cssValueClassification: CssRuleLoweringClassification;
    }
  | {
      readonly kind: "class-value";
      readonly cssValueClassification: "class-value";
    }
  | {
      readonly kind: "unsupported";
      readonly cssValueClassification: UnsupportedCssPropValueClassification;
    };

export type CssClassNameBaseLoweringRequest = {
  readonly path: NodePath<t.JSXOpeningElement>;
  readonly expression: t.Expression;
};

export type AggregatePropsBinding = {
  readonly propsIdentifier: t.Identifier;
  readonly declarations: t.VariableDeclaration[];
  readonly classNameIdentifier: t.Identifier;
  readonly restIdentifier: t.Identifier;
  readonly styleExpressions: readonly t.Expression[];
};

export type DynamicCssVariableLowering = {
  readonly classNameExpression: t.Expression;
  readonly cxExpression: t.Expression | null;
  readonly styleProperties: readonly t.ObjectProperty[];
};

export type NormalizedJsxCssPropElement = {
  readonly cssAttribute: t.JSXAttribute;
  readonly cssExpression: t.Expression;
  readonly cssShapeExpression: t.Expression;
  readonly cssValueClassification: CssPropValueClassification;
  readonly cssLoweringMode: CssPropLoweringMode;
  readonly dynamicCssVariableRule: DynamicCssVariableRule | null;
  readonly dynamicCssVariableLowering: DynamicCssVariableLowering | null;
  readonly classNameAttribute: t.JSXAttribute | null;
  readonly styleAttribute: t.JSXAttribute | null;
  readonly attributesBeforeCss: readonly (
    t.JSXAttribute | t.JSXSpreadAttribute
  )[];
  readonly attributesAfterCss: readonly (
    t.JSXAttribute | t.JSXSpreadAttribute
  )[];
  readonly hasSpreadBeforeCss: boolean;
  readonly hasSpreadAfterCss: boolean;
};

export type DynamicCssVariableValueFragment =
  | {
      readonly kind: "important-value";
      readonly value: DynamicCssVariableValueFragment;
    }
  | {
      readonly kind: "direct-value";
      readonly expression: t.Expression;
    }
  | {
      readonly kind: "suffix-value";
      readonly expression: t.Expression;
      readonly suffix: string;
    }
  | {
      readonly kind: "conditional-leaf";
      readonly test: t.Expression;
      readonly consequent: DynamicCssVariableValueFragment;
      readonly alternate: DynamicCssVariableValueFragment;
    };

export type DynamicCssVariableLeaf = {
  readonly selfConsumed?: boolean;
  readonly propertyName: string;
  readonly valueFragment: DynamicCssVariableValueFragment;
  readonly variableIdentifier: t.Identifier;
};

export type DynamicCssVariableStaticFragment = {
  readonly kind: "static-fragment";
  readonly expression: t.ObjectExpression | t.ArrayExpression;
  readonly leaves: readonly DynamicCssVariableLeaf[];
};

export type DynamicCssVariableBranchFragment = {
  readonly kind: "dynamic-branch-fragment";
  readonly expression: t.ConditionalExpression | t.LogicalExpression;
  readonly leaves: readonly DynamicCssVariableLeaf[];
  readonly branches: readonly DynamicCssVariableFragment[];
};

export type DynamicCssVariableFragment =
  DynamicCssVariableStaticFragment | DynamicCssVariableBranchFragment;

export type DynamicCssVariableDirectRule = {
  /** Exact mixed-declaration calls whose scalar result is owned by render. */
  readonly renderCalls?: ReadonlyMap<t.CallExpression, t.Expression>;
  readonly kind: "direct";
  readonly fragment: DynamicCssVariableStaticFragment;
};

export type DynamicCssVariableBranchRule = {
  readonly kind: "branch";
  readonly branches: readonly DynamicCssVariableRule[];
  readonly fragment: DynamicCssVariableBranchFragment;
};

export type DynamicCssVariableRule =
  DynamicCssVariableDirectRule | DynamicCssVariableBranchRule;

export type SpreadAggregatedCssPropLowering = {
  readonly declarations: t.VariableDeclaration[];
  readonly attributes: Array<t.JSXAttribute | t.JSXSpreadAttribute>;
};

export type CssClassNameRootResultLoweringRequest =
  CssClassNameBaseLoweringRequest & {
    readonly context: "root-result";
    readonly classification: CssPropValueClassification;
  };

export type CssClassNameBranchResultLoweringRequest =
  CssClassNameBaseLoweringRequest & {
    readonly context: "branch-result";
  };

export type CssClassNameArrayElementResultLoweringRequest =
  CssClassNameBaseLoweringRequest & {
    readonly context: "array-element-result";
  };

export type CssClassNameGuardLoweringRequest =
  CssClassNameBaseLoweringRequest & {
    readonly context: "guard";
  };

export type CssClassNameLoweringRequest =
  | CssClassNameRootResultLoweringRequest
  | CssClassNameBranchResultLoweringRequest
  | CssClassNameArrayElementResultLoweringRequest
  | CssClassNameGuardLoweringRequest;

export type StaticCssEvalMetadataSource = {
  dependencies?: readonly (ResolutionDependency | string)[];
  diagnostics?: readonly StaticCssEvalDiagnostic[];
  diagnostic?: StaticCssEvalDiagnostic;
  cacheKey?: StaticCssEvalCacheKey;
};

export type InlineStaticCssRuleLiteralResult =
  | { kind: "not-candidate" }
  | {
      kind: "resolved";
      expression: t.ObjectExpression | t.ArrayExpression;
      metadata: StaticCssEvalMetadataSource[];
    }
  | {
      kind: "error";
      diagnostic: StaticCssEvalDiagnostic;
      metadata: StaticCssEvalMetadataSource[];
    };

export type InlineStaticCssExpressionResult =
  | {
      kind: "resolved";
      expression: t.Expression;
      metadata: StaticCssEvalMetadataSource[];
    }
  | {
      kind: "error";
      diagnostic: StaticCssEvalDiagnostic;
      metadata: StaticCssEvalMetadataSource[];
    };

export type InlineStaticCssObjectExpressionResult =
  | {
      kind: "resolved";
      expression: t.ObjectExpression;
      metadata: StaticCssEvalMetadataSource[];
    }
  | {
      kind: "error";
      diagnostic: StaticCssEvalDiagnostic;
      metadata: StaticCssEvalMetadataSource[];
    };

export type InlineStaticCssArrayExpressionResult =
  | {
      kind: "resolved";
      expression: t.ArrayExpression;
      metadata: StaticCssEvalMetadataSource[];
    }
  | {
      kind: "error";
      diagnostic: StaticCssEvalDiagnostic;
      metadata: StaticCssEvalMetadataSource[];
    };

interface InlineStaticCssEvaluationState {
  count: number;
}

export interface InlineStaticCssEvaluationOptions {
  expression: t.Expression;
  ownerFile: string;
  programPath: NodePath<t.Program>;
  scope: NodePath<t.JSXOpeningElement>["scope"];
  provider?: StaticCssEvalProvider;
  metadata: StaticCssEvalMetadataSource[];
  localStack?: readonly InlineStaticCssLocalStackFrame[];
  state: InlineStaticCssEvaluationState;
  depth: number;
}

export interface InlineStaticCssLocalStackFrame {
  readonly bindingName: string;
  readonly memberPath: readonly string[];
}
