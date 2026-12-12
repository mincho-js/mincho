import {
  hasCapturedPatternOwner,
  isIgnoredExtractionCall,
  requireExtractionPublication,
  requiresExtractionPublication
} from "./extractionPublication.js";
import {
  getModuleReference,
  type ModuleReference
} from "../commonjs/bindings.js";
import {
  selectObjectLiteralMember,
  staticPropertyName
} from "../staticCssEval/propertySelection.js";
import {
  initializationDominatesRead,
  isProvablyUnexecuted,
  proveEvaluationOrder
} from "../extractionCalls/evaluation.js";
import {
  builtInExtractionCalls,
  isBuiltInExtractionCall
} from "../extractionCalls/builtins.js";
import { types as t } from "@babel/core";
import type { NodePath } from "@babel/core";
import type { Binding } from "@babel/traverse";
import {
  createReplayAnalysis,
  type ReplayAnalysis
} from "../extractionCalls/replayAnalysis.js";
import type { ProgramScope } from "../types.js";
import { isSupportedStaticCssPrimitiveLiteral } from "../staticCssEval/sameFile/primitives.js";
import { patternSelectionEnvironment } from "../jsxCssProp/patternExpressions.js";
import { hasRuntimeBinding } from "../optimizations/runtimeSourceReference.js";
import { hasDynamicScope } from "../optimizations/dynamicScope.js";

interface ExtractionBindings {
  applicationRoots?: ReadonlySet<t.Node>;
  completed: Set<t.Node>;
  names: Map<Binding, string>;
  owners: Map<string, Binding>;
  references: WeakMap<t.Identifier, Binding>;
  extractedReferences: WeakSet<t.Node>;
  publishedRuleReads: WeakSet<t.Node>;
  executedBranches: WeakMap<t.Node, readonly string[]>;
  selectedRoots: WeakSet<t.VariableDeclaration>;
  writeStatements: WeakSet<t.Node>;
  selfInitializers: WeakMap<t.VariableDeclarator, t.VariableDeclaration>;
  initializerDependencies: WeakMap<t.VariableDeclarator, t.VariableDeclarator>;
}

const extractionBindings = new WeakMap<
  ProgramScope["minchoData"],
  ExtractionBindings
>();

function getState(program: ProgramScope): ExtractionBindings {
  let state = extractionBindings.get(program.minchoData);

  if (!state) {
    state = {
      completed: new Set(),
      names: new Map(),
      owners: new Map(),
      references: new WeakMap(),
      extractedReferences: new WeakSet(),
      publishedRuleReads: new WeakSet(),
      executedBranches: new WeakMap(),
      selectedRoots: new WeakSet(),
      writeStatements: new WeakSet(),
      selfInitializers: new WeakMap(),
      initializerDependencies: new WeakMap()
    };
    extractionBindings.set(program.minchoData, state);
  }

  return state;
}

export function protectApplicationRoots(
  program: ProgramScope,
  roots: ReadonlySet<t.Node>
) {
  getState(program).applicationRoots = roots;
}

function getRoot(path: NodePath<t.Node>): NodePath<t.Node> {
  if (
    path.isVariableDeclarator() ||
    path.isImportSpecifier() ||
    path.isImportDefaultSpecifier() ||
    path.isImportNamespaceSpecifier()
  ) {
    return path.parentPath;
  }

  return path;
}

/** A compound top-level CommonJS binding does not own its unrelated siblings. */
function isCompoundBuiltinCommonJs(path: NodePath<t.Node>): boolean {
  return (
    path.isVariableDeclaration() &&
    path.parentPath.isProgram() &&
    path.node.declarations.length > 1 &&
    path.get("declarations").some((declaration) => {
      const initializer = declaration.get("init");
      if (!initializer.isExpression()) return false;
      const reference = getModuleReference(initializer);
      return (
        reference?.kind === "require" &&
        !reference.unsafe &&
        Object.hasOwn(builtInExtractionCalls, reference.source)
      );
    })
  );
}

function isPrimitiveLiteral(node: t.Node): boolean {
  return (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node)
  );
}

function isClosedInitializer(path: NodePath<t.Expression | null | undefined>) {
  return (
    path.isExpression() &&
    proveEvaluationOrder(
      path,
      { replay: () => "unknown", binding: () => "unknown" },
      false
    ) === "proven"
  );
}

type DataWrite = Binding | NodePath<t.ExpressionStatement>;

/** Only the write itself may execute again on the sidecar's private object. */
function isOnlyWrite(expression: t.Node | null | undefined, write: t.Node) {
  if (expression === write) return true;
  if (!t.isCallExpression(expression) || expression.arguments.length !== 0)
    return false;
  const fn = expression.callee;
  if (
    !(t.isArrowFunctionExpression(fn) || t.isFunctionExpression(fn)) ||
    fn.async ||
    fn.generator ||
    fn.params.length !== 0
  )
    return false;
  const body = fn.body;
  if (body === write) return true;
  if (!t.isBlockStatement(body) || body.body.length !== 1) return false;
  const [statement] = body.body;
  return (
    (t.isExpressionStatement(statement) && statement.expression === write) ||
    (t.isReturnStatement(statement) && statement.argument === write)
  );
}

function ownDataLiteral(node: t.Node): boolean {
  if (isPrimitiveLiteral(node)) return true;
  if (t.isArrayExpression(node))
    return node.elements.every((item) => item !== null && ownDataLiteral(item));
  return t.isObjectExpression(node) && literalDataFields(node) !== undefined;
}

// A slot can be a closed nested literal without being safe for coercion.
function literalDataFields(object: t.ObjectExpression) {
  const fields = new Map<string, boolean>();
  for (const property of object.properties) {
    if (
      !t.isObjectProperty(property) ||
      property.computed ||
      !ownDataLiteral(property.value)
    )
      return;
    const key = staticPropertyName(property.key, false);
    if (key === null || key === "__proto__") return;
    fields.set(key, isPrimitiveLiteral(property.value));
  }
  return fields;
}

function isStockCss(reference: ModuleReference | null | undefined) {
  return (
    reference?.source === "@mincho-js/css" &&
    !reference.unsafe &&
    reference.members.length === 1 &&
    reference.members[0] === "css"
  );
}

/** Find the stock css call reading this value through a literal rule. */
function stockRuleConsumer(read: NodePath<t.Node>) {
  let value = read;
  const member = read.parentPath;
  if (
    member?.isMemberExpression() &&
    read.key === "object" &&
    staticPropertyName(member.node.property, member.node.computed) !== null
  )
    value = member;

  // Bare values in object fields may be previously published classes. Their
  // initializer dependencies already belong to the publication scheduler.
  let parent = value.parentPath;
  while (
    parent?.isSpreadElement() ||
    (value !== read && parent?.isObjectProperty() && value.key === "value")
  ) {
    if (!parent.parentPath.isObjectExpression()) return;
    value = parent.parentPath;
    parent = value.parentPath;
  }
  if (
    parent?.isCallExpression() &&
    parent.node.arguments.length === 1 &&
    parent.node.arguments[0] === value.node &&
    isStockCss(getModuleReference(parent.get("callee")))
  )
    return parent;
}

