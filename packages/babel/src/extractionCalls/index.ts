import { inertStaticRequest, staticRequest } from "./flatProviderOrder.js";
import { isExternalModule } from "../moduleGraph.js";
import { createReplayAnalysis, type ReplayAnalysis } from "./replayAnalysis.js";
import {
  capturedAuthoringOwner,
  closedData,
  type CapturedAuthoringOwner
} from "./capturedAuthoringOwner.js";
import {
  requireExtractionPublication,
  requireCapturedAuthoringOwner,
  requireCapturedPatternOwner,
  isCommittedCapturedAuthoringOwner,
  isIgnoredExtractionCall
} from "../transforms/extractionPublication.js";
import { isRuntimeSourceReference } from "../optimizations/runtimeSourceReference.js";
import { sourceInvocationResultProof } from "./sourceInvocationResult.js";
import {
  isStaticCssEvalRequireCallExpression,
  getStaticCssEvalLiteralRequireImportPath
} from "../staticCssEval/cjsBindings.js";
import { type NodePath, types as t } from "@babel/core";
export { markBuildEvaluation } from "./evaluation.js";
import {
  extractionExportMembers,
  matchesExtractionExport,
  getExtractionModuleReference,
  getModuleReference,
  isWriteFreeImportAlias,
  isStableNamedImport,
  staticMemberName,
  type ModuleReference,
  type ExtractionReferenceRole
} from "../commonjs/bindings.js";
import type { PluginState, ProgramScope } from "../types.js";
import { proveAuthoringCallSite } from "./authoringCallSite.js";
import { analyzeExtractCalls } from "./analysis.js";
import { builtInExtractionCalls, isBuiltInExtractionCall } from "./builtins.js";
import {
  canonicalExtractCallsFile,
  runExtractCallsAnalysisSync
} from "./filesystem.js";
import type { ExtractCalls, PreparedExtractCalls } from "./types.js";
import { jsxCssPropExtractCalls } from "../jsxCssProp/options.js";
import { analyzeAliasedStaticCssEvalBindingMutation } from "../staticCssEval/sameFile/mutationAliases.js";
import { commonJsExports } from "../commonjs/modules.js";
import { getCjsAssignmentTarget } from "../staticCssEval/cjsExportTargets.js";
import { initializedBefore } from "../optimizations/initializedReferences.js";
import { hasDynamicScope } from "../optimizations/dynamicScope.js";
import {
  hasExtractableBindings,
  isExtractedReference,
  isPublishedSidecarValue,
  planExtractionBindings
} from "../transforms/extractionBindings.js";
import type { Binding } from "@babel/traverse";
import {
  buildEvaluationOwner,
  branchEvaluationFacts,
  isEagerProgramExecution,
  proveEvaluationOrder,
  type EvaluationProof,
  type EvaluationRequirements
} from "./evaluation.js";

export function prepareExtractCalls(
  path: NodePath<t.Program>,
  state: PluginState
): PreparedExtractCalls | undefined {
  if (state.opts.preparedExtractCalls) return state.opts.preparedExtractCalls;
  const extractCalls = jsxCssPropExtractCalls(
    state.opts.jsxCssProp,
    state.opts.extractCalls
  );
  if (extractCalls === undefined) return undefined;

  const root = state.file.opts.root ?? process.cwd();
  const filename = canonicalExtractCallsFile(
    state.file.opts.filename ?? `${root}/__mincho_owner__.ts`
  );

  return runExtractCallsAnalysisSync(
    analyzeExtractCalls(
      {
        extractCalls,
        root,
        filename,
        source: state.file.code,
        program: path,
        parserPlugins: state.file.opts.parserOpts?.plugins
      },
      (module) => (!isExternalModule(module.id) ? module.program : undefined)
    )
  );
}

function isLocalExtractionBinding(callee: NodePath<t.Node>): boolean {
  const program = callee.scope.getProgramParent() as ProgramScope;
  const config = program.minchoData?.extractCalls;

  if (
    callee.isIdentifier() &&
    config?.localBindings.includes(callee.node.name)
  ) {
    const binding = callee.scope.getBinding(callee.node.name);

    if (binding && binding === program.getBinding(callee.node.name))
      return true;
  }
  return false;
}

function localProviderBinding(callee: NodePath<t.Node>): Binding | undefined {
  if (!callee.isIdentifier()) return;
  let binding = callee.scope.getBinding(callee.node.name);
  const seen = new Set<Binding>();
  while (binding?.constant && !seen.has(binding)) {
    seen.add(binding);
    if (
      !binding.path.isVariableDeclarator() ||
      !binding.path.get("id").isIdentifier({ name: binding.identifier.name })
    )
      break;
    const init = binding.path.get("init");
    if (!init.isIdentifier()) break;
    const dependency = init.scope.getBinding(init.node.name);
    if (!dependency) break;
    binding = dependency;
  }
  return binding;
}

function localInvocationsShareState(binding: Binding): boolean {
  const implementation = binding.path.isVariableDeclarator()
    ? binding.path.get("init")
    : binding.path;
  if (!implementation.isFunction()) return true;

  let shared = false;
  implementation.traverse({
    TSType(path) {
      path.skip();
    },
    ReferencedIdentifier(path) {
      // Intrinsic CSS APIs already execute in the build phase. Other captured
      // values can carry provider state between otherwise unrelated calls.
      if (isBuiltInExtractionCall(path)) return;
      const dependency = path.scope.getBinding(path.node.name);
      if (
        !dependency ||
        (dependency.path !== implementation &&
          !dependency.path.findParent((parent) => parent === implementation))
      )
        shared = true;
    },
    "ThisExpression|Super"() {
      shared = true;
    }
  });
  return shared;
}

function matchingExtractionExports(
  callee: NodePath<t.Node>,
  registrations?: ExtractCalls
) {
  const config = (callee.scope.getProgramParent() as ProgramScope).minchoData
    ?.extractCalls;
  const reference = getModuleReference(callee);
  if ((!config && !registrations) || !reference) return [];

  return Object.entries(
    registrations ??
      (reference.kind === "require"
        ? (config!.requires ?? config!.imports)
        : config!.imports)
  ).flatMap(([source, names]) =>
    names
      .filter((name) => matchesExtractionExport(reference, source, name))
      .map((name) => ({ source, name }))
  );
}

/** Registration is a potential authoring effect, not a safety certificate. */
export function isRegisteredExtractionReference(
  callee: NodePath<t.Node>
): boolean {
  return (
    isBuiltInExtractionCall(callee, false) ||
    matchingExtractionExports(callee, builtInExtractionCalls).length > 0 ||
    isLocalExtractionBinding(callee) ||
    matchingExtractionExports(callee).length > 0
  );
}

/**
 * A lowerer may capture a callable while retaining its invocation at runtime.
 * Babel preserves `extra` in cloneNode, unlike node-identity-only ownership.
 */
export function retainRuntimeInvocation(call: t.CallExpression): void {
  call.extra = { ...call.extra, minchoEvaluationOwner: "runtime" };
}

function isRuntimeInvocation(callee: NodePath<t.Node>): boolean {
  const call = callee.parentPath;
  return (
    !!call?.isCallExpression() &&
    call.node.callee === callee.node &&
    call.node.extra?.minchoEvaluationOwner === "runtime"
  );
}

/**
 * Prove capture of a selected imported API endpoint under the existing
 * reference/namespace contract. Invocation and arguments stay in place;
 * selection does not establish a readonly consumer or general purity.
 */
export function canCaptureExtractionCallable(
  callee: NodePath<t.Node>
): boolean {
  // Builtins are the existing selected compiler API contract, not arbitrary
  // registered functions. Local bindings have no complete capture proof:
  // binding.constant alone does not rule out function property/alias effects.
  if (isBuiltInExtractionCall(callee, false)) return true;
  if (isLocalExtractionBinding(callee)) return false;

  return matchingExtractionExports(callee).some((registration) =>
    proveExtractionReference(callee, false, "callable", registration)
  );
}

/**
 * Check registered invocation/reference/evaluation obligations. Dependency
 * collection must still prove that captured bindings can move to the sidecar.
 */
export function isExtractionCall(
  callee: NodePath<t.Node>,
  strict = true
): boolean {
  if (
    isRuntimeInvocation(callee) ||
    (strict && hasOnlyExcludedLocalInvocations(callee))
  )
    return false;
  if (isBuiltInExtractionCall(callee, strict)) return true;
  if (isLocalExtractionBinding(callee))
    return proveExtractionReference(callee, strict, "invocation");

  return matchingExtractionExports(callee).some((registration) =>
    proveExtractionReference(callee, strict, "invocation", registration)
  );
}

function collectArgumentEvaluation(
  argument: NodePath<t.Node>,
  analysis: ReplayAnalysis,
  isPublishedSidecarRead: (value: NodePath<t.Node>) => boolean,
  capturedBindings?: ReadonlySet<Binding>,
  ownsPatternRead?: (binding: Binding) => boolean
): {
  values: NodePath<t.Node>[];
  unknown: NodePath<t.Node>[];
  selectedBranches: Map<t.Node, NodePath<t.Expression>>;
  ownedCalls: Set<t.CallExpression>;
} {
  const values: NodePath<t.Node>[] = [];
  const unknown: NodePath<t.Node>[] = [];
  const selectedBranches = new Map<t.Node, NodePath<t.Expression>>();
  const ownedCalls = new Set<t.CallExpression>();
  const seen = new Map<t.Node, boolean>();
  const visit = (value: NodePath<t.Node>, owned: boolean) => {
    if (!value.node || seen.get(value.node) || (seen.has(value.node) && !owned))
      return;
    const firstVisit = !seen.has(value.node);
    seen.set(value.node, owned);
    if (firstVisit) values.push(value);
    // The exact generated import reads an output already owned by this sidecar.
    // Its CommonJS projection belongs to runtime, not to the replay of the read.
    if (isPublishedSidecarRead(value)) return;
    const plan = analysis.branches.plan(value);
    if (firstVisit && plan.kind === "unknown") unknown.push(value);
    if (owned && value.isCallExpression()) ownedCalls.add(value.node);
    if (plan.selectedBranches)
      selectedBranches.set(
        value.node,
        plan.selectedBranches[plan.selectedBranches.length - 1]!
      );

    if (value.isIdentifier()) {
      const binding = value.scope.getBinding(value.node.name);
      if (binding?.path.isVariableDeclarator()) {
        const initializer = binding.path.get("init");
        if (initializer.isExpression())
          visit(initializer, capturedBindings?.has(binding) ?? false);
        if (
          !analysis.everyPattern(
            binding.path.get("id"),
            (expression) => {
              if (expression.node) visit(expression as NodePath<t.Node>, false);
              return true;
            },
            binding.path.node.init,
            undefined,
            {
              nativeArrayIteration: true,
              canReplayOwnRead: (source) =>
                source === initializer.node && !!ownsPatternRead?.(binding),
              canReplayIteration: (source) =>
                source === initializer.node && !!ownsPatternRead?.(binding)
            }
          )
        )
          unknown.push(binding.path);
      } else if (
        binding &&
        binding.kind !== "module" &&
        binding.kind !== "param" &&
        !binding.path.isIdentifier()
      ) {
        // Unknown declaration forms still expose their dependencies and make
        // the result unproven; they are not silently treated as owner-free.
        visit(binding.path, false);
      }
    }

    for (const operand of plan.operands) {
      // A resolved imported member already names its exact owner. Its whole
      // namespace is not an additional consumer of a leaf-function argument.
      if (operand.use === "receiver" && getModuleReference(value)) continue;
      visit(operand.path, owned && operand.execution === "eager");
    }
    // Deferred bodies remain dependencies, not eager evaluations. Initializers
    // are owned only when the sidecar's binding plan includes their declaration.
    for (const capture of plan.captures) visit(capture, false);
  };
  visit(argument, true);
  return { values, unknown, selectedBranches, ownedCalls };
}

