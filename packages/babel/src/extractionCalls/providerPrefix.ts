import { types as t, type NodePath } from "@babel/core";
import type { Binding } from "@babel/traverse";
import { dirname, isAbsolute, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { getStaticCssEvalLiteralRequireImportPath } from "../staticCssEval/cjsBindings.js";
import { getCjsAssignmentTarget } from "../staticCssEval/cjsExportTargets.js";
import { getModuleReference } from "../commonjs/bindings.js";
import { commonJsDataPublications } from "../commonjs/modules.js";
import {
  parseModuleProgram,
  type ModuleGraph,
  type ModuleGraphFlow,
  type RuntimeModuleSource,
  type SourceModule
} from "../moduleGraph.js";
import { isIgnoredExtractionCall } from "../transforms/extractionPublication.js";
import { stockMinchoCssEndpoint } from "./authoringContract.js";
import { isEagerProgramExecution } from "./evaluation.js";
import { UnsupportedProviderOrder, type ExtractCalls } from "./types.js";

interface NamedImport {
  mode: "import" | "require";
  source: string;
  name: string;
  local: string;
}

export interface ProviderPrefix {
  owner: string;
  cells: t.ObjectExpression[];
  sdkMode: NamedImport["mode"];
  writer: {
    binding: NamedImport;
    cell: number;
    parameter: string;
    value: t.FunctionExpression;
  };
  reader: {
    binding: NamedImport;
    cell: number;
    parameter: string;
    css: string;
    value: t.ObjectExpression;
  };
  operations: { kind: "write" | "publish"; index: number }[];
}

/** Only a direct, single binding can initialize one of these closed modules. */
function input(statement: NodePath<t.Statement>): NamedImport | undefined {
  if (statement.isImportDeclaration()) {
    const [binding] = statement.node.specifiers;
    if (
      statement.node.specifiers.length === 1 &&
      t.isImportSpecifier(binding) &&
      t.isIdentifier(binding.imported) &&
      !statement.node.attributes?.length &&
      !statement.node.phase &&
      (statement.node.importKind ?? "value") === "value" &&
      (binding.importKind ?? "value") === "value"
    )
      return {
        mode: "import",
        source: statement.node.source.value,
        name: binding.imported.name,
        local: binding.local.name
      };
  } else if (
    statement.isVariableDeclaration({ kind: "const" }) &&
    statement.node.declarations.length === 1
  ) {
    const { id, init } = statement.node.declarations[0]!;
    if (
      !t.isObjectPattern(id) ||
      id.properties.length !== 1 ||
      !t.isCallExpression(init) ||
      !t.isStringLiteral(init.arguments[0])
    )
      return;
    const [property] = id.properties;
    if (
      !t.isObjectProperty(property) ||
      property.computed ||
      !t.isIdentifier(property.key) ||
      !t.isIdentifier(property.value)
    )
      return;
    const source = getStaticCssEvalLiteralRequireImportPath(
      init,
      statement.scope
    );
    if (source)
      return {
        mode: "require",
        source,
        name: property.key.name,
        local: property.value.name
      };
  }
}

function namedImport(module: SourceModule, local: string) {
  const binding = module.program.scope.getOwnBinding(local);
  // Closure of the complete statement list below excludes any rebinding.
  const statement = binding?.path.getStatementParent();
  if (!statement || !statement.parentPath.isProgram()) return;
  const resolved = input(statement);
  if (resolved?.local === local) return resolved;
}

function literal(value: t.Node) {
  return (
    t.isStringLiteral(value) ||
    (t.isNumericLiteral(value) && Number.isFinite(value.value)) ||
    t.isBooleanLiteral(value) ||
    t.isNullLiteral(value)
  );
}

function plainRule(node: t.Node | undefined): node is t.ObjectExpression {
  return (
    t.isObjectExpression(node) &&
    node.properties.every(
      (prop) =>
        t.isObjectProperty(prop) &&
        !prop.computed &&
        (t.isIdentifier(prop.key) || t.isStringLiteral(prop.key)) &&
        (t.isIdentifier(prop.key) ? prop.key.name : prop.key.value) !==
          "__proto__" &&
        literal(prop.value)
    )
  );
}

// The parent, extension and grouped recipes are published together. An
// unrelated initializer or a computed argument would split that sequence.
function closedRecipeSeries(
  owner: SourceModule,
  receiver: NamedImport,
  registrations: ExtractCalls
) {
  if (receiver.mode !== "import" || receiver.name !== "rules") return false;
  const handles = new Set<string>();
  const methods = registrations[receiver.source];
  const data = (value: t.Node): boolean =>
    literal(value) ||
    (t.isObjectExpression(value) &&
      value.properties.every(
        (property) =>
          t.isObjectProperty(property) &&
          !property.computed &&
          (t.isIdentifier(property.key) || t.isStringLiteral(property.key)) &&
          (t.isIdentifier(property.key)
            ? property.key.name
            : property.key.value) !== "__proto__" &&
          data(property.value)
      ));
  for (const statement of owner.program.get("body")) {
    if (
      statement.isImportDeclaration() &&
      input(statement)?.local === receiver.local
    )
      continue;
    const declaration = statement.isExportNamedDeclaration()
      ? statement.get("declaration")
      : statement;
    if (
      !declaration.isVariableDeclaration({ kind: "const" }) ||
      declaration.node.declarations.length !== 1
    )
      return false;
    const variable = declaration.get("declarations")[0]!;
    const id = variable.node.id;
    const call = variable.get("init");
    if (
      !t.isIdentifier(id) ||
      !call.isCallExpression() ||
      isIgnoredExtractionCall(call)
    )
      return false;
    const ref = getModuleReference(call.get("callee"));
    if (
      !ref ||
      ref.unsafe ||
      ref.source !== receiver.source ||
      ref.members[0] !== receiver.name ||
      !methods?.includes(ref.members.join("."))
    )
      return false;
    const args = call.node.arguments;
    const method = ref.members[1];
    if (method === "extends" && ref.members.length === 2) {
      if (
        args.length !== 2 ||
        !t.isIdentifier(args[0]) ||
        !handles.has(args[0].name)
      )
        return false;
    } else if (
      args.length !== 1 ||
      !(
        ref.members.length === 1 ||
        (method === "multiple" && ref.members.length === 2)
      )
    )
      return false;
    const config = args.at(-1);
    if (!t.isObjectExpression(config) || !data(config)) return false;
    if (method !== "multiple") handles.add(id.name);
  }
  return true;
}

// In a module consisting entirely of ESM links, an export specifier
// identifies its import directly. The local spelling and the number of
// references Babel recorded for sibling exports are immaterial.
function recipeReexport(module: SourceModule) {
  const imports = new Map<string, string>();
  let local: string | undefined;
  for (const statement of module.program.node.body) {
    if (t.isImportDeclaration(statement)) {
      if (
        statement.phase ||
        statement.attributes?.length ||
        statement.assertions?.length ||
        statement.importKind === "type"
      )
        return;
      for (const specifier of statement.specifiers)
        if (
          t.isImportSpecifier(specifier) &&
          specifier.importKind !== "type" &&
          t.isIdentifier(specifier.imported, { name: "rules" })
        )
          imports.set(specifier.local.name, statement.source.value);
      continue;
    }
    if (
      !t.isExportNamedDeclaration(statement) ||
      statement.declaration ||
      statement.source ||
      statement.exportKind === "type"
    )
      return;
    for (const specifier of statement.specifiers) {
      if (!t.isExportSpecifier(specifier) || specifier.exportKind === "type")
        return;
      if (!t.isIdentifier(specifier.exported, { name: "rules" })) continue;
      if (local !== undefined) return;
      local = specifier.local.name;
    }
  }
  return local && imports.get(local);
}

// Follow the published ESM projection through its factory, without invoking
// properties or treating a similarly named user object as a preset.
function projectedRecipe(value: NodePath) {
  if (
    !value.isMemberExpression({ computed: false }) ||
    !t.isIdentifier(value.node.property, { name: "rules" }) ||
    !t.isIdentifier(value.node.object)
  )
    return false;
  const definition = value.scope.getBinding(value.node.object.name);
  if (
    !definition?.constant ||
    !definition.path.isVariableDeclarator() ||
    !definition.referencePaths.every(
      (ref) =>
        ref.key === "object" &&
        ref.parentPath?.isMemberExpression({ computed: false }) &&
        ref.parentPath.key === "init" &&
        ref.parentPath.parentPath.isVariableDeclarator()
    )
  )
    return false;
  // A local alias must not replace an extracted method or escape.
  for (const use of definition.referencePaths) {
    const variable = use.parentPath?.parentPath;
    if (!variable?.isVariableDeclarator() || !t.isIdentifier(variable.node.id))
      return false;
    const binding = variable.scope.getBinding(variable.node.id.name);
    if (
      !binding?.constant ||
      !binding.referencePaths.every((ref) =>
        ref.parentPath?.isExportSpecifier()
      )
    )
      return false;
  }
  const init = definition.path.get("init");
  if (
    !init.isCallExpression() ||
    !t.isIdentifier(init.node.callee) ||
    init.node.arguments.length
  )
    return false;
  const bind = init.scope.getBinding(init.node.callee.name);
  if (
    !bind?.constant ||
    !bind.path.isFunctionDeclaration() ||
    bind.path.node.async ||
    bind.path.node.generator ||
    bind.path.node.params.length
  )
    return false;
  const statements = bind.path.get("body").get("body");
  const [declaration, result] = statements;
  if (
    statements.length !== 2 ||
    !declaration?.isVariableDeclaration({ kind: "const" }) ||
    declaration.node.declarations.length !== 1 ||
    !result?.isReturnStatement() ||
    !t.isObjectExpression(result.node.argument)
  )
    return false;
  const variable = declaration.get("declarations")[0]!;
  const call = variable.get("init");
  const id = variable.node.id;
  if (!call.isCallExpression() || !t.isObjectPattern(id)) return false;
  const ref = getModuleReference(call.get("callee"));
  if (
    ref?.source !== "@mincho-js/css" ||
    ref.kind !== "import" ||
    ref.unsafe ||
    ref.members.length !== 1 ||
    ref.members[0] !== "defineRules"
  )
    return false;
  const fields = new Map<string, string>();
  for (const field of id.properties) {
    if (
      !t.isObjectProperty(field) ||
      field.computed ||
      !t.isIdentifier(field.key) ||
      !t.isIdentifier(field.value)
    )
      return false;
    fields.set(field.key.name, field.value.name);
  }
  return (
    fields.has("rules") &&
    result.node.argument.properties.every(
      (field) =>
        t.isObjectProperty(field) &&
        !field.computed &&
        t.isIdentifier(field.key) &&
        t.isIdentifier(field.value) &&
        fields.get(field.key.name) === field.value.name
    ) &&
    result.node.argument.properties.some(
      (field) =>
        t.isObjectProperty(field) &&
        t.isIdentifier(field.key, { name: "rules" })
    )
  );
}

function exportedValue(statement: NodePath<t.Statement>, name?: string) {
  if (statement.isExportNamedDeclaration()) {
    const decl = statement.get("declaration");
    if (decl.isFunctionDeclaration() && (!name || decl.node.id?.name === name))
      return decl;
    if (
      !decl.isVariableDeclaration({ kind: "const" }) ||
      decl.node.declarations.length !== 1
    )
      return;
    const [variable] = decl.get("declarations");
    const id = variable!.get("id");
    const init = variable!.get("init");
    if (
      id.isIdentifier() &&
      (!name || id.node.name === name) &&
      init.isExpression()
    )
      return init;
  } else if (statement.isExpressionStatement()) {
    const expr = statement.get("expression");
    if (
      !expr.isAssignmentExpression({ operator: "=" }) ||
      !t.isMemberExpression(expr.node.left) ||
      expr.node.left.computed ||
      !t.isIdentifier(expr.node.left.property)
    )
      return;
    const target = getCjsAssignmentTarget(expr.node.left, expr.scope);
    if (
      target.kind === "property" &&
      target.surface === "exports" &&
      target.exportName !== "__proto__" &&
      (!name || target.exportName === name)
    )
      return expr.get("right");
  }
}

function soleExport(module: SourceModule, imports: number, name: string) {
  const body = module.program.get("body");
  if (
    body.length !== imports + 1 ||
    !body.slice(0, imports).every(input) ||
    module.program.node.directives.some((d) => d.value.value !== "use strict")
  )
    return;
  if (
    body[imports]!.isExpressionStatement() &&
    (!module.id.endsWith(".cjs") ||
      !body.slice(0, imports).every((s) => input(s)?.mode === "require"))
  )
    return;
  if (
    body[imports]!.isExportNamedDeclaration() &&
    !body.slice(0, imports).every((s) => input(s)?.mode === "import")
  )
    return;
  return exportedValue(body[imports]!, name)?.node;
}

export function immutableModuleBinding(
  variable: NodePath<t.VariableDeclarator>
) {
  const { id } = variable.node;
  if (!t.isIdentifier(id)) return;
  const binding = variable.scope.getProgramParent().getOwnBinding(id.name);
  if (
    binding?.constant &&
    binding.kind === "const" &&
    binding.path.node === variable.node
  )
    return binding;
}

// A local export clause adds no initialization step. Resolve its public
// name to the sole immutable definition, on either side of the clause.
function localReaderExport(module: SourceModule, name: string) {
  const body = module.program.get("body");
  const clause = body.find((s) => s.isExportNamedDeclaration());
  const statements = body.filter((s) => s !== clause);
  const declaration = statements[2];
  if (
    body.length !== 4 ||
    !statements.slice(0, 2).every((s) => input(s)?.mode === "import") ||
    module.program.node.directives.some(
      (d) => d.value.value !== "use strict"
    ) ||
    !declaration?.isVariableDeclaration({ kind: "const" }) ||
    declaration.node.declarations.length !== 1 ||
    !clause?.isExportNamedDeclaration() ||
    clause.node.declaration ||
    clause.node.source ||
    clause.node.exportKind === "type" ||
    clause.node.specifiers.length !== 1
  )
    return;
  const [specifier] = clause.node.specifiers;
  const variable = declaration.get("declarations")[0]!;
  const binding = immutableModuleBinding(variable);
  const init = variable.get("init");
  if (
    t.isExportSpecifier(specifier) &&
    specifier.exportKind !== "type" &&
    t.isIdentifier(specifier.exported, { name }) &&
    binding &&
    clause.scope.getBinding(specifier.local.name) === binding &&
    init.isObjectExpression()
  )
    return init;
}

function slot(module: SourceModule, member: t.Node) {
  if (
    !t.isMemberExpression(member) ||
    member.computed ||
    !t.isIdentifier(member.object) ||
    !t.isIdentifier(member.property)
  )
    return;
  const binding = namedImport(module, member.object.name);
  if (binding) return { binding, key: member.property.name };
}

/** Identifying the build endpoint is independent of proving that the rest
 * of its module and its argument construction can join this prefix. */
function readerEndpoint(module: SourceModule, object: NodePath, name: string) {
  if (!object.isObjectExpression()) return;
  const method = object
    .get("properties")
    .find(
      (prop) =>
        prop.isObjectMethod() &&
        !prop.node.computed &&
        t.isIdentifier(prop.node.key, { name })
    );
  if (
    !method?.isObjectMethod({ kind: "method" }) ||
    method.node.async ||
    method.node.generator
  )
    return;
  const result = method.get("body").get("body").at(-1);
  const call = result?.isReturnStatement() ? result.get("argument") : undefined;
  if (!call?.isCallExpression()) return;
  const callee = call.get("callee");
  const ref = getModuleReference(callee);
  if (
    !callee.isIdentifier() ||
    !ref ||
    ref.unsafe ||
    ref.source !== "@mincho-js/css" ||
    ref.members.length !== 1 ||
    ref.members[0] !== "css"
  )
    return;
  const sdk = namedImport(module, callee.node.name);
  if (sdk)
    return { object: object.node, method: method.node, call: call.node, sdk };
}

// Start at the selected property. A returned closure or a local helper can
// reach the SDK even when the outermost return isn't a direct call to css.
function readerImports(object: NodePath, name: string) {
  const pending: NodePath[] = [];
  const seen = new Set<t.Node>();
  const modes = new Set<NamedImport["mode"]>();
  function selectMember(key: string) {
    if (!object.isObjectExpression()) {
      pending.push(object);
      return;
    }
    for (const prop of object.get("properties")) {
      if (
        t.isSpreadElement(prop.node) ||
        prop.node.computed ||
        t.isIdentifier(prop.node.key, { name: key }) ||
        t.isStringLiteral(prop.node.key, { value: key })
      )
        pending.push(prop);
    }
  }
  // A write through a captured object can install the callable after the
  // literal was created. Follow eager uses of that allocation's binding.
  function includeObjectUses(value: NodePath) {
    const declaration = value.parentPath;
    if (
      !declaration?.isVariableDeclarator() ||
      !t.isIdentifier(declaration.node.id)
    )
      return;
    const binding = declaration.scope.getBinding(declaration.node.id.name);
    for (const ref of binding?.referencePaths ?? []) {
      if (ref.isIdentifier() && isEagerProgramExecution(ref)) {
        const statement = ref.getStatementParent();
        if (statement) pending.push(statement);
      }
    }
  }
  selectMember(name);
  includeObjectUses(object);
  while (pending.length) {
    const path = pending.pop()!;
    if (seen.has(path.node)) continue;
    seen.add(path.node);
    if (path.isObjectExpression() && path.node !== object.node)
      includeObjectUses(path);
    const visit = (ref: NodePath) => {
      const origin = getModuleReference(ref);
      if (origin?.source === "@mincho-js/css") {
        modes.add(origin.kind);
      } else if (ref.isReferencedIdentifier()) {
        const binding = ref.scope.getBinding(ref.node.name);
        if (binding?.path.isFunctionDeclaration()) pending.push(binding.path);
        else if (binding?.path.isVariableDeclarator()) {
          const init = binding.path.get("init");
          if (init.isExpression() && init !== object) pending.push(init);
          pending.push(...binding.constantViolations);
        }
      }
    };
    visit(path);
    path.traverse({
      Function(fn) {
        // A local declaration is reached through its uses. A returned
        // callable (including one returned by a getter) is reached here.
        if (fn.isFunctionDeclaration() || fn.parentPath.isVariableDeclarator())
          fn.skip();
      },
      ReferencedIdentifier: visit,
      CallExpression: visit,
      ThisExpression(ref) {
        const member = ref.parentPath;
        if (
          member.isMemberExpression() &&
          !member.node.computed &&
          t.isIdentifier(member.node.property)
        )
          selectMember(member.node.property.name);
        else pending.push(object);
      }
    });
  }
  return modes;
}

/** A physical replacement may declare its own application function. Recognize
 * a self-contained value projection, without calling it or granting SDK rights
 * to wrappers, forwarding exports or an unavailable loader. */
function applicationCss(module: SourceModule) {
  const fn = soleExport(module, 0, "css");
  if (
    !t.isFunction(fn) ||
    fn.async ||
    fn.generator ||
    fn.params.length !== 1 ||
    !t.isIdentifier(fn.params[0])
  )
    return false;
  const parameter = fn.params[0].name;
  function value(node: t.Node | null | undefined): boolean {
    if (!node) return false;
    if (literal(node) || t.isIdentifier(node, { name: parameter })) return true;
    if (
      t.isMemberExpression(node) &&
      !node.computed &&
      t.isIdentifier(node.property)
    )
      return value(node.object);
    return (
      t.isBinaryExpression(node, { operator: "+" }) &&
      value(node.left) &&
      value(node.right)
    );
  }
  if (!t.isBlockStatement(fn.body)) return value(fn.body);
  const [statement] = fn.body.body;
  return (
    fn.body.body.length === 1 &&
    (t.isReturnStatement(statement) || t.isThrowStatement(statement)) &&
    value(statement.argument)
  );
}

function hasApplicationPackage(id: string) {
  for (let dir = dirname(id); dir !== dirname(dir); dir = dirname(dir)) {
    if (dir.endsWith("/node_modules")) return false;
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    const name: unknown = JSON.parse(readFileSync(manifest, "utf8")).name;
    if (typeof name === "string") return name !== "@mincho-js/css";
  }
  return false;
}

function readerShape(
  module: SourceModule,
  binding: NamedImport,
  endpoint: NonNullable<ReturnType<typeof readerEndpoint>>
) {
  const { object, method, call, sdk } = endpoint;
  if (
    (soleExport(module, 2, binding.name) ??
      localReaderExport(module, binding.name)?.node) !== object ||
    object.properties.length !== 1 ||
    method.params.length !== 1 ||
    !t.isIdentifier(method.params[0]) ||
    method.body.body.length !== 1 ||
    method.body.directives.length
  )
    return;
  const arg = call.arguments[0];
  if (
    !t.isIdentifier(call.callee) ||
    call.arguments.length !== 1 ||
    !t.isObjectExpression(arg) ||
    arg.properties.length !== 2
  )
    return;
  const [spread, property] = arg.properties;
  if (
    !t.isSpreadElement(spread) ||
    !t.isIdentifier(spread.argument, { name: method.params[0].name }) ||
    !t.isObjectProperty(property) ||
    property.computed ||
    !t.isIdentifier(property.key) ||
    property.key.name === "__proto__"
  )
    return;
  const read = slot(module, property.value);
  if (
    !read ||
    [sdk.local, read.binding.local].includes(method.params[0].name) ||
    sdk.local === read.binding.local
  )
    return;
  return { value: object, read, sdk };
}

function writerShape(module: SourceModule, binding: NamedImport) {
  const fn = soleExport(module, 1, binding.name);
  if (
    (!t.isFunctionDeclaration(fn) && !t.isFunctionExpression(fn)) ||
    fn.async ||
    fn.generator ||
    fn.params.length ||
    fn.body.body.length !== 1 ||
    fn.body.directives.length
  )
    return;
  const statement = fn.body.body[0];
  if (
    !t.isExpressionStatement(statement) ||
    !t.isAssignmentExpression(statement.expression, { operator: "=" })
  )
    return;
  const { left, right } = statement.expression;
  if (!literal(right)) return;
  const write = slot(module, left);
  if (write && fn.id?.name !== write.binding.local)
    return { value: t.toExpression(t.cloneNode(fn, true, true)), write };
}

export function publishedCall(statement: NodePath<t.Statement>) {
  const value = exportedValue(statement);
  if (value?.isCallExpression()) return value;
}

function isInstalledJavaScript(id: string) {
  return /(?:^|\/)node_modules\//.test(id) && /\.[cm]?js$/.test(id);
}

export function observeProviderFile(dependencies: Set<string>, id: string) {
  if (!isAbsolute(id)) return;
  dependencies.add(id);
  for (let dir = dirname(id); dir !== dirname(dir); dir = dirname(dir)) {
    if (dir.endsWith("/node_modules")) break;
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      dependencies.add(manifest);
    }
  }
}

