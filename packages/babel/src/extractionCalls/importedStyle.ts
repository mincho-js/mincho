import { types as t, type NodePath } from "@babel/core";
import type { Binding, Scope } from "@babel/traverse";
import { getModuleReference } from "../commonjs/bindings.js";
import {
  exportedName,
  type ModuleGraphFlow,
  type SourceModule
} from "../moduleGraph.js";
import { isIgnoredExtractionCall } from "../transforms/extractionPublication.js";
import { UnsupportedProviderOrder } from "./types.js";
import { immutableModuleBinding, publishedCall } from "./providerPrefix.js";

export interface ImportedStyle {
  owner: string;
  publications: number[];
  rule: t.ObjectExpression;
  endpoint: string;
  inputs: string[];
}

function literal(
  node: t.Node | null | undefined
): node is
  t.StringLiteral | t.NumericLiteral | t.BooleanLiteral | t.NullLiteral {
  return (
    t.isStringLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    (t.isNumericLiteral(node) && Number.isFinite(node.value))
  );
}

function key(node: t.Node) {
  return t.isIdentifier(node)
    ? node.name
    : t.isStringLiteral(node)
      ? node.value
      : undefined;
}

type Cell = Map<string, t.Expression>;
type Slot = Cell | "factory" | symbol;
type Slots = Map<string, Slot>;

export function hasImportedStyleRead(call: NodePath<t.CallExpression>) {
  const [arg] = call.get("arguments");
  return (
    arg?.isObjectExpression() &&
    arg.get("properties").some((property) => {
      if (!property.isObjectProperty()) return false;
      const value = property.get("value");
      const binding = value.isMemberExpression()
        ? value.get("object")
        : value.isCallExpression() &&
            !value.node.arguments.length &&
            value.get("callee").isIdentifier()
          ? value.get("callee")
          : undefined;
      return !!binding && getModuleReference(binding)?.kind === "import";
    })
  );
}

/** Interpret only initialization of named own-data slots. No dependency is
 * executed by this proof or imported into the CSS evaluation to replay it. */