// A later call that consumes the whole initializer already evaluates these
// fields in order. Keep this exception local to its captured declaration.
function capturesCompleteInitializer(
  callee: NodePath<t.Node>,
  object: NodePath<t.ObjectExpression>,
  analysis: ReplayAnalysis
): boolean {
  const call = callee.parentPath;
  const declaration = object.findParent(
    (path) =>
      path.isVariableDeclarator() || path.isFunction() || path.isStatement()
  );
  if (
    !call?.isCallExpression() ||
    call.node.callee !== callee.node ||
    !declaration?.isVariableDeclarator() ||
    !t.isIdentifier(declaration.node.id) ||
    declaration.parentPath.parentPath?.isExportDeclaration()
  )
    return false;
  const plan = planExtractionBindings(call, undefined, analysis);
  return (
    !plan.runtimeBinding &&
    plan.bindings.some(
      (binding) =>
        binding.constant &&
        binding.path === declaration &&
        binding.referencePaths.every((use) =>
          use.findParent((owner) => owner === call)
        )
    )
  );
}

function isUnconditionalModuleCall(
  callee: NodePath<t.Node>,
  peer: NodePath<t.Node>,
  analysis: ReplayAnalysis,
  requirements: EvaluationRequirements,
  options?: {
    initializer?: NodePath<t.Function>;
    before?: (path: NodePath<t.Node>) => boolean;
    ownsArgumentPrefix?: (owner: NodePath<t.CallExpression>) => boolean;
  }
): boolean {
  const invocation = callee.parentPath;
  if (
    invocation?.isCallExpression() &&
    invocation.node.callee === callee.node &&
    invocation.node.extra?.minchoEvaluationOwner === "build"
  )
    // JSX has already selected this complete expression for compilation.
    // Its component's runtime placement is not the operation's build phase;
    // captured bindings must still pass the actual sidecar capture plan.
    return hasExtractableBindings(invocation, analysis);
  const { initializer, before } = options ?? {};
  const enclosing = before
    ? undefined
    : callee.parentPath?.findParent(
        (parent) =>
          parent.isFunction() ||
          (parent.isCallExpression() &&
            requirements.replay(parent) !== "unknown")
      );
  let insideReplayedCall = enclosing?.isCallExpression() === true;

  for (let child = callee.parentPath; child; child = child.parentPath) {
    const parent = child.parentPath;
    if (!parent) return false;
    if (parent.isProgram())
      return !before || child.getAllPrevSiblings().every(before);
    if (parent === initializer && child.key === "body") return true;
    if (child === enclosing) insideReplayedCall = false;

    // Module declarations are scheduled by extractionBindings. Inside a
    // local initializer an earlier declarator must finish before this call.
    if (
      ((!initializer || before) && parent.isVariableDeclaration()) ||
      (before && parent.isBlockStatement() && child.listKey === "body")
    ) {
      if (before && !child.getAllPrevSiblings().every(before)) return false;
      continue;
    }
    if (
      parent.isExpressionStatement() ||
      parent.isExportNamedDeclaration() ||
      parent.isExportDefaultDeclaration() ||
      (parent.isVariableDeclarator() && child.key === "init")
    )
      continue;

    const plan = analysis.branches.plan(parent);
    if (plan.kind === "unknown") return false;
    const stepIndex = plan.steps.findIndex(
      (step) => step.kind === "evaluate" && step.operand.path === child
    );
    const step = plan.steps[stepIndex];
    if (!step || step.kind !== "evaluate") return false;

    if (step.operand.execution !== "eager") return false;
    if (insideReplayedCall) continue;
    if (
      analysis.branches.proveSteps(
        plan.steps.slice(0, stepIndex),
        requirements
      ) === "unknown" &&
      !(parent.isCallExpression() && options?.ownsArgumentPrefix?.(parent))
    )
      return false;

    // A provider call after the object also depends on its remaining fields.
    // A peer within the object already checks its own evaluation prefix.
    if (
      parent.isObjectExpression() &&
      (peer.getFunctionParent() !== parent.getFunctionParent() ||
        peer.node.start == null ||
        parent.node.end == null ||
        peer.node.start >= parent.node.end) &&
      analysis.branches.proveSteps(
        plan.steps.slice(stepIndex + 1),
        requirements
      ) === "unknown" &&
      !capturesCompleteInitializer(peer, parent, analysis)
    )
      return false;
  }
  return false;
}

function initializedProviderRead(
  path: NodePath<t.Identifier>
): EvaluationProof {
  const binding = path.scope.getBinding(path.node.name);
  if (!binding)
    return ["undefined", "NaN", "Infinity"].includes(path.node.name)
      ? "proven"
      : "unknown";
  return binding.kind === "var" ||
    binding.path.isFunctionDeclaration() ||
    binding.path.isImportNamespaceSpecifier() ||
    isStableNamedImport(binding) ||
    (binding.path.isVariableDeclarator() &&
      initializedBefore(binding.path, path))
    ? "proven"
    : "unknown";
}

/** Static module dependencies execute before the owner body. Each proof
 * checks the executable initializers and expressions at its own boundary. */
function orderedProviderStatement(
  path: NodePath<t.Node>,
  declarator: (path: NodePath<t.VariableDeclarator>) => boolean,
  evaluate: (value: NodePath<t.Node>) => boolean
): boolean {
  if (
    !isRuntimeSourceReference(path) ||
    path.isImportDeclaration() ||
    path.isExportAllDeclaration() ||
    path.isFunctionDeclaration()
  )
    return true;
  if (path.isExportNamedDeclaration() || path.isExportDefaultDeclaration()) {
    const value = path.get("declaration") as NodePath<t.Node | null>;
    return (
      !value.node ||
      orderedProviderStatement(value as NodePath<t.Node>, declarator, evaluate)
    );
  }
  if (path.isVariableDeclaration())
    return (
      ["const", "let", "var"].includes(path.node.kind) &&
      path.get("declarations").every(declarator)
    );
  if (path.isVariableDeclarator()) return declarator(path);
  return evaluate(path.isExpressionStatement() ? path.get("expression") : path);
}

function hasClosedProviderBody(
  program: NodePath<t.Program>,
  source: string,
  initializer?: NodePath<t.CallExpression>,
  memberCalls?: Set<NodePath<t.CallExpression>>
): boolean {
  const requirements: EvaluationRequirements = {
    binding: initializedProviderRead,
    replay(path) {
      if (!path.isCallExpression()) return "unknown";
      if (initializer) return path === initializer ? "proven" : "unknown";
      const callee = path.get("callee");
      const reference = getModuleReference(callee);
      if (
        reference?.kind !== "import" ||
        reference.source !== source ||
        !path.get("arguments").every(closedExpression)
      )
        return "unknown";
      if (reference.members.length === 1) return "proven";
      // A nested endpoint must join the same ordered publication group.
      // Merely reading a member of this provider gives no such authority.
      if (
        !memberCalls ||
        reference.members.includes(null) ||
        !(
          path.parentPath.isExpressionStatement() ||
          (path.parentPath.isVariableDeclarator() && path.key === "init")
        ) ||
        !matchingExtractionExports(callee).length
      )
        return "unknown";
      memberCalls.add(path);
      return "proven";
    }
  };
  function closedExpression(path: NodePath<t.Node>): boolean {
    return proveEvaluationOrder(path, requirements) === "proven";
  }
  const declarator = (item: NodePath<t.VariableDeclarator>): boolean => {
    const id = item.get("id");
    if (!id.isIdentifier()) {
      // A deferred consumer can cross a closed literal binding. Prove the
      // reads too, and keep the separate eager-initializer TDZ check below.
      const init = item.get("init");
      return (
        !initializer &&
        item.parentPath.isVariableDeclaration({ kind: "const" }) &&
        (id.isObjectPattern() || id.isArrayPattern()) &&
        (init.isObjectExpression() || init.isArrayExpression()) &&
        closedExpression(init) &&
        createReplayAnalysis(item.scope).everyPattern(
          id,
          (value) => !value.node || closedExpression(value as NodePath<t.Node>),
          init.node
        )
      );
    }
    // A local function body can read a later module binding. Its single
    // invocation, rather than the declaration's position, orders that read.
    if (
      initializer &&
      !item.scope
        .getBinding(id.node.name)
        ?.referencePaths.every(
          (read) =>
            !read.isReferencedIdentifier() ||
            read.parentPath.isExportSpecifier() ||
            initializedBefore(
              item,
              read.getFunctionParent() ? initializer : read
            )
        )
    )
      return false;
    const init = item.get("init");
    return !init.node || (init.isExpression() && closedExpression(init));
  };
  return program
    .get("body")
    .every((statement) =>
      orderedProviderStatement(statement, declarator, closedExpression)
    );
}

function hasClosedProviderImports(
  program: NodePath<t.Program>,
  source: string
): boolean {
  return program.get("body").every((statement) => {
    if (statement.isImportDeclaration()) {
      if (statement.node.source.value === source) return true;
      // Previously proven calls have already moved to this same sidecar.
      if (
        statement.node.source.value ===
        (program.scope as ProgramScope).minchoData.cssFile
      )
        return true;
      // The compiler's own class merger has a fixed inert runtime contract;
      // do not infer that contract from a user import's spelling alone.
      const generatedCx = (
        program.scope as ProgramScope
      ).minchoData.imports?.get("@mincho-js/css/classname:cx");
      return (
        statement.node.source.value === "@mincho-js/css/classname" &&
        statement.node.specifiers.length === 1 &&
        generatedCx !== undefined &&
        statement.node.specifiers[0].local.name === generatedCx.name
      );
    }
    if (
      statement.isExportAllDeclaration() ||
      (statement.isExportNamedDeclaration() && statement.node.source)
    )
      return statement.node.source?.value === source;
    return true;
  });
}

function moduleConstStatement(call: NodePath<t.CallExpression>) {
  const declarator = call.parentPath;
  if (
    !declarator.isVariableDeclarator() ||
    call.key !== "init" ||
    !t.isIdentifier(declarator.node.id)
  )
    return;
  const declaration = declarator.parentPath;
  if (
    !declaration.isVariableDeclaration({ kind: "const" }) ||
    declaration.node.declarations.length !== 1
  )
    return;
  const statement = declaration.parentPath.isExportNamedDeclaration()
    ? declaration.parentPath
    : declaration;
  return statement.parentPath.isProgram() ? statement : undefined;
}

/** A private, synchronous function with a single direct module initializer
 * call executes its eager body once. The ordinary expression-order proof
 * still checks every step between a provider use and that body. */
