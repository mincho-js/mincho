import { publishProviderPrefix } from "./transforms/providerPrefix.js";
import {
  assertExtractionPublications,
  finishCapturedAuthoringOwners
} from "./transforms/extractionPublication.js";
import { compactRecipes } from "./optimizations/compactRecipes.js";
import {
  analyzePureFunctions,
  applyPureFunctions
} from "./optimizations/pureFunctions.js";
import { type PluginObj, types as t } from "@babel/core";
import {
  analyzeDefineRulesCxConditionsCallExpression,
  defineRulesCxConditionsOptimizationMetadataKey,
  isDefineRulesCxConditionsEnabled
} from "./defineRulesCxConditions.js";
import {
  preprocessJsxCssProp,
  removeUnusedJsxCssPropCssModuleImports
} from "./jsxCssProp.js";
import { transformCallExpression } from "./transforms/callExpression.js";
import postprocess from "./transforms/postprocess.js";
import preprocess from "./transforms/preprocess.js";
import type { PluginState } from "./types.js";
import { prepareExtractCalls } from "./extractionCalls/index.js";
import { retainLocalApplicationPhase } from "./extractionCalls/localApplicationPhase.js";
export { hasLocalApplicationPattern as internalHasLocalApplicationPattern } from "./extractionCalls/localApplicationPhase.js";

import { normalizeTypeScriptCommonJs } from "./commonjs/modules.js";
import {
  hasConfiguredGeneratorOverride,
  hasConfiguredPostHook,
  optimizeRuntimeCodegen,
  removeUnusedExtractedImports,
  removeUnusedGeneratedImports,
  type OriginalModuleRequests
} from "./optimizations/runtimeCodegen.js";
import { pruneRecipeMetadata } from "./optimizations/recipeMetadata.js";
import { lowerLayoutJsx } from "./optimizations/layoutJsx.js";
import { optimizeLocalScopedCx } from "./optimizations/localScopedCx.js";
import {
  prepareCompilerClassStrategies,
  finishCompilerClassStrategies
} from "./optimizations/compilerClassStrategies.js";

// Babel normalizes effective same-pass plugins separately from pass-per-preset
// plugins. This post runs after visitors in this pass, not after later passes.
function configuredVisitorBoundaries(options: unknown, ownPost: unknown) {
  type EffectivePlugin = {
    pre?: unknown;
    post?: unknown;
    visitor?: Readonly<Record<string, unknown>> & {
      exit?: unknown;
      Program?: { exit?: unknown };
    };
  };
  const { plugins = [], presets = [] } = options as {
    plugins?: readonly EffectivePlugin[];
    presets?: readonly { plugins?: readonly EffectivePlugin[] }[];
  };
  const passes = [plugins, ...presets.map((preset) => preset.plugins ?? [])];
  const currentPass = passes.findIndex((pass) =>
    pass.some(({ post }) => post === ownPost)
  );
  const current = passes[currentPass] ?? [];
  const currentOwner = current.findIndex(({ post }) => post === ownPost);
  const laterProgramExit = current
    .slice(currentOwner + 1)
    .some(({ visitor }) =>
      [visitor?.exit, visitor?.Program?.exit].some(
        (exit) =>
          typeof exit === "function" || (Array.isArray(exit) && exit.length > 0)
      )
    );
  const laterPublicationPass = passes
    .slice(currentPass + 1)
    .some((pass) =>
      pass.some(
        ({ pre, visitor }) =>
          typeof pre === "function" ||
          Object.keys(visitor ?? {}).some((key) => !key.startsWith("_"))
      )
    );
  return { laterProgramExit, laterPublicationPass };
}

export function minchoBabelPlugin(): PluginObj<PluginState> {
  return createMinchoBabelPlugin();
}

/** @internal Authority is local to the compiler instance created here. */
export function internalNativeApplicationPass() {
  const staged = new WeakSet<t.Program>();
  let applied = false;
  return {
    plugin: createMinchoBabelPlugin(
      (node) => staged.delete(node),
      () => {
        applied = true;
      }
    ),
    authorize(node: t.Program) {
      staged.add(node);
    },
    applied: () => applied
  };
}