/** An ESM rule can replay a direct write to its own literal field at the
 * original statement or sibling declarator. The CSS call snapshots the rule. */
function precedingEsmRuleWrites(
  binding: Binding,
  read: NodePath<t.Identifier | t.JSXIdentifier>,
  published: WeakSet<t.Node>
): DataWrite[] | null {
  // A read may name an immutable alias of the original literal.
  while (binding.path.isVariableDeclarator()) {
    const init = binding.path.get("init");
    if (!init.isIdentifier() || localAlias(init) !== binding) break;
    const prior = init.scope.getBinding(init.node.name);
    if (
      !prior?.path.isVariableDeclarator() ||
      !initializationDominatesRead(prior.path, init)
    )
      return null;
    binding = prior;
  }
  const declaration = binding.path;
  if (
    !binding.constant ||
    !declaration.isVariableDeclarator() ||
    !t.isIdentifier(declaration.node.id) ||
    !t.isObjectExpression(declaration.node.init)
  )
    return [];
  const root = declaration.parentPath;
  const program = root.parentPath;
  if (!program?.isProgram()) return [];

  const writes: DataWrite[] = [];
  const otherUses: NodePath[] = [];
  let fields: ReturnType<typeof literalDataFields>;
  const aliases = new Set([binding]);
  for (const receiver of aliases) {
    for (const reference of receiver.referencePaths) {
      const alias = localAlias(reference);
      if (
        alias?.referenced &&
        receiver.path.isVariableDeclarator() &&
        reference.isIdentifier() &&
        initializationDominatesRead(receiver.path, reference)
      ) {
        aliases.add(alias);
        continue;
      }
      if (reference.node === read.node || published.has(reference.node))
        continue;
      const slot = reference.parentPath;
      const store = slot?.parentPath;
      const owner = store?.parentPath;
      if (
        !slot?.isMemberExpression() ||
        slot.node.object !== reference.node ||
        !store?.isAssignmentExpression() ||
        store.node.left !== slot.node ||
        !(
          (owner?.isExpressionStatement() && owner.parentPath === program) ||
          (owner?.isVariableDeclarator() &&
            owner.parentPath.isVariableDeclaration({ kind: "const" }) &&
            owner.parentPath.parentPath === program)
        )
      ) {
        otherUses.push(reference);
        continue;
      }
      // Both positions refer to module evaluation. Function bodies and deferred
      // instance initializers cannot establish this ordering by source offset.
      if (
        !reference.isIdentifier() ||
        !initializationDominatesRead(declaration, reference) ||
        !initializationDominatesRead(declaration, read) ||
        store.node.end == null ||
        read.node.start == null
      )
        return null;
      if (store.node.end > read.node.start) continue;
      fields ??= literalDataFields(declaration.node.init);
      const key = staticPropertyName(slot.node.property, slot.node.computed);
      if (
        !fields ||
        key === null ||
        !fields.has(key) ||
        store.node.operator !== "=" ||
        !isPrimitiveLiteral(store.node.right)
      )
        return null;
      if (owner.isVariableDeclarator()) {
        const id = owner.get("id");
        const sibling = id.isIdentifier() && id.scope.getBinding(id.node.name);
        if (!sibling || sibling.path !== owner) return null;
        writes.push(sibling);
      } else {
        if (receiver !== binding) writes.push(receiver);
        writes.push(owner);
      }
    }
  }
  if (!writes.length) return [];
  if (hasDynamicScope(program)) return null;
  // A scalar snapshot and another ordinary CSS call both leave the rule private.
  for (const reference of otherUses) {
    const use = reference.parentPath;
    if (stockRuleConsumer(reference)) continue;
    if (
      use?.isMemberExpression() &&
      use.node.object === reference.node &&
      ((use.parentPath.isVariableDeclarator() && use.key === "init") ||
        use.parentPath.isReturnStatement())
    ) {
      const key = staticPropertyName(use.node.property, use.node.computed);
      if (key !== null && fields?.get(key) === true) continue;
    }
    return null;
  }
  return writes;
}

function localAlias(value: NodePath<t.Node>): Binding | undefined {
  const declaration = value.parentPath;
  if (
    !declaration?.isVariableDeclarator() ||
    value.key !== "init" ||
    !declaration.parentPath.isVariableDeclaration({ kind: "const" }) ||
    !declaration.parentPath.parentPath.isProgram()
  )
    return;
  const id = declaration.get("id");
  if (!id.isIdentifier()) return;
  const binding = id.scope.getBinding(id.node.name);
  if (binding?.constant && binding.path === declaration) return binding;
}

function ownDataCopy(reference: NodePath<t.Node>, analysis: ReplayAnalysis) {
  const call = reference.parentPath;
  if (
    !call?.isCallExpression() ||
    call.node.arguments[0] !== reference.node ||
    call.node.arguments.length !== 2
  )
    return;
  // Only a discarded copy or an immutable local result is still private.
  if (!call.parentPath.isExpressionStatement() && !localAlias(call)) return;
  const source = call.node.arguments[1];
  const callee = call.get("callee");
  if (
    !t.isObjectExpression(source) ||
    !callee.isMemberExpression({ computed: false }) ||
    !callee.get("object").isIdentifier({ name: "Object" }) ||
    !callee.get("property").isIdentifier({ name: "assign" }) ||
    hasRuntimeBinding(call, "Object")
  )
    return;
  const program = call.scope.getProgramParent().path;
  if (
    !program.isProgram() ||
    patternSelectionEnvironment(program, analysis.environment)
      .prototypeMutationKeys == null
  )
    return;
  const fields = literalDataFields(source);
  if (fields) return { call, fields };
}

// Resolve only a stable, already initialized local alias. The consumer's
// position stays attached to the read even across a chain of aliases.
function capturedDataOwner(binding: Binding, analysis: ReplayAnalysis) {
  let owner = binding;
  while (owner.path.isVariableDeclarator()) {
    const init = owner.path.get("init");
    if (init.isObjectExpression()) return owner;
    if (!init.isExpression() || localAlias(init) !== owner) return;
    let source = init;
    if (init.isCallExpression()) {
      const first = init.get("arguments")[0];
      if (!first?.isIdentifier() || !ownDataCopy(first, analysis)) return;
      source = first;
    }
    if (!source.isIdentifier()) return;
    const prior = source.scope.getBinding(source.node.name);
    if (
      !prior?.path.isVariableDeclarator() ||
      !initializationDominatesRead(prior.path, source)
    )
      return;
    owner = prior;
  }
}

