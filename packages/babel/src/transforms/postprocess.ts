import {
  NodePath,
  type PluginObj,
  types as t,
  transformFromAstSync
} from "@babel/core";
import type { Binding } from "@babel/traverse";
import { isWriteTarget, referencesModuleExport } from "../commonjs/bindings.js";
import { initializationDominatesRead } from "../extractionCalls/evaluation.js";
import {
  selectObjectLiteralMember,
  staticPropertyName
} from "../staticCssEval/propertySelection.js";
import { isSupportedStaticCssPrimitiveLiteral } from "../staticCssEval/sameFile/primitives.js";
import { getStaticCssEvalConstBindingInitExpression } from "../staticCssEval/sameFile/shapes.js";
import type { PluginOptions, PluginState, ProgramScope } from "../types.js";
import { cloneExtractionNodes } from "./extractionBindings.js";

// Resolve the allocation in the ordered sidecar, using each initializer's
// lexical scope. The identifier at the observation still supplies the value.
function allocation(read: NodePath<t.Identifier>) {
  const seen = new Set<Binding>();
  for (;;) {
    const binding = read.scope.getBinding(read.node.name);
    if (
      !binding?.constant ||
      seen.has(binding) ||
      !binding.path.isVariableDeclarator() ||
      !getStaticCssEvalConstBindingInitExpression(binding) ||
      !initializationDominatesRead(binding.path, read)
    )
      return;
    seen.add(binding);
    const init = binding.path.get("init");
    if (init.isObjectExpression() || init.isArrayExpression())
      return { binding, init };
    if (!init.isIdentifier()) return;
    read = init;
  }
}

function scalarFields(shape: t.ObjectExpression) {
  return shape.properties.every(
    (field) =>
      t.isObjectProperty(field) &&
      t.isExpression(field.value) &&
      isSupportedStaticCssPrimitiveLiteral(field.value)
  );
}

// A saved spread has fresh own slots. Recover only the keys of a plain
// scalar source. Values must still be read from the copy, not its source.
function spreadShape(
  init: NodePath<t.ObjectExpression>,
  stable: (
    operand: NodePath<t.Identifier>,
    owner: Binding,
    shape: t.ObjectExpression
  ) => boolean
) {
  if (!init.node.properties.some((field) => t.isSpreadElement(field)))
    return init.node;
  const fields: t.ObjectExpression["properties"] = [];
  for (const field of init.get("properties")) {
    if (!field.isSpreadElement()) {
      fields.push(field.node);
      continue;
    }
    const operand = field.get("argument");
    if (operand.isObjectExpression() && scalarFields(operand.node)) {
      fields.push(...operand.node.properties);
      continue;
    }
    if (!operand.isIdentifier()) return;
    const source = allocation(operand);
    if (
      !source?.init.isObjectExpression() ||
      !scalarFields(source.init.node) ||
      !stable(operand, source.binding, source.init.node)
    )
      return;
    fields.push(...source.init.node.properties);
  }
  return t.objectExpression(fields);
}

// A nested object can only be traversed through known own slots. In
// particular, knowing the old initializer does not prove a replacement.
function stableMember(
  ref: NodePath,
  shape: t.ObjectExpression,
  sameSlot: (name: string) => boolean
): boolean {
  const use = ref.parentPath;
  if (!use?.isMemberExpression() || ref.key !== "object") return false;
  const key = staticPropertyName(use.node.property, use.node.computed);
  if (key === null) return false;
  const field = selectObjectLiteralMember(shape, key, true);
  if (field.kind !== "property" || !t.isObjectProperty(field.property))
    return false;
  const quoted = t.isStringLiteral(field.property.key);
  if (t.isObjectExpression(field.property.value))
    return (
      (use.node.computed === quoted || sameSlot(key)) &&
      stableMember(use, field.property.value, sameSlot)
    );
  if (!isWriteTarget(use)) return true;
  const store = use.parentPath;
  return (
    store.isAssignmentExpression({ operator: "=" }) &&
    isSupportedStaticCssPrimitiveLiteral(store.node.right) &&
    (use.node.computed === quoted || sameSlot(key))
  );
}

