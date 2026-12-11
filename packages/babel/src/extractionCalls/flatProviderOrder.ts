import { types as t, type NodePath } from "@babel/core";
import { createHash } from "node:crypto";
import { getModuleReference } from "../commonjs/bindings.js";
import { commonJsDataPublications } from "../commonjs/modules.js";
import type {
  ModuleGraph,
  ModuleGraphFlow,
  ModuleTarget,
  RuntimeModuleSource,
  SourceModule
} from "../moduleGraph.js";
import { compilerAuthoringEndpoint } from "./authoringContract.js";
import { observeProviderFile, publishedCall } from "./providerPrefix.js";
import { hasImportedStyleRead, projectImportedStyle } from "./importedStyle.js";
import { isIgnoredExtractionCall } from "../transforms/extractionPublication.js";
import { closedData } from "./capturedAuthoringOwner.js";
import {
  UnsupportedProviderOrder,
  type PreparedExtractCalls
} from "./types.js";

type Order = NonNullable<PreparedExtractCalls["flatProviderOrder"]>;

/** Only leaf modules consisting entirely of literal publications qualify.
 * A known export value says nothing about the rest of module initialization. */
function literalModule(program: NodePath<t.Program>, commonjs: boolean) {
  const publications =
    commonjs &&
    !program.node.body.some((s) => t.isExportNamedDeclaration(s)) &&
    commonJsDataPublications(program);
  return (
    !program.node.interpreter &&
    program.node.body.every((statement) => {
      if (t.isEmptyStatement(statement)) return true;
      if (t.isExportNamedDeclaration(statement) && !statement.source) {
        const decl = statement.declaration;
        return (
          (!decl && !statement.specifiers.length) ||
          (t.isVariableDeclaration(decl, { kind: "const" }) &&
            decl.declarations.every(
              ({ id, init }) => t.isIdentifier(id) && !!init && closedData(init)
            ))
        );
      }
      return (
        !!publications &&
        t.isExpressionStatement(statement) &&
        t.isAssignmentExpression(statement.expression) &&
        publications.has(statement.expression.right) &&
        closedData(statement.expression.right)
      );
    })
  );
}

// A bare leaf may publish primitive application state. Keep the actual module
// in application order. This observation grants no permission to evaluate,
// duplicate, or discard the write, or to cross another style registration.
function applicationDataWrite(program: NodePath<t.Program>) {
  const [statement] = program.node.body;
  if (program.node.body.length !== 1 || !t.isExpressionStatement(statement))
    return false;
  const value = statement.expression;
  return (
    t.isAssignmentExpression(value, { operator: "=" }) &&
    t.isMemberExpression(value.left, { computed: false }) &&
    t.isIdentifier(value.left.object, { name: "globalThis" }) &&
    t.isIdentifier(value.left.property) &&
    (t.isBooleanLiteral(value.right) ||
      t.isStringLiteral(value.right) ||
      t.isNumericLiteral(value.right) ||
      t.isNullLiteral(value.right))
  );
}