/** Follow private object identity through direct, immutable aliases. A handoff
 * with no closed data operation remains an unknown effect at its position. */
function precedingOwnDataWrites(
  binding: Binding,
  root: NodePath<t.Node>,
  read: NodePath<t.Identifier | t.JSXIdentifier>,
  extraction: NodePath<t.Node>,
  analysis: ReplayAnalysis
): DataWrite[] | null {
  if (
    !binding.constant ||
    !binding.path.isVariableDeclarator() ||
    !t.isIdentifier(binding.path.node.id) ||
    !t.isObjectExpression(binding.path.node.init) ||
    !root.isVariableDeclaration({ kind: "const" }) ||
    !root.parentPath.isProgram()
  )
    return [];

  // Creating a direct alias only captures the identity. Its value consumers
  // are checked at their own locations.
  if (localAlias(read)) return [];
  const member = read.parentPath;
  const readsMember =
    member?.isMemberExpression() && member.node.object === read.node;
  if (
    readsMember &&
    member.parentPath.isAssignmentExpression({ operator: "=" }) &&
    member.parentPath.node.left === member.node
  )
    return [];
  const name = readsMember
    ? staticPropertyName(member.node.property, member.node.computed)
    : null;
  const fields = literalDataFields(binding.path.node.init);

  const aliases = new Set([binding]);
  const references: NodePath[] = [];
  const copies = new Map<t.Node, NonNullable<ReturnType<typeof ownDataCopy>>>();
  for (const owner of aliases) {
    for (const ref of owner.referencePaths) {
      const alias = localAlias(ref);
      if (alias) {
        aliases.add(alias);
        continue;
      }
      const copy = ownDataCopy(ref, analysis);
      if (copy) {
        copies.set(ref.node, copy);
        const result = localAlias(copy.call);
        if (result) aliases.add(result);
      }
      references.push(ref);
    }
  }
  references.sort((a, b) => (a.node.start ?? 0) - (b.node.start ?? 0));
  const writes: DataWrite[] = [];
  let previous = binding.path;
  for (const reference of references) {
    const slot = reference.parentPath;
    if (!slot || reference.node === read.node) continue;
    const receiver =
      slot.isMemberExpression() && slot.node.object === reference.node;
    const field = receiver
      ? staticPropertyName(slot.node.property, slot.node.computed)
      : null;
    const use = slot.parentPath;
    if (!use) return null;
    const store =
      receiver && use.isAssignmentExpression() && use.node.left === slot.node
        ? use
        : undefined;
    const update = receiver && use.isUpdateExpression() ? use : undefined;
    const copy = copies.get(reference.node);
    if (
      receiver &&
      !store &&
      !update &&
      field !== null &&
      fields?.get(field) === true &&
      slot.isReferenced() &&
      !use.isUnaryExpression({ operator: "delete" })
    )
      continue;
    const write = store ?? update ?? copy?.call ?? slot;
    if (isInside(read, write)) continue;
    // The ordinary CSS consumer reads its argument synchronously.
    if (
      slot.isCallExpression() &&
      slot.node.arguments.includes(reference.node as t.Expression)
    ) {
      const callee = getModuleReference(slot.get("callee"));
      if (isStockCss(callee)) continue;
    }
    // Different keys are independent only on a closed private receiver.
    // A setter or an unproved handoff can affect the selected key as well.
    const closedWrite =
      fields &&
      (copy
        ? [...copy.fields.keys()].every((key) => fields.has(key))
        : field !== null &&
          field !== "__proto__" &&
          (store
            ? isPrimitiveLiteral(store.node.right) &&
              (store.node.operator === "=" || fields.get(field) === true)
            : update && fields.get(field) === true));
    const relevant =
      !closedWrite ||
      name === null ||
      (copy ? copy.fields.has(name) : field === name);

    // A publication already owns its arguments. It must not acquire a second
    // owner just because another initializer also reads this object.
    if (isExtractedReference(reference) || isInside(write, extraction))
      continue;
    const statement = write.findParent(
      (parent) => parent.parentPath?.isProgram() === true
    );
    if (!statement) return null;
    const consumer = read.findParent(
      (parent) => parent.parentPath?.isProgram() === true
    );
    if (
      !consumer ||
      typeof statement.key !== "number" ||
      typeof consumer.key !== "number"
    )
      return null;
    const declaration = statement.isVariableDeclaration()
      ? statement.get("declarations").find((d) => isInside(write, d))
      : undefined;
    if (declaration && isInside(read, declaration)) continue;
    if (
      statement.key > consumer.key ||
      (declaration && !initializationDominatesRead(declaration, read))
    ) {
      if (!relevant) continue;
      // A scalar is a snapshot. The stock css call also consumes its rule
      // immediately; another whole-object handoff could observe a later write.
      const css =
        read.parentPath === extraction && extraction.isCallExpression()
          ? getModuleReference(extraction.get("callee"))
          : undefined;
      // A private data copy consumes its receiver at this point. Reads
      // through its returned alias are checked separately at their own use.
      const snapshot =
        name !== null || copies.has(read.node) || isStockCss(css);
      if (snapshot && initializationDominatesRead(binding.path, read)) continue;
      return null;
    }
    // Only include operations that execute unconditionally before the read.
    // A proven disjoint store can close a gap without entering the sidecar.
    if (read.getFunctionParent() !== root.getFunctionParent()) return null;
    const expression =
      declaration?.node.init ??
      (statement.isExpressionStatement()
        ? statement.node.expression
        : undefined);
    if (isProvablyUnexecuted(write)) continue;
    // Creating an unused local function never executes its body.
    const localId = declaration?.get("id");
    if (
      (t.isArrowFunctionExpression(expression) ||
        t.isFunctionExpression(expression)) &&
      localId?.isIdentifier() &&
      localId.scope.getBinding(localId.node.name)?.referenced === false
    )
      continue;
    if (!closedWrite || !isOnlyWrite(expression, write.node)) return null;
    if (!relevant && !declaration) continue;
    if (declaration) {
      const id = declaration.get("id");
      const owner = id.isIdentifier() && id.scope.getBinding(id.node.name);
      if (!owner || owner.path !== declaration) return null;
      if (declaration.parentPath === previous.parentPath) {
        const siblings = declaration.parentPath.get(
          "declarations"
        ) as NodePath<t.VariableDeclarator>[];
        const gap = siblings.slice(
          siblings.indexOf(previous) + 1,
          siblings.indexOf(declaration)
        );
        if (
          !gap.every((sibling) => {
            if (!sibling.get("id").isIdentifier()) return false;
            const init = sibling.get("init");
            if (isClosedInitializer(init)) return true;
            if (init.isIdentifier()) {
              const source = init.scope.getBinding(init.node.name);
              if (source && aliases.has(source)) return true;
            }
            if (!init.isMemberExpression()) return false;
            const receiver = init.get("object");
            const key = staticPropertyName(
              init.node.property,
              init.node.computed
            );
            return (
              receiver.isIdentifier() &&
              receiver.scope.getBinding(receiver.node.name) === binding &&
              key !== null &&
              fields.has(key)
            );
          })
        ) {
          if (!relevant) continue;
          return null;
        }
      }
      if (relevant) writes.push(owner);
      previous = declaration;
    } else if (statement.isExpressionStatement()) {
      const receiverBinding =
        reference.isIdentifier() &&
        reference.scope.getBinding(reference.node.name);
      if (receiverBinding && receiverBinding !== binding)
        writes.push(receiverBinding);
      writes.push(statement);
    } else return null;
    if (store && field !== null) fields.set(field, true);
    if (copy)
      for (const [key, primitive] of copy.fields) fields.set(key, primitive);
  }
  return writes;
}