function directModuleInitializer(
  fn: NodePath<t.Function>
):
  | { fn: NodePath<t.FunctionDeclaration>; call: NodePath<t.CallExpression> }
  | undefined {
  if (
    !fn.isFunctionDeclaration() ||
    !fn.parentPath.isProgram() ||
    !fn.node.id ||
    fn.node.params.length
  )
    return;
  const call = eagerModuleInvocation(fn);
  if (
    !call ||
    call.node.arguments.length ||
    moduleConstStatement(call)?.parentPath !== fn.parentPath
  )
    return;
  return { fn, call };
}

/** Only a direct, single module call can supply the activation's order.
 * A deferred function has no such site; an observed but unproven call stays in place. */
function eagerModuleInvocation(
  fn: NodePath<t.Function>
): NodePath<t.CallExpression> | false | undefined {
  const declaration = fn.isFunctionDeclaration()
    ? fn
    : fn.key === "init" && fn.parentPath?.isVariableDeclarator()
      ? fn.parentPath
      : undefined;
  const id = declaration?.node.id;
  const binding =
    declaration && t.isIdentifier(id)
      ? declaration.parentPath.scope.getBinding(id.name)
      : undefined;
  for (const use of binding?.referencePaths ?? [fn]) {
    const call = use.parentPath;
    if (
      !(call?.isCallExpression() || call?.isOptionalCallExpression()) ||
      call.node.callee !== use.node ||
      !isEagerProgramExecution(call)
    )
      continue;
    if (
      !call.isCallExpression() ||
      call.node.optional ||
      fn.node.async ||
      fn.node.generator ||
      !fn.node.params.every((param) => t.isIdentifier(param)) ||
      (binding &&
        (binding.path !== declaration ||
          !binding.constant ||
          binding.referencePaths.length !== 1)) ||
      (declaration?.isVariableDeclarator() &&
        !initializedBefore(declaration, call))
    )
      return false;
    return call;
  }
}

/** A local callable can own build work only if it has a reachable use.
 * An unused or exported declaration is not an excluded call site. */
function hasOnlyExcludedLocalInvocations(path: NodePath<t.Node>): boolean {
  const fn = path.getFunctionParent();
  const declaration = fn?.isFunctionDeclaration()
    ? fn
    : fn?.parentPath?.isVariableDeclarator() && fn.key === "init"
      ? fn.parentPath
      : undefined;
  if (
    !declaration ||
    declaration.parentPath?.isExportDeclaration() ||
    declaration.parentPath?.parentPath?.isExportDeclaration()
  )
    return false;
  const id = declaration.get("id") as NodePath<t.Node>;
  if (!id.isIdentifier()) return false;
  const binding = id.scope.getBinding(id.node.name);
  if (!binding?.constant || !binding.referencePaths.length) return false;
  const program = path.scope.getProgramParent().path;
  if (!program.isProgram()) return false;
  const branches = branchEvaluationFacts(program);
  return binding.referencePaths.every((reference) => {
    const call = reference.parentPath;
    return (
      call?.isCallExpression() &&
      call.node.callee === reference.node &&
      branches.isUnexecuted(call)
    );
  });
}

/** No executable local reference may invoke or expose this deferred function. */
function isDeferredProviderInvocation(call: NodePath<t.Node>): boolean {
  for (
    let fn = call.getFunctionParent();
    fn;
    fn = fn.parentPath?.getFunctionParent() ?? null
  ) {
    const declaration = fn.isFunctionDeclaration()
      ? fn
      : fn.parentPath?.isVariableDeclarator() && fn.key === "init"
        ? fn.parentPath
        : undefined;
    if (!declaration) continue;
    const id = declaration.get("id") as NodePath<t.Node>;
    if (!id.isIdentifier()) continue;
    const binding = declaration.scope.getBinding(id.node.name);
    if (!binding?.constant) continue;
    if (
      binding.referencePaths.every(
        (reference) =>
          reference.isExportNamedDeclaration() ||
          reference.parentPath?.isExportSpecifier() ||
          reference.findParent((parent) => parent === fn)
      )
    )
      return true;
  }
  return false;
}

type ExtractionProofIntent = "callable" | "invocation";

type ExtractionProofReference =
  | ModuleReference
  | {
      kind: "local";
      unsafe?: string;
    };