export function* prepareFlatProviderOrder(
  owner: SourceModule,
  candidates: ReadonlyMap<string, Set<string>>,
  importedCandidates: ReadonlyMap<string, Set<string>>,
  literalLoads: ReadonlySet<string>,
  importsChanged: boolean,
  root: "open" | "entry" | "closed" | undefined,
  authoring: ModuleGraph,
  consumer: ModuleGraph,
  parse: (id: string, source: string) => NodePath<t.Program>
): ModuleGraphFlow<Order | undefined> {
  if (!candidates.size && !importedCandidates.size && !importsChanged) return;
  const providers: Record<
    string,
    Record<
      string,
      "ordinary" | "build-only" | "literal-style" | "runtime-reader"
    >
  > = Object.create(null);
  const inertImports: Record<string, string[]> = Object.create(null);
  const inertRequires: string[] = [];
  if (!candidates.size && !importedCandidates.size)
    return { providers, inertImports, inertRequires, importsChanged };
  function* selectedInput(
    id: string
  ): ModuleGraphFlow<RuntimeModuleSource | undefined> {
    const observed = consumer.modules.get(id)?.runtimeSource;
    if (observed) return observed;
    // A binding-slot view alone describes lexical declarations. Only the
    // closed host's native-input receipt also certifies initialization.
    const native = root === "closed";
    const view = yield {
      kind: "load",
      id,
      purpose: "consumer-runtime",
      runtimeOnly: true,
      ...(native ? { bindingSlotsOnly: true } : { registrationOrder: true })
    };
    if (
      !view ||
      typeof view !== "object" ||
      !("source" in view) ||
      (native && !view.nativeProviderInput) ||
      !view.version ||
      createHash("sha256").update(view.source).digest("hex") !== view.sourceHash
    )
      return;
    for (const file of view.watchFiles) consumer.dependencies.add(file);
    return view;
  }
  function* executable(id: string) {
    const input = yield* selectedInput(id);
    if (input) {
      try {
        return parse(id, input.source);
      } catch {
        /* Unsupported executable dialect. */
      }
    }
  }
  function* optionalModule(
    id: string,
    required: boolean
  ): ModuleGraphFlow<SourceModule | undefined> {
    const cached = authoring.modules.get(id);
    if (cached) return cached;
    if (required) return yield* authoring.load(id);
    const view = yield { kind: "load", id };
    if (typeof view !== "string") return;
    authoring.dependencies.add(id);
    return { id, source: view, program: parse(id, view) };
  }
  let importedStyle: Order["importedStyle"];
  for (const source of new Set([
    ...candidates.keys(),
    ...importedCandidates.keys()
  ])) {
    const names = new Set([
      ...(candidates.get(source) ?? []),
      ...(importedCandidates.get(source) ?? [])
    ]);
    const id = yield* authoring.resolveImport(owner.id, source);
    if (!id) continue;
    const entry = yield* optionalModule(id, candidates.has(source));
    if (!entry) continue;
    const slots: Record<
      string,
      "ordinary" | "build-only" | "literal-style" | "runtime-reader"
    > = Object.create(null);
    for (const name of names) {
      const local = candidates.get(source)?.has(name);
      const imported = importedCandidates.get(source)?.has(name);
      if (local) slots[name] = "ordinary";
      const [head, method] = name.split(".");
      const forwarded = new Map([[entry.id, entry]]);
      let throughStar = false;
      // Follow a named ESM forwarding declaration, including installed export
      // maps. The initialization proof still visits the whole forwarding module.
      let target: ModuleTarget | null = yield* authoring.resolveExport(
        entry,
        head!,
        new Set(),
        function* (id, star) {
          throughStar ||= star;
          const cached = forwarded.get(id);
          if (cached) return cached;
          if (forwarded.size >= 32) return null;
          const next = yield* optionalModule(id, false);
          if (next) forwarded.set(id, next);
          return next ?? null;
        }
      );
      if (!target || "external" in target || !forwarded.has(target.module.id))
        continue;
      if (throughStar && !imported) continue;
      const module = target.module;
      if (method && target.path.isObjectExpression()) {
        const member:
          | NodePath<t.ObjectProperty | t.ObjectMethod | t.SpreadElement>
          | undefined = target.path
          .get("properties")
          .find(
            (p) =>
              p.isObjectMethod({ kind: "method" }) &&
              !p.node.computed &&
              t.isIdentifier(p.node.key, { name: method })
          );
        if (!member || name.split(".").length !== 2) continue;
        target = { ...target, path: member };
      }
      if (
        !target.path.isFunction() ||
        target.path.node.async ||
        target.path.node.generator
      )
        continue;
      const runtimeId = yield* consumer.resolveImport(owner.id, source);
      if (runtimeId !== null && runtimeId !== id) {
        slots[name] = "ordinary";
        continue;
      }
      if (imported) {
        const possibleTerminals = new Set<string>();
        let captured = false;
        target.path.traverse({
          Function(fn) {
            fn.skip();
          },
          MemberExpression(member) {
            if (getModuleReference(member.get("object"))?.kind === "import")
              captured = true;
          },
          CallExpression(call) {
            const ref = getModuleReference(call.get("callee"));
            if (
              ref?.kind === "import" &&
              !ref.unsafe &&
              ref.members.length === 1 &&
              ref.members[0] === "style"
            ) {
              possibleTerminals.add(ref.source);
              if (hasImportedStyleRead(call)) captured = true;
            }
          }
        });
        if (throughStar && !captured) continue;
        if (captured || possibleTerminals.size) {
          const selected = yield* executable(module.id);
          if (
            selected &&
            t.isNodesEquivalent(selected.node, module.program.node)
          ) {
            if (captured) slots[name] = "runtime-reader";
            for (const dependency of possibleTerminals) {
              const id = yield* consumer.resolveImport(module.id, dependency);
              const endpoint = compilerAuthoringEndpoint(
                dependency,
                "style",
                id
              );
              if (
                endpoint &&
                (yield* selectedInput(endpoint.id))?.sourceHash ===
                  endpoint.sourceHash
              )
                slots[name] = "build-only";
            }
          }
        }
      }
      let value = target.path.get("body");
      if (value.isBlockStatement()) {
        const statements = value.get("body");
        if (!statements.slice(0, -1).every((s) => s.isExpressionStatement()))
          continue;
        const last = statements.at(-1);
        if (!last?.isReturnStatement()) continue;
        const arg = last.get("argument");
        if (!arg.isExpression()) continue;
        value = arg;
      }
      if (!value.isCallExpression()) continue;
      const ref = getModuleReference(value.get("callee"));
      if (
        ref?.unsafe ||
        ref?.kind !== "import" ||
        ref.members.length !== 1 ||
        ref.members[0] !== "style"
      )
        continue;
      const endpoint = compilerAuthoringEndpoint(
        ref.source,
        "style",
        yield* authoring.resolveImport(module.id, ref.source)
      );
      if (!endpoint) continue;
      authoring.dependencies.add(endpoint.id);
      slots[name] = "build-only";
      const runtime =
        runtimeId === id ? yield* executable(module.id) : undefined;
      // A host may replace the registered implementation or its style import.
      // Such a binding keeps its ordinary application behavior.
      if (
        runtime &&
        (!t.isNodesEquivalent(runtime.node, module.program.node) ||
          (yield* consumer.resolveImport(module.id, ref.source)) !==
            endpoint.id)
      ) {
        slots[name] = "ordinary";
        continue;
      }
      if (imported) {
        const data = yield* projectImportedStyle(
          owner,
          module,
          source,
          name,
          target.path,
          value,
          { source: ref.source, id: endpoint.id },
          function* (importer, specifier) {
            const resolved = yield* consumer.resolveImport(importer, specifier);
            if (resolved) observeProviderFile(consumer.dependencies, resolved);
            return resolved;
          },
          function* (next) {
            if (
              next === module.id &&
              runtime &&
              t.isNodesEquivalent(runtime.node, module.program.node)
            )
              return module.program;
            return yield* executable(next);
          },
          root === "open"
        );
        if (data) {
          const selectedSdk = yield* selectedInput(endpoint.id);
          if (
            !runtime ||
            runtimeId !== id ||
            (yield* authoring.resolveImport(owner.id, ref.source)) !==
              endpoint.id ||
            (yield* consumer.resolveImport(owner.id, ref.source)) !==
              endpoint.id ||
            (yield* consumer.resolveImport(module.id, ref.source)) !==
              endpoint.id ||
            !selectedSdk ||
            selectedSdk.sourceHash !== endpoint.sourceHash
          )
            throw new UnsupportedProviderOrder(
              `Cannot safely extract build-time provider ${source}.${name} in ${owner.id}: unverified selected style endpoint or factory.`
            );
          importedStyle = data;
        }
      }
      if (!local || !runtime) continue;
      const sdk = yield* selectedInput(endpoint.id);
      if (sdk && sdk.sourceHash !== endpoint.sourceHash) {
        slots[name] = "ordinary";
        continue;
      }
      const configuredEntry =
        imported &&
        root === "entry" &&
        importsChanged &&
        module.id === id &&
        forwarded.size === 1 &&
        candidates.size === 1 &&
        names.size === 1;
      if (
        !sdk ||
        (!configuredEntry &&
          (!literalLoads.size || root === "open" || root === "entry"))
      )
        continue;
      const contract = yield* authoring.authoringCallContract(target);
      const body = module.program.node.body;
      if (
        contract?.terminal !== "style" ||
        body.length !== 2 ||
        !t.isImportDeclaration(body[0]) ||
        body[0].source.value !== ref.source ||
        body[0].specifiers.length !== 1 ||
        body[0].phase != null ||
        body[0].attributes?.length ||
        body[0].assertions?.length ||
        !t.isExportNamedDeclaration(body[1]) ||
        !body[1].declaration ||
        !(
          t.isFunctionDeclaration(body[1].declaration) ||
          (t.isVariableDeclaration(body[1].declaration, { kind: "const" }) &&
            body[1].declaration.declarations.length === 1)
        )
      )
        continue;
      if (configuredEntry) {
        // Publish the compiler's style(literal) directly. No initializer or
        // provider invocation from the application is copied to the sidecar.
        const statements = owner.program.get("body");
        const first = statements.findIndex((s) => !s.isImportDeclaration());
        const statement = statements[first];
        const call = statement?.isExportNamedDeclaration()
          ? publishedCall(statement)
          : undefined;
        const callee = call && getModuleReference(call.get("callee"));
        const rule = call?.node.arguments[0];
        const identifier = call?.get("callee");
        const binding =
          identifier?.isIdentifier() &&
          identifier.scope.getBinding(identifier.node.name);
        if (
          !call ||
          !binding ||
          !binding.path.isImportSpecifier() ||
          binding.referencePaths.length !== 1 ||
          !callee ||
          callee.kind !== "import" ||
          callee.unsafe ||
          callee.source !== source ||
          callee.members.length !== 1 ||
          callee.members[0] !== name ||
          isIgnoredExtractionCall(call) ||
          call.node.arguments.length !== 1 ||
          !t.isObjectExpression(rule) ||
          !closedData(rule) ||
          contract.parameterCount !== 1 ||
          contract.arguments[0]?.kind !== "parameter" ||
          contract.arguments[0].index !== 0 ||
          importedStyle ||
          (yield* authoring.resolveImport(owner.id, ref.source)) !==
            endpoint.id ||
          (yield* consumer.resolveImport(owner.id, ref.source)) !== endpoint.id
        )
          continue;
        const inputs = new Set([module.id, endpoint.id]);
        let independent = true;
        for (const { node } of statements) {
          const request = staticRequest(node);
          if (!request?.source || request.source.value === source) continue;
          if (
            !t.isImportDeclaration(request) ||
            request.phase ||
            request.attributes?.length ||
            request.assertions?.length
          ) {
            independent = false;
            break;
          }
          const selected = yield* consumer.resolveImport(
            owner.id,
            request.source.value
          );
          if (selected) {
            observeProviderFile(consumer.dependencies, selected);
            inputs.add(selected);
          }
          const leaf = selected && (yield* executable(selected));
          if (
            !leaf ||
            !(
              literalModule(leaf, false) ||
              (!request.specifiers.length && applicationDataWrite(leaf))
            )
          ) {
            independent = false;
            break;
          }
        }
        if (!independent) continue;
        importedStyle = {
          owner: owner.program.toString(),
          publications: [first],
          rule,
          endpoint: ref.source,
          inputs: [...inputs]
        };
      } else slots[name] = "literal-style";
    }
    if (Object.keys(slots).length) providers[source] = slots;
  }
  if (!Object.keys(providers).length && !importsChanged) return;
  const sources = new Set<string>();
  for (const statement of owner.program.node.body) {
    const request = staticRequest(statement);
    if (
      request?.source &&
      (!providers[request.source.value] || Object.keys(providers).length > 1)
    )
      sources.add(request.source.value);
  }
  const allowLiteralLoad = Object.values(providers).some((slots) =>
    Object.values(slots).includes("literal-style")
  );
  for (const mode of ["import", "require"] as const) {
    if (mode === "require" && !allowLiteralLoad) continue;
    for (const source of mode === "import" ? sources : literalLoads) {
      const id = yield* consumer.resolveImport(owner.id, source, mode);
      const module = id && (yield* executable(id));
      if (!module || !literalModule(module, mode === "require")) continue;
      if (mode === "require") inertRequires.push(source);
      else
        inertImports[source] = module.node.body.flatMap((s) =>
          t.isExportNamedDeclaration(s) &&
          t.isVariableDeclaration(s.declaration)
            ? Object.keys(t.getBindingIdentifiers(s.declaration))
            : []
        );
    }
  }
  return {
    providers,
    ...(importedStyle && { importedStyle }),
    inertImports,
    inertRequires: inertRequires.sort(),
    importsChanged
  };
}

export function staticRequest(statement: t.Statement) {
  if (t.isImportDeclaration(statement) && statement.importKind !== "type")
    return statement;
  if (
    (t.isExportNamedDeclaration(statement) ||
      t.isExportAllDeclaration(statement)) &&
    statement.source &&
    statement.exportKind !== "type"
  )
    return statement;
}

export function inertStaticRequest(
  request: NonNullable<ReturnType<typeof staticRequest>>,
  names: readonly string[] | undefined
) {
  if (
    !names ||
    request.attributes?.length ||
    request.assertions?.length ||
    (t.isImportDeclaration(request) && request.phase != null)
  )
    return false;
  if (t.isExportAllDeclaration(request)) return true;
  return request.specifiers.every((s) => {
    if (t.isImportNamespaceSpecifier(s) || t.isExportNamespaceSpecifier(s))
      return true;
    const name = t.isImportSpecifier(s)
      ? s.imported
      : t.isExportSpecifier(s)
        ? s.local
        : undefined;
    return (
      !!name && names.includes(t.isIdentifier(name) ? name.name : name.value)
    );
  });
}