/** A closed eager initializer does not own separately created closures. */
function isCompoundWithDeferredSiblings(path: NodePath<t.VariableDeclaration>) {
  if (path.node.kind !== "const" || path.node.declarations.length < 2)
    return false;
  let eager = 0;
  for (const declaration of path.get("declarations")) {
    if (!declaration.get("id").isIdentifier()) return false;
    const initializer = declaration.get("init");
    if (
      initializer.isFunctionExpression() ||
      initializer.isArrowFunctionExpression()
    )
      continue;
    if (++eager > 1 || !isClosedInitializer(initializer)) return false;
  }
  return eager === 1;
}

/** A literal class decoration reads one value and introduces no other work. */
function decoratedClassValue(value: NodePath<t.Node>) {
  if (value.isBinaryExpression({ operator: "+" })) {
    const left = value.get("left");
    const right = value.get("right");
    if (right.isStringLiteral()) return left;
    if (left.isStringLiteral()) return right;
  }
  if (value.isTemplateLiteral() && value.node.expressions.length === 1)
    return value.get("expressions")[0];
}

/** A closed compound declaration can supply just the rule to this CSS call.
 * Only a sidecar consumer of the resulting class needs its dependent bindings. */
function compoundClassInput(call: NodePath<t.Node>, program: ProgramScope) {
  if (!call.isCallExpression() || call.node.arguments.length !== 1) return;
  const arg = call.get("arguments")[0];
  if (!arg?.isIdentifier()) return;
  const result =
    decoratedClassValue(call.parentPath) === call ? call.parentPath : call;
  const output = result.parentPath;
  if (!output?.isVariableDeclarator() || result.key !== "init") return;
  const root = output.parentPath;
  if (
    !root.isVariableDeclaration({ kind: "const" }) ||
    !root.parentPath.isProgram() ||
    root.node.declarations.length < 2 ||
    getState(program).completed.has(root.node)
  )
    return;
  const input = arg.scope.getBinding(arg.node.name);
  if (
    !input?.constant ||
    !input.path.isVariableDeclarator() ||
    input.path.parentPath !== root ||
    !input.path.get("init").isObjectExpression() ||
    !initializationDominatesRead(input.path, arg)
  )
    return;
  const ref = getModuleReference(call.get("callee"));
  if (
    ref?.kind !== "require" ||
    ref.unsafe ||
    ref.source !== "@mincho-js/css" ||
    ref.members.length !== 1 ||
    ref.members[0] !== "css"
  )
    return;

  let decorated = result !== call;
  const classes = new Set<Binding>();
  const dependencies = new Map<t.VariableDeclarator, t.VariableDeclarator>();
  for (const item of root.get("declarations")) {
    const id = item.get("id");
    const init = item.get("init");
    if (!id.isIdentifier() || !init.isExpression()) return;
    const binding = id.scope.getBinding(id.node.name);
    if (!binding?.constant || binding.path !== item) return;
    if (item !== output) {
      const value = decoratedClassValue(init) ?? init;
      const prior =
        value.isIdentifier() && value.scope.getBinding(value.node.name);
      if (!prior || !classes.has(prior)) {
        if (!isClosedInitializer(init)) return;
        continue;
      }
      decorated ||= value !== init;
      dependencies.set(item.node, output.node);
    }
    classes.add(binding);
  }
  return decorated ? { root, output, dependencies } : undefined;
}

function capturesSelectedDeclarators(
  program: ProgramScope,
  path: NodePath<t.Node>
): boolean {
  return (
    path.isVariableDeclaration() &&
    (getState(program).selectedRoots.has(path.node) ||
      hasCapturedPatternOwner(program, path.node) ||
      isCompoundBuiltinCommonJs(path) ||
      isCompoundWithDeferredSiblings(path))
  );
}

function isInside(path: NodePath<t.Node>, root: NodePath<t.Node>): boolean {
  return path === root || Boolean(path.findParent((parent) => parent === root));
}

/** One closed initializer captured exclusively by a later stock CSS call. */
function isClosedOnlyCssBinding(
  declaration: NodePath<t.Node>,
  use: NodePath<t.Node>,
  binding: Binding,
  kind: "const" | "var" = "const"
): boolean {
  if (
    !declaration.isVariableDeclaration({ kind }) ||
    declaration.node.declarations.length !== 1 ||
    !binding.constant ||
    !binding.path.isVariableDeclarator() ||
    !binding.path.get("id").isIdentifier() ||
    !use.isCallExpression() ||
    !isBuiltInExtractionCall(use.get("callee")) ||
    use.getFunctionParent() !== declaration.getFunctionParent() ||
    binding.referencePaths.some((reference) => !isInside(reference, use))
  )
    return false;
  return isClosedInitializer(binding.path.get("init"));
}

function isEarlierStaticBlockBinding(
  declaration: NodePath<t.Node>,
  use: NodePath<t.Node>,
  block: NodePath<t.StaticBlock>,
  binding: Binding
): boolean {
  const statement = use.getStatementParent();
  return (
    statement?.parentPath === block &&
    statement.isExpressionStatement() &&
    typeof statement.key === "number" &&
    typeof declaration.key === "number" &&
    declaration.key < statement.key &&
    isClosedOnlyCssBinding(declaration, use, binding)
  );
}

function isClosedSwitchFallthrough(
  declaration: NodePath<t.Node>,
  use: NodePath<t.Node>,
  parent: NodePath<t.SwitchStatement>,
  selected: NodePath<t.Node>,
  binding: Binding
): boolean {
  const [first, next] = parent.get("cases");
  if (
    first?.node !== selected.node ||
    !next ||
    next.node.test != null ||
    first.node.consequent.length !== 1 ||
    first.node.consequent[0] !== declaration.node
  )
    return false;
  const statement = use.getStatementParent();
  const value = parent.get("discriminant");
  const test = first.get("test");
  // The first selected literal case has only this closed declaration, so
  // execution reaches the immediately following default without any jump.
  const exact =
    (value.isNumericLiteral() &&
      test.isNumericLiteral({ value: value.node.value })) ||
    (value.isStringLiteral() &&
      test.isStringLiteral({ value: value.node.value })) ||
    (value.isBooleanLiteral() &&
      test.isBooleanLiteral({ value: value.node.value })) ||
    (value.isNullLiteral() && test.isNullLiteral());
  return (
    exact &&
    statement?.parentPath === next &&
    statement.isExpressionStatement() &&
    next.node.consequent[0] === statement.node &&
    isClosedOnlyCssBinding(declaration, use, binding)
  );
}

