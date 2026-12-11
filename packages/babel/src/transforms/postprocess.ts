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
  isCanonicalArrayIndex,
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
    if (
      init.isObjectExpression() ||
      init.isArrayExpression() ||
      init.isMemberExpression()
    )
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

function literalData(node: t.Node): boolean {
  if (!t.isObjectExpression(node))
    return t.isExpression(node) && isSupportedStaticCssPrimitiveLiteral(node);
  return node.properties.every(
    (field) =>
      t.isObjectProperty(field) &&
      staticPropertyName(field.key, field.computed) !== null &&
      literalData(field.value)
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

// Check all aliases of the allocation, including siblings of the operand.
// A later top-level statement cannot affect this particular observation.
function* referencesAt(
  argument: NodePath<t.Identifier>,
  binding: Binding,
  styles: ReadonlySet<t.Node>
) {
  const statement = argument.getStatementParent();
  const aliases = new Set([binding]);
  for (const owner of aliases) {
    for (const ref of owner.referencePaths) {
      if (styles.has(ref.node)) continue;
      const alias = aliasOf(ref);
      if (alias) {
        aliases.add(alias);
        continue;
      }
      const at = order(ref);
      if (
        at >= 0 &&
        statement?.parentPath.isProgram() &&
        typeof statement.key === "number" &&
        at > statement.key
      )
        continue;
      yield ref;
    }
  }
}

function arrayIndex(member: t.MemberExpression) {
  if (!member.computed) return;
  const key = staticPropertyName(member.property, true);
  if (key !== null && isCanonicalArrayIndex(key)) return Number(key);
}

function aliasOf(ref: NodePath) {
  const parent = ref.parentPath;
  if (
    !parent?.isVariableDeclarator() ||
    ref.key !== "init" ||
    !t.isIdentifier(parent.node.id)
  )
    return;
  const alias = parent.scope.getBinding(parent.node.id.name);
  if (
    alias?.constant &&
    getStaticCssEvalConstBindingInitExpression(alias) === ref.node
  )
    return alias;
}

// Only a top-level, standalone assignment establishes a new identity.
function storeAt(ref: NodePath) {
  const store = ref.parentPath;
  if (ref.key === "left" && store?.isAssignmentExpression({ operator: "=" }))
    return store;
}

function order(ref: NodePath) {
  const statement = ref.getStatementParent();
  return statement?.parentPath.isProgram() &&
    typeof statement.key === "number" &&
    !ref.getFunctionParent()
    ? statement.key
    : -1;
}

function observes(ref: NodePath) {
  const parent = ref.parentPath;
  return (
    (parent?.isConditionalExpression() && ref.key === "test") ||
    parent?.isUnaryExpression({ operator: "!" }) ||
    parent?.isBinaryExpression({ operator: "===" }) ||
    parent?.isBinaryExpression({ operator: "!==" })
  );
}

type Slot = number | string;
type EntryUse = { ref: NodePath; split?: string };

// Visit the holder's aliases in execution order. Keep uses with the object
// that was in the slot at the time, including references saved by a const.
function entriesAt(
  argument: NodePath<t.Identifier>,
  binding: Binding,
  array: NodePath<t.ArrayExpression>,
  styles: ReadonlySet<t.Node>,
  slotOf: (member: t.MemberExpression) => Slot | undefined
) {
  const slots = new Map<Slot, NodePath>();
  const uses = new Map<t.Node, EntryUse[]>();
  const unsafe = new Set<t.Node>();
  const saved = new Map<t.Node, NodePath>();
  let fixed = true;
  let replaced = false;
  function put(slot: Slot, value: NodePath) {
    slots.set(
      slot,
      value.isIdentifier() ? (allocation(value)?.init ?? value) : value
    );
  }
  array.get("elements").forEach((item, index) => {
    if (item.isExpression()) put(index, item);
  });
  const refs = [...referencesAt(argument, binding, styles)];
  refs.sort((a, b) => order(a) - order(b));
  for (const ref of refs) {
    const member = ref.parentPath;
    if (observes(ref)) continue;
    if (
      order(ref) < 0 ||
      !member?.isMemberExpression() ||
      ref.key !== "object"
    ) {
      fixed = false;
      continue;
    }
    const slot = slotOf(member.node);
    if (slot === undefined) {
      // Reading a static non-index property of a private array cannot
      // replace an element. A method call or an unknown write can.
      if (
        staticPropertyName(member.node.property, member.node.computed) ===
          null ||
        isWriteTarget(member) ||
        member.parentPath.isCallExpression()
      )
        fixed = false;
      continue;
    }
    const store = storeAt(member);
    if (store) {
      replaced = true;
      const value = store.get("right");
      put(slot, value);
      if (
        !store.parentPath.isExpressionStatement() ||
        !value.isObjectExpression()
      )
        unsafe.add(slots.get(slot)!.node);
      continue;
    }
    const entry = slots.get(slot);
    if (!entry) continue;
    const reads = uses.get(entry.node) ?? [];
    reads.push({ ref: member });
    uses.set(entry.node, reads);
    if (aliasOf(member)) saved.set(member.node, entry);
  }
  return { binding, slots, saved, uses, unsafe, fixed, replaced };
}

// A read may deliberately use a different spelling from the CSS key. Only
// check spelling when a write through that path reaches the published object.
function memberShape(
  argument: NodePath<t.Identifier>,
  shape: t.ObjectExpression,
  uses: EntryUse[],
  styles: ReadonlySet<t.Node>,
  sameSlot: (key: string) => boolean,
  mode: "stable" | "selected" | "probe"
): t.ObjectExpression | undefined {
  const children = new Map<
    t.ObjectProperty,
    { shape: t.ObjectExpression; uses: EntryUse[] }
  >();
  const refs = uses.flatMap(({ ref, split }) => {
    const alias = aliasOf(ref);
    return alias
      ? [...referencesAt(argument, alias, styles)].map((ref) => ({
          ref,
          split
        }))
      : [{ ref, split }];
  });
  refs.sort((a, b) => order(a.ref) - order(b.ref));
  for (const { ref, split } of refs) {
    const member = ref.parentPath;
    if (observes(ref)) continue;
    if (
      member?.isSpreadElement() &&
      member.parentPath.isObjectExpression() &&
      scalarFields(shape)
    )
      continue;
    if (
      order(ref) < 0 ||
      (!member?.isMemberExpression() &&
        !member?.isOptionalMemberExpression()) ||
      ref.key !== "object"
    )
      return;
    const key = staticPropertyName(member.node.property, member.node.computed);
    if (key === null) return;
    const field = selectObjectLiteralMember(shape, key, true);
    if (field.kind !== "property" || !t.isObjectProperty(field.property))
      return;
    const property = field.property;
    const mismatch =
      split ??
      (member.node.computed !== t.isStringLiteral(property.key) &&
      !sameSlot(key)
        ? key
        : undefined);
    if (isWriteTarget(member)) {
      if (mismatch !== undefined) {
        if (mode === "probe") return;
        cannotPreserve(argument, mismatch);
      }
      const store = storeAt(member);
      if (!store) return;
      const value = store.node.right;
      if (
        mode !== "stable" &&
        t.isObjectExpression(property.value) &&
        t.isObjectExpression(value) &&
        store.parentPath.isExpressionStatement()
      )
        children.set(property, { shape: value, uses: [] });
      else if (
        t.isObjectExpression(property.value) ||
        !isSupportedStaticCssPrimitiveLiteral(value)
      )
        return;
    } else if (t.isObjectExpression(property.value)) {
      const child = children.get(property) ?? {
        shape: property.value,
        uses: []
      };
      child.uses.push({ ref: member, split: mismatch });
      children.set(property, child);
    }
  }
  if (!children.size) return shape;
  const fields = [...shape.properties];
  for (const [field, child] of children) {
    const value = memberShape(
      argument,
      child.shape,
      child.uses,
      styles,
      sameSlot,
      mode
    );
    if (!value) return;
    const index = fields.indexOf(field);
    if (index < 0) return;
    fields[index] = { ...field, value };
  }
  return t.objectExpression(fields);
}

function cannotPreserve(argument: NodePath<t.Identifier>, key: string): never {
  throw argument.buildCodeFrameError(
    `Cannot preserve CSS key "${key}" on ${argument.node.name} during property mangling. Use a plain object with stable own properties.`
  );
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
          else if (path.isMemberExpression()) {
            const receiver = path.get("object");
            if (receiver.isIdentifier() && arrayIndex(path.node) !== undefined)
              captures.set(receiver.node, receiver);
          } else if (path.isArrayExpression()) {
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
        const provenPublications = new Set<t.Node>();
        const sameSlot = (name: string) =>
          !!options && renamed(name, true) === renamed(name, false);
        function slotOf(member: t.MemberExpression) {
          const index = arrayIndex(member);
          if (
            index !== undefined &&
            options &&
            t.isStringLiteral(member.property) &&
            renamed(member.property.value, true)
          )
            return member.property.value;
          return index;
        }
        // Named objects can occur in several holders. Validate the uses of
        // this allocation in each holder, even when the selected slot differs.
        function shapeAt(
          argument: NodePath<t.Identifier>,
          object: t.ObjectExpression,
          shape: t.ObjectExpression,
          owner?: Binding,
          selected?: ReturnType<typeof entriesAt>,
          whole = false
        ) {
          const uses: EntryUse[] = [];
          const holders = new Set<Binding>();
          function include(holder: ReturnType<typeof entriesAt>) {
            if (!holder.fixed || holder.unsafe.has(object)) return false;
            holders.add(holder.binding);
            uses.push(...(holder.uses.get(object) ?? []));
            return true;
          }
          if (selected && !include(selected)) return;
          if (owner) {
            for (const ref of referencesAt(argument, owner, styles)) {
              const array = ref.parentPath;
              if (!array?.isArrayExpression()) {
                uses.push({ ref });
                continue;
              }
              const binding = aliasOf(array);
              if (
                !binding ||
                array.node.elements.some((item) => t.isSpreadElement(item))
              )
                return;
              if (
                !holders.has(binding) &&
                !include(entriesAt(argument, binding, array, styles, slotOf))
              )
                return;
            }
          }
          return memberShape(
            argument,
            shape,
            uses,
            styles,
            sameSlot,
            selected && !whole ? "selected" : "stable"
          );
        }
        function stable(
          at: NodePath<t.Identifier>,
          owner: Binding,
          shape: t.ObjectExpression
        ) {
          return !!shapeAt(at, shape, shape, owner);
        }
        function project(
          argument: NodePath<t.Identifier>,
          input: NodePath,
          read: t.Expression,
          selected?: ReturnType<typeof entriesAt>,
          whole = false
        ) {
          const source = input.isIdentifier() ? allocation(input) : undefined;
          const init = source?.init ?? input;
          if (!init.isObjectExpression()) return;
          const initial = spreadShape(init, stable);
          const shape =
            initial && !(whole && selected?.replaced)
              ? shapeAt(
                  argument,
                  init.node,
                  initial,
                  source?.binding ?? aliasOf(init),
                  selected,
                  whole
                )
              : undefined;
          const rule = shape && snapshot(shape, read);
          if (rule) return rule;
          const key = affectedKey(shape ?? initial ?? init.node);
          if (key !== undefined) cannotPreserve(argument, key);
        }
        function readIndex(argument: t.Identifier, index: number) {
          return t.memberExpression(
            t.cloneNode(argument),
            t.numericLiteral(index),
            true
          );
        }
        function replacedArray(
          argument: NodePath<t.Identifier>,
          array: t.ArrayExpression,
          history: ReturnType<typeof entriesAt>
        ) {
          // Probing needs the host's slot identity and must leave lastIndex
          // unchanged for the original whole-array fallback.
          if (
            !options ||
            pattern?.global ||
            pattern?.sticky ||
            reserved?.global ||
            reserved?.sticky ||
            !history.replaced ||
            !history.fixed ||
            history.unsafe.size ||
            order(argument) < 0 ||
            !array.elements.every(
              (item) => t.isObjectExpression(item) && literalData(item)
            )
          )
            return;

          // Unlike entriesAt, skip only proven publications. A displaced
          // entry may already have reached CSS through an unprojected read.
          for (const ref of referencesAt(
            argument,
            history.binding,
            provenPublications
          )) {
            if (ref.node === argument.node) continue;
            let target = ref.parentPath;
            if (!target?.isMemberExpression() || ref.key !== "object") return;
            const index = arrayIndex(target.node);
            if (index === undefined) {
              if (
                staticPropertyName(
                  target.node.property,
                  target.node.computed
                ) === "length"
              )
                continue;
              return;
            }
            if (index >= array.elements.length) return;
            while (
              target.key === "object" &&
              target.parentPath?.isMemberExpression()
            )
              target = target.parentPath;
            const store = storeAt(target);
            if (
              !store?.parentPath.isExpressionStatement() ||
              !literalData(store.node.right)
            )
              return;
          }

          // Reuse the selected-member proof, but leave diagnostics to the
          // original whole-array path if any slot cannot be reconstructed.
          const items: t.ObjectExpression[] = [];
          for (let index = 0; index < array.elements.length; index++) {
            const entry = history.slots.get(index);
            if (!entry?.isObjectExpression()) return;
            const shape = memberShape(
              argument,
              entry.node,
              history.uses.get(entry.node) ?? [],
              styles,
              sameSlot,
              "probe"
            );
            const rule =
              shape && snapshot(shape, readIndex(argument.node, index));
            if (!rule) return;
            items.push(rule);
          }
          return t.arrayExpression(items);
        }
        // Private dense arrays retain their entries by reference. Read
        // those entries at publication, even when declared before a write.
        for (const argument of captures.values()) {
          const source = allocation(argument);
          const member = argument.parentPath.isMemberExpression()
            ? argument.parentPath
            : source?.init.isMemberExpression()
              ? source.init
              : undefined;
          if (member) {
            const receiver = member.get("object");
            const holder = receiver.isIdentifier()
              ? allocation(receiver)
              : undefined;
            const slot = slotOf(member.node);
            if (
              slot === undefined ||
              !holder?.init.isArrayExpression() ||
              holder.init.node.elements.some((item) => t.isSpreadElement(item))
            )
              continue;
            const history = entriesAt(
              argument,
              holder.binding,
              holder.init,
              styles,
              slotOf
            );
            const direct = member === argument.parentPath;
            const entry = direct
              ? history.slots.get(slot)
              : history.saved.get(member.node);
            // A renamed string index can be absent even in a dense array.
            // Preserve the JS operation (in particular, spreading undefined).
            if (!entry?.isObjectExpression()) {
              if (direct && history.fixed && !entry && typeof slot === "string")
                provenPublications.add(argument.node);
              continue;
            }
            const target = direct ? member : argument;
            const rule = project(argument, entry, target.node, history);
            if (rule) {
              snapshots.set(target, rule);
              provenPublications.add(argument.node);
            }
            continue;
          }
          if (source?.init.isArrayExpression()) {
            const array = source.init;
            if (
              !array.node.elements.every(
                (item) => t.isIdentifier(item) || t.isObjectExpression(item)
              )
            )
              continue;
            const history = entriesAt(
              argument,
              source.binding,
              array,
              styles,
              slotOf
            );
            const replacement = replacedArray(argument, array.node, history);
            if (replacement) {
              snapshots.set(argument, replacement);
              provenPublications.add(argument.node);
              continue;
            }
            const items = array.get("elements").map((element, index) => {
              const read = readIndex(argument.node, index);
              return (
                (element.isExpression() &&
                  project(argument, element, read, history, true)) ||
                read
              );
            });
            if (history.fixed && !history.replaced) {
              snapshots.set(argument, t.arrayExpression(items));
              if (items.every((item) => t.isObjectExpression(item)))
                provenPublications.add(argument.node);
            }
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
