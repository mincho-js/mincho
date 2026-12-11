import { isSupportedStaticCssPrimitiveLiteral } from "../staticCssEval/sameFile/primitives.js";
import { types as t, type NodePath } from "@babel/core";
import type { Binding } from "@babel/traverse";
import type { ReplayAnalysis } from "../extractionCalls/replayAnalysis.js";
import {
  everyPatternNodeExpression,
  patternSelectionEnvironment
} from "../jsxCssProp/patternExpressions.js";
import {
  selectObjectLiteralMember,
  staticObjectMemberName,
  staticPropertyName
} from "../staticCssEval/propertySelection.js";
import {
  isClosedScalarWrite,
  closedLocalReturn,
  closedPatternKey
} from "../staticCssEval/closedLocalReturn.js";

export interface ProjectedRuleWrite {
  at: NodePath<t.ExpressionStatement>;
  access: t.Node;
  store: NodePath<t.AssignmentExpression>;
  target: Binding;
}

function privateDeclaration(path: NodePath<t.Node>): Binding | undefined {
  const id = path.isVariableDeclarator()
    ? path.get("id")
    : path.isFunctionDeclaration()
      ? path.get("id")
      : undefined;
  if (!id?.isIdentifier()) return;
  const binding = id.scope.getBinding(id.node.name);
  const statement = path.isVariableDeclarator() ? path.parentPath : path;
  if (
    binding?.constant &&
    binding.path === path &&
    statement.parentPath?.isProgram()
  )
    return binding;
}

function identityCall(value: NodePath<t.Node>) {
  const call = value.parentPath;
  if (
    !call?.isCallExpression() ||
    call.node.arguments.length !== 1 ||
    call.node.arguments[0] !== value.node
  )
    return;
  const returned = closedLocalReturn(call);
  if (!returned) return;
  const { fn, value: result } = returned;
  if (!fn || fn.node.params.length !== 1 || !t.isIdentifier(fn.node.params[0]))
    return;
  const param = fn.scope.getBinding(fn.node.params[0].name);
  if (
    param?.constant &&
    result?.isIdentifier() &&
    result.scope.getBinding(result.node.name) === param
  )
    return call;
}

/** Project a lexical getter store at its actual module activation. All uses of
 * the receiver must be accounted for, including uses which change its descriptor.
 * Only the literal store enters the sidecar; the application owns the Get. */