function isGuaranteedFinallyInitializer(
  declaration: NodePath<t.Node>,
  use: NodePath<t.Node>,
  attempt: NodePath<t.TryStatement>,
  binding: Binding
): boolean {
  const consumer = use.getStatementParent();
  const block = attempt.get("block");
  const finalizer = attempt.get("finalizer");
  // The try block contains no work before this closed initializer, so
  // finally cannot observe the hoisted var before it receives its value.
  if (
    attempt.node.handler ||
    block.node.body.length !== 1 ||
    block.node.body[0] !== declaration.node ||
    !finalizer.isBlockStatement() ||
    !consumer ||
    consumer.node !== finalizer.node.body[0] ||
    !isClosedOnlyCssBinding(declaration, use, binding, "var")
  )
    return false;
  if (consumer.isReturnStatement())
    return (
      finalizer.node.body.length === 1 && consumer.node.argument === use.node
    );

  // Also allow exactly one immutable handoff of the CSS value to the
  // immediately following return, not another observable finalizer action.
  if (
    !consumer.isVariableDeclaration({ kind: "const" }) ||
    consumer.node.declarations.length !== 1 ||
    finalizer.node.body.length !== 2
  )
    return false;
  const result = consumer.get("declarations")[0];
  const id = result?.get("id");
  const returned = finalizer.get("body")[1];
  if (
    !result ||
    !id?.isIdentifier() ||
    result.node.init !== use.node ||
    !returned?.isReturnStatement() ||
    !t.isIdentifier(returned.node.argument, { name: id.node.name })
  )
    return false;
  const carried = returned.scope.getBinding(id.node.name);
  return (
    carried?.path === result &&
    carried.constant &&
    carried.referencePaths.length === 1 &&
    carried.referencePaths[0]?.node === returned.node.argument
  );
}

/** A captured declaration must execute in the same enclosing branch as its use. */
function sharesExecutionContext(
  declaration: NodePath<t.Node>,
  use: NodePath<t.Node>,
  analysis: ReplayAnalysis,
  binding: Binding
): boolean {
  for (
    let child = declaration, parent = child.parentPath;
    parent;
    child = parent, parent = parent.parentPath
  ) {
    // A sole module-scoped var in a closed, definitely selected branch
    // already has the surrounding Program's binding. No other statements
    // or predicate effects can be lost by selecting just that declaration.
    if (
      parent.isIfStatement() &&
      parent.parentPath?.isProgram() &&
      declaration.isVariableDeclaration({ kind: "var" }) &&
      declaration.node.declarations.length === 1 &&
      (child.node === declaration.node ||
        (child.isBlockStatement() &&
          child.node.body.length === 1 &&
          child.node.body[0] === declaration.node)) &&
      analysis.branches.hasClosedCondition(parent.get("test")) &&
      analysis.branches
        .plan(parent)
        .operands.some(
          (operand) =>
            operand.execution === "eager" && operand.path.node === child.node
        )
    )
      continue;
    if (
      parent.isStaticBlock() &&
      child === declaration &&
      isEarlierStaticBlockBinding(declaration, use, parent, binding)
    )
      continue;
    if (
      parent.isSwitchStatement() &&
      isClosedSwitchFallthrough(declaration, use, parent, child, binding)
    )
      continue;
    if (
      parent.isTryStatement() &&
      isGuaranteedFinallyInitializer(declaration, use, parent, binding)
    )
      continue;
    if (
      (parent.isFunction() ||
        parent.isIfStatement() ||
        parent.isLoop() ||
        parent.isSwitchStatement() ||
        parent.isTryStatement() ||
        parent.isCatchClause() ||
        parent.isWithStatement() ||
        parent.isStaticBlock()) &&
      !isInside(use, child)
    )
      return false;
  }
  return true;
}

function recordReferences(
  path: NodePath<t.Node>,
  state: ExtractionBindings,
  extracted = false
): void {
  const record = (identifier: NodePath<t.Identifier>) => {
    const referenced = identifier.isReferencedIdentifier();
    const declared = identifier.isBindingIdentifier();
    if (!referenced && !declared) return;
    if (extracted && referenced) state.extractedReferences.add(identifier.node);

    const binding = identifier.scope.getBinding(identifier.node.name);

    if (binding) state.references.set(identifier.node, binding);
  };

  if (path.isIdentifier()) record(path);

  path.traverse({ Identifier: record });
}

function visitExecutedReferences(
  path: NodePath<t.Node>,
  analysis: ReplayAnalysis,
  executedBranches: Pick<Map<t.Node, readonly string[]>, "set">,
  visit: (reference: NodePath<t.Identifier | t.JSXIdentifier>) => void
): void {
  const branches = analysis.branches.branches(path);

  if (branches) {
    executedBranches.set(
      path.node,
      branches.map((branch) => String(branch.key))
    );
    for (const branch of branches)
      visitExecutedReferences(branch, analysis, executedBranches, visit);

    return;
  }

  if (path.isReferencedIdentifier()) visit(path);

  path.traverse({
    "ConditionalExpression|LogicalExpression"(inner) {
      visitExecutedReferences(inner, analysis, executedBranches, visit);
      inner.skip();
    },
    ReferencedIdentifier: visit
  });
}

export function isPublishedSidecarValue(
  program: ProgramScope,
  value: NodePath<t.Node>
): boolean {
  return (
    value.isIdentifier() &&
    [...program.minchoData.imports].some(
      ([name, identifier]) =>
        name.startsWith(`${program.minchoData.cssFile}:`) &&
        identifier === value.node
    )
  );
}

function canPublishCopiedBuiltIn(
  path: NodePath<t.Node>,
  call: NodePath<t.CallExpression>
): boolean {
  return (
    path.isCallExpression() &&
    isBuiltInExtractionCall(path.get("callee")) &&
    call.node.extra?.minchoEvaluationOwner !== "runtime" &&
    !isIgnoredExtractionCall(call) &&
    isBuiltInExtractionCall(call.get("callee"))
  );
}

