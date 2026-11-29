import { types as t } from "@babel/core";
import type { NodePath } from "@babel/core";
import { invariant } from "../utils.js";
import {
  createClassNameExpression,
  getDynamicCssVariableRuntimeLowering,
  getClassNameExpression
} from "./classNameLowering.js";
import {
  classNameAttributeName,
  classNameValueErrorMessage,
  cssAttributeName,
  cssModuleName,
  nestedAsyncGeneratorErrorMessage,
  spreadAggregationContextErrorMessage,
  styleAttributeName
} from "./constants.js";
import { getStyleExpression } from "./styleExpression.js";
import { cssPropImportSource } from "./options.js";
import { createJsxAttributeString } from "./attributeValue.js";
import type {
  AggregatePropsBinding,
  NormalizedJsxCssPropElement,
  SpreadAggregatedCssPropLowering
} from "./types.js";

const keyAttributeName = "key";
const refAttributeName = "ref";

// Merging className must not move a runtime CSS value across other attributes.
export function requiresClassValueStaging(
  path: NodePath<t.JSXOpeningElement>,
  element: NormalizedJsxCssPropElement
): boolean {
  const runtimeStyleSelection =
    element.cssValueClassification === "branch-css-rule" &&
    t.isConditionalExpression(element.cssExpression) &&
    cssPropImportSource(path.scope) !== cssModuleName;
  return (
    (element.cssValueClassification === "class-value" ||
      runtimeStyleSelection) &&
    element.classNameAttribute !== null &&
    element.attributesBeforeCss.at(-1) !== element.classNameAttribute &&
    !t.isStringLiteral(element.cssExpression)
  );
}

export function transformSpreadAggregatedCssProp(
  path: NodePath<t.JSXOpeningElement>,
  normalizedElement: NormalizedJsxCssPropElement
): void {
  if (
    !normalizedElement.hasSpreadBeforeCss &&
    !normalizedElement.hasSpreadAfterCss &&
    requiresClassValueStaging(path, normalizedElement)
  ) {
    const initializer = getCompoundConstInitializer(path);

    if (initializer) {
      const lowering = createSpreadAggregatedCssPropLowering(
        path,
        normalizedElement
      );
      stageAtConstInitializer(initializer, lowering.declarations);
      path.node.attributes = lowering.attributes;

      return;
    }
  }

  const statementPath = getDirectSpreadAggregationStatementPath(
    path,
    !normalizedElement.hasSpreadBeforeCss &&
      !normalizedElement.hasSpreadAfterCss &&
      requiresClassValueStaging(path, normalizedElement)
  );

  if (!statementPath) {
    transformNestedSpreadAggregatedCssProp(path, normalizedElement);

    return;
  }

  const lowering = createSpreadAggregatedCssPropLowering(
    path,
    normalizedElement
  );

  statementPath.insertBefore(lowering.declarations);
  path.node.attributes = lowering.attributes;
}

export function transformNestedSpreadAggregatedCssProp(
  path: NodePath<t.JSXOpeningElement>,
  normalizedElement: NormalizedJsxCssPropElement
): void {
  const jsxElementPath = getSpreadAggregationJsxElementPath(path);

  if (!jsxElementPath) {
    throw path.buildCodeFrameError(spreadAggregationContextErrorMessage);
  }

  const suspends = containsAwaitOrYieldExpression(jsxElementPath);
  const canStageClassValue =
    !normalizedElement.hasSpreadBeforeCss &&
    !normalizedElement.hasSpreadAfterCss &&
    requiresClassValueStaging(path, normalizedElement);
  const scope = canStageClassValue
    ? suspends
      ? (path.scope.getFunctionParent() ??
        getModuleSuspendingScope(jsxElementPath))
      : hasDynamicScopeAccess(jsxElementPath)
        ? getAuthoredFunctionBodyScope(jsxElementPath)
        : null
    : null;

  if (suspends && (!scope || hasDynamicScopeAccess(scope.path)))
    throw path.buildCodeFrameError(nestedAsyncGeneratorErrorMessage);

  const lowering = createSpreadAggregatedCssPropLowering(
    path,
    normalizedElement
  );

  const nextElement = t.cloneNode(jsxElementPath.node);
  nextElement.openingElement.attributes = lowering.attributes;

  const staged = scope
    ? stageClassValueInActivation(scope, lowering.declarations, nextElement)
    : t.callExpression(
        t.arrowFunctionExpression(
          [],
          t.blockStatement([
            ...lowering.declarations,
            t.returnStatement(nextElement)
          ])
        ),
        []
      );

  const replacement = requiresJsxExpressionContainer(jsxElementPath)
    ? t.jsxExpressionContainer(staged)
    : staged;

  jsxElementPath.replaceWith(replacement);
}

function getAuthoredFunctionBodyScope(path: NodePath<t.JSXElement>) {
  const functionScope = path.scope.getFunctionParent();
  if (!functionScope) return null;
  let child: NodePath<t.Node> = path;
  while (child.parentPath && child.parentPath !== functionScope.path)
    child = child.parentPath;
  // A default parameter has its own evaluation environment and cannot see
  // staged names declared in the function body.
  return child.parentPath === functionScope.path && child.key === "body"
    ? functionScope
    : null;
}

