export { PreparationGraph as internalPreparationGraph } from "./preparationGraph.js";
export { localGraphResolver as internalLocalGraphResolver } from "./compileResolution.js";
export {
  internalCanBypassJsxRuntimeGuards,
  internalHasExplicitJsxRuntimeImport,
  internalTransformJsxRuntimeGuards
} from "@mincho-js/babel";

export {
  CompilationDiagnostics,
  measureCompilationPhase as internalMeasureCompilationPhase,
  recordCompilationDiagnostic as internalRecordCompilationDiagnostic,
  type MinchoDiagnosticsOptions
} from "./diagnostics.js";
export type { ExtractCalls } from "@mincho-js/babel";
export {
  InternalSourceAstCache,
  internalInspectCommonJs,
  internalResolveFromModule
} from "@mincho-js/babel";
export {
  babelTransform,
  babelTransformSource,
  createNativeApplicationTransform as internalCreateNativeApplicationTransform,
  possibleNativeApplicationInput as internalPossibleNativeApplicationInput,
  type BabelOptions,
  type BabelTransformResult,
  type BabelTransformSourceOptions,
  type StaticCssEvalLoadedSource as InternalStaticCssEvalLoadedSource,
  type StaticCssEvalResolverKind as InternalStaticCssEvalResolverKind,
  type StaticCssEvalSourceKind as InternalStaticCssEvalSourceKind,
  type StaticCssEvalSourceOrigin as InternalStaticCssEvalSourceOrigin,
  type StaticCssEvalSourceProvider as InternalStaticCssEvalSourceProvider,
  type StaticCssEvalSourceResolution as InternalStaticCssEvalSourceResolution,
  type StaticCssEvalSourceUnsupportedReason as InternalStaticCssEvalSourceUnsupportedReason
} from "./babel.js";
export {
  compile,
  literalData as internalLiteralData,
  currentPackageInfo as internalGetCurrentPackageInfo
} from "./compile.js";
export {
  captureBuildAliases as internalCaptureBuildAliases,
  cssCompilerDependencyNames as internalCssCompilerDependencyNames
} from "./compilerDependencies.js";
export { canSkipMinchoTransform as internalCanSkipMinchoTransform } from "./transformEligibility.js";
export {
  collectDefineRulesPackageGraph,
  getDefineRulesPackageStyleSpecifiers,
  mergeDefineRulesPackageGraphs,
  type DefineRulesPackageDependencyWitness,
  type DefineRulesPackageGraph,
  type DefineRulesPackageGraphArtifact
} from "./defineRulesPackageGraph.js";
export { nativeApplicationEvaluationOptions as internalNativeApplicationEvaluationOptions } from "./evaluationResultCache.js";
export { serializeDefaultCssImport as internalSerializeDefaultCssImport } from "./vanillaEvaluation.js";
export {
  getDefineRulesAncestorStyleSpecifiers,
  processDefineRulesPresetRegistryFile,
  processManagedRegistryFile as internalProcessManagedRegistryFile,
  runDefineRulesPresetRegistryStep,
  validateDefineRulesRegistrySession,
  type DefineRulesPresetRegistryFileOptions,
  type DefineRulesPresetRegistryResult
} from "./defineRulesPreset.js";
export {
  effectiveLoader as internalEffectiveLoader,
  getScriptLoader as internalGetScriptLoader,
  isScriptLoader as internalIsScriptLoader
} from "./scriptLoaders.js";
export {
  createStaticCssEvalSourceHash,
  createUnsupportedStaticCssEvalResolution,
  getExistingRealpath,
  getRealpathOrResolvedPath,
  hasNodeModulesSegment,
  isPathInsideRoot,
  isProjectLocalImportPath,
  isUnsupportedStaticCssEvalResolutionId,
  isVirtualStaticCssEvalId,
  trimTrailingSlash,
  unsupportedStaticCssEvalResolutionPrefix
} from "./staticCssEval.js";
export {
  MinchoProjectEngine as internalMinchoProjectEngine,
  type StaticEvalProjectEngine as InternalStaticEvalProjectEngine
} from "./staticCssEvalProjectEngine.js";
export { getStaticCssEvalSourceOrigin as internalGetStaticCssEvalSourceOrigin } from "./staticCssEvalSource.js";
export {
  internalCollectStaticCssEvalDependencyIds,
  internalCreateStaticCssEvalSourceHash,
  internalCreateStaticCssEvalSourceIdentity,
  internalGetExistingStaticCssEvalRealpath,
  internalGetExistingStaticCssEvalStat,
  internalGetStaticCssEvalQueryFlags,
  internalGetStaticCssEvalRealpathOrResolvedPath,
  internalHasStaticCssEvalNodeModulesSegment,
  internalIsMissingStaticCssEvalFileSystemEntryError,
  internalIsProjectLocalStaticCssEvalImportPath,
  internalIsStaticCssEvalPathInsideRoot,
  internalIsStaticCssEvalStaticDataFile,
  internalIsVirtualStaticCssEvalId,
  normalizeStaticCssEvalFileId as internalNormalizeStaticCssEvalFileId,
  internalNormalizeStaticCssEvalPathSyntax,
  internalPrepareStaticCssEvalStaticDataSource,
  internalStaticCssEvalExternalResolutionPrefix,
  type InternalStaticCssEvalMetadataLike,
  type InternalStaticCssEvalSourceIdentity
} from "./staticCssEvalUtils.js";

