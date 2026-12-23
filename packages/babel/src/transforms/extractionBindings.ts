import { readFileSync } from "node:fs";
import { parseDefineRulesPresetArtifactV5 } from "@mincho-js/css/defineRules/registry";
import { resolveExtractCallsFile } from "../extractionCalls/filesystem.js";
import { isExternalModule, parseModuleProgram } from "../moduleGraph.js";
import {
  hasCapturedPatternOwner,
  isIgnoredExtractionCall,
  requireExtractionPublication,
  requiresExtractionPublication
} from "./extractionPublication.js";
import {
  getModuleReference,
  getExtractionModuleReference,
  isProvenModuleDataRead,
  isWriteFreeImportAlias,
  isWriteTarget,
  type ModuleReference
} from "../commonjs/bindings.js";
import {
  isObjectPrototypeSetter,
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
import type { ProgramScope, RuleInput } from "../types.js";
import { analyzeAliasedStaticCssEvalBindingMutation } from "../staticCssEval/sameFile/mutationAliases.js";
import {
  isSupportedStaticCssPrimitiveLiteral,
  isUnaryNumericLiteral
} from "../staticCssEval/sameFile/primitives.js";
import { patternSelectionEnvironment } from "../jsxCssProp/patternExpressions.js";
import {
  hasRuntimeBinding,
  isRuntimeSourceReference
} from "../optimizations/runtimeSourceReference.js";
import {
  isTransparentCssRuleWrapperExpression,
  unwrapTransparentCssRuleExpression
} from "../staticCssEval/candidates.js";
import {
  getterRuleWrites,
  type ProjectedRuleWrite
} from "./getterRuleWrites.js";
import {
  isRulesExtractionCall,
  referencesMinchoMember
} from "../extractionCalls/rules.js";
import { hasDynamicScope } from "../optimizations/dynamicScope.js";

interface ExtractionBindings {
  applicationRoots?: ReadonlySet<t.Node>;
  completed: Set<t.Node>;
  names: Map<Binding, string>;
  owners: Map<string, Binding>;
  references: WeakMap<t.Identifier, Binding>;
  extractedReferences: WeakSet<t.Node>;
  publishedRuleReads: WeakSet<t.Node>;
  orderedSnapshots: WeakSet<t.Node>;
  executedBranches: WeakMap<t.Node, readonly string[]>;
  selectedRoots: WeakSet<t.VariableDeclaration>;
  writeStatements: WeakSet<t.Node>;
  getterStores: WeakMap<t.Node, Set<t.Node>>;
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
      orderedSnapshots: new WeakSet(),
      executedBranches: new WeakMap(),
      selectedRoots: new WeakSet(),
      writeStatements: new WeakSet(),
      getterStores: new WeakMap(),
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
    (t.isExpression(node) && isUnaryNumericLiteral(node)) ||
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

type DataWrite = Binding | NodePath<t.ExpressionStatement> | ProjectedRuleWrite;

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

// Only the style operand may own a store. Labels and selectors are checked
// for safe evaluation separately.
function ruleArgument(reference: ModuleReference | null | undefined) {
  if (
    reference?.source !== "@mincho-js/css" ||
    reference.unsafe ||
    reference.members.length !== 1
  )
    return;
  switch (reference.members[0]) {
    case "css":
    case "rules":
      return 0;
    case "globalCss":
      return 1;
  }
}

function ruleOperands(call: NodePath<t.CallExpression>) {
  const callee = call.get("callee");
  const direct = ruleArgument(getModuleReference(callee));
  const recipe = direct === undefined && isRulesExtractionCall(callee, true);
  const extended =
    recipe &&
    callee.isMemberExpression() &&
    staticPropertyName(callee.node.property, callee.node.computed) ===
      "extends";
  const index = recipe ? (extended ? 1 : 0) : direct;
  const args = call.get("arguments");
  return {
    recipe,
    rule: index === undefined ? undefined : args[index],
    // The parent is a recipe handle. Its capture is checked independently.
    others: args.filter((_, i) => i !== index && !(extended && i === 0))
  };
}

/** Follow evaluated data operands, never a call's result or a deferred capture.
 * A member or copy in a local initializer observes the value there, even if
 * its result is consumed by a much later publication. */
function ruleReadSite(read: NodePath<t.Node>, analysis: ReplayAnalysis) {
  let value = read;
  let observes = false;
  while (value.parentPath) {
    const parent = value.parentPath;
    if (parent.isCallExpression()) {
      if (
        value.listKey === "arguments" &&
        parent.node.arguments.length === 1 &&
        isRawHelper(parent.get("callee"))
      ) {
        value = parent;
        continue;
      }
      if (ruleOperands(parent).rule === value && !value.isSpreadElement())
        return parent;
      return;
    }
    if (parent.isVariableDeclarator()) {
      if (
        value.key === "init" &&
        ruleScope(parent.parentPath) &&
        (!t.isIdentifier(parent.node.id) || (observes && ruleAlias(value)))
      )
        return parent;
      return;
    }
    if (parent.isFunction() || parent.isStatement()) return;
    const plan = analysis.branches.plan(parent);
    if (
      plan.kind !== "known" ||
      !plan.operands.some((operand) => operand.path === value)
    )
      return;
    if (plan.operation === "observation") {
      if (
        !parent.isMemberExpression() &&
        !parent.isOptionalMemberExpression() &&
        !(
          parent.isSpreadElement() &&
          (parent.parentPath.isObjectExpression() ||
            parent.parentPath.isArrayExpression())
        )
      )
        return;
      observes = true;
    } else if (plan.operation !== "inert") return;
    if (
      parent.isArrayExpression() ||
      parent.isObjectExpression() ||
      analysis.branches.result(parent) === value
    )
      observes = true;
    value = parent;
  }
}

function moduleDeclaration(declaration: NodePath<t.Node>) {
  const parent = declaration.parentPath;
  return parent?.isExportNamedDeclaration() ? parent.parentPath : parent;
}

function ruleScope(declaration: NodePath<t.Node>) {
  const scope = moduleDeclaration(declaration);
  if (
    scope?.isProgram() ||
    (scope?.isBlockStatement() &&
      scope.parentPath.isFunction() &&
      scope.key === "body")
  )
    return scope;
}

function ruleDeclaration(value: NodePath<t.Node>) {
  const call = value.parentPath;
  if (
    value.listKey === "arguments" &&
    call?.isCallExpression() &&
    call.node.arguments.length === 1 &&
    isRawHelper(call.get("callee"))
  )
    value = call;
  const declaration = value.parentPath;
  if (
    !declaration?.isVariableDeclarator() ||
    value.key !== "init" ||
    !ruleScope(declaration.parentPath)
  )
    return;
  return declaration;
}

function ruleAlias(value: NodePath<t.Node>) {
  const declaration = ruleDeclaration(value);
  if (!declaration) return;
  const id = declaration.get("id");
  if (!id.isIdentifier()) return;
  const binding = id.scope.getBinding(id.node.name);
  if (binding?.constant && binding.path === declaration) return binding;
}

function ruleDataBinding(binding: Binding) {
  // A read may name an immutable alias of the original literal.
  while (binding.path.isVariableDeclarator()) {
    const init = binding.path.get("init");
    if (!init.isIdentifier() || !t.isIdentifier(binding.path.node.id)) break;
    const prior = init.scope.getBinding(init.node.name);
    // Imports and generated class identifiers belong to the publication
    // scheduler. Only local declarations can lead to a writable literal.
    if (!prior?.path.isVariableDeclarator()) break;
    if (
      ruleAlias(init) !== binding ||
      !initializationDominatesRead(prior.path, init)
    )
      return null;
    binding = prior;
  }
  return binding;
}

// A local allocation carries its own slots and their identities. An imported
// value alone proves nothing about its members, coercions or identity.
type RuleData = "scalar" | "opaque" | "choice" | t.Function | RuleAllocation;

function ruleFunctionReturn(fn: RuleData | undefined) {
  if (
    !fn ||
    typeof fn === "string" ||
    fn instanceof RuleAllocation ||
    fn.async ||
    fn.generator
  )
    return;
  const body = fn.body;
  const result = t.isBlockStatement(body)
    ? body.body.length === 1 &&
      t.isReturnStatement(body.body[0]) &&
      body.body[0].argument
    : body;
  if (result) return { fn, result: unwrapTransparentCssRuleExpression(result) };
}

function isClosedRuleFunction(fn: RuleData | undefined) {
  const body = ruleFunctionReturn(fn);
  return (
    !!body &&
    !body.fn.params.length &&
    isSupportedStaticCssPrimitiveLiteral(body.result)
  );
}

class RuleAllocation extends Map<string, RuleData> {
  readonly owner?: Binding;
  readonly projections = new Set<Binding>();
  readonly array: boolean;
  readonly literal: t.ObjectExpression | t.ArrayExpression;

  constructor(path: NodePath<t.ObjectExpression | t.ArrayExpression>) {
    super();
    this.literal = path.node;
    this.array = path.isArrayExpression();
    const declaration = path.findParent((parent) =>
      parent.isVariableDeclarator()
    );
    if (declaration?.isVariableDeclarator()) {
      const init = declaration.get("init");
      if (init.isExpression()) this.owner = ruleAlias(init);
    }
  }
}

function ruleMember(
  receiver: RuleData | undefined,
  member: NodePath<t.MemberExpression | t.OptionalMemberExpression>,
  analysis: ReplayAnalysis
) {
  const property = member.get("property");
  const literal =
    member.node.computed && property.isIdentifier() && !isWriteTarget(member)
      ? analysis.branches.initializedConst(property)
      : undefined;
  const key = staticPropertyName(
    literal?.node ?? member.node.property,
    member.node.computed
  );
  if (!(receiver instanceof RuleAllocation) || key === null) return;
  // Array length is an own scalar, but never an element of a spread.
  if (receiver.array && key === "length" && !isWriteTarget(member))
    return "scalar";
  return receiver.get(key);
}

// The proof describes the initial slots. Don't keep using it after a store
// which could turn a scalar snapshot into a shared reference or remove a key.
function preservesRuleSlots(
  before: RuleData,
  after: RuleData | undefined
): boolean {
  if (!(before instanceof RuleAllocation)) return after === "scalar";
  if (
    !(after instanceof RuleAllocation) ||
    before.array !== after.array ||
    before.size !== after.size
  )
    return false;
  for (const [key, field] of before)
    if (!preservesRuleSlots(field, after.get(key))) return false;
  return true;
}

// Erased wrappers preserve a member's receiver. Stop at real value
// operations (including sequences), which can discard the reference.
function ruleAccessPath(reference: NodePath<t.Node>) {
  const members: NodePath<t.MemberExpression | t.OptionalMemberExpression>[] =
    [];
  let slot = reference;
  while (slot.parentPath) {
    const parent = slot.parentPath;
    if (
      slot.key === "object" &&
      (parent.isMemberExpression() || parent.isOptionalMemberExpression())
    )
      members.push(parent);
    else if (
      slot.key !== "expression" ||
      !parent.isExpression() ||
      !isTransparentCssRuleWrapperExpression(parent.node)
    )
      break;
    slot = parent;
  }
  const call = slot.parentPath;
  const invocation =
    slot.key === "callee" &&
    (call?.isCallExpression() || call?.isOptionalCallExpression())
      ? call
      : undefined;
  return { slot, members, invocation };
}

function ruleAccess(
  reference: NodePath<t.Node>,
  shape: RuleAllocation,
  analysis: ReplayAnalysis
) {
  const { slot, members, invocation } = ruleAccessPath(reference);
  let observed: RuleData | undefined = shape;
  for (const member of members)
    observed = ruleMember(observed, member, analysis);
  return { slot, observed, invocation };
}

// Keep the live import. A copied member must be primitive and a spread
// must enumerate only own primitive values, including every observed key.
function importedRuleMember(
  member: NodePath<t.Node>,
  program: ProgramScope,
  projection?: string[] | "preset"
) {
  const preset = projection === "preset";
  const spread = preset ? undefined : projection;
  const keys: string[] = [];
  let object: NodePath<t.Node> = member;
  while (object.isMemberExpression() || object.isOptionalMemberExpression()) {
    const key = staticPropertyName(object.node.property, object.node.computed);
    if (key === null) return false;
    keys.unshift(key);
    const current: NodePath<t.MemberExpression | t.OptionalMemberExpression> =
      object;
    object = current.get("object");
  }
  if (!object.isIdentifier()) return false;
  const binding = object.scope.getBinding(object.node.name);
  if (
    !binding ||
    !isWriteFreeImportAlias(binding) ||
    !binding.path.isImportSpecifier() ||
    !binding.path.parentPath.isImportDeclaration()
  )
    return false;
  if (
    !binding.referencePaths.every((ref) => {
      if (!isRuntimeSourceReference(ref)) return true;
      // The whole preset must only reach this factory configuration.
      if (preset) return ref.node === member.node;
      if (spread)
        return (
          ref.parentPath?.isSpreadElement() &&
          ref.parentPath.parentPath?.isObjectExpression()
        );
      const { slot, members, invocation } = ruleAccessPath(ref);
      let prefix = 0;
      for (const read of members) {
        if (prefix === keys.length) break;
        const key = staticPropertyName(read.node.property, read.node.computed);
        if (key === null) return false;
        prefix = key === keys[prefix] ? prefix + 1 : keys.length;
      }
      // Giving another binding a prefix object could allow a later write
      // to the projected field, even with a constant producer binding.
      return (
        prefix === keys.length &&
        members.length > 0 &&
        !isWriteTarget(slot) &&
        !invocation
      );
    })
  )
    return false;
  const { filename, ruleInputs, effectImports, extractCalls } =
    program.minchoData;
  const source = binding.path.parentPath.node.source.value;
  if (!projection && extractCalls?.resolvedSources?.import[source])
    return isProvenModuleDataRead(member);
  if (!filename || (!preset && !/^\.{1,2}\//.test(source))) return false;
  const imported = binding.path.node.imported;
  const name = t.isIdentifier(imported) ? imported.name : imported.value;
  // A second binding of this export can expose the same mutable object.
  if (
    preset &&
    Object.values(program.bindings).some(
      (other) =>
        other !== binding &&
        other.referenced &&
        other.path.parentPath?.isImportDeclaration() &&
        other.path.parentPath.node.source.value === source &&
        (other.path.isImportNamespaceSpecifier() ||
          (other.path.isImportDefaultSpecifier() && name === "default") ||
          (other.path.isImportSpecifier() &&
            staticPropertyName(other.path.node.imported, false) === name))
    )
  )
    return false;
  const input: RuleInput = {
    source,
    name,
    keys,
    spread,
    ...(preset && { preset: true }),
    effects: [...(effectImports ?? [])]
  };
  if (ruleInputs) {
    if (
      !ruleInputs.some((read) => JSON.stringify(read) === JSON.stringify(input))
    )
      ruleInputs.push(input);
    return true;
  }
  if (input.effects.length)
    throw new Error(
      "unproven initialization order for " +
        source +
        " through " +
        input.effects.join(", ")
    );
  const file = resolveExtractCallsFile(filename, source, "import");
  if (!file || isExternalModule(file)) return false;
  try {
    return verifyRuleInput(input, file, readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

export function verifyRuleInput(
  { name, keys, spread, preset }: RuleInput,
  file: string,
  source: string
) {
  let found = false;
  try {
    const producer = parseModuleProgram(file, source);
    for (const node of producer.node.body) {
      if (
        !t.isExportNamedDeclaration(node) ||
        !t.isVariableDeclaration(node.declaration, { kind: "const" })
      )
        return false;
      for (const { id, init } of node.declaration.declarations) {
        if (!t.isIdentifier(id) || !init || !ownDataLiteral(init)) return false;
        if (id.name !== name) continue;
        if (preset) {
          // Published presets are JSON. Validate the selected export and its
          // graph hashes without executing producer code or trusting its name.
          if (
            !t.isObjectExpression(init) ||
            init.start == null ||
            init.end == null
          )
            return false;
          parseDefineRulesPresetArtifactV5(
            JSON.parse(source.slice(init.start, init.end))
          );
          found = true;
          continue;
        }
        let value: t.Node = init;
        for (const key of keys) {
          if (!t.isObjectExpression(value)) return false;
          const field: t.ObjectExpression["properties"][number] | undefined =
            value.properties.findLast(
              (prop) =>
                t.isObjectProperty(prop) &&
                staticPropertyName(prop.key, false) === key
            );
          if (!t.isObjectProperty(field)) return false;
          value = field.value;
        }
        if (spread) {
          if (!t.isObjectExpression(value)) return false;
          const fields = literalDataFields(value);
          found =
            !!fields &&
            [...fields.values()].every(Boolean) &&
            spread.every((key) => fields.has(key));
        } else found = isPrimitiveLiteral(value);
      }
    }
  } catch {
    return false;
  }
  return found;
}

function scalarWrites(
  binding: Binding,
  read: NodePath<t.Identifier | t.JSXIdentifier>
) {
  if (
    !binding.path.isVariableDeclarator() ||
    !initializationDominatesRead(binding.path, read)
  )
    return null;
  const writes: DataWrite[] = [];
  const body = moduleDeclaration(binding.path.parentPath);
  for (const change of binding.constantViolations) {
    if (!change.isAssignmentExpression({ operator: "=" })) return null;
    const target = change.get("left");
    if (
      !target.isIdentifier({ name: binding.identifier.name }) ||
      !isPrimitiveLiteral(change.node.right) ||
      !change.parentPath.isExpressionStatement() ||
      change.parentPath.parentPath !== body ||
      change.node.end == null ||
      read.node.start == null ||
      change.getFunctionParent() !== read.getFunctionParent() ||
      !initializationDominatesRead(binding.path, target)
    )
      return null;
    if (change.node.end <= read.node.start) writes.push(change.parentPath);
  }
  return writes;
}

// A rule factory is observed through a method call, never as style data.
// Keep this proof local to that read, so publishing the receiver itself or
// reading a getter still requires the ordinary allocation proof.
function isRuleFactoryRead(
  binding: Binding,
  init: NodePath<t.Expression>,
  read: NodePath<t.Node>
) {
  if (!binding.constant || binding.kind !== "const") return false;
  const member = read.parentPath;
  const call = member?.parentPath;
  const method =
    member?.isMemberExpression() &&
    read.key === "object" &&
    member.key === "callee" &&
    call?.isCallExpression()
      ? staticPropertyName(member.node.property, member.node.computed)
      : null;
  if (init.isCallExpression()) {
    const factory = getModuleReference(init.get("callee"));
    if (
      factory?.source !== "@mincho-js/css" ||
      factory.unsafe ||
      factory.members[0] !== "defineRules" ||
      isIgnoredExtractionCall(init)
    )
      return false;
    const extended =
      factory.members.length === 2 && factory.members[1] === "extends";
    const args = init.get("arguments");
    if (
      (!extended && factory.members.length !== 1) ||
      args.length !== (extended ? 2 : 1) ||
      (extended && !args[0]?.isIdentifier())
    )
      return false;
    const config = args[extended ? 1 : 0]!;
    if (!config.isObjectExpression() || !isRuleConfig(config, true))
      return false;
    const parent =
      member?.isCallExpression() &&
      read.listKey === "arguments" &&
      read.key === 0 &&
      referencesMinchoMember(
        member.get("callee"),
        "defineRules",
        "extends",
        true
      );
    // A direct projection of a closed preset calls the same css factory
    // as owner.css(...). Do not duplicate defaults or computed reads.
    const id = binding.path.isVariableDeclarator() && binding.path.node.id;
    if (id && t.isObjectPattern(id))
      return (
        !extended &&
        member?.isCallExpression() === true &&
        read.key === "callee" &&
        id.properties.every(
          (property) =>
            t.isObjectProperty(property) &&
            !property.computed &&
            t.isIdentifier(property.value) &&
            (t.isIdentifier(property.key, { name: "css" }) ||
              t.isIdentifier(property.key, { name: "preset" }))
        ) &&
        id.properties.some(
          (property) =>
            t.isObjectProperty(property) &&
            t.isIdentifier(property.key, { name: "css" }) &&
            property.value === binding.identifier
        )
      );
    if (!parent && method !== "css") return false;
    // Later exports and writes still require the scoped strategy. They
    // cannot affect a preceding synchronous call.
    return binding.referencePaths.every(
      (ref) =>
        ref.node === read.node ||
        ref.parentPath?.isExportSpecifier() ||
        (!read.getFunctionParent() &&
          !ref.getFunctionParent() &&
          (ref.node.start ?? -1) > (read.node.start ?? Infinity)) ||
        (ref.key === "object" &&
          ref.parentPath?.isMemberExpression() &&
          ref.parentPath.key === "callee" &&
          ref.parentPath.parentPath.isCallExpression() &&
          staticPropertyName(
            ref.parentPath.node.property,
            ref.parentPath.node.computed
          ) === "css")
    );
  }
  if (!method || !call?.isCallExpression() || !init.isObjectExpression())
    return false;
  const [fn] = init.node.properties;
  if (
    init.node.properties.length !== 1 ||
    !t.isObjectMethod(fn, { kind: "method" }) ||
    fn.computed ||
    fn.async ||
    fn.generator ||
    staticPropertyName(fn.key, false) !== method ||
    !binding.referencePaths.every((ref) => ref.node === read.node) ||
    !fn.params.every((param) => t.isIdentifier(param)) ||
    !call.node.arguments.every(isPrimitiveLiteral)
  )
    return false;
  const [statement] = fn.body.body;
  if (
    fn.body.body.length !== 1 ||
    !t.isReturnStatement(statement) ||
    !t.isObjectExpression(statement.argument)
  )
    return false;
  return statement.argument.properties.every(
    (field) =>
      t.isObjectProperty(field) &&
      !field.computed &&
      !isObjectPrototypeSetter(field) &&
      (isPrimitiveLiteral(field.value) ||
        (t.isIdentifier(field.value) &&
          fn.params.some(
            (param) =>
              t.isIdentifier(param) &&
              t.isIdentifier(field.value, { name: param.name })
          )))
  );
}

function isRuleConfig(value: NodePath<t.Node>, root = false): boolean {
  if (value.isObjectExpression())
    return value.get("properties").every((field) => {
      if (
        !field.isObjectProperty() ||
        field.node.computed ||
        isObjectPrototypeSetter(field.node)
      )
        return false;
      const item = field.get("value");
      if (isRuleConfig(item)) return true;
      return (
        root &&
        staticPropertyName(field.node.key, false) === "presets" &&
        item.isIdentifier() &&
        importedRuleMember(
          item,
          field.scope.getProgramParent() as ProgramScope,
          "preset"
        )
      );
    });
  if (value.isArrayExpression())
    return value
      .get("elements")
      .every((item) => item.isExpression() && isRuleConfig(item));
  return (
    isPrimitiveLiteral(value.node) ||
    (value.isIdentifier() && !value.scope.getBinding(value.node.name))
  );
}

/** Check every operation in the pattern, even when only one name is read.
 * The allocation describes own data only. Its uses up to the binding site
 * must separately pass the same ordered write check as a member read. */
function ruleProjections(
  declaration: NodePath<t.VariableDeclarator>,
  source: RuleAllocation,
  analysis: ReplayAnalysis,
  data: (node: NodePath<t.Node>) => RuleData | undefined
) {
  const id = declaration.get("id");
  const defaults = new Map<t.AssignmentPattern, boolean | undefined>();
  if (
    source.literal !== declaration.node.init &&
    (!analysis.environment.localRealm?.observation.bindingsCurrent ||
      analysis.environment.localRealm.observation.hasGlobalEval ||
      source.owner?.scope.path.isProgram({ sourceType: "script" }))
  )
    return;
  if (
    !analysis.everyPattern(
      id,
      (part) => part.isExpression() && !!data(part),
      source.literal,
      undefined,
      {
        nativeArrayIteration: analysis.environment.nativeArrayIteration,
        defaultSelection: (pattern, taken) => defaults.set(pattern, taken)
      }
    )
  )
    return;

  const selected = new Map<Binding, RuleData>();
  function project(
    part: NodePath<t.Node>,
    value: RuleData | undefined
  ): boolean {
    if (part.isIdentifier()) {
      const binding = part.scope.getBinding(part.node.name);
      if (
        !binding ||
        binding.path !== declaration ||
        binding.identifier !== part.node ||
        !binding.constant
      )
        return false;
      // The pattern's effects have already been checked. An unused sibling
      // needs no identity, but an unknown value cannot prove a read safe.
      if (!value || value === "opaque") return !binding.referenced;
      selected.set(binding, value);
      return true;
    }
    if (part.isRestElement()) return project(part.get("argument"), undefined);
    if (part.isAssignmentPattern()) {
      // A scalar slot initially containing undefined may have been overwritten.
      // Only absent slots or a fresh initializer prove a taken default here.
      const taken = defaults.get(part.node);
      if (taken && (!value || declaration.node.init === source.literal))
        return project(part.get("left"), data(part.get("right")));
      return taken === false && project(part.get("left"), value);
    }
    if (!(value instanceof RuleAllocation)) return false;
    if (part.isObjectPattern()) {
      return part.get("properties").every((property) => {
        if (!property.isObjectProperty()) return project(property, undefined);
        const key = staticPropertyName(
          property.node.key,
          property.node.computed
        );
        return (
          key !== null &&
          project(
            property.get("value"),
            value.array && key === "length" ? "scalar" : value.get(key)
          )
        );
      });
    }
    if (part.isArrayPattern() && value.array)
      return part
        .get("elements")
        .every(
          (element, index) =>
            !element.node ||
            project(element as NodePath<t.Node>, value.get(String(index)))
        );
    return false;
  }
  if (!project(id, source)) return;
  for (const [binding, value] of selected)
    if (value instanceof RuleAllocation) value.projections.add(binding);
  return selected;
}

function bindingData(
  binding: Binding,
  init: NodePath<t.Expression>,
  analysis: ReplayAnalysis,
  data: (node: NodePath<t.Node>) => RuleData | undefined
) {
  const value = data(init);
  if (!binding.path.isVariableDeclarator()) return;
  if (t.isIdentifier(binding.path.node.id)) return value;
  if (value instanceof RuleAllocation)
    return ruleProjections(binding.path, value, analysis, data)?.get(binding);
}

// Both public raw helpers return their operand. Check the full member
// path so a local lookalike or overwritten method cannot authorize replay.
function isRawReference(reference: ModuleReference | null) {
  return (
    reference?.source === "@mincho-js/css" &&
    !reference.unsafe &&
    reference.members.length === 2 &&
    (reference.members[0] === "css" || reference.members[0] === "rules") &&
    reference.members[1] === "raw"
  );
}

function isRawHelper(path: NodePath<t.Node>) {
  if (!isRawReference(getModuleReference(path))) return false;
  const safe = getExtractionModuleReference(path, (callee, role) => {
    if (role !== "callee") return false;
    const reference = getModuleReference(callee);
    return ruleArgument(reference) !== undefined || isRawReference(reference);
  });
  return !!safe && !safe.unsafe;
}

function ruleData(
  analysis: ReplayAnalysis,
  program: ProgramScope,
  reads?: Set<t.Node>
) {
  const known = new Map<t.Node, RuleData | undefined>();
  function data(value: NodePath<t.Node>): RuleData | undefined {
    reads?.add(value.node);
    if (known.has(value.node)) return known.get(value.node);
    known.set(value.node, undefined);
    const result = describe(value);
    known.set(value.node, result);
    return result;
  }
  function describe(value: NodePath<t.Node>): RuleData | undefined {
    if (value.isIdentifier()) {
      if (isPublishedSidecarValue(program, value)) return "opaque";
      const binding = value.scope.getBinding(value.node.name);
      if (!binding)
        return value.node.name === "undefined" ? "scalar" : undefined;
      if (isWriteFreeImportAlias(binding)) return "opaque";
      if (binding.constant && binding.path.isFunctionDeclaration())
        return binding.path.node;
      if (!binding.constant && binding.path.isVariableDeclarator()) {
        const init = binding.path.get("init");
        if (
          (!init.node || (init.isExpression() && data(init) === "scalar")) &&
          scalarWrites(binding, value)
        )
          return "scalar";
        return;
      }
      if (
        !binding.constant ||
        !binding.path.isVariableDeclarator() ||
        (!initializationDominatesRead(binding.path, value) &&
          !(
            binding.kind === "var" &&
            binding.scope.path.isProgram() &&
            binding.path.node.end != null &&
            value.node.start != null &&
            binding.path.node.end < value.node.start &&
            sharesExecutionContext(
              binding.path.parentPath,
              value,
              analysis,
              binding
            )
          ))
      )
        return;
      const init = binding.path.get("init");
      return init.isExpression()
        ? bindingData(binding, init, analysis, data)
        : undefined;
    }
    // Creating a lazy entry doesn't run its body. Its captures are collected
    // separately and cannot establish an eager read for a write.
    if (value.isArrowFunctionExpression() || value.isFunctionExpression())
      return value.node;
    if (value.isCallExpression() || value.isOptionalCallExpression()) {
      const call: NodePath<t.CallExpression | t.OptionalCallExpression> = value;
      if (value.isCallExpression() && isRawHelper(value.get("callee"))) {
        const args = value.get("arguments");
        if (args.length === 1 && args[0]?.isExpression()) return data(args[0]);
        return;
      }
      if (value.isCallExpression() && analysis.closedMathCall(value))
        return "scalar";
      if (
        isClosedRuleFunction(data(call.get("callee"))) &&
        call.get("arguments").every((arg) => arg.isExpression() && data(arg))
      )
        return "scalar";
      return;
    }
    if (value.isFunction() || isObjectPrototypeSetter(value.node)) return;
    if (value.isObjectExpression()) {
      const slots = new RuleAllocation(value);
      for (const property of value.get("properties")) {
        if (property.isSpreadElement()) {
          const argument = property.get("argument");
          const source = data(argument);
          if (!(source instanceof RuleAllocation)) {
            if (!argument.isIdentifier()) return;
            const observed: string[] = [];
            for (const ref of slots.owner?.referencePaths ?? []) {
              const access = ref.parentPath;
              if (ref.key !== "object" || !access?.isMemberExpression())
                continue;
              const key = staticPropertyName(
                access.node.property,
                access.node.computed
              );
              if (key === null) return;
              observed.push(key);
            }
            if (!importedRuleMember(argument, program, observed)) return;
            for (const key of observed) slots.set(key, "scalar");
            continue;
          }
          for (const [key, slot] of source) slots.set(key, slot);
        } else if (
          property.isObjectMethod({ kind: "method", computed: false })
        ) {
          // Creating a method does not execute its body. Invoking it still
          // requires a closed function and proved arguments.
          const key = staticPropertyName(property.node.key, false);
          if (key === null) return;
          slots.set(key, property.node);
        } else {
          if (!property.isObjectProperty()) return;
          if (isObjectPrototypeSetter(property.node)) {
            // A literal null prototype contributes no own slot. Pattern
            // selection still has to prove the exact Get and default.
            if (
              property.get("value").isNullLiteral() &&
              value.parentPath.isVariableDeclarator() &&
              t.isObjectPattern(value.parentPath.node.id)
            )
              continue;
            return;
          }
          const key = staticPropertyName(
            property.node.key,
            property.node.computed
          );
          const field = data(property.get("value"));
          if (key === null || !field) return;
          slots.set(key, field);
        }
      }
      return slots;
    }
    if (value.isArrayExpression()) {
      const slots = new RuleAllocation(value);
      for (const element of value.get("elements")) {
        if (element.isSpreadElement()) {
          const source = data(element.get("argument"));
          const root = program.path;
          if (
            !(source instanceof RuleAllocation) ||
            !source.array ||
            !root.isProgram() ||
            !patternSelectionEnvironment(root, analysis.environment)
              .nativeArrayIteration
          )
            return;
          for (const slot of source.values())
            slots.set(String(slots.size), slot);
          continue;
        }
        if (!element.isExpression()) return;
        const field = data(element);
        if (!field) return;
        slots.set(String(slots.size), field);
      }
      return slots;
    }
    if (value.isMemberExpression() || value.isOptionalMemberExpression()) {
      const member: NodePath<t.MemberExpression | t.OptionalMemberExpression> =
        value;
      if (isRawHelper(member)) return "opaque";
      // Check the complete imported path before descending. An intermediate
      // object is not itself a scalar snapshot.
      if (importedRuleMember(member, program)) return "scalar";
      return ruleMember(data(member.get("object")), member, analysis);
    }
    const plan = analysis.branches.plan(value);
    if (plan.kind !== "known" || plan.operation === "call") return;
    for (const step of plan.steps) {
      if (step.kind === "evaluate") {
        if (!data(step.operand.path)) return;
      } else if (step.kind === "coerce") {
        if (data(step.path) !== "scalar") return;
      } else return;
    }
    if (plan.result.kind === "operand") {
      const results = plan.result.paths.map(data);
      if (
        results.length === 1 ||
        results.every((result) => result === results[0])
      )
        return results[0];
      if (
        results.some(
          (result) => result instanceof RuleAllocation || result === "choice"
        )
      )
        return "choice";
    }
    if (plan.result.kind === "primitive" || isPrimitiveLiteral(value.node))
      return "scalar";
    return "opaque";
  }
  return data;
}

// With no store to replay, a local label helper may combine primitive
// arguments or read an own scalar of this rule. Neither an arbitrary call
// nor a coercion of an object is justified by the absence of stores.
function isSafeLabelCall(
  label: NodePath<t.Node>,
  data: ReturnType<typeof ruleData>,
  binding: Binding,
  shape: RuleAllocation
) {
  if (!label.isCallExpression()) return false;
  const callee = label.get("callee");
  if (!callee.isIdentifier()) return false;
  const body = ruleFunctionReturn(data(callee));
  if (!body) return false;
  const { fn, result } = body;
  if (
    !fn.params.every((param) => t.isIdentifier(param)) ||
    !label
      .get("arguments")
      .every((arg) => arg.isExpression() && data(arg) === "scalar")
  )
    return false;

  if (t.isMemberExpression(result) && t.isIdentifier(result.object)) {
    const key = staticPropertyName(result.property, result.computed);
    return (
      key !== null &&
      shape.get(key) === "scalar" &&
      binding.referencePaths.some((ref) => ref.node === result.object)
    );
  }
  const primitive = (node: t.Node): boolean =>
    (t.isExpression(node) && isSupportedStaticCssPrimitiveLiteral(node)) ||
    (t.isIdentifier(node) &&
      fn.params.some((param) => t.isIdentifier(param, { name: node.name }))) ||
    (t.isTemplateLiteral(node) && node.expressions.every(primitive)) ||
    (t.isBinaryExpression(node, { operator: "+" }) &&
      primitive(node.left) &&
      primitive(node.right));
  return primitive(result);
}

/** Check every evaluated operand, retaining only reads in the style input. */
function replayableRuleInputs(
  call: NodePath<t.CallExpression>,
  analysis: ReplayAnalysis,
  program: ProgramScope
) {
  const seen = new Set<t.Node>();
  const data = ruleData(analysis, program, seen);
  const { rule, others: labels } = ruleOperands(call);
  if (!rule || !data(rule)) return null;
  const reads = new Set(seen);
  return labels.every(data) ? reads : null;
}

// For a failed data proof, check the eager operands, including selected
// branches. A standalone scalar snapshot may belong to the existing
// publication scheduler. A copied allocation or invocation needs proof.
function needsRuleProof(
  path: NodePath<t.Node>,
  analysis: ReplayAnalysis
): boolean {
  if (path.isObjectExpression() || path.isArrayExpression()) return true;
  // Copying a read of an imported member can invoke a getter in both phases.
  if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
    const member: NodePath<t.MemberExpression | t.OptionalMemberExpression> =
      path;
    if (getModuleReference(member.get("object"))?.kind === "import")
      return true;
  }
  const plan = analysis.branches.plan(path);
  return (
    plan.operation === "call" ||
    plan.operands.some(({ path: operand }) => needsRuleProof(operand, analysis))
  );
}

type RuleReadPlan =
  | { kind: "none" }
  | { kind: "replay"; writes: DataWrite[] }
  | { kind: "unknown" };

const unknownRuleRead = { kind: "unknown" } as const;

/** Inspect writes through private aliases up to this exact observation. The
 * statement itself is replayed, so replacement of a slot and mutation of the
 * object in that slot retain their distinct JS semantics. */
function precedingRuleWrites(
  binding: Binding,
  read: NodePath<t.Identifier | t.JSXIdentifier>,
  site: ReturnType<typeof ruleReadSite>,
  published: WeakSet<t.Node>,
  analysis: ReplayAnalysis,
  data: ReturnType<typeof ruleData>
): RuleReadPlan {
  const declaration = binding.path;
  if (!declaration.isVariableDeclarator()) return unknownRuleRead;
  const program = ruleScope(declaration.parentPath);
  const init = declaration.get("init");
  if (
    !program ||
    (program.isBlockStatement() &&
      program !== read.getFunctionParent()?.get("body")) ||
    !binding.constant ||
    !init.isExpression()
  )
    return unknownRuleRead;
  const fields = bindingData(binding, init, analysis, data);
  if (!(fields instanceof RuleAllocation)) return unknownRuleRead;

  let exported = false;
  const writes: DataWrite[] = [];
  const otherUses: NodePath[] = [];
  // Follow the allocation in both directions. A consumer of a copy can
  // observe a later store through the original, and vice versa.
  const aliases = new Set([binding]);
  const replacements = new Map<Binding, RuleAllocation>();
  const reachable = new Set([fields]);
  for (const object of reachable) {
    if (object.owner) aliases.add(object.owner);
    for (const owner of object.projections) aliases.add(owner);
    for (const field of object.values())
      if (field instanceof RuleAllocation) reachable.add(field);
  }
  for (const receiver of aliases) {
    if (!receiver.path.isVariableDeclarator()) return unknownRuleRead;
    const initializer = receiver.path.get("init");
    const shape =
      replacements.get(receiver) ??
      (initializer.isExpression() &&
        bindingData(receiver, initializer, analysis, data));
    if (!(shape instanceof RuleAllocation)) return unknownRuleRead;
    for (const reference of receiver.referencePaths) {
      if (!isRuntimeSourceReference(reference)) continue;
      if (
        reference.isExportNamedDeclaration() ||
        reference.parentPath?.isExportSpecifier()
      ) {
        exported = true;
        continue;
      }
      if (
        reference.node === read.node ||
        published.has(reference.node) ||
        analysis.branches.isUnexecuted(reference)
      )
        continue;

      // A runtime reader need not execute in the declaration's frame.
      // Resolve its own-data path without treating it as an eager access.
      const { slot, observed, invocation } = ruleAccess(
        reference,
        shape,
        analysis
      );
      const store = slot.parentPath;
      const owner = store?.parentPath;
      if (
        !slot.isMemberExpression() ||
        !store?.isAssignmentExpression() ||
        store.node.left !== slot.node ||
        !(
          (owner?.isExpressionStatement() && owner.parentPath === program) ||
          (owner?.isVariableDeclarator() &&
            owner.parentPath.isVariableDeclaration({ kind: "const" }) &&
            owner.parentPath.parentPath === program)
        )
      ) {
        if (ruleReadSite(reference, analysis)?.isCallExpression()) continue;
        // A scalar read cannot leak the containing allocation. A shallow
        // spread can still hand out any nested allocation.
        if (observed === "scalar" && !isWriteTarget(slot) && !invocation)
          continue;
        if (
          observed === "opaque" &&
          ruleAlias(slot)?.referencePaths.every(
            (ref) =>
              ref.isExportNamedDeclaration() ||
              ref.parentPath?.isExportSpecifier()
          )
        )
          continue;
        const spread =
          store?.isSpreadElement() &&
          (owner?.isObjectExpression() || owner?.isArrayExpression());
        if (
          spread &&
          observed instanceof RuleAllocation &&
          [...observed.values()].every((item) => item === "scalar")
        )
          continue;
        const holder = spread
          ? owner
          : store?.isArrayExpression()
            ? store
            : store?.isObjectProperty() &&
                slot.key === "value" &&
                owner?.isObjectExpression()
              ? owner
              : slot;
        if (
          observed instanceof RuleAllocation &&
          receiver.path.isVariableDeclarator() &&
          reference.isIdentifier() &&
          initializationDominatesRead(receiver.path, reference)
        ) {
          let input = holder;
          while (
            input.parentPath &&
            analysis.branches.result(input.parentPath) === input
          )
            input = input.parentPath;
          const alias = ruleAlias(input);
          if (
            alias &&
            (alias.referenced ||
              (alias.path.parentPath?.isVariableDeclaration() &&
                alias.path.parentPath.node.declarations.length === 1))
          ) {
            aliases.add(alias);
            continue;
          }
          const pattern = ruleDeclaration(input);
          if (pattern && !t.isIdentifier(pattern.node.id)) {
            const source = data(input);
            if (!(source instanceof RuleAllocation)) return unknownRuleRead;
            const projections = ruleProjections(
              pattern,
              source,
              analysis,
              data
            );
            if (!projections) return unknownRuleRead;
            for (const [local, value] of projections) {
              if (value instanceof RuleAllocation) aliases.add(local);
              else if (value !== "scalar") return unknownRuleRead;
            }
            continue;
          }
        }
        otherUses.push(reference);
        continue;
      }
      // The written allocation may predate a container holding it. Both
      // the receiver and the final container must exist at their own reads.
      if (
        !site ||
        !reference.isIdentifier() ||
        !initializationDominatesRead(receiver.path, reference) ||
        !initializationDominatesRead(declaration, read) ||
        store.node.end == null ||
        read.node.start == null
      )
        return unknownRuleRead;
      if (store.node.end > read.node.start) continue;
      const replacement = data(store.get("right"));
      if (
        !observed ||
        store.node.operator !== "=" ||
        !ownDataLiteral(store.node.right) ||
        !preservesRuleSlots(observed, replacement)
      )
        return unknownRuleRead;
      if (owner.isVariableDeclarator()) {
        const id = owner.get("id");
        const sibling = id.isIdentifier() && id.scope.getBinding(id.node.name);
        if (!sibling || sibling.path !== owner) return unknownRuleRead;
        // Assignment returns the exact new allocation. Only this alias,
        // not an earlier copy of the displaced value, observes later stores.
        if (replacement instanceof RuleAllocation) {
          replacements.set(sibling, replacement);
          aliases.add(sibling);
        }
        writes.push(sibling);
      } else {
        if (receiver !== binding) writes.push(receiver);
        writes.push(owner);
      }
    }
  }
  // The absence of a top-level store does not close a captured rule. A Get
  // on a different binding can activate a lexical write to this allocation.
  let dynamicScope: boolean | undefined;
  const dynamic = () =>
    (dynamicScope ??= hasDynamicScope(
      program.scope.getProgramParent().path as NodePath<t.Program>
    ));
  if (writes.length && dynamic()) return unknownRuleRead;
  const snapshot = site?.isVariableDeclarator()
    ? site
    : site?.key === "init" && site.parentPath.isVariableDeclarator()
      ? site.parentPath
      : undefined;
  for (const reference of otherUses) {
    const use = reference.parentPath;
    if (
      snapshot &&
      reference.isIdentifier() &&
      initializationDominatesRead(snapshot, reference)
    )
      continue;
    const store = use?.parentPath;
    if (
      use?.isMemberExpression() &&
      reference.key === "object" &&
      store?.isAssignmentExpression() &&
      use.key === "left" &&
      store.getFunctionParent()?.isObjectMethod({ kind: "get" })
    ) {
      const key = staticPropertyName(use.node.property, use.node.computed);
      const receiver =
        reference.isIdentifier() &&
        reference.scope.getBinding(reference.node.name);
      if (
        key === null ||
        !site ||
        !fields.has(key) ||
        !receiver ||
        ruleDataBinding(receiver) !== binding ||
        store.node.operator !== "=" ||
        !isPrimitiveLiteral(store.node.right) ||
        dynamic()
      )
        return unknownRuleRead;
      const projected = getterRuleWrites(store, binding, read, analysis);
      if (!projected) return unknownRuleRead;
      writes.push(...projected);
      continue;
    }
    return unknownRuleRead;
  }
  if (!writes.length) return { kind: "none" };
  return exported ? unknownRuleRead : { kind: "replay", writes };
}

function localAlias(
  value: NodePath<t.Node>,
  allowExport = false
): Binding | undefined {
  const declaration = value.parentPath;
  if (
    !declaration?.isVariableDeclarator() ||
    value.key !== "init" ||
    !declaration.parentPath.isVariableDeclaration({ kind: "const" })
  )
    return;
  const owner = declaration.parentPath.parentPath;
  if (
    !owner.isProgram() &&
    !(
      allowExport &&
      owner.isExportNamedDeclaration() &&
      owner.parentPath.isProgram()
    )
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
  let replayableInputs: Set<t.Node> | null | undefined;
  const ruleReads = new Set<t.Node>();
  const getterWrites: ProjectedRuleWrite[] = [];
  const orderedSnapshots = new Set<t.Node>();
  let runtimeBinding: Binding | undefined;
  let repeatedInitializer: Binding | undefined;

  // A proved invocation has no intervening effects between its arguments.
  // Its style argument owns one snapshot per allocation. Other reads in
  // that call can share it, but a captured initializer has its own cutoff.
  const observedAtCall = new Set<Binding>();
  const data = ruleData(analysis, program);
  const planRuleRead = (
    input: Binding,
    read: NodePath<t.Identifier | t.JSXIdentifier>,
    call: NodePath<t.CallExpression>,
    site: ReturnType<typeof ruleReadSite>
  ): DataWrite[] | null => {
    const binding = ruleDataBinding(input);
    if (!binding) return null;
    const immediate = isInside(read, call);
    if (site === call) ruleReads.add(read.node);
    if (immediate && observedAtCall.has(binding)) return [];

    if (!binding.path.isVariableDeclarator()) return [];
    const init = binding.path.get("init");
    // A primitive copied into a local is fixed at that declarator. Its
    // initializer is visited separately, even through a chain of aliases.
    if (!binding.constant && input !== binding) return [];
    const value = init.isExpression()
      ? bindingData(binding, init, analysis, data)
      : "scalar";
    if (value === "scalar" && !binding.constant) {
      if (!immediate) {
        const snapshot = read.findParent((parent) =>
          parent.isVariableDeclarator()
        );
        if (snapshot) orderedSnapshots.add(snapshot.node);
      }
      return scalarWrites(binding, read);
    }
    if (!init.isExpression()) return input === binding ? [] : null;
    const id = binding.path.get("id");
    // A factory result is not literal data. Its projection must prove the
    // complete pattern before we attempt ordinary allocation analysis.
    if (
      id.isObjectPattern() &&
      init.isCallExpression() &&
      input === binding &&
      isRuleFactoryRead(binding, init, read)
    )
      return [];
    if (!id.isIdentifier()) {
      const { invocation, members } = ruleAccessPath(read);
      if (invocation && !members.length && data(invocation) !== "scalar")
        return null;
    }
    if (
      id.isIdentifier() &&
      input === binding &&
      isRuleFactoryRead(binding, init, read)
    )
      return [];
    if (
      !value &&
      (!id.isIdentifier() ||
        init.isIdentifier() ||
        needsRuleProof(init, analysis))
    ) {
      repeatedInitializer ??= input;
      return null;
    }
    // A conditional with several possible allocations has no single store
    // target. It can still be copied if none of the alternatives can change.
    if (value === "choice") {
      const root = program.path;
      if (
        !root.isProgram() ||
        analyzeAliasedStaticCssEvalBindingMutation(root, binding, {
          branchResult: analysis.branches.result,
          skippedPatternDefaults: analysis.skippedDefaults,
          callResultProof: analysis.artifactResult
        }).kind !== "proved-unmodified"
      )
        return null;
    }
    if (!(value instanceof RuleAllocation)) return [];
    const plan = precedingRuleWrites(
      binding,
      read,
      site === call || site?.isVariableDeclarator() ? site : undefined,
      getState(program).publishedRuleReads,
      analysis,
      data
    );
    if (plan.kind === "unknown") {
      // A local allocation can also be returned by the enclosing function.
      // Preserve the existing copy when no alias can mutate it.
      const root = program.path;
      if (
        read.getFunctionParent() &&
        binding.path.getFunctionParent() === read.getFunctionParent() &&
        root.isProgram() &&
        analyzeAliasedStaticCssEvalBindingMutation(root, binding, {
          branchResult: analysis.branches.result,
          skippedPatternDefaults: analysis.skippedDefaults,
          callResultProof: analysis.artifactResult
        }).kind === "proved-unmodified"
      )
        return [];
      return null;
    }
    if (plan.kind === "none" && immediate && !read.getFunctionParent()) {
      // No store to replay. Validate the local observation and the debug
      // label, without requiring independent operands to be private data.
      const { rule, others: labels } = ruleOperands(call);
      if (
        !labels.every(
          (label) =>
            data(label) ||
            (isStockCss(consumer) &&
              label.key === 1 &&
              isSafeLabelCall(label, data, binding, value))
        )
      )
        return null;
      if (rule && isInside(read, rule)) {
        const { invocation, observed } = ruleAccess(read, value, analysis);
        if (!observed) return null;
        if (site !== call && (!invocation || data(invocation) !== "scalar"))
          return null;
      }
    }
    if (plan.kind === "replay") {
      if (replayableInputs === undefined)
        replayableInputs = replayableRuleInputs(call, analysis, program);
      // The style can also select a write through a destructuring alias
      // that is absent from the arguments. Its declaration owns that read.
      if (
        !replayableInputs ||
        (!replayableInputs.has(read.node) &&
          !(
            site?.isVariableDeclarator() &&
            !t.isIdentifier(site.node.id) &&
            orderedSnapshots.has(site.node)
          ))
      )
        return null;
      if (site === call) observedAtCall.add(binding);
    }
    if (site?.isVariableDeclarator()) orderedSnapshots.add(site.node);
    if (plan.kind === "none") return [];

    // A store in a declarator is an ordering boundary just like a standalone
    // assignment, including for snapshots discovered later.
    for (const write of plan.writes)
      if ("identifier" in write) orderedSnapshots.add(write.path.node);
    return plan.writes;
  };

  const collect = (
    binding: Binding,
    read?: NodePath<t.Identifier | t.JSXIdentifier>
  ) => {
    if (read && !isRuntimeSourceReference(read)) return;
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
    // An inline rule has no copied declarator to trigger importedRuleMember.
    // A receiver call can hand the live import to code left in the app.
    if (
      read &&
      binding.path.isImportSpecifier() &&
      root.isImportDeclaration() &&
      /^\.{1,2}\//.test(root.node.source.value) &&
      path.isCallExpression() &&
      isStockCss(getModuleReference(path.get("callee"))) &&
      ruleReadSite(read, analysis) === path &&
      ruleAccessPath(read).members.length &&
      binding.referencePaths.some((ref) => {
        const { members, invocation } = ruleAccessPath(ref);
        return members.length > 0 && !!invocation;
      })
    )
      runtimeBinding ??= binding;
    const selected = selects(root);
    const visitKey = selected ? binding.path.node : root.node;
    if (
      read &&
      binding.path.isVariableDeclarator() &&
      root.isVariableDeclaration() &&
      ruleScope(root) &&
      (!root.getFunctionParent() ||
        root.getFunctionParent() === path.getFunctionParent())
    ) {
      if (consumer === undefined)
        consumer = path.isCallExpression()
          ? getModuleReference(path.get("callee"))
          : null;
      const commonJsCall = consumer?.kind === "require";
      const site = ruleReadSite(read, analysis);
      // The CommonJS writer only tracks a simple object's own fields.
      // A destructuring read also needs the identity of the selected slot.
      const projection =
        !t.isIdentifier(binding.path.node.id) ||
        (site?.isVariableDeclarator() && !t.isIdentifier(site.node.id));
      const owner =
        (selected || commonJsCall) && !projection
          ? capturedDataOwner(binding, analysis)
          : undefined;
      let writes: DataWrite[] | null = [];
      if (
        commonJsCall &&
        owner?.path.isVariableDeclarator() &&
        ruleArgument(consumer) !== undefined
      ) {
        const init = owner.path.get("init");
        if (init.isObjectExpression() && !data(init)) {
          repeatedInitializer ??= owner;
          runtimeBinding ??= owner;
        }
      }
      if (
        owner &&
        root.isVariableDeclaration({ kind: "const" }) &&
        root.parentPath.isProgram() &&
        (commonJsCall || isCompoundBuiltinCommonJs(getRoot(owner.path)))
      ) {
        writes = precedingOwnDataWrites(
          owner,
          getRoot(owner.path),
          read,
          path,
          analysis
        );
        if (site?.isVariableDeclarator()) orderedSnapshots.add(site.node);
      } else if (
        path.isCallExpression() &&
        (((consumer?.kind === "import" ||
          (commonJsCall && !getModuleReference(read))) &&
          ruleArgument(consumer) !== undefined) ||
          (ruleOperands(path).recipe &&
            (site === path || site?.isVariableDeclarator()))) &&
        (!binding.constant || !ruleAlias(read)) &&
        !isWriteTarget(read.parentPath)
      ) {
        writes = planRuleRead(binding, read, path, site);
      }
      if (!writes) runtimeBinding ??= owner ?? binding;
      else
        for (const write of writes) {
          if ("identifier" in write) collect(write);
          else if ("at" in write) getterWrites.push(write);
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
    getterWrites,
    orderedSnapshots,
    declarations,
    bindings,
    branches,
    runtimeBinding,
    repeatedInitializer,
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
  if (plan.runtimeBinding && plan.runtimeBinding === plan.repeatedInitializer)
    throw path.buildCodeFrameError(
      `Cannot extract a call that captures runtime binding ${plan.runtimeBinding.identifier.name}. Its initializer cannot be safely repeated in the CSS module and application.`
    );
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
  for (const snapshot of plan.orderedSnapshots)
    state.orderedSnapshots.add(snapshot);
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
  // Parameter binding precedes the straight-line body. Several Gets inside
  // one call can therefore have the same module statement as their destination.
  plan.getterWrites.sort(
    (a, b) =>
      a.at.node.start! - b.at.node.start! || a.access.start! - b.access.start!
  );
  for (const { at, access, store, target } of plan.getterWrites) {
    const prior = state.getterStores.get(at.node) ?? new Set<t.Node>();
    if (prior.has(access)) continue;
    const lhs = store.node.left;
    if (!t.isMemberExpression(lhs))
      throw new Error("Expected a getter field write");
    const write = t.expressionStatement(
      t.assignmentExpression(
        "=",
        t.memberExpression(target.identifier, lhs.property, lhs.computed),
        store.node.right
      )
    );
    write.start = at.node.start;
    write.end = at.node.end;
    state.writeStatements.add(write);
    published.push(write);
    prior.add(access);
    state.getterStores.set(at.node, prior);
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
      (compoundDeclarations.has(node) ||
        state.writeStatements.has(node) ||
        (t.isVariableDeclaration(node) &&
          node.declarations.some((decl) =>
            state.orderedSnapshots.has(decl)
          ))) &&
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