function getModuleSuspendingScope(path: NodePath<t.JSXElement>) {
  const program = path.scope.getProgramParent();
  if (!program.path.isProgram({ sourceType: "module" })) return null;
  let scope = path.scope.getBlockParent();
  while (scope.path.isLoop() || scope.path.isCatchClause()) {
    let child: NodePath<t.Node> = path;
    while (child.parentPath && child.parentPath !== scope.path)
      child = child.parentPath;
    if (child.key === "body") break;
    // Babel puts loop and catch bindings inside their bodies, which
    // are not visible to a header or parameter-default expression.
    scope = scope.parent?.getBlockParent() ?? program;
  }
  return scope;
}

function hasDynamicScopeAccess(path: NodePath<t.Node>): boolean {
  let found = false;
  path.traverse({
    WithStatement(statement) {
      found = true;
      statement.stop();
    },
    ReferencedIdentifier(identifier) {
      // Including other uses of unbound eval is intentionally conservative for
      // syntax wrappers that Babel may erase before the generated code runs.
      if (
        identifier.node.name !== "eval" ||
        identifier.scope.getBinding("eval")
      )
        return;
      found = true;
      identifier.stop();
    }
  });
  return found;
}

function stageClassValueInActivation(
  scope: NodePath<t.Node>["scope"],
  declarations: readonly t.VariableDeclaration[],
  element: t.JSXElement
): t.SequenceExpression {
  const steps = declarations.flatMap((declaration) => declaration.declarations);
  // Declare only compiler-owned storage in the enclosing activation. All
  // reads and writes remain in the selected branch, in their authored order.
  // A wrapper call would move authored eval bindings or a child's suspension.
  for (const { id } of steps) {
    for (const binding of Object.values(t.getBindingIdentifiers(id)))
      scope.push({ id: t.cloneNode(binding), kind: "let", unique: true });
  }
  return t.sequenceExpression([
    ...steps.map(({ id, init }) => {
      invariant(
        init != null && (t.isIdentifier(id) || t.isObjectPattern(id)),
        "Expected a staged JSX identifier or destructuring initializer"
      );
      return t.assignmentExpression("=", id, init);
    }),
    element
  ]);
}

function containsAwaitOrYieldExpression(path: NodePath<t.Node>): boolean {
  let hasControlFlowExpression = false;

  path.traverse({
    AwaitExpression(awaitPath) {
      hasControlFlowExpression = true;
      awaitPath.stop();
    },

    YieldExpression(yieldPath) {
      hasControlFlowExpression = true;
      yieldPath.stop();
    },

    Function(functionPath) {
      // A method's computed key runs while constructing the object or class,
      // in the surrounding scope; its body and parameters do not.
      if (
        (functionPath.isObjectMethod() || functionPath.isClassMethod()) &&
        functionPath.node.computed
      ) {
        const method: NodePath<t.ObjectMethod | t.ClassMethod> = functionPath;
        const key = method.get("key");
        if (
          key.isAwaitExpression() ||
          key.isYieldExpression() ||
          containsAwaitOrYieldExpression(key)
        ) {
          hasControlFlowExpression = true;
          functionPath.stop();
          return;
        }
      }
      functionPath.skip();
    }
  });

  return hasControlFlowExpression;
}

export function createSpreadAggregatedCssPropLowering(
  path: NodePath<t.JSXOpeningElement>,
  normalizedElement: NormalizedJsxCssPropElement
): SpreadAggregatedCssPropLowering {
  const type = captureJsxElementType(path);
  const stageAfterCss =
    normalizedElement.hasSpreadAfterCss ||
    (requiresClassValueStaging(path, normalizedElement) &&
      normalizedElement.attributesAfterCss.length > 0);
  const lowering = !stageAfterCss
    ? createPreCssSpreadAggregatedCssPropLowering(path, normalizedElement)
    : createPostCssSpreadAggregatedCssPropLowering(path, normalizedElement);

  const authoredSpread =
    normalizedElement.hasSpreadBeforeCss || normalizedElement.hasSpreadAfterCss;
  const attributes = [...lowering.attributes];
  if (!authoredSpread) {
    // Staging already evaluated each prop in source order. Leave the final
    // quoted token to the automatic JSX host; expressions use staged reads.
    for (const name of [keyAttributeName, refAttributeName]) {
      const index = attributes.findLastIndex((attribute) =>
        isNamedJsxAttribute(attribute, name)
      );
      if (index < 0) continue;
      const winner =
        normalizedElement.attributesAfterCss.findLast((attribute) =>
          isNamedJsxAttribute(attribute, name)
        ) ??
        normalizedElement.attributesBeforeCss.findLast((attribute) =>
          isNamedJsxAttribute(attribute, name)
        );
      if (t.isJSXAttribute(winner) && t.isStringLiteral(winner.value))
        attributes[index] = t.cloneNode(winner);
    }
    // The automatic transform must not see a synthetic spread before a key.
    const keys = attributes.filter((attribute) =>
      isNamedJsxAttribute(attribute, keyAttributeName)
    );
    if (keys.length)
      attributes.splice(
        0,
        attributes.length,
        ...keys,
        ...attributes.filter(
          (attribute) => !isNamedJsxAttribute(attribute, keyAttributeName)
        )
      );
  }
  return {
    attributes,
    declarations: type
      ? [type, ...lowering.declarations]
      : lowering.declarations
  };
}