/** The entire root and each non-SDK module must fit the closed grammar.
 * Following just the terminal's imports would miss other observers. */
export function* proveProviderPrefix(
  owner: SourceModule,
  registrations: ExtractCalls,
  closedRoot: boolean,
  graph: Pick<
    ModuleGraph,
    "resolveImport" | "resolveExport" | "dependencies" | "load"
  >
): ModuleGraphFlow<ProviderPrefix | undefined> {
  const body = owner.program.get("body");
  const { dependencies } = graph;
  const inspected = new Map<string, SourceModule>();
  const executableInputs = new Map<string, RuntimeModuleSource | undefined>();
  function* executableInput(
    id: string
  ): ModuleGraphFlow<RuntimeModuleSource | undefined> {
    if (!executableInputs.has(id)) {
      const view = yield {
        kind: "load",
        id,
        purpose: "consumer-runtime",
        runtimeOnly: true,
        bindingSlotsOnly: true
      };
      let input: RuntimeModuleSource | undefined;
      if (view && typeof view === "object" && "source" in view) {
        if (
          !view.version ||
          createHash("sha256").update(view.source).digest("hex") !==
            view.sourceHash
        )
          throw new Error(
            `Cannot verify executable input for ${id} in ${owner.id}.`
          );
        for (const file of view.watchFiles) dependencies.add(file);
        input = view;
      }
      executableInputs.set(id, input);
    }
    return executableInputs.get(id);
  }
  function* resolve(
    importer: string,
    source: string,
    mode: NamedImport["mode"]
  ): ModuleGraphFlow<string | null> {
    const id = yield* graph.resolveImport(importer, source, mode);
    if (!id || !isAbsolute(id) || !/\.[cm]?[jt]sx?$/.test(id)) return null;
    // A canonical authoring path can stand for multiple host variants.
    const host = yield {
      kind: "resolve",
      importer,
      source,
      mode,
      purpose: "consumer-runtime"
    };
    if (host !== id) return null;
    observeProviderFile(dependencies, id);
    return id;
  }
  function* load(importer: string, binding: NamedImport, selectReader = false) {
    // A single named forwarding declaration adds no initializers. All other
    // module bodies are checked as the actual definition, including extra exports.
    const seen = new Set<string>();
    let name = binding.name;
    let source = binding.source;
    let mode = binding.mode;
    while (seen.size < 32) {
      const id = yield* resolve(importer, source, mode);
      if (!id || seen.has(id)) return;
      seen.add(id);
      let module = yield* graph.load(id);
      inspected.set(id, module);
      if (selectReader) {
        const input = yield* executableInput(id);
        // Workspace sources can pass through loaders. Use the selected
        // executable view to distinguish a runtime-capable replacement.
        if (!input && !isInstalledJavaScript(id)) return;
        if (input && input.source !== module.source) {
          module = {
            id,
            source: input.source,
            program: parseModuleProgram(id, input.source)
          };
        }
      }
      if (
        selectReader &&
        name === "rules" &&
        closedRecipeSeries(owner, binding, registrations)
      ) {
        const forwarded = recipeReexport(module);
        if (forwarded) {
          importer = id;
          source = forwarded;
          mode = "import";
          continue;
        }
      }
      const [forward] = module.program.node.body;
      if (
        module.program.node.body.length !== 1 ||
        !t.isExportNamedDeclaration(forward) ||
        !forward.source ||
        forward.attributes?.length ||
        forward.exportKind === "type" ||
        forward.specifiers.length !== 1
      )
        return { module, name };
      const spec = forward.specifiers[0];
      if (
        !t.isExportSpecifier(spec) ||
        spec.exportKind === "type" ||
        !t.isIdentifier(spec.exported, { name })
      )
        return;
      name = spec.local.name;
      source = forward.source.value;
      mode = "import";
      importer = id;
    }
  }
  // An external environment may decline to supply the registered producer
  // entirely. Even a trailing initializer then needs a diagnostic if we
  // cannot identify which implementation would receive the application call.
  const inspectOpenOrder =
    !closedRoot &&
    body.some((statement) => {
      if (!statement.isExpressionStatement()) return false;
      const call = statement.get("expression");
      return (
        call.isCallExpression() && !!getModuleReference(call.get("callee"))
      );
    });
  let precedingEffect = false;
  let previousReader: string | undefined;
  for (const statement of body) {
    if (input(statement) || statement.isFunctionDeclaration()) continue;
    const call = publishedCall(statement);
    const ref = call && getModuleReference(call.get("callee"));
    const readerKey =
      ref && JSON.stringify([ref.kind, ref.source, ref.members]);
    const needsOwnership =
      precedingEffect ||
      (previousReader !== undefined && readerKey !== previousReader);
    // Multiple calls to the same registered reader with fresh literal arguments
    // can use the existing publication path until another operation intervenes.
    if (
      call &&
      readerKey &&
      ref &&
      !ref.unsafe &&
      registrations[ref.source]?.includes(ref.members.join(".")) &&
      call.node.arguments.length === 1 &&
      plainRule(call.node.arguments[0]) &&
      !isIgnoredExtractionCall(call)
    ) {
      if (previousReader && previousReader !== readerKey)
        precedingEffect = true;
      previousReader = readerKey;
    } else {
      precedingEffect = true;
    }
    if (
      (!needsOwnership && !inspectOpenOrder) ||
      !call ||
      isIgnoredExtractionCall(call)
    )
      continue;
    const callee = call.get("callee");
    if (
      !ref ||
      ref.unsafe ||
      ref.members.length !== 2 ||
      !registrations[ref.source]?.includes(ref.members.join(".")) ||
      !callee.isMemberExpression() ||
      !t.isIdentifier(callee.node.object)
    )
      continue;
    const receiver = namedImport(owner, callee.node.object.name);
    if (!receiver || !ref.members[1]) continue;
    if (receiver.source.startsWith(".") || isAbsolute(receiver.source))
      continue;
    inspected.clear();
    const provider = yield* load(owner.id, receiver, needsOwnership);
    if (!provider)
      throw new Error(
        `Cannot verify ordered extraction of ${ref.source}.${ref.members.join(".")} in ${owner.id}: no selected installed provider source.`
      );
    if (!needsOwnership) continue;
    const target = { ...receiver, name: provider.name };
    const program = provider.module.program;
    const ownWrites = program.get("body").flatMap((statement) => {
      const value = exportedValue(statement, target.name);
      return value ? [value] : [];
    });
    // Direct assignments to an intact exports object take effect in program order.
    const declared =
      ownWrites.at(-1) ?? localReaderExport(provider.module, target.name);
    if (
      declared?.parentPath.isAssignmentExpression() &&
      !commonJsDataPublications(program).has(declared.node)
    )
      throw new Error(
        `Cannot verify the final export ${target.name} in ${provider.module.id}.`
      );
    const forwarded = declared
      ? undefined
      : yield* graph.resolveExport(provider.module, target.name, new Set());
    const object =
      declared ??
      (forwarded && !("external" in forwarded) ? forwarded.path : undefined);
    const endpoint =
      declared && readerEndpoint(provider.module, declared, ref.members[1]);
    const unverified = () =>
      new Error(
        `Cannot verify the selected CSS endpoint for ${provider.module.id} in ${owner.id}.`
      );
    function* selectedCss(
      importer: string,
      mode: NamedImport["mode"],
      direct: boolean
    ): ModuleGraphFlow<string | undefined> {
      const sdkId = yield* resolve(importer, "@mincho-js/css", mode);
      if (!sdkId) throw unverified();
      const sdk = stockMinchoCssEndpoint(sdkId);
      if (sdk && (!direct || !closedRoot)) return sdkId;
      const executable = yield* executableInput(sdkId);
      if (!executable) throw unverified();
      if (!sdk) {
        if (!hasApplicationPackage(sdkId)) throw unverified();
        const replacement = yield* graph.load(sdkId);
        if (
          replacement.source === executable.source &&
          applicationCss(replacement)
        )
          return;
        throw unverified();
      }
      if (!executable.nativeProviderInput)
        fail(sdkId + " has no matching native JS input");
      if (executable.sourceHash !== sdk.sourceHash) throw unverified();
      return sdkId;
    }
    if (!endpoint) {
      const opaque = () =>
        new Error(
          `Cannot verify ordered extraction of ${ref.source}.${ref.members.join(".")} in ${owner.id}: opaque authoring receiver in ${provider.module.id}.`
        );
      if (!object) throw opaque();
      const importer =
        forwarded && !("external" in forwarded)
          ? forwarded.module.id
          : provider.module.id;
      if (
        closedRecipeSeries(owner, receiver, registrations) &&
        projectedRecipe(object) &&
        (yield* selectedCss(importer, "import", false))
      ) {
        const selected = yield* executableInput(importer);
        const origin =
          forwarded && !("external" in forwarded)
            ? forwarded.module
            : provider.module;
        if (
          selected
            ? selected.source === origin.source
            : isInstalledJavaScript(importer)
        )
          continue;
      }
      for (const mode of readerImports(object, ref.members[1]))
        if (yield* selectedCss(importer, mode, false)) throw opaque();
      continue;
    }
    const sdkId = yield* selectedCss(
      provider.module.id,
      endpoint.sdk.mode,
      true
    );
    if (!sdkId) continue;

    function fail(reason: string): never {
      throw new UnsupportedProviderOrder(
        `Cannot safely extract build-time provider ${receiver!.source}.${receiver!.name}.${ref!.members[1]} in ${owner.id}: cannot establish a closed, ordered initialization prefix (${reason}).`
      );
    }
    const reader = readerShape(provider.module, target, endpoint);
    if (!closedRoot) fail("the host cannot close all roots and loaders");
    if (!reader)
      fail(provider.module.id + " contains an unowned read or initializer");
    if (
      (yield* resolve(owner.id, endpoint.sdk.source, endpoint.sdk.mode)) !==
      sdkId
    )
      fail("the owner selects a different CSS endpoint");
    if (
      owner.program.node.directives.some((d) => d.value.value !== "use strict")
    )
      fail("unknown owner directive");
    const operations: ProviderPrefix["operations"] = [];
    const published = new Set<Binding>();
    const aliases: Binding[] = [];
    let writer: NamedImport | undefined;
    let started = false;
    const imports: NamedImport[] = [];
    for (const [index, item] of body.entries()) {
      const dependency = input(item);
      if (dependency && !started) {
        imports.push(dependency);
        continue;
      }
      if (
        item.isExportNamedDeclaration() &&
        !item.node.declaration &&
        !item.node.source &&
        item.node.exportKind !== "type" &&
        item.node.specifiers.length
      ) {
        for (const spec of item.node.specifiers) {
          if (!t.isExportSpecifier(spec) || spec.exportKind === "type")
            fail(item.toString());
          const binding = item.scope.getBinding(spec.local.name);
          if (!binding) fail(item.toString());
          aliases.push(binding);
        }
        continue;
      }
      started = true;
      const output = publishedCall(item);
      if (output) {
        const target = output.node.callee;
        if (
          !t.isMemberExpression(target) ||
          target.computed ||
          !t.isIdentifier(target.object, { name: receiver.local }) ||
          !t.isIdentifier(target.property, { name: ref.members[1] }) ||
          output.node.arguments.length !== 1 ||
          !plainRule(output.node.arguments[0]) ||
          isIgnoredExtractionCall(output)
        )
          fail(output.toString());
        if (output.parentPath.isVariableDeclarator()) {
          const binding = immutableModuleBinding(output.parentPath);
          if (!binding) fail(output.toString());
          published.add(binding);
        }
        operations.push({ kind: "publish", index });
        continue;
      }
      const effect = item.isExpressionStatement()
        ? item.get("expression")
        : undefined;
      if (
        !effect?.isCallExpression() ||
        effect.node.arguments.length ||
        !t.isIdentifier(effect.node.callee) ||
        isIgnoredExtractionCall(effect)
      )
        fail(item.toString());
      const binding = namedImport(owner, effect.node.callee.name);
      if (!binding || (writer && writer.local !== binding.local))
        fail(item.toString());
      writer = binding;
      operations.push({ kind: "write", index });
    }
    if (aliases.some((binding) => !published.has(binding)))
      fail("unowned owner export");
    if (
      !writer ||
      imports.length !== 2 ||
      !imports.some((i) => i.local === writer?.local) ||
      !imports.some((i) => i.local === receiver.local)
    )
      fail("additional root inputs or observers");
    const cjs = imports[0]!.mode === "require";
    if (
      !imports.every((i) => i.mode === imports[0]!.mode) ||
      (cjs && !owner.id.endsWith(".cjs")) ||
      body.some((s) => publishedCall(s) && cjs !== s.isExpressionStatement())
    )
      fail("mixed or ambiguous owner module format");
    if (
      reader.sdk.mode === "require" &&
      [writer.local, receiver.local].includes("require")
    )
      fail("the sidecar require binding is shadowed");
    const effects = yield* load(owner.id, writer);
    if (!effects) fail(writer.source + " has no selected physical definition");
    const setter = writerShape(effects.module, {
      ...writer,
      name: effects.name
    });
    if (!setter)
      fail(effects.module.id + " contains an unowned write or initializer");

    const cells = new Map<string, t.ObjectExpression>();
    function* cell(
      module: SourceModule,
      access: NonNullable<ReturnType<typeof slot>>
    ) {
      const selected = yield* load(module.id, access.binding);
      if (!selected)
        fail(access.binding.source + " has no selected allocation");
      const value = soleExport(selected.module, 0, selected.name);
      if (
        !value ||
        !plainRule(value) ||
        !value.properties.some(
          (prop) =>
            t.isObjectProperty(prop) &&
            (t.isIdentifier(prop.key, { name: access.key }) ||
              t.isStringLiteral(prop.key, { value: access.key }))
        )
      )
        fail(
          selected.module.id + " does not declare the required own data field"
        );
      cells.set(selected.module.id, t.cloneNode(value, true, true));
      return [...cells.keys()].indexOf(selected.module.id);
    }
    const writeCell = yield* cell(effects.module, setter.write);
    const readCell = yield* cell(provider.module, reader.read);
    // Registration alone establishes only a lexical binding. A plain JS loader
    // must also own every selected body, including any forwarding declaration.
    for (const [id, module] of inspected) {
      if (!isInstalledJavaScript(id))
        fail(id + " is not an installed native JS module");
      const native = yield* executableInput(id);
      if (!native?.nativeProviderInput || native.source !== module.source)
        fail(id + " has no matching native JS input");
    }
    return {
      owner: owner.program.toString(),
      operations,
      cells: [...cells.values()],
      sdkMode: reader.sdk.mode,
      writer: {
        binding: writer,
        cell: writeCell,
        parameter: setter.write.binding.local,
        value: setter.value
      },
      reader: {
        binding: receiver,
        cell: readCell,
        parameter: reader.read.binding.local,
        css: reader.sdk.local,
        value: t.cloneNode(reader.value, true, true)
      }
    };
  }
}