// Check all aliases of the allocation, including siblings of the operand.
// A later top-level statement cannot affect this particular observation.
function stableAt(
  argument: NodePath<t.Identifier>,
  binding: Binding,
  shape: t.ObjectExpression | t.ArrayExpression,
  styles: ReadonlySet<t.Node>,
  sameSlot: (name: string) => boolean
): boolean {
  const statement = argument.getStatementParent();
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
          alias?.constant &&
          getStaticCssEvalConstBindingInitExpression(alias) === ref.node
        ) {
          aliases.add(alias);
          continue;
        }
      }
      // A shallow copy of scalar data cannot carry a reference back to
      // this allocation. Copying nested objects needs a separate proof.
      if (
        use?.isSpreadElement() &&
        use.parentPath.isObjectExpression() &&
        t.isObjectExpression(shape) &&
        scalarFields(shape)
      )
        continue;
      const other = ref.getStatementParent();
      if (
        statement?.parentPath.isProgram() &&
        other?.parentPath === statement.parentPath &&
        !ref.getFunctionParent() &&
        typeof other.key === "number" &&
        typeof statement.key === "number" &&
        other.key > statement.key
      )
        continue;
      // Storing a rule in a named array shares the allocation. Validate
      // that holder up to *this* use, even if an earlier css(list) was safe.
      if (
        t.isObjectExpression(shape) &&
        use?.isArrayExpression() &&
        use.parentPath.isVariableDeclarator() &&
        t.isIdentifier(use.parentPath.node.id)
      ) {
        const holder = use.scope.getBinding(use.parentPath.node.id.name);
        if (
          holder?.constant &&
          getStaticCssEvalConstBindingInitExpression(holder) === use.node &&
          stableAt(argument, holder, use.node, styles, sameSlot)
        )
          continue;
        return false;
      }
      if (t.isArrayExpression(shape)) {
        if (
          !use?.isMemberExpression() ||
          ref.key !== "object" ||
          !use.node.computed ||
          !t.isNumericLiteral(use.node.property)
        )
          return false;
        const entry = shape.elements[use.node.property.value];
        if (!t.isObjectExpression(entry) || !stableMember(use, entry, sameSlot))
          return false;
      } else if (!stableMember(ref, shape, sameSlot)) return false;
    }
  }
  return true;
}

function snapshot(
  shape: t.ObjectExpression,
  source: t.Expression
): t.ObjectExpression | undefined {
  const fields: t.ObjectProperty[] = [];
  const names = new Map<string, boolean>();
  for (const field of shape.properties) {
    if (!t.isObjectProperty(field)) return;
    const key = field.key;
    if (field.computed && !t.isStringLiteral(key)) return;
    if (!t.isIdentifier(key) && !t.isStringLiteral(key)) return;
    const name = t.isIdentifier(key) ? key.name : key.value;
    if (name === "__proto__") return;
    if (names.has(name)) {
      if (names.get(name) !== t.isStringLiteral(key)) return;
      continue;
    }
    names.set(name, t.isStringLiteral(key));
    // Match the initializer's quotedness so esbuild selects the actual JS slot.
    const read = t.memberExpression(
      t.cloneNode(source),
      t.cloneNode(key),
      t.isStringLiteral(key)
    );
    const selected = selectObjectLiteralMember(shape, name, true);
    if (selected.kind !== "property" || !t.isObjectProperty(selected.property))
      return;
    const value = t.isObjectExpression(selected.property.value)
      ? snapshot(selected.property.value, read)
      : read;
    if (!value) return;
    fields.push(t.objectProperty(t.cloneNode(key), value));
  }
  return t.objectExpression(fields);
}