function createMinchoBabelPlugin(
  admit?: (node: t.Program) => boolean,
  didReserve?: () => void
): PluginObj<PluginState> {
  const started = new WeakMap<PluginState, number>();
  const originalModuleRequests = new WeakMap<
    PluginState,
    OriginalModuleRequests
  >();

  const deferredCleanup = new WeakMap<PluginState, () => void>();
  const finishedExtraction = new WeakSet<PluginState>();
  const finishDeferredCleanup = function (this: PluginState) {
    // This phase is reached after all visitors in the pass. In the absence
    // of any configured post or generator, the final Program decides liveness.
    deferredCleanup.get(this)?.();
    deferredCleanup.delete(this);
  };
  return {
    name: "mincho-babel-plugin",
    post: finishDeferredCleanup,
    visitor: {
      Program: {
        enter(path, state) {
          if (state.opts.diagnostics) started.set(state, performance.now());
          normalizeTypeScriptCommonJs(path, state.file);

          // After configured pre hooks and input normalization, but before
          // Mincho introduces CSS-sidecar requests, record exact input nodes.
          const requires = new Map<t.CallExpression, number>();
          t.traverseFast(path.node, (node) => {
            if (
              t.isCallExpression(node) &&
              t.isIdentifier(node.callee, { name: "require" })
            )
              requires.set(node, requires.size);
          });
          const statements =
            state.opts.optimize?.runtimeCodegen !== true
              ? new Set(path.node.body)
              : undefined;
          if (statements || requires.size)
            originalModuleRequests.set(state, { statements, requires });

          if (isDefineRulesCxConditionsEnabled(state)) {
            state.file.metadata[
              defineRulesCxConditionsOptimizationMetadataKey
            ] = true;
          }

          if (state.opts.optimize?.pureFunctions !== false) {
            let prepared = state.opts.preparedPureFunctions;

            if (!prepared) {
              const realm = state.opts.preparedExtractCalls?.arrayMapIntrinsics;
              const flow = analyzePureFunctions({
                nativeArrayIteration: realm?.iterationIntact ?? realm?.intact,
                filename: state.file.opts.filename ?? "/__mincho__.tsx",
                source: state.file.code,
                program: path,
                jsxCssProp: Boolean(state.opts.jsxCssProp)
              });

              let step = flow.next();

              while (!step.done) step = flow.next(null);

              prepared = step.value;
            }

            applyPureFunctions(path, prepared);
            state.file.metadata.minchoPureFunctions = prepared.diagnostics;
          }

          const prepared = prepareExtractCalls(path, state);
          preprocess(path, prepared, state.file.opts);
          (
            path.scope as import("./types.js").ProgramScope
          ).minchoData.ruleInputs = state.opts.ruleInputs;
          const prefix =
            prepared?.flatProviderOrder?.importedStyle ??
            prepared?.providerPrefix;
          if (prefix) publishProviderPrefix(path, prefix);
          if (admit?.(path.node) && retainLocalApplicationPhase(path, prepared))
            didReserve?.();
          if (state.opts.optimize?.styledComponents === true)
            lowerLayoutJsx(path);
          prepareCompilerClassStrategies(path, state);
          state.opts.jsxCssPropTransformed = preprocessJsxCssProp(path, state);
        },

        exit(path, state) {
          finishedExtraction.add(state);
          assertExtractionPublications(path);
          postprocess(path, state);
          finishCapturedAuthoringOwners(path);
          finishCompilerClassStrategies(path, state);

          if (state.opts.optimize?.staticScopedCx)
            state.file.metadata.minchoClassStringBudget = optimizeLocalScopedCx(
              path,
              state.file.opts.filename ?? "/__mincho__.tsx"
            );

          if (state.opts.optimize?.runtimeCodegen === true) {
            optimizeRuntimeCodegen(path);
            pruneRecipeMetadata(path);
          }

          const { laterProgramExit, laterPublicationPass } =
            configuredVisitorBoundaries(state.file.opts, finishDeferredCleanup);
          const canPublishAfterVisitors =
            laterPublicationPass ||
            hasConfiguredPostHook(state.file.opts, finishDeferredCleanup) ||
            hasConfiguredGeneratorOverride(state.file.opts);
          const finish = () => {
            const optionalSites = state.opts.stageCommonJsRuntimeRequests
              ? (state.file.metadata.minchoOptionalCommonJsSites = [])
              : undefined;
            removeUnusedExtractedImports(
              path,
              originalModuleRequests.get(state),
              optionalSites,
              canPublishAfterVisitors
                ? {
                    cleanup: state.opts.stageEsmGeneratorImports
                      ? (state.file.metadata.minchoOptionalEsmImports = {
                          sites: [],
                          requests: []
                        })
                      : undefined
                  }
                : undefined,
              !optionalSites && canPublishAfterVisitors
            );
            removeUnusedJsxCssPropCssModuleImports(path);
            removeUnusedGeneratedImports(path);
            compactRecipes(path, {
              ...state.opts.optimize,
              bundleSize: state.opts.bundleSize
            });

            const stagedEsm = state.file.metadata.minchoOptionalEsmImports;
            if (stagedEsm?.sites.length)
              for (const node of path.node.body)
                if (
                  node.type === "ImportDeclaration" ||
                  node.type === "ExportNamedDeclaration" ||
                  node.type === "ExportAllDeclaration"
                )
                  stagedEsm.requests.push(t.cloneNode(node));
          };
          if (!canPublishAfterVisitors && laterProgramExit)
            deferredCleanup.set(state, () => {
              if (path.node === state.file.ast.program) finish();
            });
          else finish();

          const start = started.get(state);

          if (start !== undefined) {
            state.file.metadata.minchoCompilation = {
              durationMs: performance.now() - start,
              extractedCalls: (
                path.scope as import("./types.js").ProgramScope
              ).minchoData.nodes.filter(
                (node) => node.type === "ExportNamedDeclaration"
              ).length,
              jsxCssProp: state.opts.jsxCssPropTransformed === true,
              sidecar: state.opts.result[0]
            };
          }
        }
      },

      CallExpression(path, state) {
        // Babel can requeue children inserted by later Program.exit visitors.
        // The sidecar is already published; those calls are runtime readers.
        if (finishedExtraction.has(state)) return;
        analyzeDefineRulesCxConditionsCallExpression(path, state);

        if (path.isCallExpression()) {
          transformCallExpression(path);
        }
      }
    }
  };
}

