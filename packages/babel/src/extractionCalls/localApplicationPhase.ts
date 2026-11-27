import { type NodePath, types as t } from "@babel/core";
import type { Binding } from "@babel/traverse";
import { referencesModuleExport } from "../commonjs/bindings.js";
import { isPossibleDirectEvalCallee } from "../optimizations/dynamicScope.js";
import { collectRuntimeSourceEvidence } from "../optimizations/runtimeSourceReference.js";
import {
  planExtractionBindings,
  protectApplicationRoots
} from "../transforms/extractionBindings.js";
import { isIgnoredExtractionCall } from "../transforms/extractionPublication.js";
import type { ProgramScope } from "../types.js";
import {
  isInsideExtractCallsImplementation,
  isRegisteredExtractionReference,
  retainRuntimeInvocation
} from "./index.js";
import type { PreparedExtractCalls } from "./types.js";

function moduleStatement(path: NodePath<t.Node>) {
  return (
    path.parentPath?.isProgram() ||
    (path.parentPath?.isExportNamedDeclaration() &&
      path.parentPath.parentPath?.isProgram())
  );
}

function literal(node: t.Node | null | undefined) {
  if (
    t.isStringLiteral(node) ||
    t.isBooleanLiteral(node) ||
    (t.isNumericLiteral(node) && Number.isFinite(node.value))
  )
    return node.value;
  if (t.isNullLiteral(node)) return null;
}

// This is a positive ordinary-runtime proof for a local write and dependent
// identity read, not an inference about an imported function or CSS factory.
function findLocalApplicationPhase(
  program: NodePath<t.Program>,
  localBindings: readonly string[]
) {
  if (
    !localBindings.length ||
    program.node.sourceType !== "module" ||
    program.node.interpreter ||
    program.node.directives.length ||
    program.node.body.some(
      (statement) =>
        (t.isExportAllDeclaration(statement) && !!statement.source) ||
        (t.isExportNamedDeclaration(statement) && !!statement.source) ||
        (t.isImportDeclaration(statement) &&
          (statement.source.value !== "@mincho-js/css" ||
            statement.attributes?.length ||
            statement.assertions?.length))
    )
  )
    return;

  const evidence = collectRuntimeSourceEvidence(program);
  if (!evidence.bindingsCurrent || evidence.hasGlobalEval) return;
  const writers = new Map<
    Binding,
    { cell: Binding; declaration: t.VariableDeclaration }
  >();
  const readers = new Set<Binding>();
  for (const name of localBindings) {
    const binding = program.scope.getOwnBinding(name);
    const fn = binding?.path;
    if (
      !binding?.constant ||
      !fn?.isFunctionDeclaration() ||
      !moduleStatement(fn) ||
      fn.node.async ||
      fn.node.generator ||
      fn.node.body.directives.length ||
      fn.node.body.body.length !== 1
    )
      continue;
    const ret = fn.get("body").get("body")[0];
    if (!ret?.isReturnStatement()) continue;
    const value = ret.get("argument");
    if (fn.node.params.length === 1) {
      const param = fn.node.params[0];
      if (
        t.isIdentifier(param) &&
        value.isIdentifier() &&
        value.scope.getBinding(value.node.name)?.identifier === param
      )
        readers.add(binding);
      continue;
    }
    if (
      fn.node.params.length ||
      !value.isAssignmentExpression({ operator: "=" })
    )
      continue;
    const left = value.get("left");
    if (!left.isIdentifier()) continue;
    const cell = left.scope.getBinding(left.node.name);
    const declaration = cell?.path.parentPath;
    if (
      !cell ||
      program.scope.getOwnBinding(left.node.name) !== cell ||
      !evidence.isExported(cell) ||
      cell.kind !== "let" ||
      !cell.path.isVariableDeclarator() ||
      cell.path.node.id !== cell.identifier ||
      !declaration?.isVariableDeclaration() ||
      declaration.node.declarations.length !== 1 ||
      cell.constantViolations.length !== 1 ||
      cell.constantViolations[0]?.node !== value.node
    )
      continue;
    const before = literal(cell.path.node.init);
    const after = literal(value.node.right);
    if (
      before !== undefined &&
      after !== undefined &&
      !Object.is(before, after)
    )
      writers.set(binding, { cell, declaration: declaration.node });
  }
  if (!writers.size) return;

  const calls = new Set<t.CallExpression>();
  const roots = new Set<t.Node>();
  const activated = new Set<Binding>();
  const pendingReads: {
    call: t.CallExpression;
    root: t.Node;
    cell: Binding;
  }[] = [];
  let unsupported = false;
  program.traverse({
    JSXElement() {
      unsupported = true;
    },
    JSXFragment() {
      unsupported = true;
    },
    MetaProperty() {
      unsupported = true;
    },
    ImportExpression() {
      unsupported = true;
    },
    CallExpression(call) {
      if (
        t.isImport(call.node.callee) ||
        t.isIdentifier(call.node.callee, { name: "require" }) ||
        isPossibleDirectEvalCallee(call.node.callee)
      ) {
        unsupported = true;
        return;
      }
      if (
        call.node.optional ||
        call.node.extra?.minchoEvaluationOwner ||
        isIgnoredExtractionCall(call)
      )
        return;
      const callee = call.get("callee");
      if (!callee.isIdentifier()) return;
      const binding = callee.scope.getBinding(callee.node.name);
      if (!binding) return;
      const parent = call.parentPath;
      let root: NodePath<t.Node> | undefined;
      if (parent?.isExpressionStatement() && moduleStatement(parent))
        root = parent;
      if (
        parent?.isVariableDeclarator() &&
        parent.node.init === call.node &&
        t.isIdentifier(parent.node.id) &&
        parent.parentPath.isVariableDeclaration() &&
        parent.parentPath.node.declarations.length === 1 &&
        moduleStatement(parent.parentPath)
      )
        root = parent.parentPath;
      if (!root) return;
      const writer = writers.get(binding);
      if (writer && call.node.arguments.length === 0) {
        calls.add(call.node);
        roots.add(root.node);
        roots.add(binding.path.node);
        roots.add(writer.declaration);
        activated.add(writer.cell);
      } else if (readers.has(binding) && call.node.arguments.length === 1) {
        const argument = call.get("arguments")[0];
        const cell =
          argument?.isIdentifier() &&
          argument.scope.getBinding(argument.node.name);
        if (cell) pendingReads.push({ call: call.node, root: root.node, cell });
      }
    }
  });
  if (unsupported || !activated.size) return;
  const paired = new Set<Binding>();
  for (const { call, root, cell } of pendingReads) {
    if (!activated.has(cell)) continue;
    calls.add(call);
    roots.add(root);
    paired.add(cell);
  }
  if (paired.size !== activated.size) return;

  return { calls, roots };
}