// JSX evaluates its type before any attributes. Staging props must not defer
// namespace getters or a component binding's TDZ error until after CSS values.
function captureJsxElementType(
  path: NodePath<t.JSXOpeningElement>
): t.VariableDeclaration | null {
  const name = path.node.name;
  if (
    t.isJSXNamespacedName(name) ||
    (t.isJSXIdentifier(name) &&
      name.name !== "this" &&
      (/^[a-z]/.test(name.name) || !t.isValidIdentifier(name.name)))
  )
    return null;

  const expression = (
    name: t.JSXIdentifier | t.JSXMemberExpression
  ): t.Expression => {
    if (t.isJSXMemberExpression(name))
      return t.memberExpression(
        expression(name.object),
        t.identifier(name.property.name)
      );

    return name.name === "this" ? t.thisExpression() : t.identifier(name.name);
  };

  const type = path.scope.generateUidIdentifier("MinchoElement");
  path.node.name = t.jsxIdentifier(type.name);

  if (path.parentPath.isJSXElement() && path.parentPath.node.closingElement)
    path.parentPath.node.closingElement.name = t.jsxIdentifier(type.name);

  return t.variableDeclaration("const", [
    t.variableDeclarator(type, expression(name))
  ]);
}

function createPreCssSpreadAggregatedCssPropLowering(
  path: NodePath<t.JSXOpeningElement>,
  normalizedElement: NormalizedJsxCssPropElement
): SpreadAggregatedCssPropLowering {
  if (normalizedElement.dynamicCssVariableLowering) {
    return createDynamicCssVariableSpreadAggregatedCssPropLowering(
      path,
      normalizedElement
    );
  }

  const preCssBinding = createAggregatePropsBinding(
    path,
    getAggregateAttributes(normalizedElement.attributesBeforeCss),
    "mincho"
  );

  const explicitKeyRefAttributesBeforeCss = getExplicitKeyRefAttributes(
    normalizedElement.attributesBeforeCss,
    preCssBinding
  );

  const classNameAttributeAfterCss = normalizedElement.attributesAfterCss.find(
    (attribute) => isNamedJsxAttribute(attribute, classNameAttributeName)
  );

  const nextClassNameExpression = createClassNameExpression(path, {
    cssExpression: normalizedElement.cssExpression,
    cssValueClassification: normalizedElement.cssValueClassification,
    classNameAttribute: t.isJSXAttribute(classNameAttributeAfterCss)
      ? classNameAttributeAfterCss
      : null,
    preAggregateClassNameExpression: t.cloneNode(
      preCssBinding.classNameIdentifier
    )
  });

  const classNameAttribute = t.jsxAttribute(
    t.jsxIdentifier(classNameAttributeName),
    t.jsxExpressionContainer(nextClassNameExpression)
  );

  return {
    declarations: preCssBinding.declarations,
    attributes: [
      ...explicitKeyRefAttributesBeforeCss.beforeSpread,
      ...emitAggregateRestAttributes(
        normalizedElement.attributesBeforeCss,
        preCssBinding,
        !normalizedElement.hasSpreadBeforeCss &&
          !normalizedElement.hasSpreadAfterCss
      ),
      ...explicitKeyRefAttributesBeforeCss.afterSpread,
      classNameAttribute,
      ...normalizedElement.attributesAfterCss.filter(
        (attribute) => !isNamedJsxAttribute(attribute, classNameAttributeName)
      )
    ]
  };
}