export function planExtractionBindings(
  path: NodePath<t.Node>,
  completed: ReadonlySet<t.Node> = new Set(),
  analysis = createReplayAnalysis(path.scope)
) {
  const program = path.scope.getProgramParent() as ProgramScope;
  const applicationRoots = getState(program).applicationRoots;
  const classInput = compoundClassInput(path, program);
  const selects = (root: NodePath<t.Node>) =>
    root === classInput?.root || capturesSelectedDeclarators(program, root);
  const visited = new Set<t.Node>();
  const requiredDeclarators = new Set<t.Node>();
  const declarations: Array<{ binding: Binding; root: NodePath<t.Node> }> = [];
  const bindings: Binding[] = [];
  const branches = new Map<t.Node, readonly string[]>();
  const writeStatements = new Set<NodePath<t.ExpressionStatement>>();
  let consumer: ModuleReference | null | undefined;
  const ruleReads = new Set<t.Node>();
  let runtimeBinding: Binding | undefined;
  const collect = (
    binding: Binding,
    read?: NodePath<t.Identifier | t.JSXIdentifier>
  ) => {
    const root = getRoot(binding.path);
    if (
      applicationRoots?.has(root.node) ||
      !root.isStatement() ||
      !sharesExecutionContext(root, path, analysis, binding) ||
      (binding.path.isVariableDeclarator() &&
        path.getFunctionParent() === binding.path.getFunctionParent() &&
        binding.path.node.end != null &&
        path.node.start != null &&
        binding.path.node.end > path.node.start)
    ) {
      runtimeBinding ??= binding;
      return;
    }
    requiredDeclarators.add(binding.path.node);
    const selected = selects(root);
    const visitKey = selected ? binding.path.node : root.node;
    if (
      read &&
      binding.path.isVariableDeclarator() &&
      root.isVariableDeclaration({ kind: "const" }) &&
      root.parentPath.isProgram()
    ) {
      if (consumer === undefined)
        consumer = path.isCallExpression()
          ? getModuleReference(path.get("callee"))
          : null;
      const commonJsCall = consumer?.kind === "require";
      const owner =
        selected || commonJsCall
          ? capturedDataOwner(binding, analysis)
          : undefined;
      let writes: DataWrite[] | null = [];
      if (
        owner &&
        (commonJsCall || isCompoundBuiltinCommonJs(getRoot(owner.path)))
      )
        writes = precedingOwnDataWrites(
          owner,
          getRoot(owner.path),
          read,
          path,
          analysis
        );
      else if (
        consumer?.kind === "import" &&
        isStockCss(consumer) &&
        stockRuleConsumer(read) === path
      ) {
        ruleReads.add(read.node);
        writes = precedingEsmRuleWrites(
          binding,
          read,
          getState(program).publishedRuleReads
        );
      }
      if (!writes) runtimeBinding ??= owner ?? binding;
      else
        for (const write of writes) {
          if ("identifier" in write) collect(write);
          else writeStatements.add(write);
        }
    }
    if (completed.has(visitKey) || visited.has(visitKey)) return;

    // Generated imports already have a local alias in this sidecar. Their
    // declarations can be ESM imports or CommonJS require projections; copying
    // either would make the sidecar depend on itself.
    if (
      [...program.minchoData.imports].some(
        ([key, identifier]) =>
          key.startsWith(`${program.minchoData.cssFile}:`) &&
          identifier.name === binding.identifier.name &&
          program.getBinding(identifier.name) === binding
      )
    )
      return;

    visited.add(visitKey);
    bindings.push(binding);

    for (const identifier of Object.values(
      t.getOuterBindingIdentifiers(selected ? binding.path.node : root.node)
    )) {
      const declared = root.scope.getBinding(identifier.name);

      if (declared && isInside(declared.path, root)) bindings.push(declared);
    }

    visitExecutedReferences(
      selected ? binding.path : root,
      analysis,
      branches,
      (reference) => {
        const dependency = reference.scope.getBinding(reference.node.name);

        if (
          dependency &&
          !isInside(dependency.path, selected ? binding.path : root)
        )
          collect(dependency, reference);
      }
    );
    if (
      !declarations.some((declaration) => declaration.root.node === root.node)
    )
      declarations.push({ binding, root });
  };
  visitExecutedReferences(path, analysis, branches, (reference) => {
    const binding = reference.scope.getBinding(reference.node.name);

    if (binding && !isInside(binding.path, path)) collect(binding, reference);
  });
  const copiedSiblingEffects: NodePath<t.CallExpression>[] = [];
  const initializerDependencies = new Map<
    t.VariableDeclarator,
    t.VariableDeclarator
  >(classInput?.dependencies);
  for (const { root, binding } of declarations) {
    if (!root.isVariableDeclaration() || root.node.declarations.length <= 1)
      continue;
    const selected = selects(root);
    const { selfInitializers } = getState(program);
    if (
      selected &&
      !root.node.declarations.some((node) => selfInitializers.has(node))
    )
      continue;
    // Track the actual initialization boundary of each closed binding. An
    // output and its pure dependents start only after its materialized alias.
    const initialized = new Map<
      Binding,
      {
        after?: t.VariableDeclarator;
        usesOutput: boolean;
      }
    >();
    let lastPublication: t.VariableDeclarator | undefined;
    const siblings = root.get("declarations");
    const positions = new Map(siblings.map(({ node }, index) => [node, index]));
    const earlierClosed = (
      reference: NodePath<t.Identifier>,
      local: Binding
    ) => {
      const owner = getRoot(local.path);
      return (
        owner.isVariableDeclaration({ kind: "const" }) &&
        owner.parentPath.isProgram() &&
        owner.parentPath === root.parentPath &&
        typeof owner.key === "number" &&
        typeof root.key === "number" &&
        owner.key < root.key &&
        (completed.has(owner.node) ||
          declarations.some(({ root }) => root.node === owner.node)) &&
        analysis.branches.proveBinding(
          reference,
          {
            replay: () => "unknown",
            binding: () => "unknown"
          },
          new Set(),
          true
        ) === "proven"
      );
    };
    for (const sibling of siblings) {
      // Only emitted declarators participate in a partial capture. Include
      // earlier captures when a later consumer selects another sibling.
      const required =
        requiredDeclarators.has(sibling.node) ||
        (selected && completed.has(sibling.node));
      if (selected && !required) continue;
      const id = sibling.get("id");
      const initializer = sibling.get("init");
      if (!initializer.node) continue;
      let predecessor: t.VariableDeclarator | undefined;
      let usesOutput = false;
      const prove = (value: NodePath<t.Node>) =>
        proveEvaluationOrder(
          value,
          {
            replay: () => "unknown",
            binding: (reference) => {
              const local = reference.scope.getBinding(reference.node.name);
              const previous = local && initialized.get(local);
              if (previous) {
                usesOutput ||= previous.usesOutput;
                const { after } = previous;
                if (
                  after &&
                  (!predecessor ||
                    positions.get(after)! > positions.get(predecessor)!)
                )
                  predecessor = after;
                return "proven";
              }
              return isPublishedSidecarValue(program, reference) ||
                (local && earlierClosed(reference, local))
                ? "proven"
                : "unknown";
            },
            observe(read) {
              if (!read.isMemberExpression({ computed: false }))
                return "unknown";
              const receiver = read.get("object");
              const property = read.get("property");
              if (!receiver.isIdentifier() || !property.isIdentifier())
                return "unknown";
              const owner = receiver.scope.getBinding(receiver.node.name);
              if (
                !owner?.constant ||
                owner.kind !== "const" ||
                !initialized.has(owner) ||
                !owner.path.isVariableDeclarator() ||
                owner.path.parentPath !== root
              )
                return "unknown";
              const object = owner.path.get("init");
              if (!object.isObjectExpression()) return "unknown";
              const slot = selectObjectLiteralMember(
                object.node,
                property.node.name,
                true
              );
              if (
                slot.kind !== "property" ||
                !t.isObjectProperty(slot.property) ||
                !t.isExpression(slot.property.value) ||
                !isSupportedStaticCssPrimitiveLiteral(slot.property.value)
              )
                return "unknown";
              // This read snapshots mutable data. Earlier published siblings
              // have already evaluated their arguments, including any writes.
              predecessor = lastPublication;
              return "proven";
            }
          },
          false
        ) === "proven";
      if (!id.isIdentifier()) {
        // A fresh literal's inert own reads are already certified by the
        // shared pattern replay checker; defaults/unknown operations aren't.
        if (required) continue;
        if (
          id.isObjectPattern() &&
          initializer.isObjectExpression() &&
          prove(initializer) &&
          analysis.everyPattern(
            id,
            (path) => !path.node || (path.isExpression() && prove(path)),
            initializer.node
          ) &&
          !usesOutput
        ) {
          // This existing plain-data pattern may snapshot an earlier write.
          if (predecessor)
            initializerDependencies.set(sibling.node, predecessor);
          for (const identifier of Object.values(
            t.getBindingIdentifiers(id.node)
          )) {
            const local = id.scope.getBinding(identifier.name);
            if (
              local?.path.node === sibling.node &&
              local.identifier === identifier
            )
              initialized.set(local, { after: predecessor, usesOutput: false });
          }
        } else runtimeBinding ??= binding;
        continue;
      }
      const local = id.scope.getBinding(id.node.name);
      const ownBinding = local?.path.node === sibling.node ? local : undefined;
      const recordPublication = () => {
        lastPublication = sibling.node;
        if (ownBinding)
          initialized.set(ownBinding, {
            after: sibling.node,
            usesOutput: true
          });
      };
      if (initializer.node === path.node) {
        recordPublication();
        continue;
      }
      if (initializer.isExpression() && prove(initializer)) {
        if (selfInitializers.has(sibling.node)) recordPublication();
        else {
          if (ownBinding)
            initialized.set(ownBinding, { after: predecessor, usesOutput });
          if (predecessor)
            initializerDependencies.set(sibling.node, predecessor);
        }
        continue;
      }
      if (required) continue;
      if (initializer.isCallExpression()) {
        copiedSiblingEffects.push(initializer);
        if (
          ownBinding &&
          (requiresExtractionPublication(program, initializer.node) ||
            canPublishCopiedBuiltIn(path, initializer))
        )
          recordPublication();
      } else runtimeBinding ??= binding;
    }
  }
  return {
    classInput,
    ruleReads,
    declarations,
    bindings,
    branches,
    runtimeBinding,
    copiedSiblingEffects,
    writeStatements,
    initializerDependencies
  };
}

