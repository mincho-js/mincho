import { types as t, type NodePath } from "@babel/core";

// A lexical primitive counter or trace may observe a key or default at run
// time. Its update cannot change the delivered slot or expose either object.
export function isClosedScalarWrite(statement: NodePath<t.Statement>): boolean {
  if (!statement.isExpressionStatement()) return false;
  const op = statement.get("expression");
  const ref = op.isUpdateExpression()
    ? op.get("argument")
    : op.isAssignmentExpression()
      ? op.get("left")
      : undefined;
  if (!ref?.isIdentifier()) return false;
  const binding = ref.scope.getBinding(ref.node.name);
  return (
    !!binding?.path.isVariableDeclarator() &&
    binding.kind === "let" &&
    binding.constantViolations.some((write) => write.node === op.node) &&
    (t.isStringLiteral(binding.path.node.init) ||
      t.isNumericLiteral(binding.path.node.init)) &&
    binding.constantViolations.every(
      (write) =>
        (write.isUpdateExpression() && t.isIdentifier(write.node.argument)) ||
        (write.isAssignmentExpression() &&
          t.isIdentifier(write.node.left) &&
          ["=", "+="].includes(write.node.operator) &&
          (t.isStringLiteral(write.node.right) ||
            t.isNumericLiteral(write.node.right)))
    )
  );
}

export function closedLocalReturn(call: NodePath<t.CallExpression>) {
  const callee = call.get("callee");
  if (!callee.isIdentifier()) return;
  const binding = callee.scope.getBinding(callee.node.name);
  const fn = binding?.path;
  if (
    !fn?.isFunctionDeclaration() ||
    !binding?.constant ||
    fn.node.async ||
    fn.node.generator
  )
    return;

  const statements = fn.get("body").get("body");
  const last = statements.at(-1);
  if (
    last?.isReturnStatement() &&
    statements.slice(0, -1).every(isClosedScalarWrite)
  )
    return { fn, value: last.get("argument") };
}

export function closedPatternKey(path: NodePath<t.Node>) {
  if (!path.isCallExpression() || path.node.arguments.length) return;
  const result = closedLocalReturn(path);
  if (
    !result ||
    result.fn.node.params.length ||
    !result.fn.parentPath.isProgram({ sourceType: "module" })
  )
    return;
  const { value } = result;
  if (value?.isStringLiteral() || value?.isNumericLiteral())
    return String(value.node.value);
}