function createPostCssSpreadAggregatedCssPropLowering(
  path: NodePath<t.JSXOpeningElement>,
  normalizedElement: NormalizedJsxCssPropElement
): SpreadAggregatedCssPropLowering {
  if (normalizedElement.dynamicCssVariableLowering) {
    return createDynamicCssVariableSpreadAggregatedCssPropLowering(
      path,
      normalizedElement
    );
  }

  const preCssBinding =
    normalizedElement.attributesBeforeCss.length > 0
      ? createAggregatePropsBinding(
          path,
          getAggregateAttributes(normalizedElement.attributesBeforeCss),
          "minchoPre"
        )
      : null;

  const postCssBinding = createAggregatePropsBinding(
    path,
    getAggregateAttributes(normalizedElement.attributesAfterCss),
    preCssBinding ? "minchoPost" : "mincho"
  );

  const explicitKeyRefAttributesBeforeCss = getExplicitKeyRefAttributes(
    normalizedElement.attributesBeforeCss,
    preCssBinding
  );

  const explicitKeyRefAttributesAfterCss = getExplicitKeyRefAttributes(
    normalizedElement.attributesAfterCss,
    postCssBinding
  );

  const canInlineExplicitCssClassName = t.isStringLiteral(
    normalizedElement.cssExpression
  );

  const explicitCssClassNameIdentifier = canInlineExplicitCssClassName
    ? null
    : path.scope.generateUidIdentifier("minchoCssClassName");

  const explicitCssClassNameDeclarations = explicitCssClassNameIdentifier
    ? [
        t.variableDeclaration("const", [
          t.variableDeclarator(
            t.cloneNode(explicitCssClassNameIdentifier),
            createClassNameExpression(path, {
              cssExpression: normalizedElement.cssExpression,
              cssValueClassification: normalizedElement.cssValueClassification,
              classNameAttribute: null,
              // Capture an authored flat class before later attributes, then
              // normalize that same value at the merge regardless of spreads.
              stageRawClassValue:
                t.isIdentifier(normalizedElement.cssExpression) ||
                (!normalizedElement.hasSpreadBeforeCss &&
                  !normalizedElement.hasSpreadAfterCss)
            })
          )
        ])
      ]
    : [];

  const nextClassNameExpression = createClassNameExpression(path, {
    cssExpression: explicitCssClassNameIdentifier
      ? t.cloneNode(explicitCssClassNameIdentifier)
      : normalizedElement.cssExpression,
    cssValueClassification: explicitCssClassNameIdentifier
      ? "class-value"
      : normalizedElement.cssValueClassification,
    classNameAttribute: normalizedElement.hasSpreadAfterCss
      ? null
      : t.jsxAttribute(
          t.jsxIdentifier(classNameAttributeName),
          t.jsxExpressionContainer(
            t.cloneNode(postCssBinding.classNameIdentifier)
          )
        ),
    ...(preCssBinding
      ? {
          preAggregateClassNameExpression: t.cloneNode(
            preCssBinding.classNameIdentifier
          )
        }
      : {}),
    ...(normalizedElement.hasSpreadAfterCss
      ? {
          postAggregateClassNameExpression: t.cloneNode(
            postCssBinding.classNameIdentifier
          )
        }
      : {})
  });

  const classNameAttribute = t.jsxAttribute(
    t.jsxIdentifier(classNameAttributeName),
    t.jsxExpressionContainer(nextClassNameExpression)
  );

  const preserveQuotedText =
    !normalizedElement.hasSpreadBeforeCss &&
    !normalizedElement.hasSpreadAfterCss;
  const nextAttributes: Array<t.JSXAttribute | t.JSXSpreadAttribute> = [
    ...explicitKeyRefAttributesBeforeCss.beforeSpread,
    ...(preCssBinding
      ? emitAggregateRestAttributes(
          normalizedElement.attributesBeforeCss,
          preCssBinding,
          preserveQuotedText
        )
      : []),
    ...explicitKeyRefAttributesBeforeCss.afterSpread,
    ...explicitKeyRefAttributesAfterCss.beforeSpread,
    ...emitAggregateRestAttributes(
      normalizedElement.attributesAfterCss,
      postCssBinding,
      preserveQuotedText
    ),
    ...explicitKeyRefAttributesAfterCss.afterSpread,
    classNameAttribute
  ];

  return {
    declarations: [
      ...(preCssBinding?.declarations ?? []),
      ...explicitCssClassNameDeclarations,
      ...postCssBinding.declarations
    ],
    attributes: nextAttributes
  };
}

function createDynamicCssVariableSpreadAggregatedCssPropLowering(
  path: NodePath<t.JSXOpeningElement>,
  normalizedElement: NormalizedJsxCssPropElement
): SpreadAggregatedCssPropLowering {
  const lowering = normalizedElement.dynamicCssVariableLowering;

  invariant(
    lowering !== null,
    "Dynamic CSS variable spread aggregation requires dynamic lowering"
  );

  const runtimeLowering = getDynamicCssVariableRuntimeLowering(lowering);
  const hasStyle =
    (runtimeLowering?.styleProperties ?? lowering.styleProperties).length > 0;

  const aggregate = hasStyle
    ? createAggregatePropsBindingWithStyle
    : createAggregatePropsBinding;

  const preCssBinding =
    normalizedElement.attributesBeforeCss.length > 0
      ? aggregate(
          path,
          getAggregateAttributes(normalizedElement.attributesBeforeCss),
          "minchoPre"
        )
      : null;

  const postCssBinding =
    normalizedElement.attributesAfterCss.length > 0
      ? aggregate(
          path,
          getAggregateAttributes(normalizedElement.attributesAfterCss),
          preCssBinding ? "minchoPost" : "mincho"
        )
      : null;

  const explicitKeyRefAttributesBeforeCss = getExplicitKeyRefAttributes(
    normalizedElement.attributesBeforeCss,
    preCssBinding
  );

  const explicitKeyRefAttributesAfterCss = getExplicitKeyRefAttributes(
    normalizedElement.attributesAfterCss,
    postCssBinding
  );

  const classNameAttribute = t.jsxAttribute(
    t.jsxIdentifier(classNameAttributeName),
    t.jsxExpressionContainer(
      createDynamicCssVariableClassNameExpression(
        normalizedElement,
        preCssBinding,
        postCssBinding
      )
    )
  );

  const styleAttribute = t.jsxAttribute(
    t.jsxIdentifier(styleAttributeName),
    t.jsxExpressionContainer(
      createDynamicCssVariableStyleExpression(
        normalizedElement,
        preCssBinding,
        postCssBinding
      )
    )
  );

  return {
    declarations: [
      ...(preCssBinding?.declarations ?? []),
      ...(runtimeLowering?.declarations ?? []),
      ...(postCssBinding?.declarations ?? [])
    ],
    attributes: [
      ...explicitKeyRefAttributesBeforeCss.beforeSpread,
      ...(preCssBinding
        ? [t.jsxSpreadAttribute(t.cloneNode(preCssBinding.restIdentifier))]
        : []),
      ...explicitKeyRefAttributesBeforeCss.afterSpread,
      ...explicitKeyRefAttributesAfterCss.beforeSpread,
      ...(postCssBinding
        ? [t.jsxSpreadAttribute(t.cloneNode(postCssBinding.restIdentifier))]
        : []),
      ...explicitKeyRefAttributesAfterCss.afterSpread,
      classNameAttribute,
      ...(hasStyle ? [styleAttribute] : [])
    ]
  };
}