export {
  appendUniqueMetadataItems as internalAppendUniqueStaticCssEvalMetadataItems,
  appendUniqueResolvedModuleIds as internalAppendUniqueStaticCssEvalResolvedModuleIds,
  createStaticCssEvalCacheKeyMetadataKey as internalCreateStaticCssEvalCacheKeyMetadataKey,
  createResolutionDependencyMetadataKey as internalCreateStaticCssEvalDependencyMetadataKey,
  createStaticCssEvalDiagnosticMetadataKey as internalCreateStaticCssEvalDiagnosticMetadataKey
} from "./jsxCssProp.js";
export { resolveFromModule as internalResolveFromModule } from "./moduleResolution.js";
export {
  collectJsxCssPropStaticCssEvalCandidates as internalCollectJsxCssPropStaticCssEvalCandidates,
  getStaticCssEvalMemberReference as internalGetStaticCssEvalMemberReference,
  unwrapTransparentCssRuleExpression as internalUnwrapTransparentCssRuleExpression
} from "./staticCssEval/candidates.js";
export {
  createImportedStaticCssEvalModuleRecord as internalCreateImportedStaticCssEvalModuleRecord,
  createImportedStaticCssEvalProvider as internalCreateImportedStaticCssEvalProvider
} from "./staticCssEval/importedModules.js";
export type {
  ImportedStaticCssEvalImportResolution as InternalImportedStaticCssEvalImportResolution,
  ImportedStaticCssEvalLoadedModule as InternalImportedStaticCssEvalLoadedModule,
  ImportedStaticCssEvalModuleRecord as InternalImportedStaticCssEvalModuleRecord
} from "./staticCssEval/importedModules.js";
export { STATIC_CSS_EVAL_LIMITS as internalStaticCssEvalLimits } from "./staticCssEval/types.js";
export {
  hasConcreteLogicalSyntaxFilename as internalHasConcreteLogicalSyntaxFilename,
  hasStaticCssEvalSyntaxFilename as internalHasStaticCssEvalSyntaxFilename
} from "./staticCssEval/syntaxFilename.js";
export { styledComponentPlugin as minchoStyledComponentPlugin } from "./styled.js";
export {
  canBypassJsxRuntimeGuards as internalCanBypassJsxRuntimeGuards,
  hasExplicitJsxRuntimeImport as internalHasExplicitJsxRuntimeImport,
  transformJsxRuntimeGuards as internalTransformJsxRuntimeGuards
} from "./optimizations/jsxRuntimeGuards.js";
export { verifyRuleInput as internalVerifyRuleInput } from "./transforms/extractionBindings.js";
export type {
  ExtractCalls,
  MinchoBabelFileMetadata,
  MinchoCompilationMetadata,
  MinchoStaticCssEvalMetadata,
  PluginOptions
} from "./types.js";
export { analyzeExtractCalls as internalAnalyzeExtractCalls } from "./extractionCalls/analysis.js";
export { jsxCssPropExtractCalls as internalJsxCssPropExtractCalls } from "./jsxCssProp/options.js";
export {
  canonicalExtractCallsFile as internalCanonicalExtractCallsFile,
  resolveExtractCallsFile as internalResolveExtractCallsFile
} from "./extractionCalls/filesystem.js";
export { ExtractCallsError as InternalExtractCallsError } from "./extractionCalls/types.js";
export type { PreparedExtractCalls as InternalPreparedExtractCalls } from "./extractionCalls/types.js";
export {
  inspectCommonJs as internalInspectCommonJs,
  commonJsToEsmPlugin as internalCommonJsToEsmPlugin
} from "./commonjs/esm.js";
export {
  getModuleReference as internalGetModuleReference,
  isWriteFreeImportAlias as internalIsWriteFreeImportAlias
} from "./commonjs/bindings.js";
export {
  hasConfiguredGeneratorOverride as internalHasConfiguredGeneratorOverride,
  matchingDynamicRuntimeRequests as internalMatchingDynamicRuntimeRequests,
  selectedEagerEsmSources as internalSelectedEagerEsmSources,
  selectedRuntimeDependencies as internalSelectedRuntimeDependencies
} from "./optimizations/runtimeCodegen.js";
export { normalizeTypeScriptCommonJs as internalNormalizeTypeScriptCommonJs } from "./commonjs/modules.js";