/** Babel bindings retain reference paths after their owning call is replaced. */
export function isExtractedReference(path: NodePath<t.Node>): boolean {
  const program = path.scope.getProgramParent() as ProgramScope;
  return getState(program).extractedReferences.has(path.node);
}

/** Validate a future sidecar owner without committing names or declarations. */
export function hasExtractableBindings(
  path: NodePath<t.Node>,
  analysis?: ReplayAnalysis
): boolean {
  const program = path.scope.getProgramParent() as ProgramScope;
  const plan = planExtractionBindings(path, undefined, analysis);
  return (
    plan.runtimeBinding === undefined &&
    plan.copiedSiblingEffects.every((call) =>
      requiresExtractionPublication(program, call.node)
    )
  );
}

/** Collect declarations by lexical binding, retaining nested locals in their owner. */
export function collectExtractionBindings(
  path: NodePath<t.Node>,
  alias?: t.VariableDeclaration
): t.Node[] {
  const program = path.scope.getProgramParent() as ProgramScope;
  const state = getState(program);
  for (const binding of program.minchoData.bindings) {
    const root = getRoot(binding);
    state.completed.add(
      capturesSelectedDeclarators(program, root) ? binding.node : root.node
    );
  }
  const plan = planExtractionBindings(path, state.completed);
  if (plan.runtimeBinding)
    throw path.buildCodeFrameError(
      `Cannot extract a call that captures runtime binding ${plan.runtimeBinding.identifier.name}. Register the local factory with extractCalls or use mincho-js-ignore.`
    );

  const nextOutputs: NodePath<t.CallExpression>[] = [];
  const unownedSibling = plan.copiedSiblingEffects.find((call) => {
    if (requiresExtractionPublication(program, call.node)) return false;
    if (canPublishCopiedBuiltIn(path, call)) {
      nextOutputs.push(call);
      return false;
    }
    return true;
  });
  if (unownedSibling)
    throw unownedSibling.buildCodeFrameError(
      "Cannot extract a call that would repeat an unproved sibling initializer."
    );
  // Exact sibling nodes still have to pass their own ordinary lowering and
  // capture checks. The Program cannot publish if any obligation survives.
  if (plan.classInput) state.selectedRoots.add(plan.classInput.root.node);
  // A later sidecar consumer must initialize a copied class or its decoration
  // after this exact publication. Runtime-only consumers need no sidecar copy.
  const output =
    plan.classInput?.output ??
    (path.key === "init" ? path.parentPath : undefined);
  if (
    alias &&
    output?.isVariableDeclarator() &&
    output.get("id").isIdentifier() &&
    output.parentPath.isVariableDeclaration() &&
    output.parentPath.node.declarations.length > 1
  )
    state.selfInitializers.set(output.node, alias);
  for (const call of nextOutputs) requireExtractionPublication(call);
  // Replacing the call detaches its argument's parent path. Retain the exact
  // stock CSS read so a later write can be planned across two publications.
  for (const read of plan.ruleReads) state.publishedRuleReads.add(read);
  for (const [dependent, predecessor] of plan.initializerDependencies)
    state.initializerDependencies.set(dependent, predecessor);

  for (const binding of plan.bindings) {
    if (state.names.has(binding)) continue;
    const originalName = binding.identifier.name;
    const owner = state.owners.get(originalName);
    const name =
      owner && owner !== binding
        ? program.generateUidIdentifier(originalName).name
        : originalName;
    state.owners.set(name, binding);
    state.names.set(binding, name);
  }
  for (const [node, branches] of plan.branches)
    state.executedBranches.set(node, branches);
  recordReferences(path, state, path.isCallExpression());
  for (const binding of plan.bindings) {
    const root = getRoot(binding.path);
    if (capturesSelectedDeclarators(program, root)) {
      state.completed.add(binding.path.node);
      if (
        !program.minchoData.bindings.some(
          (path) => path.node === binding.path.node
        )
      )
        program.minchoData.bindings.push(binding.path);
    }
  }
  const published: t.Node[] = [];
  for (const { binding, root } of plan.declarations) {
    // All selected declarators are read at emission, even when a later
    // extraction first selected another sibling in a previously captured root.
    const selected = capturesSelectedDeclarators(program, root);
    if (selected && root.isVariableDeclaration())
      state.selectedRoots.add(root.node);
    if (!selected || !state.completed.has(root.node)) published.push(root.node);
    recordReferences(root, state);
    state.completed.add(root.node);
    if (!selected) program.minchoData.bindings.push(binding.path);
  }
  for (const statement of plan.writeStatements) {
    if (!state.completed.has(statement.node)) {
      recordReferences(statement, state);
      state.writeStatements.add(statement.node);
      state.completed.add(statement.node);
      published.push(statement.node);
    }
  }
  return published;
}