export { CompilationCache as InternalCompilationCache } from "./compilationCache.js";
export { CompilationExecution as InternalCompilationExecution } from "./compilationExecution.js";
export type {
  MinchoExecutionOptions,
  MinchoCacheOptions
} from "./executionOptions.js";

export type { CompileCacheBridge as InternalCompileCacheBridge } from "./compileCache.js";

export { RuntimeOptimizations as InternalRuntimeOptimizations } from "./runtimeOptimizations.js";
export {
  resolveOptimizationOptions as internalResolveOptimizationOptions,
  resolveIdentifiers as internalResolveIdentifiers,
  type MinchoIdentifiers,
  type OptimizationMode
} from "./optimizationMode.js";

export {
  planCssChunkSharing as internalPlanCssChunkSharing,
  resolveCssChunkSharingOptions as internalResolveCssChunkSharingOptions,
  isShareableCss as internalIsShareableCss,
  type MinchoCssChunkSharingOptions,
  type CssSharingBoundary as InternalCssSharingBoundary,
  type CssSharingModule as InternalCssSharingModule,
  type CssSharingGroup as InternalCssSharingGroup
} from "./cssChunkSharing.js";
export {
  generateVanillaCss as internalGenerateVanillaCss,
  hashVanillaCssArtifact as internalHashVanillaCssArtifact,
  type VanillaCssArtifact as InternalVanillaCssArtifact
} from "./vanillaCssIr.js";
export {
  optimizeVanillaCssArtifacts as internalOptimizeVanillaCssArtifacts,
  cssVariableLivenessOpaque as internalCssVariableLivenessOpaque,
  type CssIrOptimizationOptions as InternalCssIrOptimizationOptions
} from "./cssIrOptimization.js";
export { cssResourcesNeedWholeGraph as internalCssResourcesNeedWholeGraph } from "./cssIrResources.js";
export {
  rebindSymbolicTokenArtifact as internalRebindSymbolicTokenArtifact,
  type SymbolicTokenArtifact as InternalSymbolicTokenArtifact
} from "./symbolicTokens.js";

export {
  measureBundleBytes as internalMeasureBundleBytes,
  bundleSizeMetric as internalBundleSizeMetric
} from "./bundleSize.js";
export type { BundleSizeOptions, BundleBytes } from "./bundleSize.js";

export { analyzeCssObservability as internalAnalyzeCssObservability } from "./cssObservability.js";
export { optimizeCssChunk as internalOptimizeCssChunk } from "./cssChunkOptimization.js";

export {
  evaluateCssSharingCost as internalEvaluateCssSharingCost,
  createCssSharingCostEvaluator as internalCreateCssSharingCostEvaluator
} from "./cssSharingCost.js";

export {
  readStaticStringExport as internalReadStaticStringExport,
  readStaticStringExportGraph as internalReadStaticStringExportGraph
} from "./staticStringExport.js";

export {
  analyzeClosedAppUsage as internalAnalyzeClosedAppUsage,
  staticModuleSpecifiers as internalStaticModuleSpecifiers
} from "./closedAppUsage.js";
export type { ClosedAppUsageOptions } from "./closedAppUsage.js";

export { optimizeCompiledRecipeSource as internalOptimizeCompiledRecipeSource } from "./compiledRecipeSource.js";

export {
  resolveCssScopeOrigin as internalResolveCssScopeOrigin,
  type CssScopeOrigin
} from "./fileScopeRuntime.js";