function createDynamicCssVariableClassNameExpression(
  normalizedElement: NormalizedJsxCssPropElement,
  preCssBinding: AggregatePropsBinding | null,
  postCssBinding: AggregatePropsBinding | null
): t.Expression {
  const lowering = normalizedElement.dynamicCssVariableLowering;

  invariant(
    lowering !== null,
    "Dynamic CSS variable spread aggregation requires dynamic lowering"
  );

  if (!preCssBinding && !postCssBinding) {
    return t.cloneNode(lowering.classNameExpression);
  }

  invariant(
    lowering.cxExpression !== null,
    "Dynamic CSS variable spread aggregation requires generated cx"
  );

  return t.callExpression(t.cloneNode(lowering.cxExpression), [
    ...(preCssBinding ? [t.cloneNode(preCssBinding.classNameIdentifier)] : []),
    t.cloneNode(lowering.classNameExpression),
    ...(postCssBinding ? [t.cloneNode(postCssBinding.classNameIdentifier)] : [])
  ]);
}

function createDynamicCssVariableStyleExpression(
  normalizedElement: NormalizedJsxCssPropElement,
  preCssBinding: AggregatePropsBinding | null,
  postCssBinding: AggregatePropsBinding | null
): t.ObjectExpression {
  const lowering = normalizedElement.dynamicCssVariableLowering;

  invariant(
    lowering !== null,
    "Dynamic CSS variable spread aggregation requires dynamic lowering"
  );

  const runtimeLowering = getDynamicCssVariableRuntimeLowering(lowering);
  const styleProperties =
    runtimeLowering?.styleProperties ?? lowering.styleProperties;

  return t.objectExpression([
    ...(preCssBinding?.styleExpressions.map((expression) =>
      t.spreadElement(t.cloneNode(expression))
    ) ?? []),
    ...(postCssBinding?.styleExpressions.map((expression) =>
      t.spreadElement(t.cloneNode(expression))
    ) ?? []),
    ...styleProperties.map((property) => t.cloneNode(property))
  ]);
}

export function createAggregatePropsBinding(
  path: NodePath<t.JSXOpeningElement>,
  attributes: readonly (t.JSXAttribute | t.JSXSpreadAttribute)[],
  uidPrefix: string
): AggregatePropsBinding {
  const aggregateIdentifier = path.scope.generateUidIdentifier(
    `${uidPrefix}Props`
  );

  const cssPropIdentifier = path.scope.generateUidIdentifier(
    `${uidPrefix}CssProp`
  );

  const classNameIdentifier = path.scope.generateUidIdentifier(
    `${uidPrefix}ClassName`
  );

  const restIdentifier = path.scope.generateUidIdentifier(`${uidPrefix}Rest`);

  return {
    declarations: [
      t.variableDeclaration("const", [
        t.variableDeclarator(
          t.cloneNode(aggregateIdentifier),
          createAggregatePropsExpression(path, attributes)
        )
      ]),
      t.variableDeclaration("const", [
        t.variableDeclarator(
          t.objectPattern([
            t.objectProperty(
              t.identifier(cssAttributeName),
              t.cloneNode(cssPropIdentifier)
            ),
            t.objectProperty(
              t.identifier(classNameAttributeName),
              t.cloneNode(classNameIdentifier)
            ),
            ...createExplicitKeyRefPatternProperties(
              path,
              attributes,
              uidPrefix
            ),
            t.restElement(t.cloneNode(restIdentifier))
          ]),
          t.cloneNode(aggregateIdentifier)
        )
      ])
    ],
    propsIdentifier: aggregateIdentifier,
    classNameIdentifier,
    restIdentifier,
    styleExpressions: []
  };
}