/** Read-only preview for the absence of a differently phased speculative view. */
export function hasLocalApplicationPattern(
  program: NodePath<t.Program>,
  bindings: readonly string[]
): boolean {
  if (!findLocalApplicationPhase(program, bindings)) return false;
  let css = false;
  program.traverse({
    CallExpression(call) {
      if (
        referencesModuleExport(
          call.get("callee"),
          "@mincho-js/css",
          "css",
          true
        ) &&
        call.node.arguments.length === 1 &&
        t.isObjectExpression(call.node.arguments[0])
      )
        css = true;
    }
  });
  return css;
}

export function retainLocalApplicationPhase(
  program: NodePath<t.Program>,
  prepared: PreparedExtractCalls | undefined
): boolean {
  const group =
    prepared && findLocalApplicationPhase(program, prepared.localBindings);
  if (!group) return false;
  const { calls, roots } = group;
  let unsupported = false;
  let independentCss = false;
  program.traverse({
    CallExpression(call) {
      if (
        calls.has(call.node) ||
        isIgnoredExtractionCall(call) ||
        isInsideExtractCallsImplementation(call)
      )
        return;
      const callee = call.get("callee");
      if (!isRegisteredExtractionReference(callee)) return;
      let plan: ReturnType<typeof planExtractionBindings>;
      try {
        plan = planExtractionBindings(call);
      } catch {
        unsupported = true;
        return;
      }
      const touches = (path: NodePath<t.Node>) =>
        roots.has(path.node) ||
        (path.isVariableDeclarator() && roots.has(path.parentPath.node));
      if (
        plan.bindings.some(({ path }) => touches(path)) ||
        plan.declarations.some(({ root }) => touches(root)) ||
        (plan.runtimeBinding && touches(plan.runtimeBinding.path))
      ) {
        // Do not reinterpret a genuine stylesheet dependency on application
        // state, or broaden existing rejection behavior.
        unsupported = true;
      } else if (
        !plan.runtimeBinding &&
        referencesModuleExport(callee, "@mincho-js/css", "css", true)
      ) {
        independentCss = true;
      }
    }
  });
  if (unsupported || !independentCss) return false;
  protectApplicationRoots(program.scope as ProgramScope, roots);
  for (const call of calls) retainRuntimeInvocation(call);
  return true;
}