export function* projectImportedStyle(
  owner: SourceModule,
  provider: SourceModule,
  source: string,
  name: string,
  factory: NodePath<t.Function>,
  terminal: NodePath<t.CallExpression>,
  endpoint: { source: string; id: string },
  resolve: (id: string, source: string) => ModuleGraphFlow<string | null>,
  executable: (id: string) => ModuleGraphFlow<NodePath<t.Program> | undefined>,
  open: boolean
): ModuleGraphFlow<ImportedStyle | undefined> {
  const [arg] = terminal.get("arguments");
  // A parameter-only wrapper has no imported data reads. Its existing
  // invocation proof still owns the arguments and the executable prefix.
  if (!arg?.isObjectExpression() || !hasImportedStyleRead(terminal)) return;
  const fields = arg.get("properties");
  function fail(reason: string): never {
    throw new UnsupportedProviderOrder(
      `Cannot safely extract build-time provider ${source}.${name} in ${owner.id}: unproven initialization order (${reason}). Move this style and its initialization into a CSS module.`
    );
  }
  const body = owner.program.get("body");
  const foreign = body.some(
    (s) =>
      (s.isImportDeclaration() &&
        s.node.importKind !== "type" &&
        s.node.source.value !== source) ||
      ((s.isExportNamedDeclaration() || s.isExportAllDeclaration()) &&
        s.node.exportKind !== "type" &&
        s.node.source)
  );
  if (!foreign) return;
  if (open) fail("the host cannot establish the entry's selected inputs");
  const fnBody = factory.node.body;
  if (
    factory.node.async ||
    factory.node.generator ||
    factory.node.params.length ||
    terminal.node.arguments.length !== 1 ||
    !(
      fnBody === terminal.node ||
      (t.isBlockStatement(fnBody) &&
        fnBody.body.length === 1 &&
        t.isReturnStatement(fnBody.body[0]) &&
        fnBody.body[0].argument === terminal.node)
    )
  )
    fail("the selected factory has additional evaluation");

  const completed = new Map<string, Slots>();
  const pending = new Set<string>();
  const locals = new Map<Scope, Slots>();
  const publications: number[] = [];
  // A projected class or an application snapshot can be referenced by the
  // owner. Neither is a data slot that the CSS interpreter can read.
  const applicationValues = new Set<Binding>();
  function applicationReference(ref: NodePath<t.Node | null | undefined>) {
    if (!ref.isIdentifier()) return false;
    const binding = ref.scope.getBinding(ref.node.name);
    return !!binding && applicationValues.has(binding);
  }
  const factoryMethods = new WeakMap<Cell, string>();
  const ambiguous = Symbol("ambiguous export");
  const endpointSlots: Slots = new Map([["style", Symbol("style")]]);
  const namespaces = new Map<string, symbol>();
  const readers = new Map<symbol, NodePath<t.Expression>>();

  function functionSlot(fn: NodePath<t.Function>) {
    const identity = Symbol();
    if (
      fn.node.async ||
      fn.node.generator ||
      fn.node.params.length ||
      (fn.isFunctionExpression() && fn.node.id)
    )
      return identity;
    const body = fn.get("body");
    if (body.isBlockStatement()) {
      const [statement] = body.get("body");
      if (body.node.body.length !== 1 || !statement?.isReturnStatement())
        return identity;
      const result = statement.get("argument");
      if (result.isExpression()) readers.set(identity, result);
    } else if (body.isExpression()) readers.set(identity, body);
    return identity;
  }

  function readSlot(ref: NodePath) {
    if (!ref.isIdentifier()) return;
    const name = ref.node.name;
    const program = ref.scope.getProgramParent();
    const binding = ref.scope.getBinding(name);
    // A named factory can shadow a module binding even when another
    // field in the same rule genuinely reads an import.
    if (!binding || binding !== program.getOwnBinding(name))
      fail(
        `unproven own-data read of ${name} in ${provider.id}: expected a module binding`
      );
    return locals.get(program)?.get(name);
  }

  function ownField(value: NodePath<t.Node | null | undefined>) {
    if (
      !value.isMemberExpression() ||
      value.node.computed ||
      !t.isIdentifier(value.node.property)
    )
      return;
    const cell = readSlot(value.get("object"));
    if (cell instanceof Map) return cell.get(value.node.property.name);
  }

  function styleValue(value: NodePath) {
    // Follow the selected functions' lexical bindings only at publication,
    // after every eager dependency has initialized its own allocation.
    const seen = new Set<symbol>();
    while (value.isCallExpression() && !value.node.arguments.length) {
      const slot = readSlot(value.get("callee"));
      if (typeof slot !== "symbol" || seen.has(slot)) return;
      const reader = readers.get(slot);
      if (!reader) return;
      seen.add(slot);
      value = reader;
    }
    return literal(value.node) ? value.node : ownField(value);
  }

  function* visit(
    id: string,
    program: NodePath<t.Program>
  ): ModuleGraphFlow<Slots> {
    const done = completed.get(id);
    if (done) return done;
    if (pending.has(id) || pending.size + completed.size >= 32)
      fail("cyclic or unbounded dependency at " + id);
    pending.add(id);
    const bindings: Slots = new Map();
    const exports: Slots = new Map();
    const stars: Slots = new Map();
    const aliases: t.ExportSpecifier[] = [];
    locals.set(program.scope, bindings);
    const requests = new Map<string, Slots>();
    const statements = program.get("body");
    for (const s of statements) {
      if (
        !s.isImportDeclaration() &&
        !s.isExportNamedDeclaration() &&
        !s.isExportAllDeclaration()
      )
        continue;
      if (!s.node.source) continue;
      if (
        (s.isImportDeclaration() && s.node.importKind === "type") ||
        (!s.isImportDeclaration() && s.node.exportKind === "type")
      )
        continue;
      if (
        s.node.attributes?.length ||
        s.node.assertions?.length ||
        (s.isImportDeclaration() && s.node.phase)
      )
        fail("unsupported module request in " + id);
      const next = yield* resolve(id, s.node.source.value);
      if (!next)
        fail("unresolved request " + s.node.source.value + " in " + id);
      let slots: Slots;
      if (next === endpoint.id) {
        slots = endpointSlots;
      } else {
        const child = completed.get(next);
        if (child) slots = child;
        else {
          const selected = yield* executable(next);
          if (!selected) fail("no selected executable source for " + next);
          slots = yield* visit(next, selected);
        }
      }
      requests.set(s.node.source.value, slots);
      if (s.isExportAllDeclaration()) {
        for (const [name, binding] of slots) {
          if (name === "default") continue;
          const previous = stars.get(name);
          stars.set(
            name,
            previous && previous !== binding ? ambiguous : binding
          );
        }
        continue;
      }
      for (const spec of s.node.specifiers) {
        if (
          (t.isImportSpecifier(spec) && spec.importKind === "type") ||
          (t.isExportSpecifier(spec) && spec.exportKind === "type")
        )
          continue;
        if (
          t.isImportNamespaceSpecifier(spec) ||
          t.isExportNamespaceSpecifier(spec)
        ) {
          // A namespace can only be used as the verified publication callee.
          const namespace = namespaces.get(next) ?? Symbol(next);
          namespaces.set(next, namespace);
          if (t.isImportNamespaceSpecifier(spec))
            bindings.set(spec.local.name, namespace);
          else exports.set(exportedName(spec.exported), namespace);
          continue;
        }
        const imported = t.isImportDefaultSpecifier(spec)
          ? "default"
          : t.isImportSpecifier(spec)
            ? exportedName(spec.imported)
            : t.isExportSpecifier(spec)
              ? exportedName(spec.local)
              : undefined;
        const value = imported === undefined ? undefined : slots.get(imported);
        if (value === ambiguous)
          fail("ambiguous export " + imported + " in " + next);
        if (!value) fail("unavailable export " + imported + " in " + next);
        if (t.isExportSpecifier(spec))
          exports.set(exportedName(spec.exported), value);
        else if (t.isImportDefaultSpecifier(spec) || t.isImportSpecifier(spec))
          bindings.set(spec.local.name, value);
      }
    }

    for (const [index, s] of statements.entries()) {
      if (s.isImportDeclaration() || s.isEmptyStatement()) continue;
      if (
        s.isExportAllDeclaration() ||
        (s.isExportNamedDeclaration() && s.node.exportKind === "type")
      )
        continue;
      if (s.isExportNamedDeclaration() && !s.node.declaration) {
        if (!s.node.source)
          for (const spec of s.node.specifiers) {
            if (!t.isExportSpecifier(spec)) fail("unsupported export in " + id);
            if (spec.exportKind !== "type") aliases.push(spec);
          }
        continue;
      }
      const decl = s.isExportNamedDeclaration()
        ? s.get("declaration")
        : s.isExportDefaultDeclaration()
          ? s.get("declaration")
          : s;
      if (id === owner.id) {
        if (s.isExportDefaultDeclaration() && applicationReference(decl))
          continue;
        const call = publishedCall(s);
        if (
          !call &&
          s.isExportNamedDeclaration() &&
          decl.isVariableDeclaration({ kind: "const" })
        ) {
          for (const variable of decl.get("declarations")) {
            const binding = immutableModuleBinding(variable);
            const init = variable.get("init");
            if (!binding || !(ownField(init) || applicationReference(init)))
              fail("unowned statement in " + id + ": " + s.node.type);
            applicationValues.add(binding);
          }
          continue;
        }
        const ref = call && getModuleReference(call.get("callee"));
        if (
          !call ||
          !ref ||
          ref.kind !== "import" ||
          ref.unsafe ||
          ref.source !== source ||
          ref.members.join(".") !== name ||
          call.node.arguments.length ||
          isIgnoredExtractionCall(call)
        )
          fail("unowned statement in " + id + ": " + s.node.type);
        const [head, method] = ref.members;
        const selected = head && requests.get(ref.source)?.get(head);
        if (
          method
            ? !(
                selected instanceof Map &&
                factoryMethods.get(selected) === method
              )
            : selected !== "factory"
        )
          fail("the selected export does not resolve to the inspected factory");
        if (call.parentPath.isVariableDeclarator()) {
          const binding = immutableModuleBinding(call.parentPath);
          if (!binding) fail("unowned publication in " + id);
          applicationValues.add(binding);
        }
        publications.push(index);
        continue;
      }
      const expose = (local: string, value: Slot) => {
        bindings.set(local, value);
        if (s.isExportNamedDeclaration()) exports.set(local, value);
        if (s.isExportDefaultDeclaration()) exports.set("default", value);
      };
      if (decl.isFunctionDeclaration()) {
        expose(
          decl.node.id?.name ?? "default",
          id === provider.id && decl.node === factory.node
            ? "factory"
            : functionSlot(decl)
        );
        continue;
      }
      if (decl.isVariableDeclaration({ kind: "const" })) {
        for (const declarator of decl.get("declarations")) {
          const d = declarator.node;
          if (!t.isIdentifier(d.id)) fail("destructuring in " + id);
          if (id === provider.id && d.init === factory.node) {
            expose(d.id.name, "factory");
            continue;
          }
          const init = declarator.get("init");
          if (init.isArrowFunctionExpression() || init.isFunctionExpression()) {
            expose(d.id.name, functionSlot(init));
            continue;
          }
          if (literal(d.init)) {
            expose(d.id.name, Symbol(d.id.name));
            continue;
          }
          if (!t.isObjectExpression(d.init))
            fail("unsupported declaration in " + id);
          const cell: Cell = new Map();
          for (const prop of d.init.properties) {
            if (
              id === provider.id &&
              prop === factory.node &&
              t.isObjectMethod(prop) &&
              !prop.computed
            ) {
              const method = key(prop.key);
              if (!method || cell.has(method))
                fail("ambiguous method in " + id);
              factoryMethods.set(cell, method);
              continue;
            }
            const field =
              t.isObjectProperty(prop) && !prop.computed && key(prop.key);
            if (
              !field ||
              field === "__proto__" ||
              field === factoryMethods.get(cell) ||
              !t.isObjectProperty(prop) ||
              !literal(prop.value)
            )
              fail("non-literal own data in " + id);
            cell.set(field, prop.value);
          }
          expose(d.id.name, cell);
        }
        continue;
      }
      if (s.isExpressionStatement()) {
        const op = s.node.expression;
        if (
          t.isAssignmentExpression(op, { operator: "=" }) &&
          literal(op.right) &&
          t.isMemberExpression(op.left) &&
          !op.left.computed &&
          t.isIdentifier(op.left.object) &&
          t.isIdentifier(op.left.property)
        ) {
          const cell = bindings.get(op.left.object.name);
          if (cell instanceof Map && cell.has(op.left.property.name)) {
            cell.set(op.left.property.name, op.right);
            continue;
          }
        }
      }
      fail("unowned " + s.node.type + " in " + id);
    }
    // A local export clause publishes a binding without reading it here.
    for (const spec of aliases) {
      if (id === owner.id) {
        const binding = program.scope.getOwnBinding(spec.local.name);
        if (binding && applicationValues.has(binding)) continue;
      }
      const value = bindings.get(exportedName(spec.local));
      if (!value || (id === owner.id && typeof value !== "symbol"))
        fail("unowned export in " + id);
      exports.set(exportedName(spec.exported), value);
    }
    for (const [name, binding] of stars) {
      if (!exports.has(name)) exports.set(name, binding);
    }
    pending.delete(id);
    completed.set(id, exports);
    return exports;
  }

  yield* visit(owner.id, owner.program);
  const properties: t.ObjectProperty[] = [];
  for (const p of fields) {
    if (
      !p.isObjectProperty() ||
      p.node.computed ||
      !key(p.node.key) ||
      key(p.node.key) === "__proto__"
    )
      fail("unsupported style field");
    const value = styleValue(p.get("value"));
    if (!value) fail("unproven own-data read in " + provider.id);
    properties.push(
      t.objectProperty(
        t.cloneNode(p.node.key, true, true),
        t.cloneNode(value, true, true)
      )
    );
  }
  if (!publications.length) fail("missing publication");
  return {
    owner: owner.program.toString(),
    publications,
    rule: t.objectExpression(properties),
    endpoint: endpoint.source,
    inputs: [...completed.keys()].filter((id) => id !== owner.id)
  };
}