function createAggregatePropsBindingWithStyle(
  path: NodePath<t.JSXOpeningElement>,
  attributes: readonly (t.JSXAttribute | t.JSXSpreadAttribute)[],
  uidPrefix: string
): AggregatePropsBinding {
  const aggregateIdentifier = path.scope.generateUidIdentifier(
    `${uidPrefix}Props`
  );

  const cssPropIdentifier = path.scope.generateUidIdentifier(
    `${uidPrefix}CssProp`
  );

  const classNameIdentifier = path.scope.generateUidIdentifier(
    `${uidPrefix}ClassName`
  );

  const styleIdentifier = path.scope.generateUidIdentifier(`${uidPrefix}Style`);
  const restIdentifier = path.scope.generateUidIdentifier(`${uidPrefix}Rest`);
  const aggregateExpression = createAggregatePropsExpressionWithStyle(
    path,
    attributes,
    uidPrefix
  );

  return {
    declarations: [
      ...aggregateExpression.declarations,
      t.variableDeclaration("const", [
        t.variableDeclarator(
          t.cloneNode(aggregateIdentifier),
          aggregateExpression.expression
        )
      ]),
      t.variableDeclaration("const", [
        t.variableDeclarator(
          t.objectPattern([
            t.objectProperty(
              t.identifier(cssAttributeName),
              t.cloneNode(cssPropIdentifier)
            ),
            t.objectProperty(
              t.identifier(classNameAttributeName),
              t.cloneNode(classNameIdentifier)
            ),
            t.objectProperty(
              t.identifier(styleAttributeName),
              t.cloneNode(styleIdentifier)
            ),
            ...createExplicitKeyRefPatternProperties(
              path,
              attributes,
              uidPrefix
            ),
            t.restElement(t.cloneNode(restIdentifier))
          ]),
          t.cloneNode(aggregateIdentifier)
        )
      ])
    ],
    propsIdentifier: aggregateIdentifier,
    classNameIdentifier,
    restIdentifier,
    styleExpressions: aggregateExpression.styleExpressions
  };
}

export function assertSupportedSpreadAggregationContext(
  path: NodePath<t.JSXOpeningElement>
): void {
  if (
    getDirectSpreadAggregationStatementPath(path) ||
    isNestedSpreadAggregationExpressionContext(path)
  ) {
    return;
  }

  throw path.buildCodeFrameError(spreadAggregationContextErrorMessage);
}

// A prelude for an awaited/yielded JSX initializer must run after preceding
// initializers, in the same lexical environment and before JSX children.
function getCompoundConstInitializer(
  path: NodePath<t.JSXOpeningElement>
): NodePath<t.VariableDeclarator> | null {
  const element = getSpreadAggregationJsxElementPath(path);

  if (!element || !containsAwaitOrYieldExpression(element)) return null;

  const initializer = element.parentPath;

  if (
    !initializer.isVariableDeclarator() ||
    initializer.node.init !== element.node
  )
    return null;

  const declaration = initializer.parentPath;

  if (
    !declaration.isVariableDeclaration({ kind: "const" }) ||
    declaration.node.declarations.length < 2
  )
    return null;

  const parent = declaration.parentPath;

  return hasStatementListParent(declaration) ||
    (parent.isExportNamedDeclaration() && hasStatementListParent(parent))
    ? initializer
    : null;
}

function stageAtConstInitializer(
  initializer: NodePath<t.VariableDeclarator>,
  declarations: readonly t.VariableDeclaration[]
): void {
  const declaration = initializer.parentPath;

  if (!declaration.isVariableDeclaration()) return;

  const exported = declaration.parentPath;

  if (!exported.isExportNamedDeclaration()) {
    initializer.insertBefore(declarations.flatMap((item) => item.declarations));

    return;
  }

  // Keep generated bindings private, without moving any authored initializer.
  const index = declaration.node.declarations.indexOf(initializer.node);
  const earlier = declaration.node.declarations.splice(0, index);
  exported.insertBefore([
    ...(earlier.length > 0
      ? [t.exportNamedDeclaration(t.variableDeclaration("const", earlier))]
      : []),
    ...declarations
  ]);
}

function getDirectSpreadAggregationStatementPath(
  path: NodePath<t.JSXOpeningElement>,
  preserveSynchronousEvalScope = false
): NodePath<
  t.ReturnStatement | t.ExpressionStatement | t.VariableDeclaration
> | null {
  const jsxElementPath = getSpreadAggregationJsxElementPath(path);

  if (!jsxElementPath) {
    return null;
  }

  const expressionParentPath = jsxElementPath.parentPath;

  // A single direct initializer evaluates before its binding pattern. Hoist
  // only here: multiple declarators or nested expressions have earlier work
  // whose evaluation must not be reordered. Keeping the element in place also
  // preserves await/yield and direct eval in their enclosing activation.
  if (
    expressionParentPath.isVariableDeclarator() &&
    expressionParentPath.node.init === jsxElementPath.node &&
    expressionParentPath.parentPath.isVariableDeclaration() &&
    expressionParentPath.parentPath.node.declarations.length === 1 &&
    hasStatementListParent(expressionParentPath.parentPath) &&
    (containsAwaitOrYieldExpression(jsxElementPath) ||
      (preserveSynchronousEvalScope && hasDynamicScopeAccess(jsxElementPath)))
  )
    return expressionParentPath.parentPath;

  if (
    expressionParentPath.isReturnStatement() &&
    expressionParentPath.node.argument === jsxElementPath.node &&
    hasStatementListParent(expressionParentPath)
  ) {
    return expressionParentPath;
  }

  if (
    expressionParentPath.isExpressionStatement() &&
    expressionParentPath.node.expression === jsxElementPath.node &&
    hasStatementListParent(expressionParentPath)
  ) {
    return expressionParentPath;
  }

  return null;
}

