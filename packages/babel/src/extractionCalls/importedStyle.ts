import { types as t, type NodePath } from "@babel/core";
import { getModuleReference } from "../commonjs/bindings.js";
import {
  exportedName,
  type ModuleGraphFlow,
  type SourceModule
} from "../moduleGraph.js";
import { isIgnoredExtractionCall } from "../transforms/extractionPublication.js";
import { UnsupportedProviderOrder } from "./types.js";
import { publishedCall } from "./providerPrefix.js";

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
type Slot = Cell | "factory" | "binding";
type Slots = Map<string, Slot>;

function ownField(
  node: t.Node | null | undefined,
  bindings: Slots | undefined
) {
  if (
    !t.isMemberExpression(node) ||
    node.computed ||
    !t.isIdentifier(node.object) ||
    !t.isIdentifier(node.property)
  )
    return;
  const cell = bindings?.get(node.object.name);
  if (cell instanceof Map) return cell.get(node.property.name);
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
  if (!arg?.isObjectExpression()) return;
  const fields = arg.get("properties");
  if (
    !fields.some(
      (p) => p.isObjectProperty() && p.get("value").isMemberExpression()
    )
  )
    return;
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
  // First distinguish an imported allocation from a parameter member read.
  if (
    !fields.some((p) => {
      if (!p.isObjectProperty()) return false;
      const v = p.get("value");
      return (
        v.isMemberExpression() &&
        getModuleReference(v.get("object"))?.kind === "import"
      );
    })
  )
    return;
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
  const locals = new Map<string, Slots>();
  const publications: number[] = [];
  const factoryMethods = new WeakMap<Cell, string>();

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
    const aliases: t.ExportSpecifier[] = [];
    locals.set(id, bindings);
    const requests = new Map<string, Slots>();
    const statements = program.get("body");
    for (const s of statements) {
      if (!s.isImportDeclaration() && !s.isExportNamedDeclaration()) continue;
      if (!s.node.source) continue;
      if (
        (s.isImportDeclaration() && s.node.importKind === "type") ||
        (s.isExportNamedDeclaration() && s.node.exportKind === "type")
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
        slots = new Map([["style", "binding"]]);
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
      for (const spec of s.node.specifiers) {
        if (
          (t.isImportSpecifier(spec) && spec.importKind === "type") ||
          (t.isExportSpecifier(spec) && spec.exportKind === "type")
        )
          continue;
        if (t.isImportNamespaceSpecifier(spec)) {
          // A namespace can only be used as the verified publication callee.
          bindings.set(spec.local.name, "binding");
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
        (s.isExportNamedDeclaration() || s.isExportAllDeclaration()) &&
        s.node.exportKind === "type"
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
      if (id === owner.id) {
        const declaration = s.isExportNamedDeclaration()
          ? s.node.declaration
          : undefined;
        if (
          t.isVariableDeclaration(declaration, { kind: "const" }) &&
          declaration.declarations.every(
            (d) => t.isIdentifier(d.id) && ownField(d.init, bindings)
          )
        )
          continue;
        const call = publishedCall(s);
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
        publications.push(index);
        continue;
      }
      const decl =
        s.isExportNamedDeclaration() || s.isExportDefaultDeclaration()
          ? s.node.declaration
          : s.node;
      const expose = (local: string, value: Slot) => {
        bindings.set(local, value);
        if (s.isExportNamedDeclaration()) exports.set(local, value);
        if (s.isExportDefaultDeclaration()) exports.set("default", value);
      };
      if (
        id === provider.id &&
        decl === factory.node &&
        t.isFunctionDeclaration(decl)
      ) {
        expose(decl.id?.name ?? "default", "factory");
        continue;
      }
      if (t.isVariableDeclaration(decl, { kind: "const" })) {
        for (const d of decl.declarations) {
          if (!t.isIdentifier(d.id)) fail("destructuring in " + id);
          if (id === provider.id && d.init === factory.node) {
            expose(d.id.name, "factory");
            continue;
          }
          if (literal(d.init)) {
            expose(d.id.name, "binding");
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
      const value = bindings.get(exportedName(spec.local));
      if (!value || (id === owner.id && value !== "binding"))
        fail("unowned export in " + id);
      exports.set(exportedName(spec.exported), value);
    }
    pending.delete(id);
    completed.set(id, exports);
    return exports;
  }

  yield* visit(owner.id, owner.program);
  const bindings = locals.get(provider.id);
  const properties: t.ObjectProperty[] = [];
  for (const p of fields) {
    if (
      !p.isObjectProperty() ||
      p.node.computed ||
      !key(p.node.key) ||
      key(p.node.key) === "__proto__"
    )
      fail("unsupported style field");
    const v = p.node.value;
    const value = literal(v) ? v : ownField(v, bindings);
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