// CSS keys are data even when the same spelling is a mangled JS property.
// An identifier in a computed key also survives esbuild's mangleQuoted.
function preserveCssKeys(
  policy: NonNullable<PluginOptions["preserveCssKeys"]>
): PluginObj {
  // Only diagnose failed projections when the host can actually rename
  // an authored key. Keep the options serializable for the worker and cache.
  const options = typeof policy === "object" ? policy : undefined;
  const pattern = options && new RegExp(...options.mangleProps);
  const reserved = options?.reserveProps && new RegExp(...options.reserveProps);
  const unmangled = new Set(options?.unmangled);
  function renamed(name: string, quoted: boolean) {
    return (
      !options ||
      ((!quoted || options.mangleQuoted === true) &&
        !!pattern?.test(name) &&
        !reserved?.test(name) &&
        !unmangled.has(name))
    );
  }
  function affectedKey(shape: t.ObjectExpression): string | undefined {
    for (const field of shape.properties) {
      if (!t.isObjectProperty(field)) continue;
      const name = staticPropertyName(field.key, field.computed);
      if (name !== null && renamed(name, t.isStringLiteral(field.key)))
        return name;
      if (t.isObjectExpression(field.value)) {
        const nested = affectedKey(field.value);
        if (nested !== undefined) return nested;
      }
    }
  }

  return {
    visitor: {
      Program(program) {
        const keys = new Map<string, t.Identifier>();
        function protect(node: t.Node | null | undefined) {
          if (t.isArrayExpression(node)) {
            for (const item of node.elements)
              protect(t.isSpreadElement(item) ? item.argument : item);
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
        function collect(path: NodePath) {
          if (path.isIdentifier()) captures.set(path.node, path);
          else if (path.isArrayExpression()) {
            for (const element of path.get("elements")) {
              if (element.isExpression()) collect(element);
              else if (element.isSpreadElement()) {
                const spread = element.get("argument");
                if (spread.isArrayExpression()) collect(spread);
              }
            }
          } else if (path.isObjectExpression()) {
            for (const field of path.get("properties")) {
              if (field.isSpreadElement()) collect(field.get("argument"));
              else if (field.isObjectProperty()) {
                const value = field.get("value");
                if (value.isObjectExpression() || value.isArrayExpression())
                  collect(value);
              }
            }
          }
        }
        const rules: NodePath[] = [];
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
            rules.push(rule);
            collect(rule);
          }
        });
        // Resolve every use before replacing any reference in the binding.
        const styles = new Set(captures.keys());
        const snapshots = new Map<NodePath, t.Expression>();
        const sameSlot = (name: string) =>
          !!options && renamed(name, true) === renamed(name, false);
        function stable(
          at: NodePath<t.Identifier>,
          owner: Binding,
          shape: t.ObjectExpression
        ) {
          return stableAt(at, owner, shape, styles, sameSlot);
        }
        function project(
          argument: NodePath<t.Identifier>,
          input: NodePath,
          read: t.Expression,
          fixed = true
        ) {
          const source = input.isIdentifier() ? allocation(input) : undefined;
          const init = source?.init ?? input;
          if (!init.isObjectExpression()) return;
          const shape = spreadShape(init, stable);
          if (
            fixed &&
            shape &&
            (!source || stable(argument, source.binding, shape))
          ) {
            const rule = snapshot(shape, read);
            if (rule) return rule;
          }
          const key = affectedKey(shape ?? init.node);
          if (key !== undefined)
            throw argument.buildCodeFrameError(
              `Cannot preserve CSS key "${key}" on ${argument.node.name} during property mangling. Use a plain object with stable own properties.`
            );
        }
        // Private dense arrays retain their entries by reference. Read
        // those entries at publication, even when declared before a write.
        for (const argument of captures.values()) {
          const source = allocation(argument);
          if (source?.init.isArrayExpression()) {
            const array = source.init;
            if (
              !array.node.elements.every(
                (item) => t.isIdentifier(item) || t.isObjectExpression(item)
              )
            )
              continue;
            const fixed = stableAt(
              argument,
              source.binding,
              array.node,
              styles,
              sameSlot
            );
            const items = array.get("elements").map((element, index) => {
              const read = t.memberExpression(
                t.cloneNode(argument.node),
                t.numericLiteral(index),
                true
              );
              return (
                (element.isExpression() &&
                  project(argument, element, read, fixed)) ||
                read
              );
            });
            if (fixed) snapshots.set(argument, t.arrayExpression(items));
          } else {
            const rule = project(argument, argument, argument.node);
            if (rule) snapshots.set(argument, rule);
          }
        }
        for (const [argument, rule] of snapshots) argument.replaceWith(rule);
        for (const rule of rules) protect(rule.node);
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
    plugins: state.opts.preserveCssKeys
      ? [preserveCssKeys(state.opts.preserveCssKeys)]
      : [],
    ast: false,
    code: true
  });

  const cssExtract = result?.code || "";

  state.opts.result = [programParent.minchoData.cssFile, cssExtract];
}