function isNestedSpreadAggregationExpressionContext(
  path: NodePath<t.JSXOpeningElement>
): boolean {
  return getSpreadAggregationJsxElementPath(path) !== null;
}

function getSpreadAggregationJsxElementPath(
  path: NodePath<t.JSXOpeningElement>
): NodePath<t.JSXElement> | null {
  const jsxElementPath = path.parentPath;

  if (!jsxElementPath.isJSXElement()) {
    return null;
  }

  return jsxElementPath;
}

function requiresJsxExpressionContainer(
  jsxElementPath: NodePath<t.JSXElement>
): boolean {
  const expressionParentPath = jsxElementPath.parentPath;

  return (
    expressionParentPath.isJSXElement() ||
    expressionParentPath.isJSXFragment() ||
    (expressionParentPath.isJSXAttribute() &&
      expressionParentPath.node.value === jsxElementPath.node)
  );
}

function hasStatementListParent(statementPath: NodePath<t.Node>): boolean {
  const statementParentPath = statementPath.parentPath;

  return !!(
    statementParentPath &&
    (statementParentPath.isProgram() ||
      statementParentPath.isBlockStatement() ||
      statementParentPath.isSwitchCase())
  );
}

export function createAggregatePropsExpression(
  path: NodePath<t.JSXOpeningElement>,
  attributes: readonly (t.JSXAttribute | t.JSXSpreadAttribute)[]
): t.ObjectExpression {
  return t.objectExpression(
    attributes.map((attribute) => {
      if (t.isJSXSpreadAttribute(attribute)) {
        return t.spreadElement(t.cloneNode(attribute.argument));
      }

      return createAggregateObjectProperty(path, attribute);
    })
  );
}

function emitAggregateRestAttributes(
  attributes: readonly (t.JSXAttribute | t.JSXSpreadAttribute)[],
  binding: AggregatePropsBinding,
  preserveQuotedText: boolean
): (t.JSXAttribute | t.JSXSpreadAttribute)[] {
  const spread = () => [
    t.jsxSpreadAttribute(t.cloneNode(binding.restIdentifier))
  ];
  if (!preserveQuotedText) return spread();
  const ordinary: (t.JSXAttribute & { name: t.JSXIdentifier })[] = [];
  for (const attribute of attributes) {
    if (!t.isJSXAttribute(attribute) || !t.isJSXIdentifier(attribute.name))
      return spread();
    if (
      !isKeyOrRefAttribute(attribute) &&
      !isNamedJsxAttribute(attribute, classNameAttributeName)
    )
      ordinary.push(attribute as t.JSXAttribute & { name: t.JSXIdentifier });
  }
  const quoted = (attribute: t.JSXAttribute) =>
    t.isStringLiteral(attribute.value) && /[\r\n]/.test(attribute.value.value);
  // Only the last authored value wins; earlier expressions were already
  // evaluated by the staging declarations in source order.
  const winners = new Map(
    ordinary.map((attribute) => [attribute.name.name, attribute])
  );
  if (![...winners.values()].some(quoted)) return spread();
  // In this explicit segment the inert quoted token can stay in JSX. Let
  // the actual host apply its whitespace rules; other props read the values
  // already evaluated by the staging declarations, in the same order.
  return [...winners.values()].map((attribute) =>
    quoted(attribute)
      ? t.cloneNode(attribute)
      : t.jsxAttribute(
          t.cloneNode(attribute.name),
          t.jsxExpressionContainer(
            t.memberExpression(
              t.cloneNode(binding.restIdentifier),
              t.stringLiteral(attribute.name.name),
              true
            )
          )
        )
  );
}

function getAggregateAttributes(
  attributes: readonly (t.JSXAttribute | t.JSXSpreadAttribute)[]
): readonly (t.JSXAttribute | t.JSXSpreadAttribute)[] {
  return attributes;
}

function createExplicitKeyRefPatternProperties(
  path: NodePath<t.JSXOpeningElement>,
  attributes: readonly (t.JSXAttribute | t.JSXSpreadAttribute)[],
  uidPrefix: string
): t.ObjectProperty[] {
  return [keyAttributeName, refAttributeName]
    .filter((name) =>
      attributes.some((attribute) => isNamedJsxAttribute(attribute, name))
    )
    .map((name) =>
      t.objectProperty(
        t.identifier(name),
        path.scope.generateUidIdentifier(
          `${uidPrefix}${name === keyAttributeName ? "Key" : "Ref"}`
        )
      )
    );
}

function getExplicitKeyRefAttributes(
  attributes: readonly (t.JSXAttribute | t.JSXSpreadAttribute)[],
  binding: AggregatePropsBinding | null
): {
  readonly beforeSpread: t.JSXAttribute[];
  readonly afterSpread: t.JSXAttribute[];
} {
  const firstSpreadIndex = attributes.findIndex((attribute) =>
    t.isJSXSpreadAttribute(attribute)
  );

  const beforeSpread: t.JSXAttribute[] = [];
  const afterSpread: t.JSXAttribute[] = [];

  attributes.forEach((attribute, index) => {
    if (!isKeyOrRefAttribute(attribute)) {
      return;
    }

    const cloned = t.cloneNode(attribute);

    if (binding && t.isJSXIdentifier(attribute.name))
      cloned.value = t.jsxExpressionContainer(
        t.memberExpression(
          t.cloneNode(binding.propsIdentifier),
          t.identifier(attribute.name.name)
        )
      );

    (firstSpreadIndex === -1 || index < firstSpreadIndex
      ? beforeSpread
      : afterSpread
    ).push(cloned);
  });

  return { beforeSpread, afterSpread };
}