export function getterRuleWrites(
  store: NodePath<t.AssignmentExpression>,
  target: Binding,
  read: NodePath<t.Node>,
  analysis: ReplayAnalysis
): ProjectedRuleWrite[] | null {
  const getter = store.getFunctionParent();
  const object = getter?.parentPath;
  if (
    !getter?.isObjectMethod({ kind: "get" }) ||
    !object?.isObjectExpression() ||
    !object.parentPath.isVariableDeclarator() ||
    object.key !== "init"
  )
    return null;
  const holder = privateDeclaration(object.parentPath);
  const key = staticObjectMemberName(getter.node);
  if (
    !holder ||
    key === null ||
    read.getFunctionParent() ||
    read.node.start == null
  )
    return null;
  const cutoff = read.node.start;
  const slot = selectObjectLiteralMember(object.node, key);
  // Exclude methods or inherited accessors that could expose their receiver.
  if (
    slot.kind !== "property" ||
    slot.property !== getter.node ||
    !object.node.properties.every(
      (p) =>
        p === getter.node ||
        (t.isObjectProperty(p) &&
          !p.computed &&
          staticObjectMemberName(p) !== "__proto__" &&
          t.isExpression(p.value) &&
          isSupportedStaticCssPrimitiveLiteral(p.value))
    )
  )
    return null;

  const ownRead = (name: string) =>
    selectObjectLiteralMember(object.node, name).kind === "property";
  const program = target.scope.getProgramParent().path;
  if (!program.isProgram()) return null;
  const evidence = analysis.environment.localRealm?.observation;
  if (!evidence?.bindingsCurrent || evidence.hasGlobalEval) return null;
  const writes: ProjectedRuleWrite[] = [];
  const record = (at: NodePath<t.ExpressionStatement>, access: t.Node) => {
    if (
      at.node.end == null ||
      object.node.end == null ||
      at.node.start == null ||
      at.node.start < object.node.end ||
      access.start == null
    )
      return false;
    if (at.node.end <= cutoff) writes.push({ at, access, store, target });
    return true;
  };
  const calls = (
    fn: NodePath<t.FunctionDeclaration>,
    visit: (
      call: NodePath<t.CallExpression>,
      at: NodePath<t.ExpressionStatement>
    ) => boolean
  ) => {
    const binding = privateDeclaration(fn);
    return (
      !!binding &&
      !fn.node.async &&
      !fn.node.generator &&
      evidence.references(binding).every((ref) => {
        if (analysis.branches.isUnexecuted(ref)) return true;
        const call = ref.parentPath;
        if (!call?.isCallExpression() || ref.key !== "callee") return false;
        const at = call.parentPath;
        if (!at.isExpressionStatement() || at.parentPath !== program)
          return false;
        if (at.node.start != null && at.node.start >= cutoff) return true;
        return visit(call, at);
      })
    );
  };
  const directRead = (
    member: NodePath<t.MemberExpression | t.OptionalMemberExpression>
  ) => {
    const at = member.parentPath;
    if (!at.isExpressionStatement()) return false;
    if (at.parentPath === program) return record(at, member.node);
    const fn = member.getFunctionParent();
    if (!fn?.isFunctionDeclaration() || at.parentPath !== fn.get("body"))
      return false;
    return calls(
      fn,
      (_call, site) =>
        fn
          .get("body")
          .get("body")
          .every((stmt) => stmt.isExpressionStatement()) &&
        record(site, member.node)
    );
  };
  const defaultRead = (value: NodePath<t.Node>) => {
    const fallback = value.parentPath;
    if (!fallback?.isAssignmentPattern() || value.key !== "right") return false;
    const left = fallback.get("left");
    if (!left.isObjectPattern() || left.node.properties.length !== 1)
      return false;
    const [property] = left.node.properties;
    if (!t.isObjectProperty(property) || !t.isIdentifier(property.value))
      return false;
    const name = staticObjectMemberName(property);
    if (name === null || !ownRead(name)) return false;
    const fn = fallback.getFunctionParent();
    if (!fn?.isFunctionDeclaration() || fn.node.params.length !== 1)
      return false;
    const param = fn.get("params")[0]!;
    if (param !== fallback && !fallback.findParent((p) => p === param))
      return false;
    return calls(fn, (call, at) => {
      const arg = call.get("arguments")[0];
      if (call.node.arguments.length > 1 || (arg && !arg.isExpression()))
        return false;
      let selected: boolean | undefined;
      everyPatternNodeExpression(
        param.node,
        () => true,
        arg?.node ?? t.unaryExpression("void", t.numericLiteral(0)),
        false,
        "",
        undefined,
        {
          ...patternSelectionEnvironment(program, analysis.environment),
          requireReplaySafety: false
        },
        {
          version: 0,
          defaultSelection(pattern, used) {
            if (pattern === fallback.node) selected = used;
          },
          closedKey: (path) =>
            closedPatternKey(param.get(path) as NodePath<t.Node>)
        }
      );
      return (
        selected === false ||
        (selected === true && (key !== name || record(at, fallback.node)))
      );
    });
  };

  const holders = new Set([holder]);
  for (const owner of holders) {
    for (const ref of evidence.references(owner)) {
      if (analysis.branches.isUnexecuted(ref)) continue;
      const use = ref.parentPath;
      if (!use) return null;
      if (use.isVariableDeclarator() && ref.key === "init") {
        const alias = privateDeclaration(use);
        if (!alias || alias.kind !== "const") return null;
        holders.add(alias);
      } else if (
        (use.isMemberExpression() || use.isOptionalMemberExpression()) &&
        ref.key === "object" &&
        use.parentPath.isExpressionStatement()
      ) {
        const name = staticPropertyName(use.node.property, use.node.computed);
        if (
          name === null ||
          !ownRead(name) ||
          (name === key && !directRead(use))
        )
          return null;
      } else if (!defaultRead(identityCall(ref) ?? ref)) return null;
    }
  }
  if (writes.length) {
    const body = getter.get("body").get("body");
    // Every normal completion executes the same store. The result cannot hand
    // out the private receiver, and other observable statements stay in source.
    if (
      !body.every(
        (stmt, index) =>
          (stmt.isExpressionStatement() &&
            stmt.node.expression === store.node) ||
          (index === body.length - 1 &&
            stmt.isReturnStatement() &&
            (!stmt.node.argument ||
              isSupportedStaticCssPrimitiveLiteral(stmt.node.argument))) ||
          isClosedScalarWrite(stmt)
      ) ||
      !body.some(
        (stmt) =>
          stmt.isExpressionStatement() && stmt.node.expression === store.node
      )
    )
      return null;
  }
  return writes;
}