export {
  createModuleGraph as internalCreateModuleGraph,
  parseModuleProgram as internalParseModuleProgram,
  type ModuleGraph as InternalModuleGraph,
  type ModuleGraphFlow as InternalModuleGraphFlow,
  type ModuleGraphRequest as InternalModuleGraphRequest,
  type ModuleTarget as InternalModuleTarget
} from "./moduleGraph.js";

export { SourceAstCache as InternalSourceAstCache } from "./staticCssEval/moduleParser.js";
export {
  getStaticCssEvalLiteralRequireImportPath as internalGetStaticCssEvalLiteralRequireImportPath,
  collectStaticCssEvalCjsRequireBindings as internalCollectStaticCssEvalCjsRequireBindings
} from "./staticCssEval/cjsBindings.js";
export { analyzeSource as internalAnalyzeSource } from "./sourceAnalysis.js";
export {
  semanticExports as internalSemanticExports,
  type SemanticExportRequest as InternalSemanticExportRequest
} from "./semanticExports.js";

export { analyzePureFunctions as internalAnalyzePureFunctions } from "./optimizations/pureFunctions.js";

export {
  annotateRecipeFactories as internalAnnotateRecipeFactories,
  collectRuntimeCandidates as internalCollectRuntimeCandidates,
  analyzeRuntimeExpressions as internalAnalyzeRuntimeExpressions,
  applyRuntimeExpressions as internalApplyRuntimeExpressions,
  type RuntimeCandidates as InternalRuntimeCandidates
} from "./optimizations/runtimeExpressions.js";

export {
  measureBundleBytes as internalMeasureBundleBytes,
  bundleSizeMetric as internalBundleSizeMetric
} from "./bundleSize.js";
export type { BundleBytes, BundleSizeOptions } from "./bundleSize.js";

export { hasObservablePrototypeMutation as internalHasObservablePrototypeMutation } from "./optimizations/recipeMetadata.js";

export {
  recipeFactoryKind as internalRecipeFactoryKind,
  decodeRecipePayload as internalDecodeRecipePayload
} from "./optimizations/recipeFactories.js";

/** @internal Ignore erased type syntax when observing emitted-source effects. */
export { isRuntimeSourceReference as internalIsRuntimeSourceReference } from "./optimizations/runtimeSourceReference.js";