function proveExtractionReference(
  callee: NodePath<t.Node>,
  strict: boolean,
  intent: ExtractionProofIntent,
  registration?: { source: string; name: string }
): boolean {
  const { source, name } = registration ?? {};
  const analysis = createReplayAnalysis(callee.scope);
  // No AST edits occur during a proof. Reuse plain reference resolution within
  // this query; mutation-sensitive extraction proofs remain separate below.
  const references = new WeakMap<t.Node, ModuleReference | null>();
  const moduleReference = (path: NodePath<t.Node>) => {
    if (!references.has(path.node))
      references.set(path.node, getModuleReference(path));
    return references.get(path.node)!;
  };
  if (analysis.branches.isUnexecuted(callee)) return false;
  const target = moduleReference(callee);
  // Literal dotted exports and bare CommonJS defaults use the same safety
  // checks as nested paths. An undotted export can share a namespace too.
  if (registration) {
    if (
      !target ||
      !matchesExtractionExport(target, registration.source, registration.name)
    )
      return false;
  } else if (!isLocalExtractionBinding(callee)) return false;
  const members =
    target && registration
      ? extractionExportMembers(target, registration.name)
      : [];

  const config = (callee.scope.getProgramParent() as ProgramScope).minchoData
    ?.extractCalls;
  const receiverOrigins = (reference: ModuleReference) => {
    const id = config?.resolvedSources?.[reference.kind][reference.source];
    const metadata = id ? config?.exportOrigins?.[id] : undefined;
    let receiver = reference.members.slice(0, -1);
    if (
      receiver[0] === "default" &&
      reference.interop &&
      (reference.interop === "node" || !metadata?.esModule)
    )
      receiver = receiver.slice(1);

    if (receiver.length === 0 || receiver.includes(null)) return [];

    return Object.entries(metadata?.exports ?? {}).flatMap(
      ([encoded, origin]) => {
        const prefix = JSON.parse(encoded) as string[];
        return prefix.every((member, index) => receiver[index] === member)
          ? [{ origin, members: receiver.slice(prefix.length) }]
          : [];
      }
    );
  };
  const selectedOrigins = target ? receiverOrigins(target) : [];
  const selectedModule = target
    ? config?.resolvedSources?.[target.kind][target.source]
    : undefined;
  const selectedKind = target?.kind;
  const selectedLocal = !registration
    ? localProviderBinding(callee)
    : undefined;
  const program = callee.scope.getProgramParent().path;
  const staticScope = program.isProgram() && !hasDynamicScope(program);
  const providerInvocations: NodePath<t.Node>[] = [];
  const requiredProviderMembers = new Set<NodePath<t.CallExpression>>();
  if (
    intent === "invocation" &&
    (selectedLocal
      ? localInvocationsShareState(selectedLocal)
      : members.length === 1)
  ) {
    let usedClosedBody = false;
    let closedBody: boolean | undefined;
    let closedImports: boolean | undefined;
    program.traverse({
      "CallExpression|OptionalCallExpression"(call) {
        if (analysis.branches.isUnexecuted(call)) return;
        const sibling = call.get("callee") as NodePath<t.Node>;
        if (sibling.node === callee.node) return;
        if (selectedLocal) {
          if (localProviderBinding(sibling) === selectedLocal)
            providerInvocations.push(sibling);
          return;
        }
        // A function boundary does not prove deferred execution: an IIFE,
        // locally invoked initializer, or synchronous callback can mutate the
        // provider before this call. Keep those uses in the invocation/order
        // proof rather than moving a later call ahead of unknown execution.
        const reference = moduleReference(sibling);
        if (!reference || reference.members.length !== 1) return;
        const id = config?.resolvedSources?.[reference.kind][reference.source];
        const sameProvider =
          (selectedModule !== undefined && id === selectedModule) ||
          (selectedModule === undefined &&
            id === undefined &&
            reference.kind === selectedKind &&
            reference.source === source);
        if (!sameProvider) return;
        if (
          staticScope &&
          source &&
          target?.kind === "import" &&
          isDeferredProviderInvocation(call) &&
          (closedBody ??= hasClosedProviderBody(
            program,
            source,
            undefined,
            requiredProviderMembers
          ))
        ) {
          if ((closedImports ??= hasClosedProviderImports(program, source))) {
            usedClosedBody = true;
            return;
          }
          // During static dependency evaluation this direct const argument
          // is still uninitialized. It orders the deferred invocation, while
          // closedBody proves the effects crossed by moving the selected call.
          if (
            call.isCallExpression() &&
            call.get("arguments").some((argument) => {
              if (!argument.isIdentifier()) return false;
              const binding = argument.scope.getBinding(argument.node.name);
              if (
                binding?.kind !== "const" ||
                !binding.constant ||
                !binding.path.isVariableDeclarator() ||
                !t.isIdentifier(binding.path.node.id, {
                  name: argument.node.name
                })
              )
                return false;
              const declaration = binding.path.parentPath;
              if (
                !declaration.isVariableDeclaration() ||
                declaration.node.declarations.length !== 1
              )
                return false;
              const statement =
                declaration.parentPath.isExportNamedDeclaration()
                  ? declaration.parentPath
                  : declaration;
              return statement.parentPath === program;
            })
          ) {
            usedClosedBody = true;
            return;
          }
        }
        providerInvocations.push(sibling);
      }
    });
    if (!usedClosedBody) requiredProviderMembers.clear();
    for (const member of requiredProviderMembers)
      providerInvocations.push(member.get("callee"));
  }
  // Provenance only. Module exports may alias through reexports, mixed ESM/CJS
  // access, or repeated loads, so use one conservative identity, not fresh calls.
  const moduleOriginIdentity = {};
  const validatedModuleCalls = new Set<t.CallExpression>();
  const groupModuleCalls = new Map<
    t.CallExpression,
    NodePath<t.CallExpression>
  >();
  // A separately imported initializer can change state closed over by a
  // nested method without touching its receiver or its arguments.
  let firstIndependentEffect = Infinity;
  let moduleOriginsComplete = true;
  let loaderStable = staticScope;
  program.traverse({
    "CallExpression|OptionalCallExpression"(node) {
      if (!node.isCallExpression() && !node.isOptionalCallExpression()) return;
      const path: NodePath<t.CallExpression | t.OptionalCallExpression> = node;
      if (
        target?.kind === "import" &&
        members.length > 1 &&
        path.node.end != null &&
        path.node.end < firstIndependentEffect
      ) {
        const invoked = moduleReference(path.get("callee"));
        const id =
          invoked?.kind === "import" &&
          config?.resolvedSources?.import[invoked.source];
        if (
          id &&
          (id !== selectedModule ||
            invoked.members.length === 1 ||
            invoked.members[0] !== target.members[0]) &&
          isEagerProgramExecution(path)
        )
          firstIndependentEffect = path.node.end;
      }
      if (
        !path.isCallExpression() ||
        !isStaticCssEvalRequireCallExpression(path.node, path.scope)
      )
        return;
      // Resolving a constant specifier is not permission to move its read
      // before initialization. Prove its actual evaluation before granting
      // either source-backed or registered-loader provenance.
      const visiting = new Set<t.Node>();
      const specifierRequirements: EvaluationRequirements = {
        replay: () => "unknown",
        primitiveBinding: (identifier) =>
          analysis.branches.proveBinding(
            identifier,
            specifierRequirements,
            visiting,
            true
          ),
        binding: (identifier) =>
          analysis.branches.proveBinding(
            identifier,
            specifierRequirements,
            visiting
          )
      };
      const specifier = path.get("arguments")[0];
      if (
        !specifier ||
        analysis.branches.proveStableValue(specifier, specifierRequirements) !==
          "proven"
      ) {
        moduleOriginsComplete = false;
        return;
      }
      const source = getStaticCssEvalLiteralRequireImportPath(
        path.node,
        path.scope
      );
      const id =
        source === null
          ? undefined
          : config?.resolvedSources?.require?.[source];
      if (id && config?.exportOrigins?.[id])
        validatedModuleCalls.add(path.node);
      else if (
        source !== null &&
        (config?.requires ?? config?.imports)?.[source]?.length
      )
        groupModuleCalls.set(path.node, path);
      else moduleOriginsComplete = false;
    },
    Identifier(path) {
      if (
        !isRuntimeSourceReference(path) ||
        path.scope.getBinding(path.node.name)
      )
        return;
      if (
        ["globalThis", "global", "window", "self"].includes(path.node.name) &&
        path.isReferencedIdentifier()
      )
        loaderStable = false;
      if (path.node.name !== "require") return;
      const parent = path.parentPath;
      const referenced = path.isReferencedIdentifier();
      const declared = path.isBindingIdentifier();
      if (
        (referenced || declared) &&
        !(parent.isCallExpression() && parent.node.callee === path.node)
      )
        loaderStable = false;
    }
  });
  if (groupModuleCalls.size && !loaderStable) moduleOriginsComplete = false;
  type SafetyCheck = {
    local: EvaluationProof;
    dependencies: Set<SafetyCheck>;
    dependents: Set<SafetyCheck>;
  };
  const pendingCheck = (): SafetyCheck => ({
    local: "pending",
    dependencies: new Set(),
    dependents: new Set()
  });
  const root = pendingCheck();
  let current = root;
  const requireCheck = (
    requirement: SafetyCheck,
    owner = current
  ): EvaluationProof => {
    owner.dependencies.add(requirement);
    requirement.dependents.add(owner);
    return requirement.local === "unknown"
      ? "unknown"
      : requirementsProven(requirement)
        ? "proven"
        : "pending";
  };
  // Local completion is not a replay proof while a reachable obligation is
  // pending. A cycle is proven only when every member has completed its work.
  const requirementsProven = (check: SafetyCheck): boolean => {
    const pending = [check];
    const seen = new Set<SafetyCheck>();
    while (pending.length) {
      const requirement = pending.pop()!;
      if (seen.has(requirement)) continue;
      seen.add(requirement);
      if (requirement.local !== "proven") return false;
      pending.push(...requirement.dependencies);
    }
    return true;
  };
  // A callable read cannot discharge invocation/argument obligations for the
  // same node. Namespace consumers always request the stronger proof below.
  const callableChecks = new Map<t.Node, SafetyCheck>();
  const invocationChecks = new Map<t.Node, SafetyCheck>();
  const groupModuleChecks = new Map<t.CallExpression, SafetyCheck>();
  const capturedOwnerCandidates = new Map<
    t.CallExpression,
    CapturedAuthoringOwner
  >();
  const publicationCandidates = new Map<
    t.CallExpression,
    NodePath<t.CallExpression>
  >();
  (intent === "callable" ? callableChecks : invocationChecks).set(
    callee.node,
    root
  );
  // A recursive query adds an obligation; it does not prove that obligation.
  // The root is accepted only after every reachable local check has completed.
  const orderChecks = new Map<t.Node, SafetyCheck>();
  const buildChecks = new Map<t.CallExpression, SafetyCheck>();
  const programScope = callee.scope.getProgramParent() as ProgramScope;
  const { cssFile } = programScope.minchoData;
  const isPublishedSidecarRead = (value: NodePath<t.Node>): boolean =>
    isPublishedSidecarValue(programScope, value);
  const isSharedValue = (value: NodePath<t.Node>): EvaluationProof =>
    value.isIdentifier() &&
    (isPublishedSidecarRead(value) ||
      moduleReference(value)?.source === cssFile)
      ? "proven"
      : "unknown";
  const isReplayedValue = (value: NodePath<t.Node>): EvaluationProof => {
    const reference = value.isCallExpression() ? value.get("callee") : value;
    const checked = invocationChecks.get(reference.node);
    if (checked) return requireCheck(checked);
    if (value.isCallExpression()) {
      if (!isRegisteredCall(reference)) return "unknown";
      const dependency = invocationChecks.get(reference.node);
      return dependency ? requireCheck(dependency) : "proven";
    }
    return isSharedValue(value);
  };
  let publicationReferences: Set<t.Node> | undefined;
  const referenceFormation = (path: NodePath<t.Node>): EvaluationProof => {
    if (!publicationReferences) {
      publicationReferences = new Set();
      const program = path.scope.getProgramParent().path;
      if (program.isProgram() && !hasDynamicScope(program)) {
        for (const entry of commonJsExports(program, "").exports.values()) {
          if (
            entry.kind !== "expression" ||
            !t.isExpressionStatement(entry.declaration)
          )
            continue;
          const assignment = entry.declaration.expression;
          if (
            !t.isAssignmentExpression(assignment, { operator: "=" }) ||
            entry.expression !== assignment.right
          )
            continue;
          const target = getCjsAssignmentTarget(assignment.left, program.scope);
          // The canonical collector proves this is the intact CJS exports
          // alias. Its direct slot reference does not read that slot. Nested
          // module.exports reads still need a separate getter/effect proof.
          if (target.kind === "property" && target.surface === "exports")
            publicationReferences.add(assignment.left);
        }
      }
    }
    return publicationReferences.has(path.node) ? "proven" : "unknown";
  };
  const bindingValues = new Set<t.Node>();
  const orderRequirements: EvaluationRequirements = {
    replay: isReplayedValue,
    sharedValue: isSharedValue,
    reference: referenceFormation,
    primitiveBinding(identifier) {
      return analysis.branches.proveBinding(
        identifier,
        orderRequirements,
        bindingValues,
        true
      );
    },
    binding(identifier: NodePath<t.Identifier>): EvaluationProof {
      return analysis.branches.proveBinding(
        identifier,
        orderRequirements,
        bindingValues
      );
    }
  };

  const argumentConsumers = new Set<t.Node>();
  let moduleSuspensions: Array<number | null | undefined> | undefined;

  const crossesModuleSuspension = (sibling: NodePath<t.Node>) => {
    if (!moduleSuspensions) {
      moduleSuspensions = [];

      const recordSuspension = (path: NodePath<t.Node>) => {
        for (let child = path; child.parentPath; child = child.parentPath) {
          const parent = child.parentPath;

          // Method keys run when their object/class is created. Function
          // bodies run later and do not suspend the surrounding module.
          if (
            parent.isFunction() &&
            !(
              child.key === "key" &&
              "computed" in parent.node &&
              parent.node.computed
            )
          )
            return;
        }

        // An enclosing await starts before its operand's callee. Its resume
        // boundary can still separate that call from a later provider call.
        // A for-await loop first resumes after evaluating its iterable, not
        // after its entire body has completed.
        moduleSuspensions!.push(
          path.node.start,
          path.isForOfStatement() ? path.node.right.end : path.node.end
        );
      };

      callee.scope.getProgramParent().path.traverse({
        AwaitExpression: recordSuspension,
        ForOfStatement(path) {
          if (path.node.await) recordSuspension(path);
        }
      });
    }

    const first = callee.node.start;
    const second = sibling.node.start;

    return moduleSuspensions.some(
      (position) =>
        position == null ||
        first == null ||
        second == null ||
        (Math.min(first, second) < position &&
          position < Math.max(first, second))
    );
  };

  const reject = (check: SafetyCheck) => {
    const pending = [check];

    while (pending.length) {
      const unsafe = pending.pop()!;
      if (unsafe.local === "unknown") continue;

      unsafe.local = "unknown";
      pending.push(...unsafe.dependents);
    }
  };

  const proveCandidate = (
    sibling: NodePath<t.Node>,
    proofIntent: ExtractionProofIntent,
    callOrder?: SafetyCheck
  ): boolean => {
    // Cache only within this analysis: extraction can change the AST before
    // the next call. A cycle is provisional until all its dependencies pass.
    const checks =
      proofIntent === "callable" ? callableChecks : invocationChecks;
    const previous = checks.get(sibling.node);
    if (previous) {
      requireCheck(previous);
      if (callOrder) requireCheck(callOrder, previous);
      return previous.local !== "unknown";
    }

    const check = pendingCheck();
    requireCheck(check);
    checks.set(sibling.node, check);
    if (callOrder) requireCheck(callOrder, check);
    const parent = current;
    current = check;

    try {
      // A CommonJS namespace's broad unsafe result may concern another export.
      // Decide safety only after checking this candidate's exact member path.
      const candidate =
        proofIntent === "callable"
          ? getSafeReference(sibling, "callable")
          : getCallReference(sibling);

      if (candidate && !candidate.unsafe && check.local !== "unknown")
        check.local = "proven";
      else reject(check);

      return check.local !== "unknown";
    } finally {
      current = parent;
    }
  };

  let initializer: NodePath<t.FunctionDeclaration> | null | undefined;
  const sharedInitializer = (sibling: NodePath<t.Node>) => {
    const fn = callee.getFunctionParent();
    if (
      !staticScope ||
      !fn ||
      fn !== sibling.getFunctionParent() ||
      target?.kind !== "import" ||
      !source ||
      members.length !== 1
    )
      return;
    if (initializer === undefined) {
      const activation = directModuleInitializer(fn);
      initializer =
        activation &&
        providerInvocations.every((use) => use.getFunctionParent() === fn) &&
        hasClosedProviderImports(program, source) &&
        hasClosedProviderBody(program, source, activation.call)
          ? activation.fn
          : null;
    }
    return initializer ?? undefined;
  };

  const isRegisteredCall = (
    sibling: NodePath<t.Node>,
    role: ExtractionReferenceRole = "callee",
    capturedFunctions?: ReadonlySet<t.Node>,
    ownedCalls?: ReadonlySet<t.CallExpression>,
    requestedIntent: ExtractionProofIntent = "invocation"
  ): boolean => {
    const target = moduleReference(sibling);
    const siblingModule = target
      ? config?.resolvedSources?.[target.kind][target.source]
      : undefined;
    const sameEndpoint =
      sibling.node === callee.node ||
      (target !== null &&
        target.members.length === members.length &&
        target.members.every((member, index) => member === members[index]) &&
        ((selectedModule !== undefined && siblingModule === selectedModule) ||
          (sibling.isIdentifier() &&
            callee.isIdentifier() &&
            sibling.scope.getBinding(sibling.node.name) !== undefined &&
            sibling.scope.getBinding(sibling.node.name) ===
              callee.scope.getBinding(callee.node.name))));
    // A callable can reach the selected owner through unknown contents or
    // captures even when it receives no owner argument. Observing the exact
    // selected endpoint still asks the candidate's proof question; it does
    // not turn a callable capture into movement of that invocation.
    const invokesTrackedOwner =
      role === "consumer" ||
      (role === "invocation" &&
        (!sameEndpoint || requestedIntent === "invocation"));
    // A call being checked must not become its own unsafe consumer through
    // recursive checks of a registered function passed as an argument.
    if (role === "consumer" && argumentConsumers.has(sibling.node)) {
      const consumer = invocationChecks.get(sibling.node);
      return consumer !== undefined && requireCheck(consumer) !== "unknown";
    }

    // Ignored calls stay at runtime and may mutate the shared namespace.
    const call = sibling.parentPath;
    if (call?.isCallExpression() && isIgnoredExtractionCall(call)) return false;

    if (
      (invokesTrackedOwner || requestedIntent === "invocation") &&
      isRuntimeInvocation(sibling)
    )
      return false;

    const buildOwner =
      role === "build" &&
      call?.isCallExpression() &&
      call.node.extra?.minchoEvaluationOwner === "build"
        ? call
        : buildEvaluationOwner(sibling);
    if (buildOwner) {
      let check = buildChecks.get(buildOwner.node);
      if (check) {
        requireCheck(check);
        return check.local !== "unknown";
      }
      check = pendingCheck();
      buildChecks.set(buildOwner.node, check);
      requireCheck(check);
      const parent = current;
      current = check;
      try {
        // This is a dependency on the actual compiler-selected owner, not a
        // registration or purity fact for its nested calls. Use the same
        // capture plan that the eventual sidecar collector must commit.
        if (
          target?.unsafe ||
          isInsideExtractCallsImplementation(buildOwner) ||
          !hasExtractableBindings(buildOwner) ||
          !isRegisteredCall(buildOwner.get("callee"))
        )
          reject(check);
        else if (check.local !== "unknown") check.local = "proven";
        return check.local !== "unknown";
      } finally {
        current = parent;
      }
    }

    if (isBuiltInExtractionCall(sibling, false)) return true;

    const local = isLocalExtractionBinding(sibling);
    if (!config || (!local && (!target || target.members.includes(null))))
      return false;

    const receiver = members.slice(0, -1);
    const siblingReceiver = target?.members.slice(0, -1) ?? [];
    const sharesReceiver =
      target !== null &&
      ((receiver.length > 0 &&
        receiver.every((member, index) => target.members[index] === member)) ||
        (siblingReceiver.length > 0 &&
          siblingReceiver.every(
            (member, index) => members[index] === member
          )) ||
        // Renamed barrel exports retain the original receiver's execution order.
        receiverOrigins(target).some((sibling) =>
          selectedOrigins.some(
            (selected) =>
              selected.origin === sibling.origin &&
              (selected.members.every(
                (member, index) => sibling.members[index] === member
              ) ||
                sibling.members.every(
                  (member, index) => selected.members[index] === member
                ))
          )
        ));
    const proofIntent =
      invokesTrackedOwner || (sharesReceiver && sibling.node !== callee.node)
        ? "invocation"
        : requestedIntent;
    if (proofIntent === "invocation" && isRuntimeInvocation(sibling))
      return false;
    const consumesNamespace =
      proofIntent === "invocation" &&
      call?.isCallExpression() &&
      call
        .get("arguments")
        .flatMap(
          (argument) =>
            collectArgumentEvaluation(
              argument,
              analysis,
              isPublishedSidecarRead
            ).values
        )
        .some((argument) => {
          const reference = moduleReference(argument);
          if (!reference) return false;

          const exports =
            reference.kind === "require"
              ? (config.requires ?? config.imports)
              : config.imports;

          return exports[reference.source]?.some((name) => {
            const receiver = name.split(".").slice(0, -1);
            return (
              reference.members.length <= receiver.length &&
              reference.members.every(
                (member, index) => member === null || member === receiver[index]
              )
            );
          });
        });

    // Sharing a receiver can make call order observable. Distinct calls must
    // keep their unconditional module execution in the sidecar. Independent
    // and standalone component-local authoring stays valid. Check direct
    // consumers before extraction can detach their namespace references.
    let callOrder: SafetyCheck | undefined;
    if (
      invokesTrackedOwner ||
      consumesNamespace ||
      (proofIntent === "invocation" &&
        providerInvocations.some(
          (invocation) => invocation.node === sibling.node
        )) ||
      (sharesReceiver && sibling.node !== callee.node)
    ) {
      callOrder = orderChecks.get(sibling.node);
      if (callOrder) requireCheck(callOrder);
      else {
        callOrder = pendingCheck();
        requireCheck(callOrder);
        orderChecks.set(sibling.node, callOrder);
        const parent = current;
        current = callOrder;
        try {
          const body = sharedInitializer(sibling);
          if (
            !isUnconditionalModuleCall(
              callee,
              sibling,
              analysis,
              orderRequirements,
              { initializer: body }
            ) ||
            !isUnconditionalModuleCall(
              sibling,
              callee,
              analysis,
              orderRequirements,
              { initializer: body }
            ) ||
            crossesModuleSuspension(sibling)
          )
            reject(callOrder);
          else if (callOrder.local !== "unknown") callOrder.local = "proven";
        } finally {
          current = parent;
        }
      }
      if (callOrder.local === "unknown") return false;
    }

    // An eager argument call moves as part of its extraction root. This is an
    // execution-ownership fact, not an independent extraction or purity proof.
    // Other uses of the same binding must still pass their own safety checks.
    if (
      call?.isCallExpression() &&
      call.node.callee === sibling.node &&
      ownedCalls?.has(call.node) &&
      !target?.unsafe
    )
      return true;

    // A registered wrapper owns direct leaf calls inside its callback, not
    // consumers of captured values or namespace receiver calls.
    if (
      role === "callee" &&
      capturedFunctions &&
      sibling.isIdentifier() &&
      call?.isCallExpression() &&
      call.node.callee === sibling.node &&
      target?.members.length === 1 &&
      !target.unsafe &&
      sibling.findParent((parent) => capturedFunctions.has(parent.node))
    )
      return true;

    if (local) return proveCandidate(sibling, proofIntent, callOrder);
    if (!target) return false;

    const exports =
      target.kind === "require"
        ? (config.requires ?? config.imports)
        : config.imports;
    const exportName =
      target.kind === "require" && target.members.length === 0
        ? "default"
        : target.members.join(".");

    if (exports[target.source]?.includes(exportName) !== true) return false;

    return proveCandidate(sibling, proofIntent, callOrder);
  };
  const getSafeReference = (
    candidate: NodePath<t.Node>,
    candidateIntent: ExtractionProofIntent
  ): ExtractionProofReference | null => {
    if (analysis.branches.isUnexecuted(candidate)) return null;
    if (candidate.isIdentifier() && isLocalExtractionBinding(candidate)) {
      const binding = candidate.scope.getBinding(candidate.node.name);
      return binding?.constant ? { kind: "local" } : null;
    }
    return getExtractionModuleReference(candidate, (sibling, role) =>
      isRegisteredCall(
        sibling,
        role,
        undefined,
        undefined,
        sibling.node === candidate.node ? candidateIntent : "callable"
      )
    );
  };
  const getCallReference = (
    candidate: NodePath<t.Node>
  ): ExtractionProofReference | null => {
    if (
      isRuntimeInvocation(candidate) ||
      analysis.branches.isUnexecuted(candidate)
    )
      return null;
    // The root keeps its invocation/order obligations. Neighboring callee
    // uses need a safe reference, not permission to move their invocations;
    // consumer/shared-receiver uses still request the stronger proof.
    let reference = getSafeReference(candidate, "invocation");
    if (!reference || reference.unsafe) return reference;

    // Flat named exports can close over shared provider state without exposing
    // a receiver. A guarded sibling must not be replayed unconditionally before
    // this call; use the same invocation/order proof as namespace consumers.
    for (const sibling of providerInvocations) {
      if (
        sibling.node !== candidate.node &&
        !isRegisteredCall(sibling, "invocation")
      )
        return { ...reference, unsafe: "Unproven provider invocation order" };
    }

    const call = candidate.parentPath;
    if (!call?.isCallExpression()) return reference;

    argumentConsumers.add(candidate.node);
    try {
      const bindingPlan = planExtractionBindings(call, undefined, analysis);
      if (bindingPlan.runtimeBinding) {
        const binding = bindingPlan.runtimeBinding;
        reference = {
          ...reference,
          unsafe: `Runtime binding ${binding.identifier.name}`
        };
        // Capture already failed. Only a diagnostic for this call needs the
        // argument proof, which can explain the specific effect on that input.
        if (
          !strict ||
          current !== root ||
          reference.kind !== "require" ||
          !call
            .get("arguments")
            .some(
              (arg) =>
                arg.isIdentifier() &&
                arg.scope.getBinding(arg.node.name) === binding
            )
        )
          return reference;
      }
      const capturedBindings = new Set(bindingPlan.bindings);
      const bindingOwners = new Map<Binding, SafetyCheck>();
      const buildOnlyBinding = (binding: Binding): boolean => {
        const previous = bindingOwners.get(binding);
        if (previous) {
          requireCheck(previous);
          return previous.local !== "unknown";
        }
        const check = pendingCheck();
        bindingOwners.set(binding, check);
        requireCheck(check);
        const parent = current;
        current = check;
        try {
          const declaration = binding.path.isVariableDeclarator()
            ? binding.path.parentPath
            : binding.path;
          if (
            declaration.parentPath?.isExportDeclaration() ||
            !binding.referencePaths.every(buildOnlyUse)
          )
            reject(check);
          else if (check.local !== "unknown") check.local = "proven";
          return check.local !== "unknown";
        } finally {
          current = parent;
        }
      };
      const buildOnlyUse = (use: NodePath<t.Node>): boolean => {
        if (isExtractedReference(use)) return true;
        if (use === call || use.findParent((parent) => parent === call))
          return true;
        for (
          let owner: NodePath<t.Node> | null = use;
          owner;
          owner = owner.parentPath
        ) {
          if (owner.isCallExpression()) {
            const callee = owner.get("callee");
            if (isRegisteredExtractionReference(callee))
              return isRegisteredCall(callee, "consumer");
          }
          if (owner.isVariableDeclarator() || owner.isFunctionDeclaration()) {
            if (!owner.node.id) return false;
            const identifiers = t.getBindingIdentifiers(owner.node.id);
            return (
              Object.keys(identifiers).length > 0 &&
              Object.keys(identifiers).every((name) => {
                const alias = owner.scope.getBinding(name);
                return alias !== undefined && buildOnlyBinding(alias);
              })
            );
          }
        }
        return false;
      };
      const argumentsEvaluation = call.get("arguments").map((argument) =>
        collectArgumentEvaluation(
          argument,
          analysis,
          isPublishedSidecarRead,
          capturedBindings,
          (binding) =>
            capturedBindings.has(binding) &&
            binding.path.isVariableDeclarator() &&
            Object.keys(t.getBindingIdentifiers(binding.path.node.id)).every(
              (name) => {
                const sibling = binding.scope.getBinding(name);
                return (
                  !!sibling &&
                  sibling.path.node === binding.path.node &&
                  buildOnlyBinding(sibling)
                );
              }
            )
        )
      );
      const ownedCalls = new Set(
        argumentsEvaluation.flatMap((argument) => [...argument.ownedCalls])
      );
      // This token exists only for this replay proof. Opaque producers in the
      // same group can share any result; none receives a fresh identity.
      const inertCapturedCalls = new Set<t.CallExpression>();
      const replayGroupIdentity = {};
      // A runtime observation boundary conditional on enforced publication,
      // not physical freshness. Artifacts may share hidden runtime state. This
      // token never escapes this proof context into general mutation analysis.
      const runtimeArtifactIdentity = {};
      // Follow plain projections of a published result to each local consumer.
      // Defaults, computed keys and rest can execute code of their own.
      const publicationBindings = (
        declaration: NodePath<t.VariableDeclarator | t.FunctionDeclaration>
      ): Binding[] | undefined => {
        const id = declaration.node.id;
        if (
          !id ||
          (!t.isIdentifier(id) &&
            !(
              t.isObjectPattern(id) &&
              id.properties.length > 0 &&
              id.properties.every(
                (p) =>
                  t.isObjectProperty(p) &&
                  !p.computed &&
                  t.isIdentifier(p.value)
              )
            ))
        )
          return;
        const bindings: Binding[] = [];
        for (const name of Object.keys(t.getBindingIdentifiers(id))) {
          const binding = declaration.scope.getBinding(name);
          if (!binding?.constant || binding.path.node !== declaration.node)
            return;
          bindings.push(binding);
        }
        return bindings;
      };
      const hasBuildConsumer = (outputs: Binding[]): boolean => {
        const pending = [...outputs];
        const visited = new Set<Binding>();
        while (pending.length) {
          const output = pending.pop()!;
          if (visited.has(output)) continue;
          visited.add(output);
          for (const reference of output.referencePaths) {
            for (
              let owner: NodePath<t.Node> | null = reference.parentPath;
              owner;
              owner = owner.parentPath
            ) {
              if (
                owner.isCallExpression() &&
                (!owner.getFunctionParent() || buildEvaluationOwner(owner)) &&
                !isRuntimeInvocation(owner.get("callee")) &&
                isRegisteredExtractionReference(owner.get("callee"))
              )
                return true;
              if (
                owner.isVariableDeclarator() ||
                owner.isFunctionDeclaration()
              ) {
                const aliases = publicationBindings(owner);
                if (!aliases) return true;
                for (const alias of aliases) pending.push(alias);
                break;
              }
            }
          }
        }
        return false;
      };
      const proveTerminalPublication = (
        producer: NodePath<t.CallExpression>
      ): boolean => {
        let result: NodePath<t.Node> = producer;
        while (
          result.parentPath?.isObjectProperty() &&
          result.parentPath.node.value === result.node &&
          result.parentPath.parentPath?.isObjectExpression() &&
          result.parentPath.parentPath.node.properties.every(
            (property) => t.isObjectProperty(property) && !property.computed
          )
        )
          result = result.parentPath.parentPath;
        const declaration = result.parentPath;
        if (
          !declaration?.isVariableDeclarator() ||
          declaration.node.init !== result.node ||
          producer.getFunctionParent()
        )
          return false;
        const outputs = publicationBindings(declaration);
        if (
          !outputs ||
          hasBuildConsumer(outputs) ||
          isInsideExtractCallsImplementation(producer) ||
          isIgnoredExtractionCall(producer) ||
          !hasExtractableBindings(producer, analysis) ||
          isReplayedValue(producer) === "unknown"
        )
          return false;
        publicationCandidates.set(producer.node, producer);
        return true;
      };
      for (const sibling of bindingPlan.copiedSiblingEffects) {
        // The binding emitter would copy this complete declaration. Only an
        // existing terminal publication proof may transfer the extra effect.
        if (
          !isRegisteredExtractionReference(sibling.get("callee")) ||
          !proveTerminalPublication(sibling)
        )
          return {
            ...reference,
            unsafe: "Unproven copied sibling initializer"
          };
      }
      const hasEagerGroupUses = (
        output: Binding,
        seen = new Set<Binding>()
      ): boolean => {
        if (seen.has(output)) return true;
        const next = new Set(seen).add(output);
        return output.referencePaths.every((reference) => {
          for (
            let owner: NodePath<t.Node> | null = reference.parentPath;
            owner;
            owner = owner.parentPath
          ) {
            if (
              owner.isFunction() ||
              owner.isAssignmentPattern() ||
              owner.isAwaitExpression() ||
              owner.isYieldExpression()
            )
              return false;
            if (owner.isCallExpression())
              return (
                (!owner.getFunctionParent() ||
                  buildEvaluationOwner(owner) !== undefined) &&
                !isRuntimeInvocation(owner.get("callee")) &&
                isRegisteredExtractionReference(owner.get("callee"))
              );
            if (owner.isVariableDeclarator()) {
              if (!t.isIdentifier(owner.node.id)) return false;
              const alias = owner.scope.getBinding(owner.node.id.name);
              return alias !== undefined && hasEagerGroupUses(alias, next);
            }
            if (owner.isStatement()) return false;
          }
          return false;
        });
      };
      const groupOwnsResult = (
        producer: NodePath<t.CallExpression>
      ): boolean => {
        for (
          let owner: NodePath<t.Node> | null = producer.parentPath;
          owner;
          owner = owner.parentPath
        ) {
          if (
            owner.isFunction() ||
            owner.isAssignmentExpression() ||
            owner.isAssignmentPattern() ||
            owner.isAwaitExpression() ||
            owner.isYieldExpression()
          )
            return false;
          if (owner.isVariableDeclarator()) {
            if (!t.isIdentifier(owner.node.id)) return false;
            const output = owner.scope.getBinding(owner.node.id.name);
            if (!output || !hasEagerGroupUses(output)) return false;
            const captured =
              capturedBindings.has(output) ||
              output.referencePaths.some((reference) => {
                const consumer = reference.findParent((path) =>
                  path.isCallExpression()
                );
                return (
                  consumer?.isCallExpression() &&
                  isRegisteredExtractionReference(consumer.get("callee")) &&
                  planExtractionBindings(
                    consumer,
                    undefined,
                    analysis
                  ).bindings.includes(output)
                );
              });
            return captured && buildOnlyBinding(output);
          }
          if (owner.isCallExpression())
            return (
              isRegisteredExtractionReference(owner.get("callee")) &&
              isReplayedValue(owner) !== "unknown"
            );
          if (owner.isExpressionStatement())
            return owner.node.expression === producer.node;
          if (owner.isStatement()) return false;
        }
        return false;
      };
      const proveGroupModule = (
        loader: NodePath<t.CallExpression>
      ): boolean => {
        const previous = groupModuleChecks.get(loader.node);
        if (previous) return requireCheck(previous) !== "unknown";
        const check = pendingCheck();
        groupModuleChecks.set(loader.node, check);
        requireCheck(check);
        const parent = current;
        current = check;
        try {
          const reference = getExtractionModuleReference(loader, (use, role) =>
            isRegisteredCall(use, role, undefined, ownedCalls)
          );
          if (!reference || reference.unsafe || reference.kind !== "require")
            reject(check);
          else if (check.local !== "unknown") check.local = "proven";
          return check.local !== "unknown";
        } finally {
          current = parent;
        }
      };
      const consumedImportCalls = new Map<t.CallExpression, string>();
      const isProvenReplayImportRead = (
        value: NodePath<t.Identifier>,
        binding: Binding
      ): boolean => {
        if (!isWriteFreeImportAlias(binding)) return false;
        // The same owned node is already a terminal sidecar value in the
        // evaluation plan. A live-import flag does not undo that publication.
        if (isPublishedSidecarRead(value) || isStableNamedImport(binding))
          return true;
        const call = value.parentPath;
        if (!call?.isCallExpression() || call.node.callee !== value.node)
          return false;
        const origin = moduleReference(value);
        if (origin?.kind !== "import" || origin.unsafe) return false;
        const id = config?.resolvedSources?.import[origin.source];
        const metadata = id ? config?.exportOrigins?.[id] : undefined;
        const key = JSON.stringify(origin.members);
        // This is a consumed callable already followed to its actual producer,
        // not proof that arbitrary imported values can move ahead of their use.
        if (
          metadata?.exports?.[key] !== undefined &&
          metadata.authoringCalls?.[key] !== undefined &&
          !metadata.unknownExports?.some(
            (path) => path === "[]" || path === key
          )
        )
          return true;
        if (isCommittedCapturedAuthoringOwner(call)) return true;
        // Captured owners are proved while walking the selected arguments.
        // Keep the exact call pending until that same group records its owner.
        consumedImportCalls.set(call.node, value.node.name);
        return true;
      };
      for (const { values, unknown, selectedBranches } of argumentsEvaluation) {
        let reassigned: string | undefined;
        const capturedFunctions = new Set<t.Node>();
        if (unknown.length > 0)
          return {
            ...reference,
            unsafe: `Unknown argument evaluation ${unknown[0]!.node.type}`
          };
        for (const value of values) {
          if (value.isFunction()) capturedFunctions.add(value.node);
          if (value.isIdentifier()) {
            const binding = value.scope.getBinding(value.node.name);
            if (
              binding?.constant === false &&
              !isProvenReplayImportRead(value, binding)
            )
              reassigned = value.node.name;

            const program = value.scope.getProgramParent().path;
            if (
              (binding?.path.isVariableDeclarator() ||
                binding?.path.isFunctionDeclaration() ||
                binding?.path.isClassDeclaration()) &&
              isSharedValue(value) !== "proven" &&
              program.isProgram()
            ) {
              const mutation = analyzeAliasedStaticCssEvalBindingMutation(
                program,
                binding,
                {
                  selectedBranches,
                  moduleOriginIdentity:
                    moduleOriginsComplete && validatedModuleCalls.size > 0
                      ? moduleOriginIdentity
                      : undefined,
                  callResultProof(value) {
                    if (
                      moduleOriginsComplete &&
                      value.isCallExpression() &&
                      (validatedModuleCalls.has(value.node) ||
                        groupModuleCalls.has(value.node)) &&
                      [...groupModuleCalls.values()].every(proveGroupModule)
                    ) {
                      const source = getStaticCssEvalLiteralRequireImportPath(
                        value.node,
                        value.scope
                      )!;
                      const id = config?.resolvedSources?.require?.[source];
                      const metadata = id
                        ? config?.exportOrigins?.[id]
                        : undefined;
                      const primitivePaths = metadata?.primitiveExports
                        ?.map((encoded) => JSON.parse(encoded) as string[])
                        .filter((path) => {
                          const encoded = JSON.stringify(path);
                          if (!(
                            metadata.readablePaths?.includes(encoded) ||
                            metadata.ownDataPaths?.includes(encoded)
                          ))
                            return false;
                          return ![
                            ...(metadata.unknownExports ?? []),
                            ...(metadata.unknownContents ?? [])
                          ].some((unknown) => {
                            const prefix = JSON.parse(unknown) as string[];
                            return (
                              prefix.length <= path.length &&
                              prefix.every(
                                (name, index) => path[index] === name
                              )
                            );
                          });
                        });
                      return {
                        kind: "module-origin",
                        identity: moduleOriginIdentity,
                        primitivePaths
                      };
                    }
                    const artifact = analysis.artifactResult(value);
                    if (artifact) return artifact;
                    if (!value.isCallExpression()) return;
                    const sourceResult = sourceInvocationResultProof(
                      value,
                      (use, role) =>
                        isRegisteredCall(
                          use,
                          role,
                          capturedFunctions,
                          ownedCalls
                        )
                    );
                    if (sourceResult) return sourceResult;
                    // Earlier group publication may already have replaced a sibling
                    // callback. Its committed exact-node obligation remains in force.
                    if (isCommittedCapturedAuthoringOwner(value))
                      return {
                        kind: "build-owned",
                        identity: replayGroupIdentity
                      };
                    const capturedOwner = capturedAuthoringOwner(
                      value,
                      isRegisteredExtractionReference
                    );
                    if (
                      capturedOwner &&
                      capturedBindings.has(
                        capturedOwner.declaration.scope.getBinding(
                          (capturedOwner.declaration.node.id as t.Identifier)
                            .name
                        )!
                      ) &&
                      capturedOwner.consumers.every(
                        (consumer) => isReplayedValue(consumer) !== "unknown"
                      )
                    ) {
                      capturedOwnerCandidates.set(value.node, capturedOwner);
                      for (const consumer of capturedOwner.consumers)
                        publicationCandidates.set(consumer.node, consumer);
                      return {
                        kind: "build-owned",
                        identity: replayGroupIdentity
                      };
                    }

                    if (
                      isRegisteredExtractionReference(value.get("callee")) &&
                      groupOwnsResult(value) &&
                      isReplayedValue(value) !== "unknown"
                    )
                      return {
                        kind: "build-owned",
                        identity: replayGroupIdentity
                      };
                    if (
                      isRegisteredExtractionReference(value.get("callee")) &&
                      proveTerminalPublication(value)
                    )
                      return {
                        kind: "materialized-artifact",
                        identity: runtimeArtifactIdentity
                      };
                    const sourceReference = getModuleReference(
                      value.get("callee")
                    );
                    if (
                      sourceReference &&
                      !sourceReference.unsafe &&
                      !sourceReference.members.includes(null)
                    ) {
                      const id =
                        config?.resolvedSources?.[sourceReference.kind][
                          sourceReference.source
                        ];
                      const metadata = id
                        ? config?.exportOrigins?.[id]
                        : undefined;
                      const syntheticDefault =
                        sourceReference.interop === "node" ||
                        (Boolean(sourceReference.interop) &&
                          !metadata?.esModule);
                      const members =
                        syntheticDefault &&
                        sourceReference.members[0] === "default"
                          ? sourceReference.members.slice(1)
                          : sourceReference.members;
                      const shape =
                        metadata?.closedOwnAllocations?.[
                          JSON.stringify(members)
                        ];
                      const declaration = value.parentPath;
                      const producerBinding =
                        declaration?.isVariableDeclarator() &&
                        declaration.node.init === value.node &&
                        t.isIdentifier(declaration.node.id)
                          ? declaration.scope.getBinding(
                              declaration.node.id.name
                            )
                          : undefined;
                      const capturedInert =
                        metadata?.inertInvocations?.[
                          JSON.stringify(members)
                        ] === "call" &&
                        producerBinding !== undefined &&
                        capturedBindings.has(producerBinding);
                      if (
                        shape &&
                        buildOnlyUse(value) &&
                        (capturedInert || isReplayedValue(value) !== "unknown")
                      ) {
                        if (capturedInert) inertCapturedCalls.add(value.node);
                        return {
                          kind: "closed-own-allocation",
                          identity: value.node,
                          shape
                        };
                      }
                    }
                    const proof = proveAuthoringCallSite(value, (use, role) =>
                      isRegisteredCall(use, role, capturedFunctions, ownedCalls)
                    );
                    if (
                      !proof ||
                      proof.calls.some(
                        (dependency) =>
                          isReplayedValue(dependency) === "unknown"
                      )
                    )
                      return;
                    // Replay may still be pending; isReplayedValue records its
                    // requirement on the current check. Final acceptance waits
                    // for the entire existing obligation graph to complete.
                    return proof.terminal === "style"
                      ? { kind: "primitive" }
                      : { kind: "build-owned", identity: value.node };
                  },
                  skippedPatternDefaults: analysis.skippedDefaults,
                  isReadOnlyCall(consumer) {
                    // The call need not be readonly when its entire input graph
                    // moves with it. Every consumer must prove that ownership;
                    // registration alone cannot hide a runtime-observed mutation.
                    if (!buildOnlyUse(consumer)) return false;
                    const init = binding.path.isVariableDeclarator()
                      ? binding.path.get("init")
                      : undefined;
                    // A value produced by another replayed call remains shared
                    // across sidecar consumers and publications. Keep that call's
                    // proof obligation; explicit writes still reject extraction.
                    return (
                      (init?.isCallExpression() &&
                        isReplayedValue(init) !== "unknown") ||
                      buildOnlyBinding(binding)
                    );
                  }
                }
              );
              if (mutation.kind !== "proved-unmodified")
                return {
                  ...reference,
                  unsafe:
                    mutation.kind === "unknown"
                      ? `Unproven argument binding ${value.node.name}: ${mutation.reason} (${mutation.path.node.type})`
                      : `Mutated argument binding ${value.node.name}`
                };
            }
          }
          const consumed = getExtractionModuleReference(
            value,
            (sibling, role) =>
              isRegisteredCall(sibling, role, capturedFunctions, ownedCalls)
          );
          if (consumed?.unsafe)
            return { ...reference, unsafe: consumed.unsafe };
        }
        if (reassigned)
          return { ...reference, unsafe: `Reassigned binding ${reassigned}` };
      }
      for (const [producer, name] of consumedImportCalls)
        if (!capturedOwnerCandidates.has(producer))
          return { ...reference, unsafe: `Reassigned binding ${name}` };
      // An imported producer can observe state shared with any module.
      // Its move crosses the owner's evaluation prefix even without a peer.
      const fn = call.getFunctionParent();
      const importedProvider =
        reference.kind === "import" &&
        call.node.extra?.minchoEvaluationOwner !== "build";
      const flatProvider =
        reference.kind === "import" && reference.members.length === 1;
      const order = config?.flatProviderOrder;
      const imported = reference.kind === "import" ? reference : undefined;
      const name = imported?.members.join(".");
      const provider =
        imported && name && order?.providers[imported.source]?.[name];
      const activation =
        importedProvider && fn ? eagerModuleInvocation(fn) : undefined;
      // An initializer's arguments have finished by the time its body runs.
      const position = activation ? activation.node.end : call.node.start;
      const crossesInitializer =
        position != null && firstIndependentEffect <= position;
      if (
        importedProvider &&
        (flatProvider || provider || crossesInitializer) &&
        (!fn || activation !== undefined)
      ) {
        if (activation === false)
          return { ...reference, unsafe: "Unproven module activation" };
        const foreignRequest = (
          statement: NodePath<t.Statement>,
          all: boolean
        ) => {
          const request = staticRequest(statement.node);
          const source = request?.source?.value;
          if (!source || !request) return false;
          if (source === imported?.source)
            return (
              all &&
              provider === "literal-style" &&
              !!name &&
              !inertStaticRequest(request, [name])
            );
          if (t.isImportDeclaration(request)) {
            // JSX lowering has already claimed this helper for the same sidecar.
            const [slot] = request.specifiers;
            const data = programScope.minchoData;
            if (
              request.specifiers.length === 1 &&
              t.isImportSpecifier(slot) &&
              t.isIdentifier(slot.imported) &&
              (source === data.cssFile ||
                (source === "@mincho-js/css" &&
                  slot.imported.name === "css")) &&
              data.imports.get(source + ":" + slot.imported.name)?.name ===
                slot.local.name
            )
              return false;
            if (!request.specifiers.length) all = true;
          }
          return (
            (all || !!order?.importsChanged) &&
            !inertStaticRequest(request, order?.inertImports[source])
          );
        };
        const body = program.isProgram() ? program.get("body") : [];
        const independent =
          (flatProvider || provider) &&
          (provider || order?.importsChanged) &&
          body.some((statement) =>
            foreignRequest(
              statement,
              provider === "build-only" || provider === "runtime-reader"
            )
          );
        const terminalOutput = (value: NodePath<t.Node>): boolean => {
          if (isSharedValue(value) === "proven") return true;
          if (value.isIdentifier()) {
            const binding = value.scope.getBinding(value.node.name);
            if (
              !binding?.constant ||
              !binding.path.isVariableDeclarator() ||
              !initializedBefore(binding.path, value)
            )
              return false;
            const init = binding.path.get("init");
            if (!init.isExpression()) return false;
            value = init;
          }
          return (
            isSharedValue(value) === "proven" ||
            (value.isCallExpression() && proveTerminalPublication(value))
          );
        };
        const namespacePrefix = (path: NodePath<t.Node | null | undefined>) => {
          if (!path.isIdentifier()) return;
          const binding = path.scope.getBinding(path.node.name);
          if (!binding?.constant || !binding.path.isImportNamespaceSpecifier())
            return;
          const specifier = binding.path.parentPath;
          if (
            !specifier.isImportDeclaration() ||
            specifier.node.importKind === "type" ||
            specifier.node.importKind === "typeof" ||
            specifier.node.phase ||
            specifier.node.attributes?.length ||
            specifier.node.assertions?.length
          )
            return;
          const id =
            config?.resolvedSources?.import[specifier.node.source.value];
          return id ? config?.exportOrigins?.[id]?.prefixBindings : undefined;
        };
        const prefixBinding = (path: NodePath<t.Node>) => {
          if (!staticScope || !path.isIdentifier()) return;
          const binding = path.scope.getBinding(path.node.name);
          if (!binding) return;
          if (
            binding.path.isImportSpecifier() &&
            isWriteFreeImportAlias(binding) &&
            binding.path.parentPath.isImportDeclaration() &&
            !binding.path.parentPath.node.attributes?.length &&
            !binding.path.parentPath.node.assertions?.length &&
            !binding.path.parentPath.node.phase
          ) {
            const ref = moduleReference(path);
            const id =
              ref?.kind === "import" &&
              !ref.unsafe &&
              config?.resolvedSources?.import[ref.source];
            const member = ref?.members[0];
            if (id && member != null)
              return config?.exportOrigins?.[id]?.prefixBindings?.[member];
          }
          if (
            !binding.constant ||
            !binding.path.isVariableDeclarator() ||
            !initializedBefore(binding.path, path)
          )
            return;
          const pattern = binding.path.node.id;
          if (!t.isObjectPattern(pattern)) return;
          const key = pattern.properties.find(
            (p) => t.isObjectProperty(p) && p.value === binding.identifier
          );
          const name =
            key && t.isObjectProperty(key) ? staticMemberName(key) : null;
          if (name !== null)
            return namespacePrefix(binding.path.get("init"))?.[name];
        };
        const requirements: EvaluationRequirements = {
          replay(value) {
            if (
              value.isCallExpression() &&
              value.node.arguments.length === 0 &&
              prefixBinding(value.get("callee")) === "inert-call"
            )
              return "proven";
            if (
              value.isCallExpression() &&
              (inertCapturedCalls.has(value.node) ||
                capturedOwnerCandidates.has(value.node) ||
                isCommittedCapturedAuthoringOwner(value))
            )
              return "proven";
            return isReplayedValue(value);
          },
          binding: (value) => {
            const kind = prefixBinding(value);
            return kind === "primitive" || kind === "inert-call"
              ? "proven"
              : initializedProviderRead(value);
          },
          coerce: (value) => {
            const parent = value.parentPath;
            return parent?.isBinaryExpression({ operator: "+" }) &&
              (t.isStringLiteral(parent.node.left) ||
                t.isStringLiteral(parent.node.right)) &&
              prefixBinding(value) === "primitive"
              ? "proven"
              : "unknown";
          },
          reference: referenceFormation
        };
        const ordered = (value: NodePath<t.Node>): boolean =>
          proveEvaluationOrder(value, requirements) !== "unknown";
        const ownsArgumentPrefix = (owner: NodePath<t.CallExpression>) => {
          const method = owner.get("callee");
          if (
            intent !== "invocation" ||
            candidate.node === callee.node ||
            call.parentPath !== owner ||
            call.listKey !== "arguments" ||
            typeof call.key !== "number" ||
            !method.isMemberExpression({ computed: false }) ||
            isRuntimeInvocation(method) ||
            !matchingExtractionExports(method).length
          )
            return false;
          const target = moduleReference(method);
          if (
            target?.kind !== "import" ||
            target.unsafe ||
            target.members.includes(null)
          )
            return false;
          const providerImport = (value: NodePath<t.Node>) => {
            if (!value.isIdentifier()) return false;
            const binding = value.scope.getBinding(value.node.name);
            return (
              !!binding &&
              binding.path.isImportSpecifier() &&
              isWriteFreeImportAlias(binding) &&
              moduleReference(value)?.source === target.source
            );
          };
          // The outer publication retains its receiver, lookup and earlier
          // arguments, in order, before evaluating this exact argument. No
          // such ownership exists when extracting the argument on its own.
          return (
            providerImport(method.get("object")) &&
            owner
              .get("arguments")
              .slice(0, call.key)
              .every((arg) => providerImport(arg) || ordered(arg)) &&
            proveTerminalPublication(owner)
          );
        };
        // A later publication can own an earlier loader. Prove its exact
        // capture and scheduler position. The load itself can have effects.
        const publishesPrefixLoader = (
          init: NodePath<t.Expression>,
          binding: Binding | undefined
        ): boolean => {
          if (
            !loaderStable ||
            !init.isCallExpression() ||
            !validatedModuleCalls.has(init.node) ||
            !t.isStringLiteral(init.node.arguments[0]) ||
            !binding?.constant ||
            !binding.path.isVariableDeclarator() ||
            binding.path !== init.parentPath ||
            isIgnoredExtractionCall(init) ||
            binding.referencePaths.length !== 1
          )
            return false;
          const declaration = binding.path.parentPath;
          const destructured = t.isObjectPattern(binding.path.node.id);
          const first = moduleConstStatement(call);
          if (
            !declaration.isVariableDeclaration({ kind: "const" }) ||
            declaration.node.declarations.length !== 1 ||
            !declaration.parentPath.isProgram() ||
            !first ||
            declaration.node.end == null ||
            call.node.start == null ||
            declaration.node.end > call.node.start
          )
            return false;
          const use = binding.referencePaths[0]!;
          let callee = use;
          if (destructured) {
            // Moving this read must keep the module dependencies preceding it
            // and the two adjacent publications in their original order.
            const imported = moduleReference(candidate);
            if (
              !candidate.isIdentifier() ||
              imported?.kind !== "import" ||
              imported.members.length !== 1 ||
              !hasClosedProviderImports(
                declaration.parentPath,
                imported.source
              ) ||
              declaration.getNextSibling().node !== first.node ||
              !call.node.arguments.every(closedData)
            )
              return false;
          } else {
            const member = use.parentPath;
            if (
              !member?.isMemberExpression({ computed: false }) ||
              use.key !== "object" ||
              call.node.arguments.length !== 0
            )
              return false;
            callee = member;
          }
          const consumer = callee.parentPath;
          if (
            !consumer?.isCallExpression() ||
            callee.key !== "callee" ||
            (destructured
              ? !consumer.node.arguments.every(closedData)
              : consumer.node.arguments.length !== 0)
          )
            return false;
          const publication = moduleConstStatement(consumer);
          if (
            !publication ||
            publication.node !== first.getNextSibling().node ||
            !matchingExtractionExports(callee).length
          )
            return false;
          const capture = planExtractionBindings(consumer, undefined, analysis);
          // Recursive invocation checks add dependencies to the group. Commit
          // both publications and remove the original loader only on success.
          if (
            !capture.bindings.includes(binding) ||
            !proveTerminalPublication(call) ||
            !proveTerminalPublication(consumer)
          )
            return false;
          capturedOwnerCandidates.set(init.node, {
            declaration: binding.path,
            consumers: [consumer]
          });
          return true;
        };
        const declarator = (path: NodePath<t.VariableDeclarator>): boolean => {
          const init = path.get("init");
          if (!init.isExpression()) return !init.node;
          const id = path.get("id");
          if (id.isIdentifier()) {
            const binding = path.scope.getBinding(id.node.name);
            const imported =
              init.isIdentifier() && init.scope.getBinding(init.node.name);
            return (
              !!(
                binding &&
                capturedBindings.has(binding) &&
                imported &&
                isWriteFreeImportAlias(imported)
              ) ||
              ordered(init) ||
              (provider === "literal-style" &&
                loaderStable &&
                !!binding?.constant &&
                init.isCallExpression() &&
                t.isStringLiteral(init.node.arguments[0]) &&
                getStaticCssEvalLiteralRequireImportPath(
                  init.node,
                  init.scope
                ) === init.node.arguments[0].value &&
                order!.inertRequires.includes(init.node.arguments[0].value) &&
                call.node.arguments.every(closedData) &&
                !body.some((statement) => foreignRequest(statement, true))) ||
              publishesPrefixLoader(init, binding)
            );
          }
          const pattern = () =>
            analysis.everyPattern(
              id,
              (expression) =>
                !expression.node || ordered(expression as NodePath<t.Node>),
              init.node,
              undefined,
              {
                nativeArrayIteration: true,
                canReplayOwnRead: (source, operation) =>
                  staticScope &&
                  source === init.node &&
                  operation.kind === "get" &&
                  operation.key != null &&
                  Object.hasOwn(namespacePrefix(init) ?? {}, operation.key)
              }
            );
          if (ordered(init) && pattern()) return true;
          // Only the scheduler's terminal, plain destructured publication may
          // project an opaque result. A standalone read has no such owner.
          const outputs = publicationBindings(path);
          if (outputs?.length === 1 && publishesPrefixLoader(init, outputs[0]))
            return true;
          if (!outputs || hasBuildConsumer(outputs)) return false;
          return (
            terminalOutput(init) ||
            (init.isObjectExpression() &&
              pattern() &&
              init.get("properties").every((property) => {
                if (!property.isObjectProperty() || property.node.computed)
                  return false;
                const value = property.get("value");
                return (
                  ordered(value) ||
                  (value.isMemberExpression({ computed: false }) &&
                    terminalOutput(value.get("object")))
                );
              }))
          );
        };
        const before = (path: NodePath<t.Node>): boolean => {
          if (path.isIfStatement()) {
            // The branch plan evaluates the test first. A selected expression
            // statement then has the same order obligations as a top-level one.
            const [, branch] = analysis.branches.plan(path).operands;
            if (
              branch?.execution === "eager" &&
              branch.path.isExpressionStatement()
            )
              return (
                ordered(path.get("test")) &&
                ordered(branch.path.get("expression"))
              );
          }
          return (
            (path.isExpressionStatement() &&
              bindingPlan.writeStatements.has(path)) ||
            orderedProviderStatement(path, declarator, ordered)
          );
        };
        if (
          independent ||
          !isUnconditionalModuleCall(
            candidate,
            candidate,
            analysis,
            requirements,
            { before, initializer: fn ?? undefined, ownsArgumentPrefix }
          ) ||
          (activation &&
            (!ordered(activation.get("callee")) ||
              !activation.get("arguments").every(ordered) ||
              !isUnconditionalModuleCall(
                activation.get("callee"),
                candidate,
                analysis,
                requirements,
                { before }
              )))
        ) {
          return {
            ...reference,
            unsafe: "Unproven provider evaluation prefix"
          };
        }
      }
    } finally {
      argumentConsumers.delete(candidate.node);
    }

    return reference;
  };
  const reference =
    intent === "callable"
      ? getSafeReference(callee, "callable")
      : getCallReference(callee);
  if (
    !reference ||
    (registration
      ? reference.kind === "local" ||
        reference.source !== source ||
        reference.members.length !== members.length ||
        reference.members.some(
          (member, index) => member !== null && member !== members[index]
        )
      : reference.kind !== "local")
  )
    return false;

  if (!reference.unsafe && root.local !== "unknown") root.local = "proven";
  const unsafe =
    reference.unsafe ??
    (!requirementsProven(root) ? "Unproven registered dependency" : undefined);

  if (
    unsafe ||
    (reference.kind !== "local" && reference.members.includes(null))
  ) {
    if (
      strict &&
      intent === "invocation" &&
      registration &&
      reference.kind === "import" &&
      isEagerProgramExecution(callee)
    ) {
      const provider =
        config?.flatProviderOrder?.providers[reference.source]?.[
          registration.name
        ];
      if (provider === "build-only" || provider === "literal-style") {
        const reason =
          unsafe === "Unproven provider evaluation prefix"
            ? "unproven initialization order"
            : unsafe;
        throw callee.buildCodeFrameError(
          `Cannot safely extract build-time provider ${reference.source}.${registration.name}: ${reason}. Move the style call before application effects or into a CSS module.`
        );
      }
    }
    if (reference.kind === "require" && strict)
      throw callee.buildCodeFrameError(
        `Cannot safely extract ${JSON.stringify(source)} export ${JSON.stringify(name)}: ${unsafe ?? "dynamic member"}. Use mincho-js-ignore to leave this call in place.`
      );

    return false;
  }

  if (intent === "invocation") {
    for (const member of requiredProviderMembers)
      requireExtractionPublication(member);
    for (const publication of publicationCandidates.values())
      requireExtractionPublication(publication);
    for (const owner of capturedOwnerCandidates.values()) {
      if (t.isObjectPattern(owner.declaration.node.id))
        requireCapturedPatternOwner(owner.declaration);
      else requireCapturedAuthoringOwner(owner.declaration);
    }
  }
  return true;
}

export function isInsideExtractCallsImplementation(
  path: NodePath<t.Node>
): boolean {
  const config = (path.scope.getProgramParent() as ProgramScope).minchoData
    ?.extractCalls;

  return Boolean(
    config?.protectedFunctions.length &&
    path.findParent(
      (parent) =>
        parent.isFunction() &&
        config.protectedFunctions.some(
          ({ start, end }) =>
            parent.node.start === start && parent.node.end === end
        )
    )
  );
}