type AggregatePropsExpressionWithStyle = {
  readonly declarations: t.VariableDeclaration[];
  readonly expression: t.ObjectExpression;
  readonly styleExpressions: readonly t.Expression[];
};

function createAggregatePropsExpressionWithStyle(
  path: NodePath<t.JSXOpeningElement>,
  attributes: readonly (t.JSXAttribute | t.JSXSpreadAttribute)[],
  uidPrefix: string
): AggregatePropsExpressionWithStyle {
  const declarations: t.VariableDeclaration[] = [];
  const properties: t.ObjectExpression["properties"] = [];
  const styleExpressions: t.Expression[] = [];

  for (const attribute of attributes) {
    if (t.isJSXSpreadAttribute(attribute)) {
      const spreadIdentifier = path.scope.generateUidIdentifier(
        `${uidPrefix}Spread`
      );

      declarations.push(
        t.variableDeclaration("let", [
          t.variableDeclarator(t.cloneNode(spreadIdentifier))
        ])
      );
      properties.push(
        t.spreadElement(
          t.assignmentExpression(
            "=",
            t.cloneNode(spreadIdentifier),
            t.objectExpression([
              t.spreadElement(t.cloneNode(attribute.argument))
            ])
          )
        )
      );
      styleExpressions.push(
        t.memberExpression(
          t.cloneNode(spreadIdentifier),
          t.identifier(styleAttributeName)
        )
      );
      continue;
    }

    if (isNamedJsxAttribute(attribute, styleAttributeName)) {
      const explicitStyleIdentifier = path.scope.generateUidIdentifier(
        `${uidPrefix}Style`
      );

      declarations.push(
        t.variableDeclaration("let", [
          t.variableDeclarator(t.cloneNode(explicitStyleIdentifier))
        ])
      );
      properties.push(
        t.objectProperty(
          t.identifier(styleAttributeName),
          t.assignmentExpression(
            "=",
            t.cloneNode(explicitStyleIdentifier),
            t.cloneNode(getStyleExpression(path, attribute))
          )
        )
      );
      styleExpressions.push(t.cloneNode(explicitStyleIdentifier));
      continue;
    }

    properties.push(createAggregateObjectProperty(path, attribute));
  }

  return {
    declarations,
    expression: t.objectExpression(properties),
    styleExpressions
  };
}

function createAggregateObjectProperty(
  path: NodePath<t.JSXOpeningElement>,
  attribute: t.JSXAttribute
): t.ObjectProperty {
  return t.objectProperty(
    createObjectPropertyKey(attribute.name),
    getAggregateAttributeValue(path, attribute),
    t.isJSXIdentifier(attribute.name, { name: "__proto__" })
  );
}

function createObjectPropertyKey(
  name: t.JSXAttribute["name"]
): t.Identifier | t.StringLiteral {
  if (t.isJSXNamespacedName(name)) {
    return t.stringLiteral(`${name.namespace.name}:${name.name.name}`);
  }

  if (name.name !== "__proto__" && t.isValidIdentifier(name.name)) {
    return t.identifier(name.name);
  }

  return t.stringLiteral(name.name);
}

function getAggregateAttributeValue(
  path: NodePath<t.JSXOpeningElement>,
  attribute: t.JSXAttribute
): t.Expression {
  if (isNamedJsxAttribute(attribute, classNameAttributeName)) {
    return getClassNameExpression(path, attribute);
  }

  if (attribute.value === null) {
    return t.booleanLiteral(true);
  }

  if (t.isStringLiteral(attribute.value)) {
    return createJsxAttributeString(attribute.value);
  }

  if (t.isJSXExpressionContainer(attribute.value)) {
    const { expression } = attribute.value;

    if (t.isJSXEmptyExpression(expression)) {
      throw path.buildCodeFrameError(classNameValueErrorMessage);
    }

    return t.cloneNode(expression);
  }

  if (t.isJSXElement(attribute.value) || t.isJSXFragment(attribute.value)) {
    return t.cloneNode(attribute.value);
  }

  throw path.buildCodeFrameError(classNameValueErrorMessage);
}

function isNamedJsxAttribute(
  attribute: t.JSXAttribute | t.JSXSpreadAttribute,
  attributeName: string
): boolean {
  return (
    t.isJSXAttribute(attribute) &&
    t.isJSXIdentifier(attribute.name) &&
    attribute.name.name === attributeName
  );
}

function isKeyOrRefAttribute(
  attribute: t.JSXAttribute | t.JSXSpreadAttribute
): attribute is t.JSXAttribute {
  return (
    isNamedJsxAttribute(attribute, keyAttributeName) ||
    isNamedJsxAttribute(attribute, refAttributeName)
  );
}