/** Rename only sidecar clones, after other visitors finish rewriting source nodes. */
export function cloneExtractionNodes(program: ProgramScope): t.Statement[] {
  const state = getState(program);

  const rename = (source: t.Node, clone: t.Node): t.Node => {
    if (t.isIdentifier(source) && t.isIdentifier(clone)) {
      const binding = state.references.get(source);

      if (binding) clone.name = state.names.get(binding) ?? clone.name;
    }

    for (const key of t.VISITOR_KEYS[source.type] ?? []) {
      const original = (source as unknown as Record<string, t.Node | t.Node[]>)[
        key
      ];

      const copied = (clone as unknown as Record<string, t.Node | t.Node[]>)[
        key
      ];

      if (Array.isArray(original) && Array.isArray(copied)) {
        original.forEach((node, index) => {
          if (node && copied[index])
            copied[index] = rename(node, copied[index]);
        });
      } else if (
        original &&
        copied &&
        !Array.isArray(original) &&
        !Array.isArray(copied)
      ) {
        (clone as unknown as Record<string, t.Node>)[key] = rename(
          original,
          copied
        );
      }
    }

    const branches = state.executedBranches.get(source);
    if (branches) {
      const expressions = branches.map(
        (key) => (clone as unknown as Record<string, t.Expression>)[key]!
      );

      // Retain test/left evaluation, but never emit uncollected dead references.
      return expressions.length === 1
        ? t.sequenceExpression([t.numericLiteral(0), expressions[0]!])
        : t.sequenceExpression(expressions);
    }

    return clone;
  };

  const compoundDeclarations = new WeakSet<t.Node>();
  const afterAlias = new Map<t.VariableDeclaration, t.Statement[]>();
  const nodes = program.minchoData.nodes.flatMap((node) => {
    if (!t.isVariableDeclaration(node) || node.declarations.length === 1)
      return [node];

    const required = new Set(
      program.minchoData.bindings.map((binding) => binding.node)
    );
    const selected =
      hasCapturedPatternOwner(program, node) || state.selectedRoots.has(node);
    const declarations = selected
      ? node.declarations.filter((declaration) => required.has(declaration))
      : node.declarations;
    return declarations.flatMap((declaration) => {
      const statement = t.variableDeclaration(node.kind, [declaration]);

      statement.start = declaration.start;
      statement.end = declaration.end;
      if (selected) compoundDeclarations.add(statement);
      const predecessor = state.initializerDependencies.get(declaration);
      const alias = state.selfInitializers.get(predecessor ?? declaration);
      if (!alias) {
        if (predecessor)
          throw new Error("Missing predecessor of extraction initializer");
        return [statement];
      }
      const pending = afterAlias.get(alias) ?? [];
      pending.push(statement);
      afterAlias.set(alias, pending);
      return [];
    });
  });

  // Schedule each publication alias and its proven dependents as a unit.
  // Source positions order the remaining captures around those units.
  const destinationStarts = new Map<t.Node, number>();
  for (const node of nodes) {
    if (
      (compoundDeclarations.has(node) || state.writeStatements.has(node)) &&
      node.start != null
    )
      destinationStarts.set(node, node.start);
    if (
      t.isExportNamedDeclaration(node) &&
      t.isVariableDeclaration(node.declaration)
    ) {
      for (const { init } of node.declaration.declarations)
        if (t.isCallExpression(init) && init.start != null)
          destinationStarts.set(
            node,
            Math.max(destinationStarts.get(node) ?? -1, init.start)
          );
    }
  }
  const movedTo = new Map<t.Node, t.Node>();
  for (const node of [...nodes]) {
    if (
      (!t.isVariableDeclaration(node) &&
        !t.isClassDeclaration(node) &&
        !state.writeStatements.has(node)) ||
      node.end == null
    )
      continue;

    const end = node.end;
    const current = nodes.indexOf(node);
    const before = nodes.findIndex(
      (candidate, index) =>
        index < current && end <= (destinationStarts.get(candidate) ?? -1)
    );
    if (before < 0) continue;

    // A dependency first needed by a later call still observes the state
    // from its original declaration. Schedule it against the authored
    // declarations already at the destination, not just earlier moves.
    const destination = nodes[before]!;
    const destinationStart = destinationStarts.get(destination)!;
    const position = node.start ?? end;
    let insertion = before;
    for (let index = before - 1; index >= 0; index--) {
      const candidate = nodes[index]!;
      const earlierDestination = movedTo.get(candidate);
      if (
        earlierDestination !== destination &&
        (earlierDestination !== undefined || destinationStarts.has(candidate))
      )
        break;
      if (
        (t.isVariableDeclaration(candidate) ||
          t.isClassDeclaration(candidate) ||
          state.writeStatements.has(candidate)) &&
        candidate.end != null &&
        candidate.end <= destinationStart &&
        (candidate.start ?? candidate.end) > position
      )
        insertion = index;
    }
    nodes.splice(current, 1);
    nodes.splice(insertion, 0, node);
    movedTo.set(node, destination);
  }

  for (const alias of afterAlias.keys())
    if (!nodes.includes(alias))
      throw new Error("Missing extraction initializer alias");
  return nodes
    .flatMap((node) => {
      const group = t.isVariableDeclaration(node) && afterAlias.get(node);
      return group ? [node, ...group] : [node];
    })
    .map((node) => {
      const clone = t.cloneNode(node, true);
      return rename(node, clone) as t.Statement;
    });
}
