import {
  NodePath,
  type PluginObj,
  types as t,
  transformFromAstSync
} from "@babel/core";
import { isWriteTarget, referencesModuleExport } from "../commonjs/bindings.js";
import { initializationDominatesRead } from "../extractionCalls/evaluation.js";
import {
  selectObjectLiteralMember,
  staticPropertyName
} from "../staticCssEval/propertySelection.js";
import { isSupportedStaticCssPrimitiveLiteral } from "../staticCssEval/sameFile/primitives.js";
import { getStaticCssEvalConstBindingInitExpression } from "../staticCssEval/sameFile/shapes.js";
import type { PluginState, ProgramScope } from "../types.js";
import { cloneExtractionNodes } from "./extractionBindings.js";

// Check all uses from the allocation, including writes through sibling aliases.
// Each link must lead to an earlier const declarator, which also rules out cycles.
function ruleAllocation(read: NodePath<t.Identifier>) {
  for (;;) {
    const binding = read.scope.getBinding(read.node.name);
    if (
      !binding?.constant ||
      binding.kind !== "const" ||
      !binding.path.isVariableDeclarator() ||
      !t.isIdentifier(binding.path.node.id) ||
      !initializationDominatesRead(binding.path, read)
    )
      return;
    const init = binding.path.get("init");
    if (init.isObjectExpression()) return { binding, init: init.node };
    if (!init.isIdentifier()) return;
    read = init;
  }
}

// Work only on the sidecar that extraction already proved and ordered. The
// same allocation can also be read as JS (including a quoted lookup). Keep
// that object and its stores intact and take a CSS snapshot at each call.
function capturedRule(
  argument: NodePath<t.Identifier>,
  styles: ReadonlySet<t.Node>
) {
  const allocation = ruleAllocation(argument);
  if (!allocation) return;
  const { binding, init } = allocation;

  // Project only a fixed set of own data slots. An escape, a replacement
  // of a nested object or an ambiguous write invalidates the whole shape.
  const aliases = new Set([binding]);
  for (const owner of aliases) {
    for (const ref of owner.referencePaths) {
      if (styles.has(ref.node)) continue;
      const use = ref.parentPath;
      if (
        use?.isVariableDeclarator() &&
        ref.key === "init" &&
        t.isIdentifier(use.node.id)
      ) {
        const alias = use.scope.getBinding(use.node.id.name);
        if (
          !alias?.constant ||
          getStaticCssEvalConstBindingInitExpression(alias) !== ref.node
        )
          return;
        aliases.add(alias);
        continue;
      }
      if (!use?.isMemberExpression() || ref.key !== "object") return;
      const key = staticPropertyName(use.node.property, use.node.computed);
      if (key === null) return;
      const field = selectObjectLiteralMember(init, key, true);
      if (
        field.kind !== "property" ||
        !t.isObjectProperty(field.property) ||
        t.isObjectExpression(field.property.value)
      )
        return;
      if (!isWriteTarget(use)) continue;
      const store = use.parentPath;
      if (
        !store.isAssignmentExpression({ operator: "=" }) ||
        !isSupportedStaticCssPrimitiveLiteral(store.node.right) ||
        use.node.computed !== t.isStringLiteral(field.property.key)
      )
        return;
    }
  }
  return snapshot(init, argument.node);
}

function snapshot(
  shape: t.ObjectExpression,
  source: t.Expression
): t.ObjectExpression | undefined {
  const fields: t.ObjectProperty[] = [];
  const names = new Set<string>();
  for (const field of shape.properties) {
    if (!t.isObjectProperty(field) || field.computed) return;
    const key = field.key;
    if (!t.isIdentifier(key) && !t.isStringLiteral(key)) return;
    const name = t.isIdentifier(key) ? key.name : key.value;
    if (name === "__proto__" || names.has(name)) return;
    names.add(name);
    // Match the initializer's quotedness so esbuild selects the actual JS slot.
    const read = t.memberExpression(
      t.cloneNode(source),
      t.cloneNode(key),
      t.isStringLiteral(key)
    );
    const value = t.isObjectExpression(field.value)
      ? snapshot(field.value, read)
      : read;
    if (!value) return;
    fields.push(t.objectProperty(t.cloneNode(key), value));
  }
  return t.objectExpression(fields);
}

// CSS keys are data even when the same spelling is a mangled JS property.
// An identifier in a computed key also survives esbuild's mangleQuoted.
function preserveCssKeys(): PluginObj {
  return {
    visitor: {
      Program(program) {
        const keys = new Map<string, t.Identifier>();
        function protect(node: t.Node | null | undefined) {
          if (t.isArrayExpression(node)) {
            node.elements.forEach(protect);
            return;
          }
          if (!t.isObjectExpression(node)) return;
          for (const property of node.properties) {
            if (t.isSpreadElement(property)) {
              protect(property.argument);
              continue;
            }
            if (!t.isObjectProperty(property)) continue;
            // Only descend into literal style data. Leave value expressions
            // (including member reads and arguments to helpers) to esbuild.
            protect(property.value);
            const { key, computed } = property;
            const name = t.isStringLiteral(key)
              ? key.value
              : !computed && t.isIdentifier(key)
                ? key.name
                : undefined;
            if (name === undefined || name === "__proto__") continue;
            let id = keys.get(name);
            if (!id) {
              id = program.scope.generateUidIdentifier("cssKey");
              program.scope.push({
                id,
                init: t.stringLiteral(name),
                kind: "const"
              });
              keys.set(name, id);
            }
            property.key = t.cloneNode(id);
            property.computed = true;
            property.shorthand = false;
          }
        }
        const captures = new Map<t.Node, NodePath<t.Identifier>>();
        // Only collect rule operands. Leave JavaScript values, member reads
        // and arguments to helpers under esbuild's property selection.
        function collect(rule: NodePath<t.Node>) {
          if (rule.isIdentifier()) captures.set(rule.node, rule);
          else if (rule.isArrayExpression()) {
            for (const item of rule.get("elements"))
              if (item.isExpression()) collect(item);
          } else if (rule.isObjectExpression()) {
            for (const field of rule.get("properties"))
              if (field.isSpreadElement()) collect(field.get("argument"));
          }
        }
        program.traverse({
          CallExpression(call) {
            if (
              !referencesModuleExport(
                call.get("callee"),
                "@mincho-js/css",
                "css"
              )
            )
              return;
            const rule = call.get("arguments")[0];
            if (!rule) return;
            collect(rule);
            protect(rule.node);
          }
        });
        // Resolve every use before replacing any reference in the binding.
        const styles = new Set(captures.keys());
        const snapshots = new Map<NodePath, t.ObjectExpression>();
        for (const argument of captures.values()) {
          const rule = capturedRule(argument, styles);
          if (rule) snapshots.set(argument, rule);
        }
        for (const [argument, rule] of snapshots) {
          protect(rule);
          argument.replaceWith(rule);
        }
      }
    }
  };
}

export default function postprocess(
  path: NodePath<t.Node>,
  state: PluginState
) {
  const programParent = path.scope as ProgramScope;

  // Use transformFromAstSync instead of generator
  const program = t.program(cloneExtractionNodes(programParent));
  const result = transformFromAstSync(program, "", {
    plugins: state.opts.preserveCssKeys ? [preserveCssKeys] : [],
    ast: false,
    code: true
  });

  const cssExtract = result?.code || "";

  state.opts.result = [programParent.minchoData.cssFile, cssExtract];
}
