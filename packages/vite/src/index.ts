import {
  parseSync,
  template,
  traverse,
  types as t,
  type NodePath
} from "@babel/core";
import {
  parse as parseCss,
  walk as walkCss,
  lexer as cssLexer
} from "css-tree";
import { internalResolveCssScopeOrigin } from "@mincho-js/integration";
import { measureOutputBundle } from "./bundleMetrics.js";
import {
  internalOptimizeCompiledRecipeSource,
  internalRebindSymbolicTokenArtifact
} from "@mincho-js/integration";
import { createAppThemes } from "./appThemes.js";
import { emitSsrCssManifest } from "./ssrCssManifest.js";
import { createLibraryRscBoundaries } from "./libraryRsc.js";
import {
  type BabelOptions,
  type MinchoDiagnosticsOptions,
  CompilationDiagnostics,
  InternalCompilationCache,
  InternalSourceAstCache,
  internalCanSkipMinchoTransform,
  internalLiteralData,
  internalGetCurrentPackageInfo,
  internalLocalGraphResolver,
  internalRecordCompilationDiagnostic,
  InternalCompilationExecution,
  type MinchoExecutionOptions,
  type MinchoCacheOptions,
  type MinchoCssChunkSharingOptions,
  InternalRuntimeOptimizations,
  type InternalSymbolicTokenArtifact,
  internalResolveOptimizationOptions,
  internalResolveIdentifiers,
  type MinchoIdentifiers,
  type OptimizationMode,
  type BabelTransformResult,
  type DefineRulesPackageGraph,
  type InternalStaticCssEvalLoadedSource as StaticCssEvalLoadedSource,
  type InternalStaticCssEvalMetadataLike as StaticCssEvalMetadata,
  type InternalStaticCssEvalSourceResolution as StaticCssEvalSourceResolution,
  babelTransformSource,
  internalCollectStaticCssEvalDependencyIds as collectStaticCssEvalDependencyIds,
  compile,
  internalGetScriptLoader as getScriptLoader,
  internalHasStaticCssEvalNodeModulesSegment as hasNodeModulesSegment,
  internalInspectCommonJs as inspectCommonJs,
  internalCreateStaticCssEvalSourceIdentity as createStaticCssEvalSourceIdentity,
  internalGetStaticCssEvalRealpathOrResolvedPath as getRealpathOrResolvedPath,
  internalMinchoProjectEngine,
  internalPreparationGraph as PreparationGraph,
  internalIsProjectLocalStaticCssEvalImportPath as isProjectLocalImportPath,
  internalIsVirtualStaticCssEvalId as isVirtualStaticCssEvalId,
  internalNormalizeStaticCssEvalFileId as normalizeStaticCssEvalFileId,
  internalProcessManagedRegistryFile,
  runDefineRulesPresetRegistryStep
} from "@mincho-js/integration";
import { normalizePath } from "@rollup/pluginutils";
import { cssFileFilter } from "@vanilla-extract/integration";
import MagicString from "magic-string";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  createIdResolver,
  defaultClientConditions,
  transformWithEsbuild
} from "vite";
import type {
  Alias,
  DevEnvironment,
  Environment,
  EnvironmentModuleNode,
  Plugin,
  ResolvedConfig,
  ResolverFunction,
  Rollup,
  ViteDevServer
} from "vite";
import {
  type PublishedStylesheet,
  type RetainedImport,
  ViteCssState,
  customNormalize,
  extractedSidecarIdPrefix,
  extractedSidecarModuleId
} from "./cssState.js";
import { createLibraryCssLinker } from "./libraryCssLinker.js";
import { createPackageGraphAnalysis } from "./packageGraphAnalysis.js";
import {
  createViteClientIntrinsicObserver,
  createViteStaticCssEvalSourceProvider,
  loadViteTransformedModuleSource,
  viteOptimizerRequest
} from "./staticCssEvalSourceProvider.js";
import { sidecarDefines } from "./sidecarDefines.js";
import { createSsrRuntimeSourceObserver } from "./ssrRuntimeSource.js";
import { commonJsRuntimePrefix, commonJsRuntimeRequest } from "./commonJs.js";
import { createCssSharing } from "./cssSharing.js";
import { createDistChunkCss } from "./distChunkCss.js";
import {
  appCssConfig,
  resolveAppCssOptimization,
  validateAppCssOptions,
  type MinchoAppCssOptions
} from "./appCss.js";
import {
  createJsxRuntimeGuardPlugins,
  jsxTransparentCssTransforms
} from "./jsxRuntimeGuards.js";

type PluginContext = Rollup.PluginContext;

type OutputPluginContext = Rollup.PluginContext;

interface LibraryCssSidecarContract {
  readonly ancestorStyleSpecifiers: readonly string[];
  readonly hasOwnCss: boolean;
  readonly packageGraph?: DefineRulesPackageGraph;
}

// Match both the old format and the new virtual format
function extractedCssFileFilter(filePath: string) {
  const extractedIndex = filePath.indexOf("extracted_");
  if (extractedIndex === -1) {
    return false;
  }

  const afterExtracted = filePath.substring(extractedIndex);
  if (afterExtracted.includes("/")) {
    return false;
  }

  if (!(
    afterExtracted.endsWith(".css.ts") ||
    afterExtracted.endsWith(".css.ts?used")
  )) {
    return false;
  }

  return true;
}

export interface MinchoVitePluginOptions {
  diagnostics?: MinchoDiagnosticsOptions;
  cache?: MinchoCacheOptions;
  execution?: MinchoExecutionOptions;

  /** Defaults to development for serve and production for build. */
  optimizationMode?: OptimizationMode;
  /** Defaults to short for production optimization, debug for development. */
  identifiers?: MinchoIdentifiers;
  bundleSize?: BabelOptions["bundleSize"];
  optimize?: BabelOptions["optimize"];
  babel?: BabelOptions;
  jsxCssProp?: BabelOptions["jsxCssProp"];

  /** Additional build-time calls; local files are relative to root. Overrides babel.extractCalls. */
  extractCalls?: BabelOptions["extractCalls"];

  /** Client application CSS distribution and optional route-aware sharing. */
  appCss?: MinchoAppCssOptions;

  /** Preserve explicit client library entries; reject mixed boundaries. */
  libraryRsc?: boolean;
  experimental?: {
    nonInheritingCssVars?: boolean;
    globalAtomicClasses?: boolean;
    compileClass?: boolean;
    cssBooleanGates?: boolean;
    cssChunkSharing?: MinchoCssChunkSharingOptions;
  };
  libraryCss?: {
    /** Split CSS ownership. Production defaults to chunk, development to entry. */
    mode?: "chunk" | "entry";

    /** Exact output-relative CSS filename when build.cssCodeSplit is false. */
    fileName?: string;

    /** Use inline analysis up to 512 KiB, or choose an explicit execution mode. */
    analysis?: "auto" | "worker" | "inline";
  };
}

export type { MinchoAppCssOptions, MinchoCssRoute } from "./appCss.js";

export type {
  ExtractCalls,
  OptimizationMode,
  MinchoExecutionOptions,
  MinchoCacheOptions,
  MinchoCssChunkSharingOptions
} from "@mincho-js/integration";

/** Include automatic JSX guard specialization after Vite's JSX transform. */
export function minchoVitePlugins(
  options: MinchoVitePluginOptions = {}
): Plugin[] {
  const { evidence, guard } = createJsxRuntimeGuardPlugins(options);

  return [evidence, minchoVitePlugin(options), guard];
}

const literalGradientFunctions = new Set([
  "linear-gradient",
  "radial-gradient",
  "conic-gradient",
  "repeating-linear-gradient",
  "repeating-radial-gradient",
  "repeating-conic-gradient"
]);

// No physical-origin authority is created by this CSS-text-only check.
// Unknown syntax and resource-capable functions stay on the attributed path.
function isOriginIndependentCss(source: string): boolean {
  let valid = true;
  const scopedFunctions = new WeakSet<object>();
  const functions = new Set([
    "calc",
    "min",
    "max",
    "clamp",
    "rgb",
    "rgba",
    "hsl",
    "hsla",
    "hwb",
    "lab",
    "lch",
    "oklab",
    "oklch",
    "color",
    "color-mix"
  ]);
  const atRules = new Set([
    "media",
    "supports",
    "layer",
    "container",
    "keyframes",
    "-webkit-keyframes",
    "starting-style"
  ]);
  try {
    const ast = parseCss(source, {
      parseValue: true,
      parseCustomProperty: true,
      onParseError() {
        valid = false;
      }
    });
    walkCss(ast, (node) => {
      if (node.type === "Raw" || node.type === "Url") valid = false;
      if (
        node.type === "Function" &&
        !functions.has(node.name.toLowerCase()) &&
        !scopedFunctions.has(node)
      )
        valid = false;
      if (node.type === "Atrule" && !atRules.has(node.name.toLowerCase()))
        valid = false;
      if (node.type === "Declaration") {
        const property = node.property.toLowerCase();
        // Permit only standard gradient roots in the background-image grammar.
        // Its declaration still needs to match the lexer below, and every
        // child is still visited to reject substitutions and resource syntax.
        if (property === "background-image" && node.value.type === "Value") {
          node.value.children.forEach((value) => {
            if (
              value.type === "Function" &&
              literalGradientFunctions.has(value.name.toLowerCase())
            )
              scopedFunctions.add(value);
          });
        }
        if (/^grid-(?:template|auto)-(?:columns|rows)$/.test(property)) {
          // The declaration grammar below still validates arguments and nesting.
          walkCss(node.value, (value) => {
            if (
              value.type === "Function" &&
              /^(?:repeat|minmax|fit-content)$/i.test(value.name)
            )
              scopedFunctions.add(value);
          });
        }
        // The lexer cannot validate a variable substitution. Only grant the
        // exception at a property whose computed value cannot load a resource.
        // Do not propagate it to custom properties, shorthands or SVG paint.
        let hasColorVariable = false;
        if (property === "color") {
          walkCss(node.value, (value) => {
            if (value.type !== "Function" || value.name.toLowerCase() !== "var")
              return;
            const name = value.children.first;
            if (name?.type !== "Identifier" || !name.name.startsWith("--"))
              return;
            scopedFunctions.add(value);
            hasColorVariable = true;
          });
        }
        // This exact scalar property grammar only admits transform values,
        // not an arbitrary function or a value that can load a resource.
        if (
          property === "transform" &&
          !cssLexer.matchProperty("transform", node.value).error
        ) {
          walkCss(node.value, (value) => {
            if (value.type === "Function") scopedFunctions.add(value);
          });
        }
        const token =
          node.value.type === "Value" && node.value.children.size === 1
            ? node.value.children.first
            : undefined;
        const literalThemeColor =
          node.property.startsWith("--") &&
          (token?.type === "Identifier" || token?.type === "Hash") &&
          !cssLexer.matchType("color", node.value).error;
        if (
          !hasColorVariable &&
          !literalThemeColor &&
          cssLexer.matchProperty(node.property, node.value).error
        )
          valid = false;
      }
    });
    return valid;
  } catch {
    return false;
  }
}

// CSS in a data URL has no physical base. Vite resolves and embeds what
// it can; never silently publish a remaining base-dependent resource.
function hasSelfContainedCssResources(
  source: string,
  httpStylesheet = false
): boolean {
  let valid = true;
  const absolute = (value: string) => {
    if (/^(?:https?:\/\/|data:)/i.test(value)) return true;
    if (!httpStylesheet || !value.startsWith("/")) return false;
    if (value.startsWith("//")) {
      // An HTTP response supplies a scheme; data CSS does not. Require an
      // explicit authority instead of accepting malformed slash spellings.
      return (
        /^\/\/[^/\\#?\s][^\\\s]*$/.test(value) &&
        new URL(`https:${value}`).hostname !== ""
      );
    }
    return !value.startsWith("/\\");
  };
  try {
    const ast = parseCss(source, {
      parseValue: true,
      parseCustomProperty: true,
      onParseError() {
        valid = false;
      }
    });
    walkCss(ast, function (node) {
      if (node.type === "Raw") valid = false;
      // CSS identifiers can contain escapes. Do not miss an equivalent
      // spelling of a name with URL-bearing string arguments.
      if (
        (node.type === "Atrule" || node.type === "Function") &&
        node.name.includes("\\")
      )
        valid = false;
      if (node.type === "Url" && !absolute(node.value)) {
        const localFilter =
          httpStylesheet &&
          this.declaration?.property.toLowerCase() === "filter" &&
          /^#[^\s]+$/.test(node.value);
        if (!localFilter) valid = false;
      }
      if (node.type === "Atrule" && node.name.toLowerCase() === "import") {
        const first =
          node.prelude?.type === "AtrulePrelude"
            ? node.prelude.children.first
            : undefined;
        if (!first || !["String", "Url"].includes(first.type)) valid = false;
        if (first?.type === "String" && !absolute(first.value)) valid = false;
      }
      if (
        node.type === "Function" &&
        /^(?:-webkit-)?(?:image-set|image|src)$/i.test(node.name)
      ) {
        node.children.forEach((child) => {
          if (child.type === "String" && !absolute(child.value)) valid = false;
        });
      }
    });
    return valid;
  } catch {
    return false;
  }
}

// Vite also treats an inline query with a value as a flag.
function isViteInlineRequest(id: string): boolean {
  return /[?&]inline\b/.test(id);
}

// Model the pinned Vite CSS loader's injectQuery(removeUrlQuery(id), ...)
// only for the public, non-inline URL forms we recognize. Keep the other
// flag in the returned child rather than normalizing its spelling.
function viteNativeCssUrlChild(
  cssId: string,
  parent: string | undefined
): string | undefined {
  if (!parent?.startsWith(cssId)) return;
  const query = parent.slice(cssId.length);
  if (!/^\?(?:url(?:&no-inline)?|no-inline&url)$/.test(query)) return;
  const remaining = query
    .replace(/(\?|&)url(?:&|$)/, "$1")
    .replace(/[?&]$/, "");
  return `${cssId}?transform-only${remaining ? `&${remaining.slice(1)}` : ""}`;
}

function viteDevAssetBase(origin: string | undefined, base: string): string {
  // Vite joins its decoded pathname base before encoding the emitted asset URL.
  return (origin ?? "") + encodeURI(decodeURI(base));
}

function viteStringModuleValue(code: string): string | undefined {
  try {
    const body = parseSync(code, {
      babelrc: false,
      configFile: false,
      sourceType: "module"
    })?.program.body;
    const statement = body?.length === 1 ? body[0] : undefined;
    return statement?.type === "ExportDefaultDeclaration" &&
      statement.declaration.type === "StringLiteral"
      ? statement.declaration.value
      : undefined;
  } catch {
    return undefined;
  }
}

function cssCaptureIndex(plugins: readonly Rollup.Plugin[]): number {
  const processors = plugins.filter((item) => item.name === "vite:css");
  const captures = plugins.filter((item) => item.name === "vite:css-post");
  if (
    processors.length !== 1 ||
    captures.length !== 1 ||
    !processors[0]!.transform ||
    !captures[0]!.transform
  )
    return -1;
  const process = plugins.indexOf(processors[0]!);
  const capture = plugins.indexOf(captures[0]!);
  return process < capture ? capture : -1;
}

function actualTransformOrder(
  plugins: readonly Rollup.Plugin[]
): Rollup.Plugin[] {
  const rank = (item: Rollup.Plugin) => {
    const order =
      typeof item.transform === "object" ? item.transform.order : undefined;
    return order === "pre" ? 0 : order === "post" ? 2 : 1;
  };
  return plugins
    .filter((item) => item.transform)
    .sort((left, right) => rank(left) - rank(right));
}

// This host resolver is deliberately absent from child JS authoring lookups.
const nativeCssAssetAliases = new WeakSet<Alias>();

function matchesResolveAlias(source: string, find: Alias["find"]): boolean {
  return typeof find === "string"
    ? source === find || source.startsWith(`${find}/`)
    : new RegExp(find).test(source);
}

/** Static module requests execute before the child body, including re-exports. */
function getEagerModuleRequests(source: string): string[] {
  return (
    parseSync(source, {
      configFile: false,
      babelrc: false,
      sourceType: "module"
    })?.program.body ?? []
  ).flatMap((statement) =>
    (statement.type === "ImportDeclaration" ||
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportAllDeclaration") &&
    statement.source
      ? [statement.source.value]
      : []
  );
}

type ImportSyntax = Parameters<typeof compile>[0]["parserPlugins"];
interface ImportBinding {
  request: string;
  specifier?: t.ImportDeclaration["specifiers"][number];
  name?: string | null;
  references?: RetainedImport["references"];
  readsData?: boolean;
}

function exportName(node: t.Identifier | t.StringLiteral) {
  return t.isIdentifier(node) ? node.name : node.value;
}

// A local spelling identifies a binding within one program only. Across
// transforms, follow its reads at the same exported or lexical sites.
function referenceSite(path: NodePath) {
  const parts: (string | number)[] = [];
  let jsx = false;
  const site = (...consumer: (string | number)[]) => ({
    consumer: JSON.stringify(consumer),
    path: jsx ? undefined : JSON.stringify(parts)
  });
  for (let current = path; current.parentPath; current = current.parentPath) {
    const parent = current.parentPath;
    if (parent.isExportSpecifier())
      return site("export", exportName(parent.node.exported));
    if (parent.isExportDefaultDeclaration()) return site("export", "default");
    if (
      parent.isVariableDeclarator() &&
      t.isIdentifier(parent.node.id) &&
      parent.scope.path.isProgram()
    ) {
      return site(
        parent.parentPath.parentPath?.isExportNamedDeclaration()
          ? "export"
          : "binding",
        parent.node.id.name
      );
    }
    if (
      parent.isFunctionDeclaration() &&
      parent.node.id &&
      parent.parentPath.scope.path.isProgram()
    )
      return site("function", parent.node.id.name);
    if (parent.isProgram())
      return site(
        current.type,
        parent.node.body
          .slice(0, Number(current.key))
          .filter((node) => !t.isImportDeclaration(node)).length
      );
    if (parent.isJSXElement() || parent.isJSXFragment()) jsx = true;
    if (
      parent.isMemberExpression() &&
      !parent.node.computed &&
      t.isIdentifier(parent.node.property)
    )
      parts.push(parent.node.property.name);
    parts.push(parent.type, current.listKey ?? "", current.key!);
  }
  return site("program");
}

function importBindings(code: string, plugins?: ImportSyntax, reads = false) {
  const bindings = new Map<string, ImportBinding>();
  const ast = parseSync(code, {
    configFile: false,
    babelrc: false,
    sourceType: "module",
    parserOpts: { plugins }
  });
  for (const node of ast?.program.body ?? []) {
    if (node.type === "ImportDeclaration") {
      for (const specifier of node.specifiers)
        bindings.set("import:" + specifier.local.name, {
          request: node.source.value,
          specifier,
          name: t.isImportSpecifier(specifier)
            ? exportName(specifier.imported)
            : t.isImportDefaultSpecifier(specifier)
              ? "default"
              : null
        });
    } else if (node.type === "ExportNamedDeclaration" && node.source) {
      for (const { exported } of node.specifiers)
        bindings.set("export:" + exportName(exported), {
          request: node.source.value
        });
    }
  }
  if (reads && ast)
    traverse(ast, {
      Program(path) {
        for (const entry of bindings.values()) {
          if (!entry.specifier) continue;
          const binding = path.scope.getBinding(entry.specifier.local.name);
          if (!binding) continue;
          // A forwarding local can be renamed together with the import.
          // Follow immutable aliases to their actual consumers.
          const paths = new Set(binding.referencePaths);
          const references = [];
          for (const ref of paths) {
            const alias = ref.parentPath;
            if (
              alias?.isVariableDeclarator() &&
              t.isIdentifier(alias.node.id) &&
              alias.scope.path.isProgram() &&
              !alias.parentPath.parentPath?.isExportNamedDeclaration()
            ) {
              const next = alias.scope.getBinding(alias.node.id.name);
              if (next?.constant && next.referenced) {
                for (const use of next.referencePaths) paths.add(use);
                continue;
              }
            }
            references.push(referenceSite(ref));
          }
          entry.references = references;
          entry.readsData = binding.referencePaths.some(
            (ref) =>
              (ref.key === "object" && ref.parentPath?.isMemberExpression()) ||
              (ref.key === "value" && ref.parentPath?.isObjectProperty())
          );
        }
        path.stop();
      }
    });
  return bindings;
}

// Babel can copy an entire declaration for one CSS read. Unused sibling
// specifiers and CSS-only imports have no shared application read.
function retainedImports(owner: string, code: string, plugins: ImportSyntax) {
  const retained = new Map<string, RetainedImport>();
  const before = importBindings(owner, plugins, true);
  if (![...before.values()].some((entry) => entry.references?.length)) return;
  for (const [local, read] of importBindings(code, plugins, true)) {
    if (!read.references?.length) continue;
    const original = before.get(local);
    if (
      original?.references?.length &&
      original.request === read.request &&
      original.name !== undefined &&
      original.name === read.name
    )
      retained.set(local, {
        request: original.request,
        name: original.name,
        references: original.references
      });
  }
  return retained.size ? retained : undefined;
}

// A retained CommonJS import may run solely for its side effects. Let
// Rollup own that initialization and interop. Only an independent named
// CSS read can use the native scoped compiler for the same producer.
function cssOnlyNamedImports(owner: string, sidecar: string, request: string) {
  const ast = parseSync(owner, {
    babelrc: false,
    configFile: false,
    sourceType: "module"
  });
  if (!ast) return;
  const reads = new Set<string>();
  const required = new Set<string>();
  for (const entry of importBindings(sidecar, undefined, true).values()) {
    if (entry.request !== request) continue;
    if (
      !entry.specifier ||
      !t.isImportSpecifier(entry.specifier) ||
      !entry.name ||
      entry.name === "default" ||
      entry.name === "__moduleExports"
    )
      return;
    reads.add(entry.name);
    // Extraction may copy unused specifiers along with a CSS read.
    if (entry.references?.length) required.add(entry.name);
  }
  if (!reads.size) return;
  let safe = true;
  traverse(ast, {
    Program(path) {
      for (const item of path.node.body) {
        if (
          !(
            t.isImportDeclaration(item) ||
            t.isExportNamedDeclaration(item) ||
            t.isExportAllDeclaration(item)
          ) ||
          item.source?.value !== request
        )
          continue;
        if (!t.isImportDeclaration(item)) {
          safe = false;
          break;
        }
        for (const spec of item.specifiers) {
          const binding = path.scope.getBinding(spec.local.name);
          if (
            !binding ||
            binding.referenced ||
            binding.constantViolations.length
          ) {
            safe = false;
            break;
          }
          if (t.isImportSpecifier(spec))
            reads.delete(
              t.isIdentifier(spec.imported)
                ? spec.imported.name
                : spec.imported.value
            );
        }
      }
      path.stop();
    }
  });
  return safe && !reads.size ? required : undefined;
}

// A later plugin may replace the literal assigned to a named export. Accept
// only that edit, at the last write before the generated require returns its
// exports object. Leave initialization and default interop to Rollup.
function changedCommonJsLiteral(
  original: string,
  published: string,
  required?: ReadonlySet<string>
) {
  const body = parseSync(published, {
    babelrc: false,
    configFile: false,
    sourceType: "module"
  })?.program.body;
  if (!body) return;
  const exported = body
    .flatMap((item) =>
      t.isExportNamedDeclaration(item) ? item.specifiers : []
    )
    .find(
      (item) =>
        t.isExportSpecifier(item) &&
        t.isIdentifier(item.exported, { name: "__require" })
    );
  if (!t.isExportSpecifier(exported)) return;
  const fn = body.find(
    (item) =>
      t.isFunctionDeclaration(item) && item.id?.name === exported.local.name
  );
  if (!t.isFunctionDeclaration(fn)) return;
  const last = fn.body.body.at(-1);
  const statement = fn.body.body.at(-2);
  if (
    !t.isReturnStatement(last) ||
    !t.isIdentifier(last.argument) ||
    !t.isExpressionStatement(statement) ||
    !t.isAssignmentExpression(statement.expression, { operator: "=" })
  )
    return;
  const { left, right } = statement.expression;
  const name = last.argument.name;
  if (
    !t.isMemberExpression(left, { computed: false }) ||
    !t.isIdentifier(left.object, { name }) ||
    !t.isIdentifier(left.property) ||
    !t.isValidIdentifier(left.property.name) ||
    !t.isStringLiteral(right) ||
    right.start == null ||
    right.end == null ||
    !body.some(
      (item) =>
        t.isImportDeclaration(item) &&
        item.specifiers.some(
          (spec) =>
            t.isImportSpecifier(spec) &&
            t.isIdentifier(spec.imported, { name: "__exports" }) &&
            spec.local.name === name
        )
    )
  )
    return;
  const prefix = published.slice(0, right.start);
  const suffix = published.slice(right.end);
  if (!original.startsWith(prefix) || !original.endsWith(suffix)) return;
  const prior = original.slice(prefix.length, original.length - suffix.length);
  // Require one literal on both sides, never an elided expression or effect.
  if (!/^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.test(prior)) return;
  if (!required?.size)
    return `export const ${left.property.name} = ${JSON.stringify(right.value)};`;

  // The final edit may be unrelated to CSS. Prove every requested binding
  // on the same returned object before replacing the compiler input.
  return commonJsSidecarLiterals(fn, name, required);
}

const esModuleMarker = template.statement(
  'Object.defineProperty(%%receiver%%, "__esModule", { value: true });'
);

function commonJsSidecarLiterals(
  fn: t.FunctionDeclaration,
  name: string,
  required: ReadonlySet<string>
) {
  const [guard, ...statements] = fn.body.body;
  if (
    fn.params.length ||
    !t.isIfStatement(guard) ||
    !t.isIdentifier(guard.test) ||
    guard.alternate ||
    !t.isReturnStatement(guard.consequent) ||
    !t.isIdentifier(guard.consequent.argument, { name })
  )
    return;

  const marker = esModuleMarker({ receiver: t.identifier(name) });
  const values = new Map<string, string>();
  for (const item of statements.slice(0, -1)) {
    if (!values.size && t.isNodesEquivalent(item, marker)) continue;
    if (!t.isExpressionStatement(item)) return;
    const expr = item.expression;
    if (!t.isAssignmentExpression(expr, { operator: "=" })) return;
    if (
      t.isMemberExpression(expr.left, { computed: false }) &&
      t.isIdentifier(expr.left.object, { name }) &&
      t.isIdentifier(expr.left.property) &&
      t.isStringLiteral(expr.right)
    ) {
      const key = expr.left.property.name;
      if (key === "__proto__" || values.has(key)) return;
      values.set(key, expr.right.value);
      continue;
    }
    // Only an uninterrupted tail of literal writes is projectable. Earlier
    // initialization must leave the exports object private to the wrapper.
    if (values.size) return;
    let unsafe = false;
    t.traverseFast(expr, (node) => {
      if (
        t.isIdentifier(node, { name }) ||
        t.isIdentifier(node, { name: "Object" }) ||
        t.isCallExpression(node) ||
        t.isFunction(node)
      )
        unsafe = true;
    });
    if (unsafe) return;
  }
  const declarations: string[] = [];
  for (const key of required) {
    const value = values.get(key);
    if (value === undefined || !t.isValidIdentifier(key)) return;
    declarations.push(`export const ${key} = ${JSON.stringify(value)};`);
  }
  return declarations.join("\n");
}

class UnverifiedCssImport extends Error {}

// Use the same correspondence for changing a named import and selecting
// its host edge. A permutation can leave the set of producers unchanged.
function publishedSidecar(
  code: string,
  retained: ReadonlyMap<string, RetainedImport> | undefined,
  published: string | undefined,
  inputs: Parameters<typeof compile>[0]["ruleInputs"],
  plugins: ImportSyntax,
  owner: string,
  dev: DevEnvironment | undefined
) {
  const requests = new Map<string, string>();
  if (!retained) return { code, requests };
  if (published === undefined)
    throw new UnverifiedCssImport(
      "[mincho] Cannot verify published CSS imports in " + owner
    );
  const after = [...importBindings(published, undefined, true).values()];
  let sidecar: ReturnType<typeof importBindings> | undefined;
  let edited: MagicString | undefined;
  for (const [local, original] of retained) {
    const invalid = () =>
      new UnverifiedCssImport(
        `[mincho] Cannot verify changed CSS import ${original.name} from ${original.request} in ${owner}`
      );
    // JSX lowering changes the path below its enclosing declaration. In
    // that case require the same export and a unique read in that consumer.
    const [final, ambiguous] = after.filter((entry) =>
      original.references.every((site) =>
        entry.references?.some(
          (candidate) =>
            candidate.consumer === site.consumer &&
            (site.path === undefined
              ? entry.name === original.name
              : candidate.path === site.path)
        )
      )
    );
    if (
      !final?.specifier ||
      ambiguous ||
      (requests.has(original.request) &&
        requests.get(original.request) !== final.request)
    )
      throw invalid();
    // Relative authoring requests with a suffix bypass the compiler's
    // application resolver. They cannot be verified by matching Vite's
    // generated import marker, even when the bare file is in the graph.
    if (
      dev?.config.consumer === "client" &&
      /^\.{1,2}\/[^?#]+\.c[jt]s[?#]/.test(original.request) &&
      /\?import(?:&|$)/.test(final.request)
    )
      throw invalid();
    requests.set(original.request, final.request);
    if (
      final.name === original.name &&
      (dev || final.request === original.request)
    )
      continue;
    const match = (sidecar ??= importBindings(code, plugins)).get(local);
    const spec = match?.specifier;
    // A projection proof is specific to the producer and export.
    if (
      !t.isImportSpecifier(spec) ||
      match?.request !== original.request ||
      match.name !== original.name ||
      !t.isImportSpecifier(final.specifier) ||
      !t.isIdentifier(final.specifier.imported) ||
      inputs?.some(
        (input) =>
          input.source === original.request && input.name === original.name
      )
    )
      throw invalid();
    if (final.name !== original.name)
      (edited ??= new MagicString(code)).update(
        spec.start!,
        spec.end!,
        final.specifier.imported.name + " as " + spec.local.name
      );
  }
  return { code: edited?.toString() ?? code, requests };
}

function publishedImports(
  env: DevEnvironment,
  issuer: EnvironmentModuleNode,
  source?: string,
  ssrSource?: string,
  plugins?: ImportSyntax,
  selected?: ReadonlyMap<string, string>
) {
  const imports = new Map<string, string>();
  const result = issuer.transformResult;
  if (
    (!source && !selected?.size) ||
    !("staticImportedUrls" in issuer) ||
    !(issuer.staticImportedUrls instanceof Set)
  )
    return imports;

  try {
    // SSR deps reflect the order after user transforms, which can differ
    // from the retained owner. Match the last ESM before runner lowering.
    // A second invalidation can clear the running SSR issuer while its
    // sidecar compiles. Only a current imports receipt supplies ssrSource.
    const code = result && !result.deps ? result.code : ssrSource;
    if (!code) return imports;
    const published = importBindings(code);
    const pairs = [...(selected ?? [])];
    if (source)
      for (const [name, { request }] of importBindings(source, plugins)) {
        // Shared owner reads already selected their edge. A CSS-only import
        // has no application reference, so resolve its authoring request.
        if (selected && (name.startsWith("import:") || selected.has(request)))
          continue;
        const raw = published.get(name)?.request;
        if (raw) pairs.push([request, raw]);
      }
    for (const [request, raw] of pairs) {
      // Vite injects the HMR timestamp before the existing query, then
      // client import analysis can prepend its own bare import marker.
      const client = env.config.consumer === "client";
      const url = issuer.staticImportedUrls.has(raw)
        ? raw
        : client && /^[^?#]+\.c[jt]s\?import&t=\d{13}(?:&v=[^&#?]+)?$/.test(raw)
          ? raw.replace(/\?import&t=\d{13}/, "?import")
          : raw.replace(/\?t=\d+&/, "?").replace(/\?t=\d+$/, "");
      if (!issuer.staticImportedUrls.has(url)) continue;
      // The issuer owns the marked URL. The graph indexes the local CJS
      // script without the marker, retaining any version. Never turn a
      // loader request into a physical file or resolve it from another edge.
      const marked =
        client && /^([^?#]+\.c[jt]s)\?import(?:&(v=[^&#?]+))?$/.exec(url);
      const key = marked
        ? marked[1]! + (marked[2] ? "?" + marked[2] : "")
        : url;
      // A symlink can be requested first by its short URL. Vite keeps
      // both URLs in the graph while the node retains only its first URL.
      const child = env.moduleGraph.urlToModuleMap.get(key);
      if (child?.id && issuer.importedModules.has(child)) {
        const id = child.id;
        if (imports.has(request) && imports.get(request) !== id)
          throw new Error("Conflicting published imports for " + request);
        imports.set(request, id);
      }
    }
  } catch (error) {
    if (error instanceof SyntaxError) return new Map<string, string>();
    throw error;
  }
  return imports;
}

// Prebundling can turn a literal ESM export into a private variable and an
// export list. Only forward closed literal bindings. Never evaluate optimizer
// helpers, imports or arbitrary transport code in the CSS compiler.
function optimizedLiterals(code: string) {
  const body = parseSync(code, {
    babelrc: false,
    configFile: false,
    sourceType: "module"
  })?.program.body;
  if (!body) return;
  // Preserve the exact closed initializer, including signed numbers and
  // object/array data. Never execute a transport helper to recover a value.
  const values = new Map<string, string>();
  const exports: string[] = [];
  for (const node of body) {
    if (node.type === "ImportDeclaration" && !node.specifiers.length) continue;
    if (node.type === "VariableDeclaration") {
      for (const { id, init } of node.declarations) {
        if (id.type !== "Identifier" || values.has(id.name)) return;
        if (
          !init ||
          init.start == null ||
          init.end == null ||
          !internalLiteralData(init, true)
        )
          return;
        values.set(id.name, code.slice(init.start, init.end));
      }
    } else if (
      node.type === "ExportNamedDeclaration" &&
      !node.declaration &&
      !node.source
    ) {
      for (const specifier of node.specifiers) {
        if (
          specifier.type !== "ExportSpecifier" ||
          specifier.exported.type !== "Identifier" ||
          !t.isValidIdentifier(specifier.exported.name)
        )
          return;
        const value = values.get(specifier.local.name);
        if (value === undefined) return;
        exports.push(`export const ${specifier.exported.name}=${value};`);
      }
    } else return;
  }
  return exports.length ? exports.join("\n") : undefined;
}

function isStaticImport(
  issuer: EnvironmentModuleNode | undefined,
  node: EnvironmentModuleNode
) {
  return (
    !!issuer?.importedModules.has(node) &&
    "staticImportedUrls" in issuer &&
    issuer.staticImportedUrls instanceof Set &&
    issuer.staticImportedUrls.has(node.url)
  );
}

// The scanner may name the source even when the client consumed a prebundle.
// Require the live optimizer entry and the actual issuer's static edge.
function publishedOptimizerInput(
  dev: DevEnvironment,
  importer: string,
  specifier: string,
  source: string,
  retainedId?: string
) {
  const optimizer = dev.depsOptimizer;
  // A published barrel already contains the optimizer URL. Use its
  // exact live entry, never another specifier sharing the same source.
  const info = retainedId
    ? optimizer?.metadata.depInfoList.find(
        (entry) => optimizer.getOptimizedDepId(entry) === retainedId
      )
    : optimizer?.metadata.optimized[specifier];
  if (!optimizer || !info || info.src !== source) return;
  const id = optimizer.getOptimizedDepId(info);
  const target = dev.moduleGraph.getModuleById(id);
  const issuer = dev.moduleGraph.getModuleById(importer);
  const candidates = issuer
    ? [issuer]
    : [...(dev.moduleGraph.getModulesByFile(importer) ?? [])].filter(
        (m) =>
          m.id?.startsWith(importer + "?v=") &&
          /^\?v=[^&#?]+$/.test(m.id.slice(importer.length))
      );
  const owner = candidates.length === 1 ? candidates[0] : undefined;
  const generation = owner?.transformResult;
  if (!target || !owner || !generation) return;
  const current = () =>
    !!viteOptimizerRequest(optimizer, id)?.published &&
    optimizer.metadata.optimized[info.id] === info &&
    info.src === source &&
    owner.transformResult === generation &&
    isStaticImport(owner, target);
  if (current()) return { id, current };
}

// Vite has expanded lib.formats (and any format defaults) by the time it
// calls Rollup's options hook. Each output shares the same CSS evaluation.
function clientLibraryDirectories(
  config: ResolvedConfig,
  input: Rollup.RollupOptions
) {
  const lib = config.build.lib;
  const outputs = input.output;
  if (!lib || !Array.isArray(outputs) || !outputs.length) return;
  // Vite supplies its own entry naming callback even for flat default
  // filenames. Do not run a user callback or infer nested chunk locations.
  const custom = [config.build.rollupOptions.output].flat();
  if (
    typeof lib.fileName === "function" ||
    (lib.fileName && /[/\\]/.test(lib.fileName)) ||
    custom.some((output) => typeof output?.entryFileNames === "function") ||
    (input.input &&
      typeof input.input === "object" &&
      !Array.isArray(input.input) &&
      Object.keys(input.input).some((name) => /[/\\]/.test(name)))
  )
    return;
  const dirs = new Set<string>();
  for (const output of outputs) {
    if (
      (output.format !== "cjs" && output.format !== "commonjs") ||
      !output.dir ||
      output.paths ||
      output.preserveModules ||
      typeof output.chunkFileNames === "function" ||
      [output.entryFileNames, output.chunkFileNames].some(
        (pattern) => typeof pattern === "string" && /[/\\]/.test(pattern)
      )
    )
      return;
    dirs.add(resolve(output.dir));
  }
  return dirs;
}

// Authoring inputs restored across Vite's define pass must be data leaves.
// Recognize the expressions here, leaving evaluation to the existing child.
function isBuildDefineData(source: string, define: Record<string, string>) {
  let body;
  try {
    body = parseSync(source, {
      babelrc: false,
      configFile: false,
      sourceType: "module",
      parserOpts: { plugins: ["typescript"] }
    })?.program.body;
  } catch {
    return false;
  }
  const locals = new Set<string>();
  let usesDefine = false;
  function data(node: t.Node): boolean {
    if (internalLiteralData(node, true)) return true;
    if (t.isIdentifier(node)) {
      if (locals.has(node.name) || node.name === "undefined") return true;
      if (!Object.hasOwn(define, node.name)) return false;
      usesDefine = true;
      return true;
    }
    if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
      if (node.computed || !t.isIdentifier(node.property)) return false;
      if (t.isMetaProperty(node.object) && node.property.name === "env") {
        usesDefine = true;
        return true;
      }
      if (t.matchesPattern(node.object, "process.env")) return true;
      return data(node.object);
    }
    if (
      t.isLogicalExpression(node) ||
      (t.isBinaryExpression(node) && ["===", "!=="].includes(node.operator))
    )
      return data(node.left) && data(node.right);
    if (t.isConditionalExpression(node)) {
      const { test, consequent, alternate } = node;
      // A missing build constant can supply a literal default.
      if (
        t.isBinaryExpression(test, { operator: "===" }) &&
        t.isUnaryExpression(test.left, { operator: "typeof" }) &&
        t.isIdentifier(test.left.argument) &&
        t.isStringLiteral(test.right, { value: "undefined" }) &&
        t.isIdentifier(alternate, { name: test.left.argument.name }) &&
        internalLiteralData(consequent, true)
      ) {
        usesDefine = true;
        return true;
      }
      return data(test) && data(consequent) && data(alternate);
    }
    return (
      t.isCallExpression(node) &&
      t.matchesPattern(node.callee, "Object.hasOwn") &&
      node.arguments.length === 2 &&
      t.isIdentifier(node.arguments[0]) &&
      locals.has(node.arguments[0].name) &&
      t.isStringLiteral(node.arguments[1])
    );
  }
  return (
    body?.every((node) => {
      const declaration = t.isExportNamedDeclaration(node)
        ? node.declaration
        : node;
      return (
        t.isVariableDeclaration(declaration, { kind: "const" }) &&
        declaration.declarations.every(({ id, init }) => {
          if (
            !t.isIdentifier(id) ||
            ["Object", "process", "undefined"].includes(id.name) ||
            !init ||
            !data(init)
          )
            return false;
          locals.add(id.name);
          return true;
        })
      );
    }) && usesDefine
  );
}

// The child loader keys data by path and suffix, but receives only a path
// for the issuer of a further import. A selected variant must be a leaf.
function isLiteralVariantSource(source: string) {
  const body = parseSync(source, {
    babelrc: false,
    configFile: false,
    sourceType: "module"
  })?.program.body;
  if (!body?.length) return false;
  return body.every((node) => {
    if (t.isExportDefaultDeclaration(node))
      return internalLiteralData(node.declaration, true);
    return (
      t.isExportNamedDeclaration(node) &&
      t.isVariableDeclaration(node.declaration, { kind: "const" }) &&
      node.declaration.declarations.every(
        ({ id, init }) => t.isIdentifier(id) && internalLiteralData(init, true)
      )
    );
  });
}

// Only a closed data export can be evaluated without also establishing the
// downstream bundler's selections for imports inside the external package.
function literalLibraryExport(file: string) {
  if (!/\.[cm]?js$/.test(file)) return false;
  const body = parseSync(fs.readFileSync(file, "utf8"), {
    babelrc: false,
    configFile: false,
    sourceType: "unambiguous"
  })?.program.body;
  return (
    body?.length &&
    body.every((node) => {
      if (
        t.isExportNamedDeclaration(node) &&
        t.isVariableDeclaration(node.declaration)
      )
        return node.declaration.declarations.every(
          ({ id, init }) =>
            t.isIdentifier(id) && internalLiteralData(init, true)
        );
      if (
        !t.isExpressionStatement(node) ||
        !t.isAssignmentExpression(node.expression, { operator: "=" })
      )
        return false;
      const { left, right } = node.expression;
      return (
        t.isMemberExpression(left, { computed: false }) &&
        t.isIdentifier(left.object, { name: "exports" }) &&
        t.isIdentifier(left.property) &&
        left.property.name !== "__proto__" &&
        internalLiteralData(right, true)
      );
    })
  );
}

async function clientLibraryRequire(
  config: ResolvedConfig,
  environment: Environment,
  directories: Set<string>,
  request: string,
  watches: Set<string>
) {
  // Node's require conditions do not describe a browser consuming CommonJS.
  // Use fresh package data on each evaluation, including watch rebuilds.
  const vite = createIdResolver(config, {
    isRequire: true,
    conditions: [...defaultClientConditions],
    isProduction: true,
    packageCache: new Map()
  });
  const browser = internalLocalGraphResolver({
    platform: "browser",
    bundle: true,
    tsconfigRaw: {}
  });
  let target: string | undefined;
  try {
    for (const dir of directories) {
      // esbuild needs an existing resolveDir. Missing output directories
      // cannot contain a nearer package. Vite uses '*' for directory lookups.
      let base = dir;
      while (!fs.existsSync(base) && dirname(base) !== base)
        base = dirname(base);
      const result = await browser.select(
        request,
        join(base, "*"),
        "require-call"
      );
      if (
        result.errors.length ||
        result.external ||
        result.namespace !== "file" ||
        result.suffix ||
        !isAbsolute(result.path) ||
        (target && result.path !== target)
      )
        return;
      target = result.path;
      const owner = internalGetCurrentPackageInfo(dirname(target), watches);
      if (owner.name !== request && !request.startsWith(owner.name + "/"))
        return;
      let selected = await vite(environment, request, join(dir, "*"));
      // A PnP host can fail to locate an ordinary installation outside its
      // project. Verify that package's own explicit exports with Vite too.
      if (
        !selected &&
        process.versions.pnp &&
        hasNodeModulesSegment(target) &&
        JSON.parse(fs.readFileSync(owner.path, "utf8")).exports
      )
        selected = await vite(environment, request, target);
      if (!selected || normalizePath(selected) !== normalizePath(target))
        return;
    }
    if (target && literalLibraryExport(target)) {
      watches.add(target);
      return target;
    }
  } finally {
    await browser.dispose();
  }
}

function serverRequire(config: ResolvedConfig) {
  const outputs = [config.build.rollupOptions?.output].flat();
  if (!outputs.some((output) => output?.format === "cjs")) return;

  const requires = outputs.map((output) => {
    if (output?.format !== "cjs") return;
    const base = output.file
      ? resolve(config.root, output.file)
      : join(resolve(config.root, output.dir ?? config.build.outDir), "/");
    return createRequire(base);
  });

  // All outputs share one CSS evaluation. Only a common require target
  // can supply a static import for every server entry.
  return (specifier: string) => {
    const targets = new Set(requires.map((req) => req?.resolve(specifier)));
    const [target] = targets;
    if (!target || targets.size !== 1)
      throw new Error(
        `[mincho] Cannot verify a common require target for CSS dependency ${specifier} across server outputs.`
      );
    return target;
  };
}

function createSsrDevPackageResolver(
  environment: DevEnvironment,
  context: PluginContext,
  entry: string
) {
  const noExternal = environment.config.resolve?.noExternal;
  if (Array.isArray(noExternal) ? !noExternal.length : !noExternal) return;

  const graph = environment.moduleGraph;
  const requests = new Map<string, Promise<string[] | undefined>>();
  return {
    environment,
    async resolvePackage(
      specifier: string,
      importer: string,
      kind: string,
      resolve: () => Promise<Rollup.PartialResolvedId | null>
    ) {
      if (kind !== "import-statement") return;
      if (specifier.startsWith(".")) return resolve();
      const issuer = graph.getModuleById(importer);
      if (!issuer) return;
      let deps = issuer.transformResult?.deps;
      if (!deps && importer !== entry) {
        // Read import analysis without publishing a runner transform. Publishing
        // it here can make ssrLoadModule reuse evaluated exports after an edit.
        let pending = requests.get(importer);
        if (!pending) {
          pending = loadViteTransformedModuleSource(
            importer,
            context,
            environment
          ).then((loaded) =>
            loaded?.source === undefined
              ? undefined
              : getEagerModuleRequests(loaded.source)
          );
          requests.set(importer, pending);
        }
        deps = await pending;
      }
      if (!deps) return;
      // A dev resolveId can return a file even for a runtime external.
      // Import analysis leaves that request bare and rewrites bundled edges.
      if (deps.includes(specifier))
        return { id: specifier, external: true as const };
      const selected = await resolve();
      const child = selected && graph.getModuleById(selected.id);
      if (
        child &&
        issuer.importedModules.has(child) &&
        deps.includes(child.url)
      )
        return selected;
    }
  };
}

// Vite's importedModules includes plugin watches. Import analysis records
// the emitted URLs separately before adding those watches to the graph.
function collectRuntimeGraphWatches(
  root: EnvironmentModuleNode,
  watchFiles: Set<string>,
  orderOnly: boolean,
  optimizer: DevEnvironment["depsOptimizer"],
  getWatchFiles: () => string[]
) {
  const versions = new Map<string, string>();
  let explicit: Set<string> | undefined;
  if (root.file) watchFiles.add(root.file);
  const pending = [root];
  const seen = new Set(pending);
  while (pending.length) {
    const node = pending.pop()!;
    for (const child of node.importedModules) {
      if (child.file) {
        let file = child.file;
        if (
          optimizer &&
          child.id &&
          "staticImportedUrls" in node &&
          node.staticImportedUrls instanceof Set &&
          node.staticImportedUrls.has(child.url)
        ) {
          const source = viteOptimizerRequest(optimizer, child.id)?.source;
          if (source && child.id.startsWith(file + "?")) {
            // Vite can coalesce an explicit plugin watch and an emitted edge.
            // Intersect host watches with this node, never widen to all owners.
            explicit ??= new Set(getWatchFiles());
            if (
              !explicit.has(file) &&
              !explicit.has(child.id) &&
              !explicit.has(child.url)
            ) {
              file = source;
              versions.set(child.id, file);
            }
          }
        }
        watchFiles.add(file);
      }
      if (orderOnly || seen.has(child)) continue;
      seen.add(child);
      pending.push(child);
    }
  }
  return [...versions].sort(([a], [b]) => a.localeCompare(b));
}

export function minchoVitePlugin(_options?: MinchoVitePluginOptions) {
  validateAppCssOptions(_options?.appCss);

  const parser =
    _options?.cache === false
      ? undefined
      : new InternalSourceAstCache((hit, kind = "parse") =>
          internalRecordCompilationDiagnostic(
            `${kind}-cache-${hit ? "hit" : "miss"}`
          )
        );

  const analysisOwners = new Set<symbol>();
  const sharedAnalysis = parser && { parser, owners: analysisOwners };
  const diagnostics = new CompilationDiagnostics(
    _options?.diagnostics,
    "client"
  );

  const { plugin } = createMinchoViteEnvironmentPlugin(
    _options,
    diagnostics,
    "client",
    sharedAnalysis
  );

  const pendingServerPlugins = new Set<
    ReturnType<typeof createMinchoViteEnvironmentPlugin>["plugin"]
  >();

  const devCssGuards = new Map<
    string,
    Pick<
      ReturnType<typeof createMinchoViteEnvironmentPlugin>,
      | "processedCssGuard"
      | "directCssGuard"
      | "captureLoadedOriginFreeCss"
      | "resolvePublishedAsset"
    >
  >();
  const devCssGuard = {
    name: "mincho-dev-origin-free-css",
    applyToEnvironment(environment) {
      return devCssGuards.get(environment.name)?.processedCssGuard ?? false;
    }
  } satisfies Plugin;
  const devCssInput = {
    name: "mincho-dev-origin-free-css-input",
    applyToEnvironment(environment) {
      return environment.config.consumer === "client";
    },
    transform: {
      order: "pre",
      handler(code, id) {
        return devCssGuards
          .get(this.environment.name)
          ?.captureLoadedOriginFreeCss(this, code, id);
      }
    }
  } satisfies Plugin;
  const devDirectCssGuard = {
    name: "mincho-dev-final-direct-css",
    applyToEnvironment(environment) {
      return environment.config.consumer === "client"
        ? (devCssGuards.get(environment.name)?.directCssGuard ?? false)
        : false;
    }
  } satisfies Plugin;

  const ssrRuntime = createSsrRuntimeSourceObserver();
  let config: ResolvedConfig;
  let server: ViteDevServer | undefined;
  let hasUserAliases = false;

  return {
    ...plugin,

    config(userConfig, env) {
      const appConfig = appCssConfig(_options?.appCss, userConfig, env);
      if (appConfig) return appConfig;

      const lib = userConfig.build?.lib;
      if (
        env.command !== "build" ||
        userConfig.build?.ssr ||
        !lib ||
        (_options?.optimizationMode ?? "production") !== "production" ||
        _options?.libraryCss?.mode === "entry" ||
        _options?.libraryCss?.fileName !== undefined ||
        userConfig.build?.cssCodeSplit !== undefined
      )
        return;

      const entries =
        typeof lib.entry === "string" ? [lib.entry] : Object.values(lib.entry);

      const outputs = [userConfig.build?.rollupOptions?.output].flat();
      if (
        entries.length > 1 &&
        (lib.formats ?? ["es", "cjs"]).every(
          (format) => format === "es" || format === "cjs"
        ) &&
        outputs.every(
          (output) =>
            !output?.format || output.format === "es" || output.format === "cjs"
        )
      )
        return { build: { cssCodeSplit: true } };
    },

    configEnvironment(name, environmentConfig) {
      if (name !== "client") return;

      // Vite supplies the final root aliases to the client environment after
      // every config hook, before adding its internal client/env aliases.
      const resolve = environmentConfig.resolve;
      hasUserAliases = Boolean(
        resolve &&
        "alias" in resolve &&
        resolve.alias &&
        typeof resolve.alias === "object" &&
        Object.keys(resolve.alias).length
      );
    },

    async configResolved(this: void, resolvedConfig: ResolvedConfig) {
      config = resolvedConfig;
      server = undefined;
      pendingServerPlugins.clear();
      devCssGuards.clear();
      // Vite 7 creates each environment's plugin list after configResolved.
      // Insert only our own adapter; never change another plugin's hooks or
      // reorder its callbacks. Each actual environment verifies the position.
      if (config.command === "serve") {
        const aliases = config.resolve?.alias;
        // Non-host/test invocations may expose only the core compiler hooks.
        if (Array.isArray(aliases) && Object.isExtensible(aliases)) {
          // Vite's CSS resolver uses the public alias resolver, including the
          // configured alias order and custom resolvers. Keep the original
          // rules intact for Vite's own absolute URL and static-file handling.
          const nativeCssAssetAlias: Alias = {
            find: /^(?![\0/#?]|[a-z][a-z0-9+.-]*:)/i,
            replacement: "",
            async customResolver(input, importer, options) {
              // Later configResolved hooks can append entries to this list.
              // Keep native first-match order without recursing into ourselves.
              const entry = aliases.find(
                (entry) =>
                  entry !== nativeCssAssetAlias &&
                  (typeof entry.find === "string"
                    ? input === entry.find || input.startsWith(entry.find + "/")
                    : entry.find.test(input))
              );
              const custom = entry?.customResolver;
              const hook: unknown =
                typeof custom === "function" ? custom : custom?.resolveId;
              // Match Vite's native Rollup alias handling for JS config too.
              const handler =
                hook && typeof hook === "object" && "handler" in hook
                  ? hook.handler
                  : hook;
              const previous =
                typeof handler === "function"
                  ? (handler as ResolverFunction)
                  : undefined;
              let selected: Rollup.ResolveIdResult;
              if (entry) {
                const mapped = input.replace(entry.find, entry.replacement);
                if (previous)
                  selected = await previous.call(
                    this,
                    mapped,
                    importer,
                    options
                  );
                else {
                  selected = await this.resolve(mapped, importer, {
                    skipSelf: true,
                    ...options
                  });
                  if (!selected) {
                    if (!isAbsolute(mapped))
                      this.warn(
                        `Unresolved relative alias for ${input}: ${mapped}`
                      );
                    return { id: mapped };
                  }
                }
              }
              if (!importer?.includes(".vanilla.css")) return selected;
              const adapter = devCssGuards.get(this.environment.name);
              return (
                (await adapter?.resolvePublishedAsset(
                  this,
                  input,
                  importer,
                  selected
                )) ?? selected
              );
            }
          };
          nativeCssAssetAliases.add(nativeCssAssetAlias);
          aliases.unshift(nativeCssAssetAlias);
        }
        const hostPlugins = config.plugins;
        if (
          Array.isArray(hostPlugins) &&
          Object.isExtensible(hostPlugins) &&
          !hostPlugins.includes(ssrRuntime.terminal)
        ) {
          hostPlugins.unshift(ssrRuntime.input);
          hostPlugins.push(ssrRuntime.terminal);
        }
        const capture = Array.isArray(hostPlugins)
          ? cssCaptureIndex(hostPlugins)
          : -1;
        if (
          capture >= 0 &&
          Object.isExtensible(hostPlugins) &&
          !hostPlugins.includes(devCssGuard)
        ) {
          (hostPlugins as Plugin[]).splice(capture, 0, devCssGuard);
          (hostPlugins as Plugin[]).unshift(devCssInput);
          (hostPlugins as Plugin[]).push(devDirectCssGuard);
        }
      }
      await plugin.configResolved(resolvedConfig, hasUserAliases);
    },

    configureServer(this: void, serverInstance: ViteDevServer) {
      server = serverInstance;
      plugin.configureServer(serverInstance);

      for (const environmentPlugin of pendingServerPlugins) {
        environmentPlugin.configureServer(serverInstance);
      }

      pendingServerPlugins.clear();
    },

    async applyToEnvironment(environment) {
      // Providers may resolve different CSS in client and SSR environments.
      // Extraction, dependency, and virtual CSS state belong to one environment.
      const intrinsicObserver = createViteClientIntrinsicObserver();
      const serverRuntime =
        config.command === "serve" && environment.config.consumer === "server"
          ? ssrRuntime
          : undefined;
      serverRuntime?.issuers.add(intrinsicObserver.issuer);
      const {
        plugin: environmentPlugin,
        processedCssGuard,
        captureLoadedOriginFreeCss,
        resolvePublishedAsset,
        directCssGuard
      } = createMinchoViteEnvironmentPlugin(
        _options,
        diagnostics.fork(environment.name),
        environment.name,
        sharedAnalysis,
        environment.config.consumer,
        intrinsicObserver,
        serverRuntime
      );

      await environmentPlugin.configResolved(
        {
          ...config,
          build: environment.config.build ?? config.build
        },
        hasUserAliases
      );

      if (server) environmentPlugin.configureServer(server);
      else pendingServerPlugins.add(environmentPlugin);

      if (config.command === "serve") {
        jsxTransparentCssTransforms.add(directCssGuard);
        devCssGuards.set(environment.name, {
          processedCssGuard,
          captureLoadedOriginFreeCss,
          resolvePublishedAsset,
          directCssGuard
        });
      }

      return [environmentPlugin, intrinsicObserver.issuer];
    }
  } satisfies Plugin;
}

function createMinchoViteEnvironmentPlugin(
  _options: MinchoVitePluginOptions | undefined,
  diagnostics: CompilationDiagnostics,
  environment = "client",
  sharedAnalysis?: { parser: InternalSourceAstCache; owners: Set<symbol> },
  consumer = "client",
  intrinsicObserver?: ReturnType<typeof createViteClientIntrinsicObserver>,
  ssrRuntime?: ReturnType<typeof createSsrRuntimeSourceObserver>
) {
  let hasUserAliases = false;
  const execution = new InternalCompilationExecution(
    _options?.execution,
    _options?.cache !== false
  );

  const compilationCache =
    _options?.cache === false
      ? undefined
      : new InternalCompilationCache(
          undefined,
          undefined,
          sharedAnalysis?.parser
        );

  const analysisOwner = Symbol(environment);

  function releaseAnalysis() {
    sharedAnalysis?.owners.delete(analysisOwner);

    if (!sharedAnalysis?.owners.size) sharedAnalysis?.parser.clear();
  }

  execution.compilationCache = compilationCache;

  const runtimeOptimizations = new InternalRuntimeOptimizations();
  const bundleSize = _options?.bundleSize ?? _options?.babel?.bundleSize;

  const appThemes = createAppThemes(_options?.appCss?.themes);
  const cssSharing = createCssSharing(
    _options?.appCss?.sharing ?? _options?.experimental?.cssChunkSharing,
    (detail) => diagnostics.record(config.root, "css-sharing", detail),
    _options?.appCss?.routes,
    bundleSize
  );

  const libraryRsc = createLibraryRscBoundaries();
  const runtimeOwners = new Set<string>();
  const distChunkCss = createDistChunkCss(
    (phase, detail) => diagnostics.record(config.root, phase, detail),
    () => (_options?.cache === false ? undefined : compilationCache)
  );

  // Keep our serialized imports before Vite rewrites them for the dev server.
  const runtimeModules = new Map<string, string>();
  // Tie a producer's input to this exact Mincho transform, including
  // both sides of any user plugin that runs before or after extraction.
  const commonJsFacades = new WeakMap<object, string>();
  const commonJsProducers = new WeakMap<
    Rollup.ModuleInfo,
    { input: string; output?: string }
  >();
  let commonJsOrder = false;
  let clientLibraryDirs: Set<string> | undefined;
  const beforeCommonJs: Rollup.Plugin = {
    name: "mincho-commonjs-input",
    transform(code, id) {
      if (!commonJsOrder || observedTransformInputs.get(id) !== code) return;
      const info = this.getModuleInfo(id);
      if (info) commonJsProducers.set(info, { input: code });
    }
  };
  const afterCommonJs: Rollup.Plugin = {
    name: "mincho-commonjs-output",
    transform(code, id) {
      const info = this.getModuleInfo(id);
      if (info?.meta.commonjs?.isCommonJS !== "withRequireFunction") return;
      const record = commonJsProducers.get(info);
      if (record) record.output = code;
    }
  };
  const extractedProducers = new WeakMap<
    object,
    { id: string; input: string; output: string }
  >();
  // ModuleInfo changes on a watch rebuild. Rollup carries the metadata of
  // the actual cached transform forward, including our opaque receipt.
  const defineInputs = new WeakMap<Rollup.ModuleInfo, string>();
  const defineProducers = new WeakMap<
    object,
    { id: string; input: string; before: string; output: string }
  >();
  let definePlugin: Rollup.Plugin | undefined;
  let defineOrder = false;
  const beforeDefine: Rollup.Plugin = {
    name: "mincho-define-input",
    transform(code, id) {
      if (
        !observedTransformInputs.has(id) ||
        !isAbsolute(id) ||
        /[?#]/.test(id) ||
        hasNodeModulesSegment(id) ||
        !getScriptLoader(id)
      )
        return;
      const info = this.getModuleInfo(id);
      if (info) defineInputs.set(info, code);
    }
  };
  const afterDefine: Rollup.Plugin = {
    name: "mincho-define-output",
    transform(code, id) {
      const info = this.getModuleInfo(id);
      if (!info) return;
      const before = defineInputs.get(info);
      defineInputs.delete(info);
      const input = observedTransformInputs.get(id);
      if (!before || !input || input === code) return;
      const token = {};
      defineProducers.set(token, { id, input, before, output: code });
      return { meta: { minchoDefineInput: token } };
    }
  };
  const runtimeTokens = new Map<string, InternalSymbolicTokenArtifact>();
  let runtimeModuleBytes = 0;

  function forgetRuntimeModule(id: string) {
    const previous = runtimeModules.get(id);

    if (previous !== undefined)
      runtimeModuleBytes -= Buffer.byteLength(previous);

    runtimeModules.delete(id);
    runtimeTokens.delete(id);
  }

  function rememberRuntimeModule(
    id: string,
    source: string,
    tokens?: InternalSymbolicTokenArtifact
  ) {
    forgetRuntimeModule(id);

    const bytes = Buffer.byteLength(source);
    if (bytes > 64 * 1024 * 1024) return;

    runtimeModules.set(id, source);

    if (tokens) runtimeTokens.set(id, tokens);

    runtimeModuleBytes += bytes;

    while (runtimeModules.size > 512 || runtimeModuleBytes > 64 * 1024 * 1024)
      forgetRuntimeModule(runtimeModules.keys().next().value!);
  }

  function clearRuntimeModules() {
    runtimeModules.clear();
    runtimeTokens.clear();
    runtimeModuleBytes = 0;
  }

  const tracedCompile = (options: Parameters<typeof compile>[0]) =>
    diagnostics.run(options.originalPath, "sidecar-compile", () =>
      execution.run(() =>
        compile({
          ...options,
          parserPlugins:
            options.parserPlugins ?? _options?.babel?.parserOpts?.plugins,
          dependencyGraph: compilerOptimizations().dependencyGraph,
          staticStyles: compilerOptimizations().staticStyles,
          cache: compilationCache
        })
      )
    );

  const tracedTransform = (
    options: Parameters<typeof babelTransformSource>[0]
  ) =>
    diagnostics.run(options.filename, "transform", () =>
      execution.run(() => babelTransformSource(options))
    );

  const tracedRegistry = (
    options: Parameters<typeof processDefineRulesPresetViteFile>[0]
  ) =>
    diagnostics.run(options.filePath, "css-evaluation", () =>
      execution.run(() =>
        processDefineRulesPresetViteFile({
          ...options,
          staticStyles: compilerOptimizations().staticStyles,
          ...(compilerOptimizations().symbolicTokens
            ? { symbolicTokens: true }
            : {}),
          ...(compilerOptimizations().staticScopedCx
            ? { staticScopedCx: true }
            : {})
        })
      )
    );

  let config: ResolvedConfig;
  let compileDefines: ReturnType<typeof sidecarDefines> | undefined;
  let nodeEnv: string;

  function compilerOptimizations() {
    return internalResolveOptimizationOptions(
      _options?.optimizationMode ??
        (config.command === "serve" ? "development" : "production"),
      _options?.babel?.optimize,
      _options?.optimize
    );
  }

  let server: ViteDevServer;
  let diagnosticsFlushTimer: ReturnType<typeof setTimeout> | undefined;
  let diagnosticsFlushPromise: Promise<void> | undefined;
  let diagnosticsClosed = false;

  function cancelDiagnosticsFlush(): void {
    clearTimeout(diagnosticsFlushTimer);
    diagnosticsFlushTimer = undefined;
  }

  function scheduleDiagnosticsFlush(): void {
    if (!diagnostics.enabled || diagnosticsClosed || config.command !== "serve")
      return;

    cancelDiagnosticsFlush();
    diagnosticsFlushTimer = setTimeout(() => {
      diagnosticsFlushTimer = undefined;
      diagnosticsFlushPromise = diagnostics
        .flush(config.root)
        .catch(console.error);
    }, 200);
    diagnosticsFlushTimer.unref();
  }

  const staticCssEvalOwnerStack = new AsyncLocalStorage<ReadonlySet<string>>();
  const consumerRuntimeStack = new AsyncLocalStorage<ReadonlySet<string>>();
  const preparationGraph = new PreparationGraph();

  const cssState = new ViteCssState({
    invalidateModule: invalidateViteModule,
    deleteContract: deleteLibraryCssContract
  });

  const { resolverCache } = cssState;

  // Configuration watches are not executable imports, including absent files.
  type PackageScopeWatch = {
    owner: string;
    sidecar: string;
    files: Set<string>;
  };
  const packageScopeWatches = new Map<string, PackageScopeWatch>();
  // An uncommitted replacement must not hide the last successful watches.
  const failedPackageScopeWatches = new Map<string, PackageScopeWatch>();
  const pendingPackageScopeWatches = new Set<PackageScopeWatch>();

  type CssFileScope = { filePath: string; packageName?: string };
  type CssScopeOrigin = { scope: CssFileScope; origin: string };
  const scopeOwners = new Map<string, Map<string, CssScopeOrigin>>();
  const ownerScopes = new Map<string, Set<string>>();
  const devScopeOwners = new Map<
    string,
    { module: EnvironmentModuleNode; importers: Set<EnvironmentModuleNode> }
  >();

  function ambiguousCssScope(scope: CssFileScope, origins: string[]): Error {
    return new Error(
      `[mincho/vite] Ambiguous CSS file scope "${scope.filePath}" in package "${scope.packageName}". ` +
        `Multiple physical sources match: ${origins.join(", ")}. ` +
        "Their relative assets and generated selectors cannot be shared safely."
    );
  }

  function clearScopeOwnership(owner: string): void {
    for (const key of ownerScopes.get(owner) ?? []) {
      const owners = scopeOwners.get(key);
      owners?.delete(owner);
      if (!owners?.size) scopeOwners.delete(key);
    }

    ownerScopes.delete(owner);
    devScopeOwners.delete(owner);
  }

  function clearDepartedDevScopes(currentOwner: string): void {
    const graph = server?.environments?.[environment]?.moduleGraph;
    if (!graph) return;

    for (const [owner, observed] of devScopeOwners) {
      if (
        owner === currentOwner ||
        graph.getModuleById(owner) !== observed.module
      )
        continue;
      if (observed.module.importers.size > 0) {
        observed.importers = new Set(observed.module.importers);
        continue;
      }

      // Vite keeps pruned nodes cached. Require a previously observed edge
      // to disappear, so directly requested owners remain live.
      if (
        observed.importers.size > 0 &&
        [...observed.importers].every(
          (importer) => !importer.importedModules.has(observed.module)
        )
      ) {
        clearGeneratedCssForOwner(owner);
        // Reintroducing a cached owner must validate its scopes again.
        invalidateViteModule(owner);
      }
    }
  }

  function publishScopeOrigins(
    owner: string,
    origins: ReadonlyMap<string, CssScopeOrigin>
  ): void {
    if (config.command === "serve") {
      clearDepartedDevScopes(owner);
      for (const [key, { scope, origin }] of origins) {
        for (const [otherOwner, previous] of scopeOwners.get(key) ?? []) {
          if (otherOwner !== owner && previous.origin !== origin)
            throw ambiguousCssScope(scope, [previous.origin, origin]);
        }
      }
    }

    clearScopeOwnership(owner);

    for (const [key, origin] of origins) {
      const owners = scopeOwners.get(key) ?? new Map<string, CssScopeOrigin>();
      owners.set(owner, origin);
      scopeOwners.set(key, owners);
    }

    if (origins.size) {
      ownerScopes.set(owner, new Set(origins.keys()));
      if (config.command === "serve") {
        const module =
          server?.environments?.[environment]?.moduleGraph.getModuleById(owner);
        if (module?.importers.size) {
          devScopeOwners.set(owner, {
            module,
            importers: new Set(module.importers)
          });
        }
      }
    }
  }

  const clearGeneratedCssForOwner = (
    owner: string,
    preservePackageWatches = false
  ) => {
    if (!preservePackageWatches) {
      packageScopeWatches.delete(owner);
      failedPackageScopeWatches.delete(owner);
    }
    clearScopeOwnership(owner);
    distChunkCss.clearOwner(owner);
    cssState.clearGeneratedCssForOwner(owner);
  };

  const staticCssEvalProjectEngine = new internalMinchoProjectEngine();
  const libraryCssSidecarContracts = new Map<
    string,
    LibraryCssSidecarContract
  >();

  let graphAnalysis = createPackageGraphAnalysis({
    mode: _options?.libraryCss?.analysis ?? "auto",

    schedule: (bytes, worker, inline) =>
      execution.externalCpu(bytes, worker, inline),

    onAnalysis: (mode, bytes) =>
      diagnostics.record("", "graph-analysis-mode", { mode, bytes })
  });

  let graphGeneration = graphAnalysis.beginGeneration();
  let graphAnalysisClosed = false;
  let transformEpoch = Symbol("build");

  const outputLinkers = new Map<
    object,
    ReturnType<typeof createLibraryCssLinker>
  >();

  const validatedUnsplitCssByDirectory = new Map<string, Set<string>>();

  function ownedExtractedSidecarPath(id: string | undefined) {
    if (!id?.startsWith(extractedSidecarIdPrefix) || !id.endsWith(".js")) {
      return undefined;
    }

    const filePath = id.slice(extractedSidecarIdPrefix.length, -3);

    return cssState.hasSidecar(filePath) ? filePath : undefined;
  }

  function abortOutputLinkers(error: Error): void {
    for (const linker of outputLinkers.values()) linker.abort(error);

    outputLinkers.clear();
  }

  function setLibraryCssContract(
    id: string,
    contract: LibraryCssSidecarContract
  ): void {
    const previous = libraryCssSidecarContracts.get(id);
    libraryCssSidecarContracts.set(id, contract);

    if (contract.packageGraph) {
      graphAnalysis.register({
        generation: graphGeneration,
        moduleId: id,
        graph: contract.packageGraph
      });
    } else if (previous?.packageGraph) {
      graphAnalysis.remove({ generation: graphGeneration, moduleId: id });
    }
  }

  function deleteLibraryCssContract(id: string): void {
    const previous = libraryCssSidecarContracts.get(id);
    libraryCssSidecarContracts.delete(id);

    if (previous?.packageGraph) {
      graphAnalysis.remove({ generation: graphGeneration, moduleId: id });
    }
  }

  function libraryCssLinker(
    outputOptions: object
  ): ReturnType<typeof createLibraryCssLinker> {
    let linker = outputLinkers.get(outputOptions);

    if (!linker) {
      linker = createLibraryCssLinker({
        cssCodeSplit: config.build.cssCodeSplit === true,
        mode: libraryCssMode(),
        fileName: _options?.libraryCss?.fileName
      });
      outputLinkers.set(outputOptions, linker);
    }

    return linker;
  }

  function libraryCssMode(): "chunk" | "entry" {
    return (
      _options?.libraryCss?.mode ??
      ((_options?.optimizationMode ??
        (config.command === "build" ? "production" : "development")) ===
      "production"
        ? "chunk"
        : "entry")
    );
  }

  const virtualExt = ".vanilla.css";
  const virtualCssImportPrefix = "mincho-virtual-css:";
  const virtualCssIdPrefix = "\0mincho-virtual-css:";
  const unattributedCssPrefix = "mincho-unattributed/";
  // Only this server environment can publish to this route. Never consult
  // another environment's transforms or let a virtual ID become a file path.
  const ssrCssRoute =
    consumer === "server" ? `@mincho/css/${randomUUID()}/` : undefined;
  const ssrCssRoutePrefix = () => `${config.base ?? "/"}${ssrCssRoute}`;
  const attributedCssRoutes = new Map<string, string>();
  const attributedCssRouteKey = (id: string) =>
    `a-${createHash("sha256").update(id).digest("hex")}${virtualExt}`;
  let rootRealpath = "";

  function virtualCssCacheId(id: string): string | undefined {
    const fileId = normalizeStaticCssEvalFileId(id);
    if (fileId.startsWith(virtualCssIdPrefix)) return fileId;
    if (fileId.endsWith(virtualExt)) return `${virtualCssIdPrefix}${fileId}`;
  }

  function virtualCssRequest(id: string) {
    const request = id.startsWith(virtualCssImportPrefix)
      ? id.slice(virtualCssImportPrefix.length)
      : id;
    const cacheId = virtualCssCacheId(request);
    if (cacheId === undefined) return;
    return {
      cacheId,
      physicalPath: cacheId.slice(virtualCssIdPrefix.length),
      suffix: request.match(/[?#].*$/)?.[0] ?? "",
      // Match Vite's asset request flags while keeping them out of cache keys.
      representation: /(\?|&)raw(?:&|$)/.test(request)
        ? "raw"
        : /(\?|&)url(?:&|$)/.test(request)
          ? "url"
          : "css"
    };
  }

  // Views are request-local. A watch-only PostCSS/asset change can replace
  // the final bytes without changing any published source or logical ID.
  function finishCssView<Usage extends "style" | "http" | "data">(
    publication: PublishedStylesheet,
    usage: Usage,
    hostId: string,
    css: string | undefined,
    watchFiles: readonly string[]
  ) {
    if (cssState.publication(publication.id) !== publication)
      throw new Error(
        "[mincho] Generated stylesheet changed during host processing."
      );
    if (
      publication.origin === null &&
      (css === undefined || !isOriginIndependentCss(css))
    )
      throw new Error(
        "[mincho] Vite processed an origin-free stylesheet into CSS that requires a physical origin."
      );
    if (
      css === undefined ||
      (usage !== "style" &&
        publication.origin !== null &&
        !hasSelfContainedCssResources(css, usage === "http"))
    )
      throw new Error(
        usage === "http"
          ? "[mincho] Vite left a stylesheet resource relative to its physical directory; cannot serve it from an SSR URL."
          : "[mincho] Cannot inline generated stylesheet URL: Vite left a base-dependent CSS resource or unsupported syntax. Use ?url to keep the stylesheet's physical URL base."
      );
    return { publication, usage, hostId, css, watchFiles };
  }

  async function prepareCssView<Usage extends "http" | "data">(
    publication: PublishedStylesheet,
    usage: Usage,
    host: DevEnvironment | ((id: string) => Promise<string | undefined>)
  ) {
    const hostId =
      publication.hostId + (usage === "http" ? "?direct" : "?inline");
    let code: string | undefined;
    const files = new Set<string>();
    if (typeof host !== "function") {
      const publisher = host;
      if (publisher.name !== publication.environment)
        throw new Error(
          "[mincho] Generated CSS requested from a different Vite environment."
        );
      await publisher.moduleGraph.ensureEntryFromUrl(hostId);
      let source: string | undefined = publication.source;
      if (usage === "data" && publication.origin !== null) {
        const loaded = await publisher.pluginContainer.load(hostId);
        source = typeof loaded === "string" ? loaded : loaded?.code;
      }
      if (source !== undefined) {
        // Client-owned inline views enter the same pre-transform boundary as
        // native CSS loads, but bind the already selected publication rather
        // than asking the loader to reacquire it after the await above.
        const input =
          usage === "data" &&
          publication.origin === null &&
          publisher.config.consumer === "client"
            ? cssBodyTransport(publication)
            : source;
        code = (await publisher.pluginContainer.transform(input, hostId)).code;
      }
      for (const dep of publisher.moduleGraph.getModuleById(hostId)
        ?.importedModules ?? []) {
        if (dep.type === "asset" && dep.file)
          files.add(dep.file.split(/[?#]/, 1)[0]);
      }
    } else {
      code = await host(hostId);
    }
    return finishCssView(
      publication,
      usage,
      hostId,
      usage === "data" && code !== undefined
        ? viteStringModuleValue(code)
        : code,
      [...files]
    );
  }

  function inlineUrlModule(
    view: Awaited<ReturnType<typeof prepareCssView<"data">>>,
    linkHostView: boolean
  ) {
    const url =
      view.publication.origin === null
        ? `data:text/css;charset=utf-8;base64,${Buffer.from(view.css, "utf8").toString("base64")}`
        : `data:text/css;charset=utf-8,${encodeURIComponent(view.css)}`;
    const exported = `export default ${JSON.stringify(url)};`;
    // Rollup owns file watches on the canonical child. Retain the
    // module edge and verify the snapshot when both modules execute.
    if (!linkHostView) return exported;
    const child = virtualCssImportPrefix + view.hostId;
    return `import css from ${JSON.stringify(child)}; if (css !== ${JSON.stringify(view.css)}) throw new Error("[mincho] Generated inline CSS changed before validation; reload or use ?url."); ${exported}`;
  }

  function invalidateViteModule(id: string): void {
    if (!server) return;
    const request = virtualCssRequest(id);
    const cacheOnly = request?.physicalPath.startsWith(unattributedCssPrefix);
    if (
      request &&
      !cacheOnly &&
      cssState.publication(request.cacheId) === undefined
    )
      attributedCssRoutes.delete(attributedCssRouteKey(request.cacheId));
    const fileId = cacheOnly
      ? request!.cacheId
      : (request?.physicalPath ?? normalizeStaticCssEvalFileId(id));

    function invalidateInGraph<
      Node extends {
        lastHMRTimestamp: number;
        lastInvalidationTimestamp: number;
      }
    >(graph: {
      getModuleById(id: string): Node | undefined;
      getModulesByFile?(file: string): ReadonlySet<Node> | undefined;
      idToModuleMap?: ReadonlyMap<string, Node>;
      invalidateModule(module: Node): void;
    }) {
      const modules = new Set<Node>();
      if (cacheOnly) {
        // A cache-only file has no physical file index.
        for (const [moduleId, module] of graph.idToModuleMap ?? []) {
          if (virtualCssRequest(moduleId)?.cacheId === fileId)
            modules.add(module);
        }
      } else {
        for (const module of graph.getModulesByFile?.(fileId) ?? [])
          modules.add(module);
      }
      if (cacheOnly || modules.size === 0) {
        const direct = graph.getModuleById(fileId);
        if (direct) modules.add(direct);
      }
      for (const module of modules) {
        graph.invalidateModule(module);
        module.lastHMRTimestamp =
          module.lastInvalidationTimestamp || Date.now();
      }
    }

    const ownerGraph = server.environments?.[environment]?.moduleGraph;
    if (ownerGraph) invalidateInGraph(ownerGraph);
    else if (!request || !server.environments)
      invalidateInGraph(server.moduleGraph);
  }

  function packageScopeTargets(
    file: string,
    graph?: Pick<DevEnvironment["moduleGraph"], "getModuleById">
  ) {
    const owners = new Set<string>();
    const ids = new Set<string>();
    const normalized = normalizePath(file);
    for (const watches of [
      packageScopeWatches.values(),
      failedPackageScopeWatches.values(),
      pendingPackageScopeWatches
    ]) {
      for (const { owner, sidecar, files } of watches) {
        if (!files.has(normalized)) continue;
        owners.add(owner);
        ids.add(owner);
        ids.add(sidecar);
      }
    }
    const modules = new Set<EnvironmentModuleNode>();
    for (const id of ids) {
      const module = graph?.getModuleById(id);
      if (module) modules.add(module);
    }
    return { owners, modules };
  }

  function addStaticCssEvalWatchFilesForOwner(
    pluginContext: PluginContext,
    ownerId: string
  ): void {
    const fileResult = staticCssEvalProjectEngine.getFileResult(ownerId);
    const dependencies = new Set(
      fileResult
        ? fileResult.dependencyFiles
            .map((dependency) =>
              normalizeStaticCssEvalFileId(dependency, rootRealpath)
            )
            .filter(
              (dependency) =>
                dependency !== ownerId &&
                isWatchableStaticCssEvalDependency(dependency)
            )
        : []
    );

    for (const dependency of dependencies) {
      pluginContext.addWatchFile(dependency);
    }
  }

  function refreshStaticCssEvalProjectEngineFromAdapterResult(
    ownerId: string,
    staticCssEval: StaticCssEvalMetadata | undefined,
    runtimeOptimized = false
  ): void {
    const fileResult = staticCssEvalProjectEngine.getFileResult(ownerId);

    if (staticCssEval && fileResult && runtimeOptimized) {
      staticCssEvalProjectEngine.refreshFile({
        fileId: ownerId,
        result: {
          ...fileResult,
          dependencyFiles: [
            ...new Set([
              ...fileResult.dependencyFiles,
              ...collectStaticCssEvalDependencyIds(staticCssEval)
            ])
          ]
        },
        generatedArtifacts: fileResult.generatedArtifacts,
        sourceHash: fileResult.sourceHash,
        sourceVersion: fileResult.sourceVersion,
        preserveProviderRecords: true
      });
    } else if (staticCssEval && !fileResult) {
      staticCssEvalProjectEngine.refreshFile({
        fileId: ownerId,
        result: {
          dependencyFiles: collectStaticCssEvalDependencyIds(staticCssEval)
        }
      });
    } else if (!staticCssEval && fileResult) {
      staticCssEvalProjectEngine.refreshFile({ fileId: ownerId });
    }
  }

  const observedProviderSources = new Map<string, string>();
  const observedTransformInputs = new Map<string, string>();
  const cachedImports = new Map<
    string,
    {
      resolvedSources: Record<string, Rollup.ResolvedId>;
      code: string;
    }
  >();
  type BuildInput = {
    code: string;
    imports?: string[];
    owner?: Map<string, string>;
    cssOnly?: boolean;
  };
  const publishedBuildInputs = new Map<string, Map<string, BuildInput>>();
  const ownerVersions = new Map<string, number>();
  const ownerRequests = new Map<string, symbol>();
  type CssPublication = {
    current?: () => boolean;
    publish?: () => void;
    releaseManifestWatches?: () => void;
    retainFailedManifestWatches?: () => void;
    rolledBack?: boolean;
    buildEpoch?: symbol;
  };
  const cssPublication = new AsyncLocalStorage<CssPublication>();

  function observeStaticCssEvalSource(
    id: string,
    source: string,
    transformInput = false
  ): void {
    const fileId = normalizeStaticCssEvalFileId(id, rootRealpath);
    const sourceObservations = transformInput
      ? observedTransformInputs
      : observedProviderSources;
    const previousSource = sourceObservations.get(fileId);

    // Virtual loads return transformed code; their transform input owns tracking.
    if (
      !transformInput &&
      observedTransformInputs.has(fileId) &&
      isVirtualStaticCssEvalId(fileId)
    )
      return;

    if (previousSource === source) return;

    if (
      previousSource !== undefined &&
      (config.command === "serve" || config.build.watch)
    )
      invalidateStaticCssEvalDependency(fileId, source.length === 0);

    sourceObservations.set(fileId, source);
  }

  function invalidateStaticCssEvalDependency(
    dependencyId: string,
    removed = false,
    visited = new Set<string>()
  ): void {
    compilationCache?.invalidate(dependencyId);

    const pending = [dependencyId];

    while (pending.length) {
      const dependency = pending.pop()!;
      if (visited.has(dependency)) continue;

      visited.add(dependency);

      // A provider can discover a changed dependency while evaluating its owner.
      // That owner already reads the new input; only earlier requests are stale.
      if (!staticCssEvalOwnerStack.getStore()?.has(dependency))
        ownerVersions.set(dependency, (ownerVersions.get(dependency) ?? 0) + 1);
      if (removed) clearGeneratedCssForOwner(dependency);

      forgetRuntimeModule(dependency);

      for (const ownerId of (
        staticCssEvalProjectEngine.markDependencyDirty?.bind(
          staticCssEvalProjectEngine
        ) ??
        staticCssEvalProjectEngine.invalidateByDependency.bind(
          staticCssEvalProjectEngine
        )
      )(dependency)) {
        if (removed) clearGeneratedCssForOwner(ownerId);

        invalidateViteModule(ownerId);
        pending.push(ownerId);
      }
    }
  }

  function isWatchableStaticCssEvalDependency(id: string): boolean {
    return rootRealpath !== "" && fs.existsSync(id);
  }

  function collectLibraryCssSidecarContract(
    entryChunk: Rollup.RenderedChunk,
    chunks: Record<string, Rollup.RenderedChunk>,
    getModuleInfo: OutputPluginContext["getModuleInfo"],
    local = false
  ): {
    ancestorStyleSpecifiers: string[];
    graphModuleIds: string[];
    hasOwnCss: boolean;
  } {
    const ancestorStyleSpecifiers: string[] = [];
    const graphModuleIds: string[] = [];
    const seenModuleIds = new Set<string>();
    const seenChunkFileNames = new Set<string>();
    const seenStyleSpecifiers = new Set<string>();
    const virtualCssOwnerIds = new Set<string>();
    const moduleChunks = new Map<string, string>();
    let hasOwnCss = false;

    for (const output of Object.values(chunks)) {
      for (const moduleId of output.moduleIds) {
        moduleChunks.set(moduleId, output.fileName);

        if (moduleId.endsWith(virtualExt)) {
          virtualCssOwnerIds.add(
            moduleId
              .slice(0, -virtualExt.length)
              .replace(/\.mincho-scope-[a-f0-9]{64}$/, "")
          );
        }
      }
    }

    const visit = (moduleId: string): void => {
      const worklist = [
        {
          moduleId,
          importedIds: undefined as readonly string[] | undefined,
          index: 0
        }
      ];

      while (worklist.length > 0) {
        const current = worklist[worklist.length - 1]!;

        if (current.importedIds === undefined) {
          if (seenModuleIds.has(current.moduleId)) {
            worklist.pop();
            continue;
          }

          seenModuleIds.add(current.moduleId);

          const moduleInfo = getModuleInfo(current.moduleId);
          const owner = moduleChunks.get(current.moduleId);

          if (
            local &&
            ((owner && owner !== entryChunk.fileName) ||
              (moduleInfo?.isIncluded === false &&
                !virtualCssOwnerIds.has(current.moduleId)))
          ) {
            worklist.pop();
            continue;
          }

          if (!moduleInfo?.isExternal) {
            hasOwnCss ||=
              (/\.(?:css|scss|sass|less|styl|stylus)(?:\?|$)/.test(
                current.moduleId
              ) &&
                !/[?&](?:inline|raw|url)(?:[=&]|$)/.test(current.moduleId)) ||
              virtualCssOwnerIds.has(current.moduleId);
          }

          current.importedIds = moduleInfo?.importedIds ?? [];
        }

        const importedId = current.importedIds[current.index++];

        if (importedId !== undefined) {
          worklist.push({
            moduleId: importedId,
            importedIds: undefined,
            index: 0
          });
          continue;
        }

        worklist.pop();

        const contract = libraryCssSidecarContracts.get(current.moduleId);
        if (contract === undefined) continue;

        hasOwnCss ||= contract.hasOwnCss;

        if (contract.packageGraph) {
          graphModuleIds.push(current.moduleId);
          continue;
        }

        for (const specifier of contract.ancestorStyleSpecifiers) {
          if (!seenStyleSpecifiers.has(specifier)) {
            seenStyleSpecifiers.add(specifier);
            ancestorStyleSpecifiers.push(specifier);
          }
        }
      }
    };

    const visitChunk = (chunk: Rollup.RenderedChunk): void => {
      const worklist = [{ chunk, index: -1 }];

      while (worklist.length > 0) {
        const current = worklist[worklist.length - 1]!;

        if (current.index === -1) {
          if (seenChunkFileNames.has(current.chunk.fileName)) {
            worklist.pop();
            continue;
          }

          seenChunkFileNames.add(current.chunk.fileName);

          // Walk the declared static import graph, not transform completion order.
          if (current.chunk.facadeModuleId) visit(current.chunk.facadeModuleId);

          for (const moduleId of current.chunk.moduleIds) visit(moduleId);

          current.index = 0;
        }

        const importedFileName = current.chunk.imports?.[current.index++];

        if (importedFileName !== undefined) {
          const importedChunk = chunks[importedFileName];

          if (importedChunk && !local) {
            worklist.push({ chunk: importedChunk, index: -1 });
          }

          continue;
        }

        worklist.pop();
      }
    };

    visitChunk(entryChunk);

    return {
      ancestorStyleSpecifiers,
      graphModuleIds,
      hasOwnCss
    };
  }

  function originFreeStylePublication(id: string) {
    const request = virtualCssRequest(id);
    if (request?.representation !== "css") return undefined;
    const publication = cssState.publication(request.cacheId);
    return publication?.origin === null ? publication : undefined;
  }

  const preloadedLibraryEntries = new Set<string>();

  // Vite's direct CSS flag. Unlike style JavaScript, ?direct remains CSS
  // through every later Vite transform and supplies the native HTTP response.
  const isDirectStyleRequest = (id: string) => /[?&]direct\b/.test(id);
  // Vite reuses its transform context across the ordered hooks of one request.
  // Carry the exact early publication, even if it retires before the tail.
  const loadedCssPublications = new WeakMap<
    Rollup.TransformPluginContext,
    { id: string; publication: PublishedStylesheet }
  >();
  // A load and its transforms have different Vite contexts. Bind the bytes
  // to their publication across that gap, then remove the transport comment
  // before native CSS and user transforms see the stylesheet.
  const cssLoadTags = new WeakMap<PublishedStylesheet, string>();
  function cssBodyTransport(publication: PublishedStylesheet): string {
    const tag =
      cssLoadTags.get(publication) ?? `\n/* mincho-css-load:${randomUUID()} */`;
    cssLoadTags.set(publication, tag);
    return publication.source + tag;
  }

  function captureLoadedOriginFreeCss(
    context: Rollup.TransformPluginContext,
    code: string,
    id: string
  ) {
    if (!id.startsWith(virtualCssIdPrefix + unattributedCssPrefix)) return;
    const request = virtualCssRequest(id);
    if (request?.representation !== "css") return;
    const publication = cssState.publication(request.cacheId);
    if (!publication && code === "") return; // A fresh retired HMR load.
    const tag = publication && cssLoadTags.get(publication);
    if (!publication || !tag || !code.endsWith(tag))
      throw new Error(
        "[mincho] Generated stylesheet changed during host processing."
      );
    loadedCssPublications.set(context, { id, publication });
    return { code: code.slice(0, -tag.length), map: null };
  }

  // Vite's graph and CSS resolver use filesystem spellings. Escape only a
  // known path at the browser boundary, preserving the host base and suffix.
  function encodeDevFileUrl(
    url: string,
    paths: ReadonlySet<string>,
    base: string
  ) {
    if (!url.startsWith(base)) return;
    const path = url.slice(base.length).split(/[?#]/, 1)[0]!;
    if (paths.has(path))
      return (
        base +
        path.replaceAll("%", "%25") +
        url.slice(base.length + path.length)
      );
  }

  function renderDevUrlEdits(edited: MagicString | undefined, id: string) {
    if (edited)
      return {
        code: edited.toString(),
        map: edited.generateMap({ source: id, hires: "boundary" }).toString()
      };
  }

  const assetRoute = "@mincho/asset/" + randomUUID() + "/";
  let devAssetRouteReady = false;
  const devAssets = new WeakMap<
    PublishedStylesheet,
    { files: Set<string>; urls: Map<string, string> }
  >();
  const authoredAssets = new WeakMap<
    PublishedStylesheet,
    Map<string, Set<string>>
  >();
  function authoredAssetSpecifiers(publication: PublishedStylesheet) {
    const cached = authoredAssets.get(publication);
    if (cached) return cached;
    const specifiers = new Map<string, Set<string>>();
    const ast = parseCss(publication.source, { parseCustomProperty: true });
    walkCss(ast, function (node) {
      if (
        node.type !== "Url" &&
        !(
          node.type === "String" &&
          /^(?:-webkit-)?image-set$/i.test(this.function?.name ?? "")
        )
      )
        return;
      if (/^(?:[/#?]|[a-z][a-z0-9+.-]*:)/i.test(node.value)) return;
      let decoded: string;
      try {
        decoded = decodeURI(node.value);
      } catch {
        return;
      }
      const path = decoded.split("#", 1)[0]!;
      const fragments = specifiers.get(path) ?? new Set<string>();
      fragments.add(decoded.slice(path.length));
      specifiers.set(path, fragments);
    });
    authoredAssets.set(publication, specifiers);
    return specifiers;
  }

  async function resolvePublishedAsset(
    ctx: Rollup.PluginContext,
    specifier: string,
    importer: string,
    prior?: Rollup.ResolveIdResult
  ) {
    if (!devAssetRouteReady) return null;
    const request = virtualCssRequest(importer);
    if (request?.representation !== "css") return null;
    const publication = cssState.publication(request.cacheId);
    if (!publication?.origin || !dirname(publication.origin).includes("%"))
      return null;
    const fragments = authoredAssetSpecifiers(publication).get(specifier);
    if (!fragments) return null;
    // This callback is in Vite's CSS resolver, after PostCSS Once hooks.
    // Delegate the actual input to that resolver before issuing a browser URL.
    const result =
      prior ?? (await ctx.resolve(specifier, importer, { skipSelf: true }));
    const selected = typeof result === "string" ? { id: result } : result;
    if (!selected || selected.external) return selected;
    const file = selected.id.split(/[?#]/, 1)[0]!;
    const root = normalizePath(config.root).replace(/\/$/, "") + "/";
    if (
      !isAbsolute(file) ||
      !(file.startsWith(root) ? file.slice(root.length) : file).includes("%")
    )
      return selected;
    const host = server?.environments[environment];
    if (!host) return selected;
    const suffix = selected.id.slice(file.length);
    const assetId =
      file + "?url" + (suffix.startsWith("?") ? "&" + suffix.slice(1) : suffix);
    const nativeUrl = async (id: string) => {
      const loaded = await host.pluginContainer.load(id);
      const module = typeof loaded === "string" ? loaded : loaded?.code;
      return module && viteStringModuleValue(module);
    };
    let assets = devAssets.get(publication);
    if (!assets) {
      assets = { files: new Set(), urls: new Map() };
      devAssets.set(publication, assets);
    }
    assets.files.add(file);
    const inlineSelection = () => {
      if (
        typeof host.config.build.assetsInlineLimit !== "function" ||
        isViteInlineRequest(selected.id)
      )
        return selected;
      // The host has already called the user's sizing callback for this file.
      return {
        ...selected,
        id: selected.id + (suffix ? "&inline" : "?inline")
      };
    };
    let url = await nativeUrl(assetId);
    if (url?.startsWith("data:")) {
      const fragment = [...fragments].find(Boolean);
      if (!fragment || !file.endsWith(".svg")) return inlineSelection();
      // Vite removes the fragment before resolveId, yet its SVG inliner
      // considers it. Preserve its choice when that input is unambiguous.
      url = await nativeUrl(selected.id + fragment);
      if (url?.startsWith("data:")) return inlineSelection();
      if (fragments.has(""))
        throw new Error(
          "[mincho] Vite cannot distinguish inline and fragment SVG uses of this CSS asset in a percent directory. Use ?no-inline on the fragment reference."
        );
    }
    const nativeBase = viteDevAssetBase(config.server.origin, config.base);
    if (!url?.startsWith(nativeBase))
      throw new Error(
        "[mincho] Vite did not supply a local URL for a generated CSS asset."
      );
    const path = url.split(/[?#]/, 1)[0]!;
    const physicalPath = file.startsWith(root)
      ? "/" + file.slice(root.length)
      : posix.join("/@fs", file);
    if (path !== nativeBase.replace(/\/$/, "") + encodeURI(physicalPath))
      throw new Error(
        "[mincho] Vite's asset URL does not identify the resolved CSS asset."
      );
    if (cssState.publication(publication.id) !== publication)
      throw new Error(
        "[mincho] Generated stylesheet changed during host processing."
      );
    const sheet = attributedCssRouteKey(publication.id);
    attributedCssRoutes.set(sheet, publication.id);
    const key = createHash("sha256").update(path).digest("hex");
    assets.urls.set(key, path);
    // This is a registered external asset, so its virtual ID has no SVG
    // extension. Vite appends the actual CSS fragment after this resolver.
    return (
      root +
      assetRoute +
      sheet +
      "/" +
      key +
      url.slice(path.length).split("#", 1)[0]
    );
  }

  // Vite 7's import analysis prints the filesystem ID verbatim. Encode the
  // browser spelling only after Vite has resolved the native module graph.
  function encodeGeneratedDevImports(
    ctx: Rollup.TransformPluginContext,
    code: string,
    id: string
  ) {
    if (
      !code.includes("%") ||
      (!code.includes(virtualExt) &&
        !code.includes(extractedSidecarIdPrefix.slice(1)))
    )
      return;
    const environment = ctx.environment;
    if (environment?.mode !== "dev") return;
    const owner = environment.moduleGraph.getModuleById(id);
    if (!owner) return;
    const paths = new Set<string>();
    for (const child of owner.importedModules) {
      if (!child.id || !child.url.includes("%")) continue;
      const cssId = virtualCssCacheId(child.id);
      const origin =
        ownedExtractedSidecarPath(child.id) ??
        (cssId && cssState.publication(cssId)?.origin);
      if (!origin?.includes("%")) continue;
      const url = child.url.startsWith("\0")
        ? "/@id/__x00__" + child.url.slice(1)
        : child.url;
      paths.add(url.split(/[?#]/, 1)[0]!);
    }
    if (!paths.size) return;
    const base = config.base.replace(/\/$/, "");
    let edited: MagicString | undefined;
    for (const node of ctx.parse(code).body) {
      if (
        (node.type !== "ImportDeclaration" &&
          node.type !== "ExportNamedDeclaration") ||
        typeof node.source?.value !== "string"
      )
        continue;
      const encoded = encodeDevFileUrl(node.source.value, paths, base);
      if (!encoded) continue;
      const { start, end } = node.source as typeof node.source & {
        start: number;
        end: number;
      };
      (edited ??= new MagicString(code)).update(
        start,
        end,
        JSON.stringify(encoded)
      );
    }
    return renderDevUrlEdits(edited, id);
  }
  const directCssGuard = {
    name: "mincho-validate-final-direct-css",
    transform: {
      order: "post",
      handler(this: Rollup.TransformPluginContext, code: string, id: string) {
        if (!isDirectStyleRequest(id))
          return encodeGeneratedDevImports(this, code, id);
        const receipt = loadedCssPublications.get(this);
        if (!receipt) {
          if (originFreeStylePublication(id))
            throw new Error(
              "[mincho] Cannot validate final origin-free direct CSS: unsupported Vite transform context."
            );
          return;
        }
        loadedCssPublications.delete(this);
        if (receipt.id !== id)
          throw new Error(
            "[mincho] Generated direct stylesheet request changed during host processing."
          );
        finishCssView(receipt.publication, "style", id, code, []);
      }
    }
  } satisfies Plugin;

  let buildProcessedCssGuardReady = false;
  const processedCssGuard = {
    name: "mincho-validate-origin-free-css",
    transform(this: Rollup.TransformPluginContext, code: string, id: string) {
      const request = virtualCssRequest(id);
      if (request?.representation !== "css") return;
      const loaded = loadedCssPublications.get(this);
      const publication =
        loaded?.publication ?? cssState.publication(request.cacheId);
      if (!publication) return;
      if (loaded && loaded.id !== id)
        throw new Error(
          "[mincho] Generated stylesheet request changed during host processing."
        );
      if (publication.origin !== null) {
        for (const file of devAssets.get(publication)?.files ?? [])
          this.addWatchFile(file);
        return;
      }
      const environment = this.environment;
      const clientBody =
        environment?.mode === "dev" && environment.config.consumer === "client";
      if (clientBody && !loaded)
        throw new Error(
          "[mincho] Cannot validate generated origin-free CSS: unsupported Vite transform context."
        );
      const direct = isDirectStyleRequest(id);
      if (
        clientBody &&
        direct &&
        environment.pluginContainer.getSortedPlugins?.("transform").at(-1) !==
          directCssGuard
      )
        throw new Error(
          "[mincho] Cannot validate final origin-free direct CSS: unsupported Vite transform order."
        );
      // Native style injection and inline strings consume CSS at capture.
      // Direct responses carry the same receipt through the verified tail.
      if (loaded && !direct) loadedCssPublications.delete(this);
      finishCssView(publication, "style", id, code, []);
    }
  } satisfies Plugin;

  function verifiesProcessedCssGuard(
    plugins: readonly Rollup.Plugin[]
  ): boolean {
    const order = actualTransformOrder(plugins);
    const capture = cssCaptureIndex(order);
    return capture > 0 && order[capture - 1] === processedCssGuard;
  }

  const plugin = {
    name: "mincho-css-vite",
    enforce: "pre",
    // Package scope watches belong to this environment, even without HMR.
    perEnvironmentWatchChangeDuringDev: true,
    options: {
      order: "post",
      handler(input) {
        if (config.command !== "build" || !Array.isArray(input.plugins)) return;
        if (consumer === "client" && config.build.lib)
          clientLibraryDirs = clientLibraryDirectories(config, input);
        // Vite 7 passes a flat Rollup plugin list. Work on a copy, without
        // mutating another plugin or configuring global transform ordering.
        if (
          !input.plugins.every(
            (item) => item && typeof item === "object" && "name" in item
          )
        )
          return;
        const effective = input.plugins as Rollup.Plugin[];
        if (effective.includes(processedCssGuard)) return;
        const capture = cssCaptureIndex(effective);
        if (capture < 0) return;
        const plugins = [...effective];
        plugins.splice(capture, 0, processedCssGuard);
        const defines = plugins.filter((item) => item.name === "vite:define");
        if (consumer === "client" && defines.length === 1) {
          definePlugin = defines[0]!;
          plugins.splice(
            plugins.indexOf(definePlugin),
            1,
            beforeDefine,
            definePlugin,
            afterDefine
          );
        }
        const commonJs = plugins.filter((item) => item.name === "commonjs");
        if (commonJs.length === 1) {
          const host = commonJs[0]!;
          plugins.splice(
            plugins.indexOf(host),
            1,
            beforeCommonJs,
            host,
            afterCommonJs
          );
        }
        return { ...input, plugins };
      }
    },
    buildStart: {
      // Entry preloading must wait for async CSS compiler initialization.
      order: "post",
      sequential: true,

      async handler(
        this: PluginContext,
        input?: Rollup.NormalizedInputOptions
      ) {
        // Verify the final effective order after all Rollup options hooks.
        if (config.command === "build")
          buildProcessedCssGuardReady = verifiesProcessedCssGuard(
            input?.plugins ?? []
          );
        const order = actualTransformOrder(input?.plugins ?? []);
        const defineIndex = definePlugin ? order.indexOf(definePlugin) : -1;
        defineOrder =
          defineIndex > 0 &&
          order[defineIndex - 1] === beforeDefine &&
          order[defineIndex + 1] === afterDefine;
        const host = order.findIndex((item) => item.name === "commonjs");
        commonJsOrder =
          order[host - 1] === beforeCommonJs &&
          order[host + 1] === afterCommonJs;
        // Drain scheduled and queued writes before begin replaces the report.
        if (diagnosticsFlushTimer !== undefined) {
          cancelDiagnosticsFlush();
          diagnosticsFlushPromise = diagnostics
            .flush(config.root)
            .catch(console.error);
        }

        if (diagnosticsFlushPromise !== undefined) {
          await diagnosticsFlushPromise;
          diagnosticsFlushPromise = undefined;
        }

        diagnosticsClosed = false;
        await appThemes.start(this);
        cssSharing.begin();
        distChunkCss.begin();
        execution.begin();
        diagnostics.begin();

        if (config.command === "build") compilationCache?.begin();

        runtimeOptimizations.clear();
        clearRuntimeModules();
        transformEpoch = Symbol("build");

        if (graphAnalysisClosed) {
          graphAnalysis = createPackageGraphAnalysis({
            mode: _options?.libraryCss?.analysis ?? "auto",

            schedule: (bytes, worker, inline) =>
              execution.externalCpu(bytes, worker, inline),

            onAnalysis: (mode, bytes) =>
              diagnostics.record("", "graph-analysis-mode", { mode, bytes })
          });
          graphAnalysisClosed = false;
        }

        graphGeneration = graphAnalysis.beginGeneration();

        // Rollup may reuse unchanged transforms during a watch rebuild.
        // Only changed owners are invalidated; unreachable records are never queried.
        for (const [id, contract] of libraryCssSidecarContracts) {
          if (contract.packageGraph) {
            graphAnalysis.register({
              generation: graphGeneration,
              moduleId: id,
              graph: contract.packageGraph
            });
          }
        }

        abortOutputLinkers(new Error("Vite started a new build generation"));
        validatedUnsplitCssByDirectory.clear();
        preloadedLibraryEntries.clear();
        cachedImports.clear();

        if (
          config.command === "build" &&
          config.build.lib &&
          this.load &&
          input
        ) {
          // Rollup supplies the final inputs after options hooks. Resolve them
          // as entries and mark every root before walking shared dependencies.
          const entries = (
            await Promise.all(
              Object.values(input.input).map((id) =>
                this.resolve(id, undefined, { isEntry: true, skipSelf: false })
              )
            )
          ).filter(
            (entry): entry is Rollup.ResolvedId => !!entry && !entry.external
          );
          for (const entry of entries) preloadedLibraryEntries.add(entry.id);

          // Resolving imports does not finish their transforms. Load the full
          // graph before another entry can serialize a shared preset.
          const loadedIds = new Set<string>();

          const preload = async (
            resolution: Parameters<PluginContext["load"]>[0]
          ): Promise<void> => {
            const { id } = resolution;

            if (loadedIds.has(id)) return;

            loadedIds.add(id);

            // Keep resolver metadata, including package sideEffects, when loading.
            const moduleInfo = await this.load?.({
              ...resolution,
              resolveDependencies: true
            });

            for (const dependency of moduleInfo?.importedIdResolutions ?? []) {
              if (!dependency.external) await preload(dependency);
            }
          };

          for (const entry of entries) await preload(entry);
        }
      }
    },

    shouldTransformCachedModule: {
      order: "pre",
      async handler({ id, resolvedSources, code }) {
        // A later cache hook may load a sidecar before the cached owner
        // has a ModuleInfo AST. Use Rollup's own request-to-resolution map.
        if (config.build.watch) {
          cachedImports.set(id, { resolvedSources, code });
          // A failed compilation withdraws its sidecar. A cached owner would
          // otherwise request the retired virtual ID without registering it.
          if (
            Object.values(resolvedSources).some(
              (edge) =>
                edge.id.startsWith(extractedSidecarIdPrefix) &&
                !ownedExtractedSidecarPath(edge.id)
            )
          )
            return true;
          // Let Rollup apply each producer's own transform dependencies. Its
          // getWatchFiles() is build-wide and cannot be attributed to a
          // sidecar. Reuse CSS only if its published inputs are still current.
          const inputs = publishedBuildInputs.get(id);
          if (inputs)
            for (const [target, previous] of inputs) {
              // An erased import has no owner resolution in Rollup's cache.
              // Resolve it again before loading any previously selected ID.
              if (previous.cssOnly) return true;
              // A cached owner may be waiting for this sidecar. Compare
              // only consumed requests, without loading the issuer again.
              if (previous.owner) {
                const cached = cachedImports.get(target);
                if (
                  !cached ||
                  [...previous.owner].some(
                    ([request, selected]) =>
                      cached.resolvedSources[request]?.id !== selected
                  ) ||
                  // A reference edit alone can select another export.
                  previous.code !== cached.code
                )
                  return true;
                continue;
              }
              // Rollup may expose a ModuleInfo before its producer has
              // finished transforming. Wait for code even on a known id.
              const code =
                this.getModuleInfo(target)?.code ??
                (await this.load({ id: target, resolveDependencies: false }))
                  .code;
              if (code !== previous.code) return true;
              if (!previous.imports) continue;
              const info = await this.load({
                id: target,
                resolveDependencies: true
              });
              if (
                info.importedIdResolutions.length !== previous.imports.length ||
                previous.imports.some(
                  (selected, i) =>
                    info.importedIdResolutions[i]?.id !== selected
                )
              )
                return true;
            }
        }
        return null;
      }
    },

    configureServer(this: void, serverInstance: ViteDevServer) {
      server = serverInstance;
      const middlewares = server.middlewares;
      devAssetRouteReady =
        config.command === "serve" && typeof middlewares?.use === "function";
      if (!devAssetRouteReady) return;
      middlewares.use((request, response, next) => {
        const path = request.url?.split("?", 1)[0];
        const prefix = config.base + assetRoute;
        if (!path?.startsWith(prefix)) return next();
        const [sheet, key, ...extra] = path.slice(prefix.length).split("/");
        const id = sheet && attributedCssRoutes.get(sheet);
        const publication = id && cssState.publication(id);
        const asset =
          publication &&
          key &&
          !extra.length &&
          devAssets.get(publication)?.urls.get(key);
        if (!asset || !/^(?:GET|HEAD)$/.test(request.method ?? "")) {
          response.statusCode = 404;
          response.end();
          return;
        }
        response.statusCode = 307;
        response.setHeader("Cache-Control", "no-store");
        response.setHeader(
          "Location",
          asset + (request.url?.slice(path.length) ?? "")
        );
        response.end();
      });
      if (!ssrCssRoute) return;
      const publisher = server.environments[environment];
      server.middlewares.use(async (request, response, next) => {
        const path = request.url?.split("?", 1)[0];
        const prefix = ssrCssRoutePrefix();
        if (!path?.startsWith(prefix)) return next();
        const file = path.slice(prefix.length);
        const id = /^[a-f0-9]{64}\.vanilla\.css$/.test(file)
          ? `${virtualCssIdPrefix}${unattributedCssPrefix}${file}`
          : attributedCssRoutes.get(file);
        try {
          for (const [name, value] of Object.entries(
            server.config.server.headers ?? {}
          )) {
            if (value !== undefined) response.setHeader(name, value);
          }
          response.setHeader("Cache-Control", "no-store");
          const publication =
            id === undefined ? undefined : cssState.publication(id);
          if (!publication || !/^(?:GET|HEAD)$/.test(request.method ?? "")) {
            response.statusCode = 404;
            response.end();
            return;
          }
          const view = await prepareCssView(publication, "http", publisher);
          response.setHeader("Content-Type", "text/css; charset=utf-8");
          response.end(request.method === "HEAD" ? undefined : view.css);
        } catch (error) {
          next(error);
        }
      });
    },

    moduleParsed(info) {
      if (_options?.libraryRsc) libraryRsc.record(info);
    },

    async configResolved(
      this: void,
      resolvedConfig: ResolvedConfig,
      userAliases = false
    ) {
      cancelDiagnosticsFlush();
      diagnosticsClosed = false;
      config = resolvedConfig;
      nodeEnv = process.env.NODE_ENV || config.mode;
      compileDefines = undefined;
      hasUserAliases = userAliases;
      appThemes.configure(config, _options?.appCss?.mode);
      distChunkCss.setUsage(_options?.appCss?.usage);

      if (_options?.appCss?.ssrManifest && config.build.lib)
        throw new Error(
          "appCss.ssrManifest is only available for application builds."
        );
      if (
        _options?.libraryRsc &&
        config.command === "build" &&
        consumer === "client" &&
        !config.build.lib
      )
        throw new Error("libraryRsc is only available for library builds.");

      const cssOptimization = resolveAppCssOptimization(
        _options?.appCss,
        _options?.optimizationMode !== "development"
      );

      cssSharing.configure(config, cssOptimization?.shareAtoms);
      distChunkCss.configure(
        config,
        _options?.appCss?.mode === "dist-chunk" && consumer === "client",
        cssOptimization && {
          ...cssOptimization,
          bundleSize
        }
      );
      plugin.renderChunk.order = distChunkCss.enabled ? "pre" : "post";
      rootRealpath = await getRealpathOrResolvedPath(config.root);
      compilationCache?.configure(
        _options?.cache,
        join(
          config.cacheDir ?? join(config.root, "node_modules/.vite"),
          "mincho"
        ),
        `vite:${environment}:${config.command}:${config.mode}`,
        execution.io
      );
    },

    resolveId(
      id: string,
      importer?: string,
      options?: { scan?: boolean; isEntry?: boolean }
    ): Rollup.ResolveIdResult | Promise<Rollup.ResolveIdResult> {
      const marker = distChunkCss.resolve(id);
      if (marker) return marker;

      if (id.startsWith(commonJsRuntimePrefix)) {
        const [file, specifier, mode] = commonJsRuntimeRequest(id);
        if (
          this.environment?.config.consumer === "server" &&
          (config.command !== "build" || mode === true)
        )
          return id;

        const dev =
          this.environment?.mode === "dev" ? this.environment : undefined;
        const optimizer = dev?.depsOptimizer;

        if (options?.scan) return file;
        if (dev && optimizer) {
          const excluded = optimizer.options.exclude?.some(
            (excluded) =>
              specifier === excluded || specifier.startsWith(`${excluded}/`)
          );
          const existing = optimizer.metadata.depInfoList.find(
            (dependency) => dependency.src === file
          );
          // A different import condition cannot stand in for this namespace.
          // Reuse only an entry Vite admitted for the exact host-selected ID.
          if (mode === "esm") {
            if (existing && !excluded)
              return optimizer.getOptimizedDepId(existing);

            // Vite already applied aliases when selecting the require target.
            // Skip that step only for this file and issuer. Other plugins and
            // Vite's versioned dependency URLs still belong to the dev server.
            const alias = dev.plugins.find((item) => item.name === "alias");
            if (!alias) return this.resolve(file, importer, { skipSelf: true });
            return dev.pluginContainer.resolveId(file, importer, {
              skipCalls: [
                { plugin, id: file, importer },
                { plugin: alias, id: file, importer }
              ]
            });
          }
          if (excluded)
            throw new Error(
              `Cannot load CommonJS runtime package ${specifier}: it is excluded from Vite optimizeDeps.`
            );

          if (!existing && optimizer.options.noDiscovery)
            throw new Error(
              `Cannot load CommonJS runtime package ${specifier}: enable optimizeDeps.noDiscovery: false or include ${file} in optimizeDeps.include.`
            );

          const dependency =
            existing ?? optimizer.registerMissingImport(file, file);

          return optimizer.getOptimizedDepId(dependency);
        }

        if (mode === "esm") return file;
        if (this.environment?.mode === "dev")
          throw new Error(
            `Cannot load CommonJS runtime package ${specifier}: enable Vite dependency optimization with optimizeDeps.noDiscovery: false or optimizeDeps.include.`
          );

        return this.resolve(file, importer, { skipSelf: true });
      }

      if (id.startsWith(extractedSidecarIdPrefix)) {
        if (ownedExtractedSidecarPath(id) !== undefined) return id;

        // Client import analysis stamps a reused sidecar after HMR. Vite's
        // graph strips the timestamp on lookup. Only follow the exact URL
        // for the current owner edge when scanning published JavaScript.
        if (
          !options?.scan ||
          !importer ||
          this.environment?.mode !== "dev" ||
          this.environment.config.consumer !== "client"
        )
          return;
        const graph = this.environment.moduleGraph;
        const sidecar = graph.getModuleById(id);
        if (
          !sidecar?.id ||
          !sidecar.lastHMRTimestamp ||
          id !== `${sidecar.id}?t=${sidecar.lastHMRTimestamp}`
        )
          return;
        const owner = graph.getModuleById(importer);
        const path = ownedExtractedSidecarPath(sidecar.id);
        if (
          path &&
          owner?.id &&
          owner.importedModules.has(sidecar) &&
          cssState.isCurrentSidecar(owner.id, path)
        )
          return sidecar.id;
        return;
      }

      if (id.startsWith(virtualCssImportPrefix)) {
        const request = virtualCssRequest(id);
        if (!request) return;
        const { physicalPath, cacheId: virtualCssId } = request;
        const importerData =
          importer === undefined
            ? undefined
            : (cssState.getModuleData(importer) ??
              cssState.getModuleData(customNormalize(importer)));

        const trackedPhysicalPath =
          importerData?.kind !== "loaded-sidecar"
            ? undefined
            : normalizePath(
                resolve(config.root, `${importerData.filePath}${virtualExt}`)
              );
        if (
          !physicalPath.endsWith(virtualExt) ||
          (!cssState.isAuthorizedVirtualCss(virtualCssId) &&
            physicalPath !== trackedPhysicalPath)
        ) {
          return;
        }

        cssState.authorizeVirtualCss(virtualCssId);

        // Origin-free CSS is a cache-only virtual module, never a filesystem
        // path or a base directory for relative resources.
        if (physicalPath.startsWith(unattributedCssPrefix))
          return virtualCssId + request.suffix;
        // Vite resolves CSS URLs relative to this ID. Keep the physical origin
        // while serving the generated stylesheet from the authorized cache.
        return physicalPath + request.suffix;
      }

      if (id.startsWith("\0")) {
        if (
          config.command === "build" &&
          id.startsWith(virtualCssIdPrefix + unattributedCssPrefix)
        ) {
          // Vite's native URL wrapper imports its own transform-only child.
          // Resolve only that exact child of the live cache-only publisher.
          const cssId = virtualCssRequest(id)?.cacheId;
          if (cssId !== undefined) {
            const publication = cssState.publication(cssId);
            if (
              publication?.origin === null &&
              publication.hostId === cssId &&
              id === viteNativeCssUrlChild(cssId, importer)
            )
              return id;
          }
        }
        return;
      }

      const physicalImporter = ownedExtractedSidecarPath(importer);

      if (extractedCssFileFilter(id)) {
        const normalizedId = id.startsWith("/") ? id.slice(1) : id;
        const exactPath = normalizePath(id);
        const resolvedPath = cssState.hasSidecar(exactPath)
          ? exactPath
          : importer === undefined
            ? undefined
            : normalizePath(
                join(physicalImporter ?? importer, "..", normalizedId)
              );

        if (resolvedPath === undefined || !cssState.hasSidecar(resolvedPath)) {
          return physicalImporter === undefined
            ? undefined
            : this.resolve(id, physicalImporter, { skipSelf: true });
        }

        // Other CSS plugins must not re-evaluate this in-memory sidecar as
        // a real .css.ts file. Its physical path remains compiler metadata.
        return extractedSidecarModuleId(resolvedPath);
      }

      const cssRequest = virtualCssRequest(id);
      if (cssRequest !== undefined) {
        const exactId = cssRequest.physicalPath;
        const rootId = normalizePath(
          resolve(config.root, customNormalize(exactId))
        );

        for (const fileId of [exactId, rootId]) {
          const cacheId = `${virtualCssIdPrefix}${fileId}`;
          if (
            cssState.hasCss(cacheId) ||
            cssState.isAuthorizedVirtualCss(cacheId)
          ) {
            // Preserve Vite's CSS request flags while sharing the source cache.
            return fileId + cssRequest.suffix;
          }
        }
      }

      if (physicalImporter !== undefined) {
        return this.resolve(id, physicalImporter, { skipSelf: true });
      }
    },

    async load(id: string) {
      const marker = distChunkCss.load(id);
      if (marker) return marker;

      if (id.startsWith(commonJsRuntimePrefix)) {
        const [file, specifier] = commonJsRuntimeRequest(id);
        const source = await fs.promises.readFile(file, "utf8");
        const exportedNames = file.endsWith(".json")
          ? Object.keys(JSON.parse(source.replace(/^\uFEFF/, "")) ?? {})
          : inspectCommonJs(source, file).exports;
        const named = exportedNames.filter(
          (name) => name !== "default" && name !== "__esModule"
        );

        // Deployed packages resolve beside the output. Local paths and package
        // imports keep their original importer context, as do all dev requests.
        const runtimeRequire =
          config.command === "build" &&
          !isProjectLocalImportPath(specifier) &&
          !/^(?:[\\#]|[a-z][a-z\d+.-]*:)/i.test(specifier)
            ? `createRequire(import.meta.url)(${JSON.stringify(specifier)})`
            : `createRequire(${JSON.stringify(pathToFileURL(file).href)})(${JSON.stringify(file)})`;

        return [
          'import { createRequire } from "node:module";',
          `const value = ${runtimeRequire};`,
          "export default value;",
          ...named.map(
            (name, index) =>
              `const exported${index} = value[${JSON.stringify(name)}]; export { exported${index} as ${JSON.stringify(name)} };`
          )
        ].join("\n");
      }

      const cssRequest = virtualCssRequest(id);

      if (cssRequest !== undefined) {
        const {
          cacheId: virtualCssId,
          physicalPath,
          representation
        } = cssRequest;
        // Vite owns URL modules. Its build CSS loader imports transform-only
        // CSS, which returns through this same physical identity and cache.
        if (representation === "url") {
          const publication = cssState.publication(virtualCssId);
          const inline = isViteInlineRequest(id);
          if (inline) {
            if (!publication)
              return cssState.getCss(virtualCssId) === ""
                ? 'export default "data:text/css;charset=utf-8;base64,";'
                : null;
            if (this.environment?.mode === "dev") {
              // Vite stores load-hook watch inputs on the existing wrapper
              // node and transfers them to its transform's import analysis.
              await this.environment.moduleGraph.ensureEntryFromUrl(id);
              const view = await prepareCssView(
                publication,
                "data",
                this.environment
              );
              for (const file of view.watchFiles) this.addWatchFile(file);
              return inlineUrlModule(view, false);
            }
            // Rollup compares the load result before reusing a cached transform.
            // Keep the prepared bytes in that comparison on every rebuild.
            if (config.command !== "build") return null;
            const view = await prepareCssView(
              publication,
              "data",
              async (hostId) =>
                (await this.load({ id: hostId })).code ?? undefined
            );
            return inlineUrlModule(view, true);
          }
          const cacheOnly = publication
            ? publication.origin === null
            : physicalPath.startsWith(unattributedCssPrefix);
          if (
            !cacheOnly &&
            ssrCssRoute &&
            config.command === "serve" &&
            this.environment?.mode === "dev"
          ) {
            if (!publication) return null;
            const key = attributedCssRouteKey(virtualCssId);
            attributedCssRoutes.set(key, virtualCssId);
            return `export default ${JSON.stringify(`${config.server?.origin ?? ""}${ssrCssRoutePrefix()}${key}`)};`;
          }
          if (
            !cacheOnly ||
            cssState.getCss(virtualCssId) === undefined ||
            config.command !== "serve"
          )
            return null;
          const publicPath = ssrCssRoute
            ? ssrCssRoutePrefix() +
              physicalPath.slice(unattributedCssPrefix.length)
            : `${config.base ?? "/"}@id/${virtualCssId.replace("\0", "__x00__")}?direct`;
          const url = `${config.server?.origin ?? ""}${publicPath}`;
          return `export default ${JSON.stringify(url)};`;
        }
        // The cache holds CSS text, while Vite's raw requests load a JS string
        // module and skip the CSS transforms that handle other request flags.
        const cssResponse = (css: string) =>
          representation === "raw"
            ? `export default ${JSON.stringify(css)};`
            : css;
        if (
          representation === "css" &&
          this.environment?.mode === "dev" &&
          this.environment.config.consumer === "client"
        ) {
          const publication = cssState.publication(virtualCssId);
          if (publication?.origin === null)
            return cssBodyTransport(publication);
        }
        const cached = cssState.getCss(virtualCssId);
        if (cached !== undefined) {
          ssrRuntime?.observedWatchlessLoad(this, plugin);
          return cssResponse(cached);
        }

        // Recently retired IDs must still clear CSS in already resolved HMR
        // requests. Only an authorized live ID may fall back to the filesystem.
        if (!cssState.isAuthorizedVirtualCss(virtualCssId)) {
          return null;
        }

        // Unattributed text must never gain filesystem fallback authority.
        if (physicalPath.startsWith(unattributedCssPrefix)) return null;
        // Sibling-imported virtual CSS may already have a physical sidecar.
        if (!physicalPath.endsWith(virtualExt)) {
          return null;
        }

        try {
          return cssResponse(await fs.promises.readFile(physicalPath, "utf-8"));
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
          ) {
            return cssResponse("");
          }

          throw error;
        }
      }

      const sidecarPath = ownedExtractedSidecarPath(id);
      if (id.startsWith("\0") && sidecarPath === undefined) {
        return null;
      }

      // Handle both old and new CSS file formats
      if (sidecarPath !== undefined || extractedCssFileFilter(id)) {
        return cssState.loadSidecar(id, sidecarPath ?? id);
      }

      if (id.endsWith(virtualExt)) {
        const cssFileId = normalizePath(resolve(config.root, id));
        const css = cssState.getCss(cssFileId);

        if (typeof css !== "string") {
          return null;
        }

        return css;
      }

      return null;
    },

    async transform(
      this: Rollup.TransformPluginContext,
      code: string,
      id: string
    ) {
      const cssId = virtualCssCacheId(id) ?? id;
      const generatedCss = cssState.hasCss(cssId);
      cssSharing.record(id, code, generatedCss);
      if (generatedCss) return;

      const sidecarPath = ownedExtractedSidecarPath(id);
      if (id.startsWith("\0") && sidecarPath === undefined) {
        if (config.command === "build") {
          const resolved = this.getModuleInfo?.(id)?.meta.commonjs?.resolved;
          if (resolved && typeof resolved === "object")
            commonJsFacades.set(resolved, code);
        }
        return;
      }

      cachedImports.delete(id);
      const epoch = transformEpoch;
      const fileId = normalizeStaticCssEvalFileId(
        sidecarPath ?? id,
        rootRealpath
      );

      // A virtual provider may transform its owner while loading its source.
      // Keep that nested request from starting the same static prepass again.
      if (staticCssEvalOwnerStack.getStore()?.has(fileId)) return null;

      const refreshProviderSource =
        observedProviderSources.has(fileId) &&
        !isVirtualStaticCssEvalId(fileId);
      const devProducer =
        this.environment?.mode === "dev"
          ? this.environment.moduleGraph?.getModuleById(id)
          : undefined;
      if (devProducer) extractedProducers.delete(devProducer);
      observeStaticCssEvalSource(fileId, code, true);

      const moduleInfo = cssState.getModuleData(id);
      const requestOwner = moduleInfo?.mainFilePath ?? fileId;

      if (moduleInfo?.kind !== "loaded-sidecar")
        ownerRequests.set(requestOwner, Symbol("transform"));

      const request = ownerRequests.get(requestOwner);
      const version = ownerVersions.get(requestOwner);
      const ownerSource = observedTransformInputs.get(requestOwner);
      const hostChecks: Array<() => boolean> = [];

      const current = () =>
        epoch === transformEpoch &&
        ownerRequests.get(requestOwner) === request &&
        ownerVersions.get(requestOwner) === version &&
        observedTransformInputs.get(requestOwner) === ownerSource &&
        hostChecks.every((check) => check()) &&
        (moduleInfo?.kind !== "loaded-sidecar" ||
          cssState.isCurrentSidecar(
            moduleInfo.originalPath,
            moduleInfo.filePath
          ));

      const publication = cssPublication.getStore();

      if (publication) {
        publication.current = current;
        if (config.command === "build") publication.buildEpoch = epoch;
      }

      // A dependency can change before its first transform. Compare fresh disk
      // contents with the provider baseline, not with a preceding plugin's code.
      if (refreshProviderSource) {
        const provider = createViteStaticCssEvalSourceProvider(
          this,
          fileId,
          undefined,
          rootRealpath
        );
        const loaded = await provider.load(id);
        if (!current()) return null;

        const activeOwners = new Set(staticCssEvalOwnerStack.getStore());
        activeOwners.add(fileId);
        staticCssEvalOwnerStack.run(activeOwners, () =>
          observeStaticCssEvalSource(
            fileId,
            loaded?.sourceText ?? loaded?.source ?? ""
          )
        );
      }

      // Handle both old and new CSS file formats for transformation
      if (
        moduleInfo?.kind === "loaded-sidecar" &&
        (sidecarPath !== undefined || extractedCssFileFilter(id))
      ) {
        if (
          !cssState.isCurrentSidecar(
            moduleInfo.originalPath,
            moduleInfo.filePath
          )
        )
          return null;

        let unverifiedDependency: Error | undefined;
        let pendingPackageScope: PackageScopeWatch | undefined;
        const lastSuccessfulPackageScope =
          packageScopeWatches.get(requestOwner);
        const retainFailedManifestWatches = () => {
          if (
            config.command !== "serve" ||
            !pendingPackageScope ||
            epoch !== transformEpoch ||
            ownerRequests.get(requestOwner) !== request ||
            packageScopeWatches.get(requestOwner) !==
              lastSuccessfulPackageScope ||
            !cssState.isCurrentSidecar(
              moduleInfo.originalPath,
              moduleInfo.filePath
            )
          )
            return;
          const files = new Set(pendingPackageScope.files);
          for (const file of lastSuccessfulPackageScope?.files ?? [])
            files.delete(file);
          if (files.size)
            failedPackageScopeWatches.set(requestOwner, {
              ...pendingPackageScope,
              files
            });
          else failedPackageScopeWatches.delete(requestOwner);
        };
        if (publication)
          publication.retainFailedManifestWatches = retainFailedManifestWatches;
        try {
          resolverCache.delete(moduleInfo.originalPath);

          const nextCss = new Map<string, PublishedStylesheet>();
          const nextArtifacts = distChunkCss.transaction();

          const jsxCssProp =
            _options?.jsxCssProp ?? _options?.babel?.jsxCssProp;
          const cssSource =
            typeof jsxCssProp === "object" &&
            jsxCssProp.importSource !== "@mincho-js/css"
              ? jsxCssProp.importSource
              : undefined;
          const aliases = hasUserAliases
            ? config.resolve.alias.filter(
                (alias) => !nativeCssAssetAliases.has(alias)
              )
            : [];
          const resolveAuthoringSource = async (
            source: string,
            importer: string,
            options: Parameters<PluginContext["resolve"]>[2] = {},
            packageProbe = false
          ) => {
            const devEnvironment =
              this.environment?.mode === "dev" ? this.environment : undefined;
            const resolveOptions = { skipSelf: true, ...options };
            const scanOptions = { ...resolveOptions, scan: true };

            // PluginContext.resolve does not forward scan in Vite dev. Use the
            // environment container to avoid not-yet-written optimizer output.
            const selection = await (devEnvironment?.pluginContainer.resolveId
              ? devEnvironment.pluginContainer.resolveId(
                  source,
                  importer,
                  scanOptions
                )
              : this.resolve(source, importer, resolveOptions));

            // Rollup's CommonJS plugin records the selected package on its
            // ES import facade. Only the package probe can follow this link.
            // The underlying request must still pass the authoring checks.
            const original =
              packageProbe &&
              config.command === "build" &&
              selection &&
              !selection.external &&
              selection.id.startsWith("\0")
                ? (selection.meta?.commonjs?.resolved as
                    Rollup.ResolvedId | undefined)
                : undefined;
            const resolved =
              original &&
              !original.external &&
              isAbsolute(original.id) &&
              selection?.id === "\0" + original.id + "?commonjs-es-import"
                ? original
                : selection;
            if (resolved && !resolved.external) {
              const query = resolved.id.match(/^[^#?]*\?([^#]*)/)?.[1];

              // This path evaluates physical source, not Vite loader output.
              // Only import and cache decorations leave that source unchanged.
              if (
                query &&
                [...new URLSearchParams(query)].some(
                  ([key, value]) =>
                    key !== "t" &&
                    key !== "v" &&
                    (key !== "import" || value !== "")
                )
              ) {
                throw new Error(
                  `[mincho] CSS authoring source cannot evaluate loader queries: ${source} resolved to ${resolved.id}. Import a physical module without a loader query.`
                );
              }
            }

            return resolved;
          };
          // Only the actual sidecar entry import needs the JSX authoring
          // preset. A built-in CSS call need not resolve that unrelated source.
          const resolveEntryCssSource = async () => {
            const resolvedCssSourceResult = cssSource
              ? await resolveAuthoringSource(cssSource, moduleInfo.originalPath)
              : null;
            const resolvedCssSource =
              resolvedCssSourceResult &&
              !resolvedCssSourceResult.external &&
              !resolvedCssSourceResult.id.includes("\0")
                ? {
                    ...resolvedCssSourceResult,
                    id: normalizeStaticCssEvalFileId(resolvedCssSourceResult.id)
                  }
                : resolvedCssSourceResult;

            if (
              resolvedCssSource &&
              !resolvedCssSource.external &&
              (!isAbsolute(resolvedCssSource.id) ||
                resolvedCssSource.id.includes("\0") ||
                !fs
                  .statSync(resolvedCssSource.id, { throwIfNoEntry: false })
                  ?.isFile())
            ) {
              throw new Error(
                `jsxCssProp.importSource ${JSON.stringify(cssSource)} must resolve to a physical module file. Virtual modules are not supported as a CSS authoring source.`
              );
            }
            return resolvedCssSource;
          };
          let entryCssSource:
            ReturnType<typeof resolveEntryCssSource> | undefined;

          const { define, defineSource, canReplayBuildDefines } =
            (compileDefines ??= sidecarDefines(
              this.environment?.getTopLevelConfig?.() ?? config,
              this.environment?.config,
              consumer === "server",
              nodeEnv
            ));
          const ssrDev =
            consumer === "server" && this.environment?.mode === "dev"
              ? createSsrDevPackageResolver(
                  this.environment,
                  this,
                  moduleInfo.originalPath
                )
              : undefined;
          const dev =
            this.environment?.mode === "dev" ? this.environment : undefined;
          const resolveServerRequire =
            !dev && consumer === "server" && config.ssr?.target !== "webworker"
              ? serverRequire(config)
              : undefined;
          const hostWatches = new Set<string>();
          const buildInputs = new Map<string, BuildInput>();
          const devImports = new Map<string, Map<string, string>>();
          const publishedIds = new Map<string, string>();
          // Rollup's resolution array omits unfinished requests. Only pair a
          // complete array with the distinct static requests in source order.
          const buildEdge = async (issuer: string, specifier: string) => {
            if (runtimeOwners.has(issuer)) return;
            const retain = (edge: Rollup.ResolvedId | undefined) => {
              if (edge && issuer === requestOwner && config.build.watch) {
                const owner =
                  buildInputs.get(issuer)?.owner ?? new Map<string, string>();
                owner.set(specifier, edge.id);
                buildInputs.set(issuer, { code: finalOwner ?? "", owner });
              }
              return edge;
            };
            let info = this.getModuleInfo?.(issuer);
            if (!info?.ast) {
              const cached = cachedImports.get(issuer)?.resolvedSources;
              if (cached && Object.hasOwn(cached, specifier))
                return retain(cached[specifier]);
              return;
            }
            const requests = [
              ...new Set(
                info.ast.body.flatMap((node) =>
                  (node.type === "ImportDeclaration" ||
                    node.type === "ExportNamedDeclaration" ||
                    node.type === "ExportAllDeclaration") &&
                  node.source
                    ? [node.source.value]
                    : []
                )
              )
            ];
            const index = requests.indexOf(specifier);
            if (index < 0) return;
            if (info.importedIdResolutions.length !== requests.length)
              info = await this.load({ id: issuer, resolveDependencies: true });
            if (info.importedIdResolutions.length !== requests.length)
              throw new Error(
                "[mincho] Incomplete import resolutions for " + issuer
              );
            // A re-transformed barrel can keep identical code and change
            // its selected child. Snapshot only complete Rollup resolutions.
            const input = buildInputs.get(issuer);
            if (input && !input.owner)
              input.imports = info.importedIdResolutions.map((edge) => edge.id);
            return retain(info.importedIdResolutions[index]);
          };
          const retainedEdge = async (
            importer: string,
            request: string,
            source?: string
          ): Promise<Rollup.PartialResolvedId | undefined> => {
            const selected =
              importer === requestOwner ? sidecar.requests : undefined;
            const final = selected?.get(request);
            const missing = () => {
              // esbuild wraps resolver errors. Preserve the diagnostic even
              // when the dev transform would otherwise fall back to raw JS.
              unverifiedDependency = new UnverifiedCssImport(
                `[mincho] Cannot verify changed CSS import ${request} in ${importer}`
              );
              return unverifiedDependency;
            };
            if (!dev) {
              const edge = await buildEdge(importer, final ?? request);
              if (final && final !== request && !edge) throw missing();
              return edge;
            }
            importer = publishedIds.get(importer) ?? importer;
            const issuer = dev.moduleGraph.getModuleById(importer);
            if (!issuer) {
              if (final) throw missing();
              return;
            }
            let imports = devImports.get(importer);
            if (!imports) {
              const capture =
                importer === requestOwner
                  ? publishedOwner
                  : issuer.transformResult?.deps
                    ? await ssrRuntime?.read(
                        dev,
                        importer,
                        hostWatches,
                        "imports"
                      )
                    : undefined;
              const published = capture?.current() ? capture : undefined;
              if (published && published !== publishedOwner)
                hostChecks.push(published.current);
              imports = publishedImports(
                dev,
                issuer,
                source ?? runtimeModules.get(importer),
                published?.code,
                importer === requestOwner
                  ? moduleInfo.parserPlugins
                  : undefined,
                selected
              );
              devImports.set(importer, imports);
            }
            const id = imports.get(request);
            if (id) return { id };
            if (final && final !== request) throw missing();
          };
          // Vite rewrites static imports to graph URLs and reformats JS in
          // TypeScript modules. Check the actual executing module, including
          // each rewritten edge, before returning an authoring program.
          const devSource = async (
            env: DevEnvironment,
            target: string,
            published: string
          ) => {
            const node = env.moduleGraph.getModuleById(target);
            const input = observedTransformInputs.get(target);
            if (
              !node ||
              !input ||
              input === published ||
              /[?#]/.test(target) ||
              input !== fs.readFileSync(target, "utf8")
            )
              return published;
            const producer = extractedProducers.get(node);
            const expected =
              producer?.id === target && producer.input === input
                ? producer.output
                : input;
            const parse = (source: string) =>
              parseSync(source, {
                babelrc: false,
                configFile: false,
                sourceType: "module"
              })?.program;
            let before, after;
            try {
              before = parse(expected);
              after = parse(published);
            } catch {
              return published;
            }
            if (!before || !after) return published;
            // A TS transform can reprint a plain function without changing
            // any executable node. Other producers must match byte for byte
            // outside the host's static import URL literals.
            if (
              before.body.length &&
              before.body.every(
                (item) =>
                  t.isExportNamedDeclaration(item) &&
                  t.isFunctionDeclaration(item.declaration)
              )
            )
              return t.isNodesEquivalent(before, after) ? input : published;
            const restored = new MagicString(published);
            for (const [i, item] of before.body.entries()) {
              if (!t.isImportDeclaration(item)) continue;
              const actual = after.body[i];
              if (!t.isImportDeclaration(actual)) return published;
              const request = item.source.value;
              if (request === actual.source.value) continue;
              const url = actual.source.value.replace(/\?t=\d+$/, "");
              const child = env.moduleGraph.urlToModuleMap.get(url);
              if (
                !child?.id ||
                !node.importedModules.has(child) ||
                item.source.start == null ||
                item.source.end == null ||
                actual.source.start == null ||
                actual.source.end == null
              )
                return published;
              const resolved = await this.resolve(request, target, {
                skipSelf: true
              });
              if (!resolved || resolved.external || resolved.id !== child.id)
                return published;
              restored.update(
                actual.source.start,
                actual.source.end,
                expected.slice(item.source.start, item.source.end)
              );
            }
            return restored.toString() === expected ? input : published;
          };
          const readPublished = async (
            target: string,
            cssOnly?: Rollup.PartialResolvedId
          ) => {
            const key = (moduleId: string) =>
              JSON.stringify([environment, consumer, moduleId]);
            if (
              target === requestOwner ||
              runtimeOwners.has(target) ||
              staticCssEvalOwnerStack.getStore()?.has(target)
            )
              throw new Error("[mincho] Circular CSS input " + target);
            const owners = new Set(staticCssEvalOwnerStack.getStore());
            owners.add(requestOwner);
            return staticCssEvalOwnerStack.run(owners, () =>
              preparationGraph.wait(key(id), key(target), async () => {
                if (!dev) {
                  const info = this.getModuleInfo(target);
                  const code =
                    info?.code ??
                    (
                      await this.load({
                        ...cssOnly,
                        id: target,
                        resolveDependencies: false
                      })
                    ).code;
                  if (config.build.watch && typeof code === "string")
                    buildInputs.set(target, { code, cssOnly: !!cssOnly });
                  if (typeof code === "string") {
                    const meta = this.getModuleInfo(target)?.meta;
                    const producer = extractedProducers.get(
                      meta?.minchoOrderedStyleInputs
                    );
                    // The scoped compiler needs the authoring program, not
                    // the generated sidecar import. Integration compares this
                    // input to its own file read before granting scope.
                    if (
                      producer?.id === target &&
                      producer.output === code &&
                      producer.input === fs.readFileSync(target, "utf8")
                    )
                      return producer.input;
                    const receipt = defineProducers.get(
                      meta?.minchoDefineInput
                    );
                    if (
                      cssOnly &&
                      defineOrder &&
                      canReplayBuildDefines &&
                      receipt?.id === target &&
                      receipt.output === code &&
                      fs
                        .statSync(target, { throwIfNoEntry: false })
                        ?.isFile() &&
                      receipt.input === fs.readFileSync(target, "utf8") &&
                      isBuildDefineData(receipt.input, define)
                    ) {
                      if (receipt.before === receipt.input)
                        return receipt.input;
                      // Only the neutral TypeScript reprint may precede
                      // vite:define. Never replay a host plugin callback.
                      if (getScriptLoader(target) === "ts") {
                        const neutral = await transformWithEsbuild(
                          receipt.input,
                          target,
                          {
                            target: "esnext",
                            treeShaking: false,
                            keepNames: false
                          }
                        ).catch(() => undefined);
                        if (receipt.before === neutral?.code)
                          return receipt.input;
                      }
                    }
                    return code;
                  }
                } else if (consumer === "server") {
                  const published = await ssrRuntime?.read(
                    dev,
                    target,
                    hostWatches,
                    "sidecar"
                  );
                  if (published?.current()) {
                    hostChecks.push(published.current);
                    return devSource(dev, target, published.code);
                  }
                } else {
                  const node = dev.moduleGraph.getModuleById(target);
                  if (node) {
                    const result =
                      node.transformResult ??
                      (await dev.transformRequest(node.url));
                    if (result && node.transformResult === result) {
                      collectRuntimeGraphWatches(
                        node,
                        hostWatches,
                        false,
                        dev.depsOptimizer,
                        () => this.getWatchFiles()
                      );
                      hostChecks.push(() => node.transformResult === result);
                      return devSource(dev, target, result.code);
                    }
                  }
                }
                const error = new Error(
                  "[mincho] Cannot verify published CSS dependency " + target
                );
                if (dev && consumer === "server") unverifiedDependency = error;
                throw error;
              })
            );
          };
          const retained = cssState.getRetainedImports(moduleInfo.filePath);
          const ownerNode = dev?.moduleGraph.getModuleById(requestOwner);
          // Client import analysis may warm the sidecar while it is still
          // publishing this owner. Join that transform before matching reads.
          if (
            ownerNode &&
            retained &&
            !ownerNode.transformResult &&
            dev?.config.dev.preTransformRequests &&
            !runtimeOwners.has(requestOwner)
          )
            await dev.transformRequest(ownerNode.url);
          const ownerResult = ownerNode?.transformResult;
          const ownerCapture =
            dev &&
            ownerNode &&
            (ownerResult?.deps || (!ownerResult && retained))
              ? await ssrRuntime?.ownerImports(
                  dev,
                  ownerNode,
                  devProducer,
                  hostWatches
                )
              : undefined;
          const publishedOwner = ownerCapture?.current()
            ? ownerCapture
            : undefined;
          if (publishedOwner) hostChecks.push(publishedOwner.current);
          const finalOwner = dev
            ? ownerResult && !ownerResult.deps
              ? ownerResult.code
              : publishedOwner?.code
            : (this.getModuleInfo?.(requestOwner)?.code ??
              cachedImports.get(requestOwner)?.code);
          const sidecar = publishedSidecar(
            code,
            retained,
            finalOwner,
            moduleInfo.ruleInputs,
            moduleInfo.parserPlugins,
            requestOwner,
            dev
          );
          let sidecarImports: ReturnType<typeof importBindings> | undefined;
          const readsSidecarData = (request: string) => {
            sidecarImports ??= importBindings(
              sidecar.code,
              moduleInfo.parserPlugins,
              true
            );
            for (const entry of sidecarImports.values())
              if (
                entry.request === request &&
                t.isImportSpecifier(entry.specifier) &&
                entry.readsData
              )
                return true;
            return false;
          };
          const { source, watchFiles, cssScopeOrigins } = await tracedCompile({
            filePath: moduleInfo.filePath,
            cwd: config.root,
            originalPath: moduleInfo.originalPath,
            contents: sidecar.code,
            define,
            defineSource,
            parserPlugins: moduleInfo.parserPlugins,
            ruleInputs: moduleInfo.ruleInputs,
            resolverCache,
            resolveApplicationImports: true,
            ...((consumer === "client" ||
              dev ||
              config.command === "build" ||
              ssrDev) && {
              ...(consumer === "server" && {
                resolveOnlyBundled: dev ? true : ("build" as const),
                readBundledSource: async (id: string) => {
                  if (dev) {
                    // Shared bundled/external instances require published host bytes.
                    if (!dev.moduleGraph.getModuleById(id)?.transformResult)
                      return null;
                    const loaded = await ssrRuntime?.read(dev, id, hostWatches);
                    if (!loaded?.current()) return null;
                    // The equality check depends on these bytes through commit.
                    hostChecks.push(loaded.current);
                    return loaded.code;
                  }
                  // A file resolver can still be followed by a replacing loader.
                  // Only join a module already scheduled in this Rollup graph.
                  const info = this.getModuleInfo(id);
                  // Rollup can publish an import resolution before exposing the
                  // target's ModuleInfo. Its nonexternal edge also proves ownership.
                  if (
                    !info &&
                    !Array.from(this.getModuleIds()).some((issuer) =>
                      this.getModuleInfo(issuer)?.importedIdResolutions.some(
                        (edge) => !edge.external && edge.id === id
                      )
                    )
                  )
                    return null;
                  const code =
                    info?.code ??
                    (await this.load({ id, resolveDependencies: false })).code;
                  // Rollup owns the producer's watches. Recheck its bytes on
                  // reuse without replacing a more detailed import receipt.
                  if (
                    config.build.watch &&
                    typeof code === "string" &&
                    !buildInputs.has(id)
                  )
                    buildInputs.set(id, { code });
                  return code;
                }
              }),
              resolveHostPackage: async (
                args,
                _browserDisable,
                publishedIssuer
              ) => {
                // Rollup resolves from the importer. A child loader may have
                // deliberately assigned a different resolveDir to its source.
                if (
                  normalizePath(args.resolveDir) !==
                  normalizePath(dirname(args.importer))
                )
                  return;
                const resolve = () =>
                  resolveAuthoringSource(
                    args.path,
                    args.importer,
                    {
                      attributes: args.with,
                      ...(args.kind === "require-call" && {
                        custom: { "node-resolve": { isRequire: true } }
                      })
                    },
                    true
                  );
                const application =
                  args.kind === "import-statement" &&
                  (args.importer === moduleInfo.originalPath ||
                    publishedIssuer !== undefined);
                const issuerId =
                  publishedIds.get(args.importer) ?? args.importer;
                const issuer = dev?.moduleGraph.getModuleById(issuerId);
                const retained = application
                  ? await retainedEdge(
                      args.importer,
                      args.path,
                      publishedIssuer
                    )
                  : undefined;
                // An absolute URL in published client ESM is meaningful only
                // as the actual static edge of that generation.
                if (
                  dev &&
                  consumer === "client" &&
                  publishedIssuer !== undefined &&
                  isAbsolute(args.path) &&
                  !retained
                )
                  throw new Error(
                    "[mincho] Cannot verify published CSS dependency " +
                      args.path
                  );
                if (
                  dev &&
                  consumer === "server" &&
                  !ssrDev &&
                  !retained &&
                  (!application ||
                    issuer?.transformResult?.deps?.includes(args.path))
                )
                  return;
                // Vite can erase an unused TypeScript import after extraction.
                // A relative data read in the sidecar still needs the build
                // loader's final bytes, even without a surviving owner edge.
                const cssOnly =
                  !dev &&
                  config.command === "build" &&
                  finalOwner !== undefined &&
                  !retained &&
                  application &&
                  args.importer === requestOwner &&
                  /^\.{1,2}\//.test(args.path) &&
                  !Object.keys(args.with).length &&
                  readsSidecarData(args.path);
                const selected =
                  retained ??
                  (ssrDev
                    ? await ssrDev.resolvePackage(
                        args.path,
                        args.importer,
                        args.kind,
                        resolve
                      )
                    : await resolve());
                if (cssOnly && (!selected || selected.external))
                  throw new Error(
                    "[mincho] Cannot verify CSS-only producer " + args.path
                  );
                if (!selected) return;
                if (selected.external) {
                  if (consumer !== "server") {
                    if (
                      clientLibraryDirs &&
                      args.kind === "import-statement" &&
                      selected.id === args.path &&
                      !Object.keys(args.with).length &&
                      !isAbsolute(args.path) &&
                      !/^[.#\0]|[?:]/.test(args.path) &&
                      !isBuiltin(args.path)
                    ) {
                      // A bare package re-export remains a compiler input,
                      // outside the published data graph. Require the actual
                      // Rollup edge from that issuer before changing its role.
                      const edge =
                        retained ?? (await buildEdge(args.importer, args.path));
                      if (!edge?.external || edge.id !== args.path) return;
                      const requireTarget = await clientLibraryRequire(
                        config,
                        this.environment,
                        clientLibraryDirs,
                        args.path,
                        hostWatches
                      );
                      if (requireTarget)
                        return {
                          path: selected.id,
                          external: true as const,
                          requireTarget
                        };
                    }
                    return;
                  }
                  const external = {
                    path: selected.id,
                    external: true as const
                  };
                  // Static imports become require calls in a CommonJS server
                  // entry. Resolve from the directory of the emitted bundle.
                  if (
                    resolveServerRequire &&
                    args.kind === "import-statement" &&
                    selected.id === args.path &&
                    !Object.keys(args.with).length &&
                    !isAbsolute(args.path) &&
                    !args.path.startsWith(".") &&
                    !isBuiltin(args.path)
                  ) {
                    return {
                      ...external,
                      requireTarget: resolveServerRequire(selected.id)
                    };
                  }
                  return external;
                }
                if (
                  consumer === "client" &&
                  config.command === "build" &&
                  selected.id === "__vite-browser-external" &&
                  "resolvedBy" in selected &&
                  selected.resolvedBy === "vite:resolve" &&
                  /^\.{1,2}[/\\]/.test(args.path)
                ) {
                  const module = await this.load({
                    id: selected.id,
                    resolveDependencies: false
                  });
                  // The production placeholder has a default object. A dev proxy
                  // or a plugin replacement has different observable semantics.
                  const body = module.ast?.body;
                  if (
                    body?.length === 1 &&
                    body[0]?.type === "ExportDefaultDeclaration" &&
                    body[0].declaration.type === "ObjectExpression" &&
                    body[0].declaration.properties.length === 0
                  )
                    return { path: selected.id, empty: "default" as const };
                }
                if (
                  !dev &&
                  retained &&
                  retained.id === selected.id &&
                  selected.id.startsWith("\0") &&
                  retained.resolvedBy === "commonjs--resolver" &&
                  args.importer === requestOwner &&
                  finalOwner &&
                  !Object.keys(args.with).length
                ) {
                  const reads = cssOnlyNamedImports(
                    finalOwner,
                    sidecar.code,
                    args.path
                  );
                  const resolved = retained.meta?.commonjs?.resolved as
                    Rollup.ResolvedId | undefined;
                  if (
                    reads &&
                    resolved &&
                    !resolved.external &&
                    isAbsolute(resolved.id) &&
                    !/[?#]/.test(resolved.id)
                  ) {
                    const facade = await this.load({
                      id: selected.id,
                      resolveDependencies: true
                    });
                    const wrapped = this.getModuleInfo(resolved.id);
                    const producer = wrapped && commonJsProducers.get(wrapped);
                    if (
                      facade.code &&
                      commonJsFacades.get(resolved) === facade.code &&
                      facade.syntheticNamedExports === "__moduleExports" &&
                      facade.importedIdResolutions.some(
                        (edge) =>
                          !edge.external &&
                          edge.id === resolved.id &&
                          edge.resolvedBy === "commonjs--resolver"
                      ) &&
                      wrapped?.meta.commonjs?.isCommonJS ===
                        "withRequireFunction" &&
                      wrapped.exports?.includes("__require") &&
                      commonJsOrder &&
                      producer?.output &&
                      wrapped.code &&
                      producer.input === fs.readFileSync(resolved.id, "utf8")
                    ) {
                      const source =
                        producer.output === wrapped.code
                          ? producer.input
                          : changedCommonJsLiteral(
                              producer.output,
                              wrapped.code,
                              consumer === "server" ? reads : undefined
                            );
                      if (source !== undefined) {
                        if (config.build.watch)
                          buildInputs.set(resolved.id, { code: wrapped.code });
                        return {
                          path: resolved.id,
                          readSource: async () => source
                        };
                      }
                    }
                  }
                }
                if (selected.id.includes("\0"))
                  throw new Error(
                    `[mincho] Cannot evaluate virtual CSS dependency ${args.path} from ${args.importer}: ${selected.id}`
                  );
                const optimizer =
                  this.environment?.mode === "dev"
                    ? this.environment.depsOptimizer
                    : undefined;
                // A transport path can exist on disk after Vite canceled its generation.
                // The scan normally returns source. Only a live entry can identify it otherwise.
                const dep = viteOptimizerRequest(optimizer, selected.id);
                if (
                  optimizer?.isOptimizedDepFile(selected.id) &&
                  (!dep?.published || !dep.source)
                )
                  return;
                const path =
                  dep?.source ?? normalizeStaticCssEvalFileId(selected.id);
                if (
                  !isAbsolute(path) ||
                  !fs.statSync(path, { throwIfNoEntry: false })?.isFile()
                )
                  throw new Error(
                    `[mincho] CSS dependency ${args.path} from ${args.importer} resolved to ${selected.id} without a physical source.`
                  );
                const suffix = !dep && selected.id.match(/[?#].*$/)?.[0];
                // The optimizer publishes application data and its re-exports.
                // A compiler dependency can also appear in the dev graph,
                // but its executable CommonJS facade is not a data module.
                if (
                  application &&
                  optimizer &&
                  dev &&
                  consumer === "client" &&
                  args.kind === "import-statement" &&
                  !suffix &&
                  !Object.keys(args.with).length
                ) {
                  const input = publishedOptimizerInput(
                    dev,
                    issuerId,
                    args.path,
                    path,
                    dep && retained ? selected.id : undefined
                  );
                  if (input) {
                    const data = optimizedLiterals(
                      await readPublished(input.id)
                    );
                    if (!data)
                      throw new Error(
                        "[mincho] Cannot evaluate optimized CSS data dependency " +
                          input.id +
                          " from " +
                          args.importer
                      );
                    hostChecks.push(input.current);
                    return { path, readSource: async () => data };
                  }
                }
                const file = {
                  path,
                  ...(selected.moduleSideEffects === false && {
                    sideEffects: false as const
                  })
                };
                const script =
                  !Object.keys(args.with).length &&
                  getScriptLoader(path) &&
                  !cssFileFilter.test(path);
                const transport = !suffix || /^\?v=[^&#?]+$/.test(suffix);
                // A retained Rollup ID can have loader semantics even when
                // the authored request was a plain relative script import.
                if (retained && !dev && consumer === "client" && !transport) {
                  const source = script && (await readPublished(selected.id));
                  if (!source || !isLiteralVariantSource(source))
                    throw new Error(
                      `[mincho] Cannot verify selected CSS data dependency ${args.path} from ${args.importer} resolved to ${selected.id}. Loader variants require literal exports without imports.`
                    );
                  return { ...file, suffix, readSource: async () => source };
                }
                const node = dev?.moduleGraph.getModuleById(selected.id);
                const published =
                  retained || (node && isStaticImport(issuer, node));
                const readSource =
                  (published || (cssOnly && !suffix)) &&
                  application &&
                  !dep &&
                  transport &&
                  script;
                if (readSource && dev) {
                  const previous = publishedIds.get(path);
                  if (previous && previous !== selected.id)
                    throw new Error(
                      "[mincho] Conflicting published inputs for " + path
                    );
                  publishedIds.set(path, selected.id);
                }
                return {
                  ...file,
                  ...(readSource && {
                    readSource: () =>
                      readPublished(selected.id, cssOnly ? selected : undefined)
                  }),
                  ...(suffix && !(readSource && dev) && { suffix })
                };
              }
            }),
            plugins:
              cssSource || aliases.length > 0
                ? [
                    {
                      name: "mincho:vite-authoring-aliases",
                      setup: (build) => {
                        // compile resolves symlinks before constructing stdin.
                        const stdin = build.initialOptions.stdin;
                        const entryPath =
                          stdin?.resolveDir && stdin.sourcefile
                            ? resolve(stdin.resolveDir, stdin.sourcefile)
                            : moduleInfo.filePath;

                        build.onResolve({ filter: /.*/ }, async (args) => {
                          // Vite aliases may be ordered, regular expressions, or
                          // custom resolvers; esbuild's alias map cannot represent them.
                          const isEntry =
                            normalizePath(args.importer) ===
                            normalizePath(entryPath);
                          const isEntryCssSource =
                            isEntry && args.path === cssSource;
                          const matches =
                            isEntryCssSource ||
                            aliases.some(({ find }) =>
                              matchesResolveAlias(args.path, find)
                            );

                          if (!matches) return;
                          // A retained script import must reach the host selector,
                          // which owns the actual published bytes and watches.
                          if (
                            isEntry &&
                            !isEntryCssSource &&
                            args.kind === "import-statement" &&
                            (await retainedEdge(
                              moduleInfo.originalPath,
                              args.path
                            ))
                          )
                            return;

                          // Only entry imports share the JSX source's import
                          // target. A require of that source keeps its conditions.
                          const resolved =
                            isEntryCssSource && args.kind === "import-statement"
                              ? await (entryCssSource ??=
                                  resolveEntryCssSource())
                              : await resolveAuthoringSource(
                                  args.path,
                                  isEntry || !args.importer
                                    ? moduleInfo.originalPath
                                    : args.importer,
                                  {
                                    ...(args.kind === "require-call"
                                      ? {
                                          custom: {
                                            "node-resolve": { isRequire: true }
                                          }
                                        }
                                      : {})
                                  }
                                );

                          if (!resolved) return;
                          const moduleOptions =
                            resolved.moduleSideEffects === false
                              ? { sideEffects: false }
                              : {};
                          if (resolved.external)
                            return {
                              path: resolved.id,
                              external: true,
                              ...moduleOptions
                            };

                          const path = normalizeStaticCssEvalFileId(
                            resolved.id
                          );

                          if (
                            resolved.id.includes("\0") ||
                            !isAbsolute(path) ||
                            !fs
                              .statSync(path, { throwIfNoEntry: false })
                              ?.isFile()
                          ) {
                            throw new Error(
                              `CSS authoring alias ${JSON.stringify(args.path)} must resolve to a physical module file.`
                            );
                          }

                          return { path, ...moduleOptions };
                        });
                      }
                    }
                  ]
                : [],
            externals: []
          });

          if (!current()) return null;

          if (config.command === "serve") {
            pendingPackageScope = {
              owner: requestOwner,
              sidecar: id,
              files: new Set()
            };
            // A post-transform can change the export without changing our
            // generated code. Invalidate the pair on the host watch event,
            // before either module starts its next transform.
            if (sidecar.requests.size && dev) {
              const owner = dev.moduleGraph.getModuleById(requestOwner);
              if (owner?.file) pendingPackageScope.files.add(owner.file);
              if (owner) {
                const watched = new Set(this.getWatchFiles());
                for (const child of owner.importedModules) {
                  if (child.file && watched.has(child.file))
                    pendingPackageScope.files.add(child.file);
                }
              }
            }
            pendingPackageScopeWatches.add(pendingPackageScope);
          }
          for (const file of new Set([...watchFiles, ...hostWatches])) {
            if (extractedCssFileFilter(file)) {
              continue;
            }

            if (
              pendingPackageScope &&
              normalizePath(file).endsWith("/package.json")
            ) {
              // Vite promotes transform addWatchFile entries into imports. A
              // missing package boundary must be watched, never resolved as JS.
              server.watcher.add(file);
              pendingPackageScope.files.add(normalizePath(file));
              continue;
            }

            // In start mode, we need to prevent the file from rewatching itself.
            // If it's a `build --watch`, it needs to watch everything.
            if (config.command === "build" || file !== id) {
              this.addWatchFile(file);
            }
          }
          const nextScopeOrigins = new Map<string, CssScopeOrigin>();
          const physicalScopePath = (
            scope: CssFileScope,
            observedOrigin?: string
          ) => {
            const origin =
              observedOrigin ??
              internalResolveCssScopeOrigin(scope, cssScopeOrigins);
            nextScopeOrigins.set(
              JSON.stringify([scope.packageName, scope.filePath]),
              { scope, origin }
            );
            return origin;
          };

          let hasGeneratedVirtualCss = false;
          let registryResult = await tracedRegistry({
            source,
            cssScopeOrigins,
            filePath: moduleInfo.filePath,
            identOption: internalResolveIdentifiers(
              _options?.optimizationMode ??
                (config.command === "serve" ? "development" : "production"),
              _options?.identifiers
            ),
            ...(distChunkCss.enabled
              ? {
                  cssSourceFile: moduleInfo.originalPath,
                  cssSourceRoot: config.root,

                  serializeCssArtifact: (
                    artifact: Parameters<typeof distChunkCss.collect>[0]
                  ) =>
                    current()
                      ? distChunkCss.collect(
                          {
                            ...artifact,
                            origin: physicalScopePath(
                              artifact.fileScope,
                              artifact.origin
                            )
                          },
                          nextArtifacts
                        )
                      : ""
                }
              : {}),

            serializeVirtualCssPath: async ({
              fileScope,
              origin: observedOrigin,
              source
            }: {
              fileScope: { filePath: string; packageName?: string };
              origin?: string;
              source: string;
            }) => {
              if (!current()) return "";
              if (distChunkCss.enabled)
                throw new Error(
                  "[mincho] dist-chunk requires an integration build with CSS IR support; CSS was serialized during module evaluation."
                );

              hasGeneratedVirtualCss = true;

              const origin =
                observedOrigin === undefined
                  ? undefined
                  : normalizePath(physicalScopePath(fileScope, observedOrigin));
              const directory =
                origin === undefined ? "" : normalizePath(dirname(origin));
              const cannotUsePhysicalDirectory = /[?#]/.test(directory);
              if (cannotUsePhysicalDirectory && !isOriginIndependentCss(source))
                throw new Error(
                  "[mincho] Native CSS cannot represent a physical producer directory containing '?' or '#'."
                );

              // An unrepresentable physical directory can publish only
              // origin-independent text through the existing guarded cache.
              if (origin === undefined || cannotUsePhysicalDirectory) {
                if (
                  this.environment &&
                  !(this.environment.mode === "dev"
                    ? verifiesProcessedCssGuard(this.environment.plugins)
                    : buildProcessedCssGuardReady)
                )
                  throw new Error(
                    "[mincho] Cannot validate origin-free native CSS: unsupported Vite CSS capture ordering."
                  );
                if (
                  !cannotUsePhysicalDirectory &&
                  !isOriginIndependentCss(source)
                )
                  throw new Error(
                    "[mincho] Missing CSS scope provenance: native CSS contains relative-resource-capable or unsupported syntax."
                  );
                const identity = createHash("sha256")
                  .update(
                    JSON.stringify([
                      normalizePath(moduleInfo.originalPath),
                      fileScope.packageName || undefined,
                      fileScope.filePath,
                      ...(cannotUsePhysicalDirectory ? [origin] : [])
                    ])
                  )
                  .digest("hex");
                const cssFileId = `${unattributedCssPrefix}${identity}${virtualExt}`;
                const id = virtualCssIdPrefix + cssFileId;
                nextCss.set(id, {
                  id,
                  source,
                  environment,
                  hostId: id,
                  origin: null
                });
                return `import ${JSON.stringify(virtualCssImportPrefix + cssFileId)};`;
              }

              // One published producer may contain several preserved scopes.
              // Keep its directory for URL resolution, but key each stylesheet
              // independently of content and of the current number of scopes.
              const scopeIdentity = createHash("sha256")
                .update(
                  JSON.stringify([
                    fileScope.packageName || undefined,
                    normalizePath(fileScope.filePath),
                    origin
                  ])
                )
                .digest("hex");
              // A literal delimiter in a basename is not a module query.
              // Encode only the generated name; Vite still resolves assets
              // from the real publisher directory.
              const idOrigin = /[%?#]/.test(posix.basename(origin))
                ? `${directory}/mincho-producer-${createHash("sha256").update(origin).digest("hex")}`
                : origin;
              const cssFileId = `${idOrigin}.mincho-scope-${scopeIdentity}${virtualExt}`;
              const virtualCssId = `${virtualCssIdPrefix}${cssFileId}`;

              nextCss.set(virtualCssId, {
                id: virtualCssId,
                source,
                environment,
                hostId: cssFileId,
                origin
              });

              return `import ${JSON.stringify(virtualCssImportPrefix + cssFileId)};`;
            }
          });
          registryResult = {
            ...registryResult,
            source: await internalOptimizeCompiledRecipeSource(
              registryResult.source,
              moduleInfo.filePath,
              {
                optimize: compilerOptimizations(),
                bundleSize
              }
            )
          };
          if (registryResult.symbolicTokens)
            registryResult = {
              ...registryResult,
              symbolicTokens: internalRebindSymbolicTokenArtifact(
                registryResult.symbolicTokens,
                registryResult.source
              )
            };

          if (!current()) return null;

          const publish = () => {
            if (!current()) return;
            publishScopeOrigins(moduleInfo.originalPath, nextScopeOrigins);

            if (distChunkCss.enabled)
              distChunkCss.commit(
                moduleInfo.originalPath,
                nextArtifacts,
                registryResult.source
              );

            diagnostics.record(
              moduleInfo.originalPath,
              "css-output",
              cssState.commitVirtualCssForSidecar(
                moduleInfo.originalPath,
                moduleInfo.filePath,
                nextCss
              )
            );

            if (pendingPackageScope) {
              // A successful replacement retires this owner's earlier watches.
              // Even an empty dev receipt distinguishes a later successful commit
              // from an older request failing during outer input validation.
              failedPackageScopeWatches.delete(requestOwner);
              packageScopeWatches.set(requestOwner, pendingPackageScope);
            }

            if (
              config.command === "build" &&
              config.build.lib &&
              (hasGeneratedVirtualCss ||
                registryResult.ancestorStyleSpecifiers.length > 0)
            ) {
              const contract: LibraryCssSidecarContract = {
                ancestorStyleSpecifiers: registryResult.ancestorStyleSpecifiers,
                hasOwnCss: hasGeneratedVirtualCss,
                packageGraph: registryResult.packageGraph
              };

              setLibraryCssContract(id, contract);

              if (cssState.sidecarCount(moduleInfo.originalPath) === 1) {
                setLibraryCssContract(moduleInfo.originalPath, contract);
              } else {
                deleteLibraryCssContract(moduleInfo.originalPath);
              }
            } else {
              deleteLibraryCssContract(id);
              deleteLibraryCssContract(moduleInfo.originalPath);
            }
            if (config.build.watch) {
              if (buildInputs.size) {
                // Observe actual producer transforms before comparing the
                // owner. They may invalidate the sidecar themselves.
                const owner = buildInputs.get(requestOwner);
                if (owner) {
                  buildInputs.delete(requestOwner);
                  buildInputs.set(requestOwner, owner);
                }
                publishedBuildInputs.set(id, buildInputs);
              } else publishedBuildInputs.delete(id);
            }
          };

          if (publication) publication.publish = publish;
          else publish();

          const runtimeSource =
            config.command !== "build" || !config.build.lib
              ? [
                  ...registryResult.ancestorStyleSpecifiers.map(
                    (specifier) => `import ${JSON.stringify(specifier)};`
                  ),
                  registryResult.source
                ].join("\n")
              : registryResult.source;

          rememberRuntimeModule(
            id,
            runtimeSource,
            registryResult.symbolicTokens
              ? internalRebindSymbolicTokenArtifact(
                  registryResult.symbolicTokens,
                  runtimeSource
                )
              : undefined
          );

          return runtimeSource;
        } catch (error) {
          if (current()) {
            // A genuine evaluation failure can make current() false by
            // retiring its own sidecar; do not relabel it as a watch race.
            if (publication) publication.rolledBack = true;
            retainFailedManifestWatches();
            clearGeneratedCssForOwner(moduleInfo.originalPath, true);
          }

          // Executing the uncompiled sidecar would hide the missing
          // receipt behind a vanilla-extract file-scope error.
          if (unverifiedDependency) throw unverifiedDependency;
          if (error instanceof UnverifiedCssImport) throw error;
          if (config.command === "build") {
            throw error;
          }

          console.error(error);
        } finally {
          if (pendingPackageScope) {
            const pending = pendingPackageScope;
            const release = () => pendingPackageScopeWatches.delete(pending);
            if (publication) publication.releaseManifestWatches = release;
            else release();
          }
          scheduleDiagnosticsFlush();
        }
      }

      if (
        sidecarPath === undefined &&
        /\.[cm]?[jt]sx?(\?(?:used|import))?$/.test(id) &&
        !id.endsWith(".vanilla.js")
      ) {
        if (id.includes("node_modules") || /(^|[\\/])\.yarn[\\/]/.test(id))
          return;

        if (fileId.endsWith(".css.ts")) {
          return;
        }

        let babelOptions: BabelOptions | undefined =
          _options?.jsxCssProp === undefined
            ? _options?.babel
            : { ..._options.babel, jsxCssProp: _options.jsxCssProp };

        if (_options?.extractCalls !== undefined)
          babelOptions = {
            ...babelOptions,
            extractCalls: _options.extractCalls
          };

        const sourceProvider = createViteStaticCssEvalSourceProvider(
          this,
          fileId,
          code,
          rootRealpath,
          this.environment?.mode === "dev" ? this.environment : undefined,
          id
        );

        const transformBabelOptions: BabelOptions = {
          ...babelOptions,
          bundleSize,
          experimental: {
            ...babelOptions?.experimental,
            ...(_options?.experimental?.nonInheritingCssVars !== undefined
              ? {
                  nonInheritingCssVars:
                    _options.experimental.nonInheritingCssVars
                }
              : {}),
            ...(_options?.experimental?.globalAtomicClasses !== undefined
              ? {
                  globalAtomicClasses: _options.experimental.globalAtomicClasses
                }
              : {}),
            ...(_options?.experimental?.compileClass !== undefined
              ? { compileClass: _options.experimental.compileClass }
              : {}),
            ...(_options?.experimental?.cssBooleanGates !== undefined
              ? { cssBooleanGates: _options.experimental.cssBooleanGates }
              : {})
          },
          optimize: internalResolveOptimizationOptions(
            _options?.optimizationMode ??
              (config.command === "serve" ? "development" : "production"),
            babelOptions?.optimize,
            _options?.optimize
          ),
          compilationCache,
          compilationContext: this.environment
            ? this.environment.name +
              ":" +
              (this.environment.config?.consumer ?? "unknown")
            : "legacy",
          staticCssEvalProjectEngine,
          // This transform has no complete inventory of client or SSR entry roots.
          ...(babelOptions?.extractCalls && {
            providerRoot:
              config.command === "build" &&
              (this.getModuleInfo?.(id)?.isEntry ||
                preloadedLibraryEntries.has(id))
                ? ("entry" as const)
                : ("open" as const)
          }),
          consumerRuntimeSource: async (moduleId, request) => {
            const orderOnly = request?.purpose === "commonjs-runtime-order";
            // This host does not provide a final owner view before its own
            // transform finishes. Decline the capability, rather than turn
            // recursive owner loading into an explicit unavailable receipt.
            if (request?.purpose === "intrinsic-owner") return undefined;
            const hostPath = moduleId.split(/[?#]/, 1)[0]!;
            const optimizer =
              this.environment?.mode === "dev" &&
              this.environment.config?.consumer === "client"
                ? this.environment.depsOptimizer
                : undefined;
            const optimized = viteOptimizerRequest(optimizer, moduleId);
            if (optimized && !optimized.published)
              return { watchFiles: [hostPath], authoringId: hostPath };
            const sidecarPath = ownedExtractedSidecarPath(hostPath);
            // Eligibility is independent of which owner transformed first.
            // Only the final host bytes below establish a runtime surface.
            const script =
              isAbsolute(hostPath) &&
              !hostPath.includes("\0") &&
              getScriptLoader(hostPath) !== undefined &&
              (request?.purpose === "intrinsic-runtime" ||
                request?.purpose === "registered-binding-slots" ||
                (config.command === "build" &&
                  request?.purpose === "registered-order") ||
                (!hasNodeModulesSegment(hostPath) &&
                  !/(^|[\\/])\.yarn[\\/]/.test(hostPath))) &&
              !hostPath.endsWith(".vanilla.js");
            if (
              !cssFileFilter.test(hostPath) &&
              sidecarPath === undefined &&
              !script
            ) {
              // An effect-only request may observe non-script host output, but
              // neither its extension nor raw bytes establish runtime safety.
              // Re-resolve the exact edge in this environment before asking the
              // complete host pipeline for its current JavaScript view.
              if (
                request?.purpose !== "intrinsic-effects" ||
                request.attributes !== "none" ||
                request.resolutionMode !== "import"
              )
                return undefined;
              const resolved = await this.resolve(
                request.specifier,
                request.importerId,
                { skipSelf: false, attributes: {} }
              );
              if (!resolved || resolved.external || resolved.id !== moduleId)
                return undefined;
            }

            const moduleFile = normalizeStaticCssEvalFileId(
              sidecarPath ?? moduleId,
              rootRealpath
            );
            const runtimeOwner =
              cssState.getModuleData(hostPath)?.mainFilePath ??
              (sidecarPath
                ? cssState.getModuleData(customNormalize(sidecarPath))
                    ?.mainFilePath
                : undefined);
            const authoringId = runtimeOwner ?? moduleFile;
            const watchFiles = new Set<string>([authoringId]);
            const ssrRead =
              !orderOnly &&
              this.environment?.mode === "dev" &&
              this.environment.config.consumer === "server";
            let published: (() => boolean) | undefined;
            let optimizedVersions: [string, string][] = [];
            const collectWatches = () => {
              // Rollup exposes build-wide watches. In dev, keep the graph's
              // scoped watches, widening only an unverified SSR receipt to
              // include inputs the graph might not have attributed.
              if (ssrRead && published?.()) return [...watchFiles].sort();
              if ((!orderOnly && this.environment?.mode !== "dev") || ssrRead)
                for (const file of this.getWatchFiles?.() ?? [])
                  watchFiles.add(file);

              const root =
                this.environment?.mode === "dev"
                  ? this.environment.moduleGraph.getModuleById(moduleId)
                  : undefined;
              if (root)
                optimizedVersions = collectRuntimeGraphWatches(
                  root,
                  watchFiles,
                  orderOnly,
                  // These receipts read the root's host bytes. A static
                  // optimizer child is watched as output if read separately.
                  request === undefined ||
                    request.purpose === "registered-binding-slots" ||
                    request.purpose === "intrinsic-runtime"
                    ? optimizer
                    : undefined,
                  () => this.getWatchFiles()
                );

              return [...watchFiles].sort();
            };
            const runtimeKey = (moduleId: string) =>
              JSON.stringify([
                this.environment?.name ?? "legacy",
                this.environment?.config?.consumer ?? "unknown",
                moduleId
              ]);
            const key = runtimeKey(moduleId);
            const active = consumerRuntimeStack.getStore();

            // Establish reentry before asking the host to load. Waiting for an
            // owner/ancestor transform here would wait on this very analysis.
            if (
              staticCssEvalOwnerStack.getStore()?.has(moduleFile) ||
              (runtimeOwner !== undefined &&
                staticCssEvalOwnerStack.getStore()?.has(runtimeOwner)) ||
              active?.has(key) ||
              (this.environment?.mode !== "dev" &&
                typeof this.load !== "function")
            )
              return { watchFiles: collectWatches(), authoringId };

            const next = new Set(active);
            next.add(key);

            try {
              const loaded = await preparationGraph.wait(
                runtimeKey(id),
                key,
                () =>
                  consumerRuntimeStack.run(next, async () => {
                    if (this.environment?.mode !== "dev")
                      return this.load({ id: moduleId });
                    if (orderOnly) {
                      const graph = this.environment.moduleGraph;
                      const existing = graph.getModuleById(moduleId);
                      const requested =
                        existing ?? (await graph.ensureEntryFromUrl(moduleId));
                      return this.environment.transformRequest(requested.url);
                    }
                    if (this.environment.config.consumer !== "server") {
                      // Vite attaches load-hook watches to an existing node.
                      // Establish it before a cold transformRequest so those
                      // erased inputs survive in the module's dependency graph.
                      await this.environment.moduleGraph.ensureEntryFromUrl(
                        moduleId
                      );
                      return this.environment.transformRequest(moduleId);
                    }

                    const observed = await ssrRuntime?.read(
                      this.environment,
                      moduleId,
                      watchFiles
                    );
                    published = observed?.current;
                    return observed;
                  }),
                // Runtime source is optional proof. Break a reciprocal wait by
                // declining it, while the host finishes both real transforms.
                () => undefined
              );
              // runtimeModules also contains this plugin's earlier script
              // output. Only the host result proves the consumer surface.
              const source = loaded?.code;

              if (
                !current() ||
                typeof source !== "string" ||
                (optimized &&
                  !viteOptimizerRequest(optimizer, moduleId)?.published)
              )
                return { watchFiles: collectWatches(), authoringId };

              const sourceHash = createHash("sha256")
                .update(source)
                .digest("hex");
              const orderReceipt = (eagerRuntimeModuleIds: string[]) => ({
                source,
                sourceHash,
                authoringId,
                version: JSON.stringify([
                  key,
                  sourceHash,
                  eagerRuntimeModuleIds
                ]),
                eagerRuntimeModuleIds,
                watchFiles: collectWatches()
              });

              if (
                request?.purpose === "commonjs-runtime-order" &&
                this.environment?.mode !== "dev"
              ) {
                // A memoized load does not wait for the child's resolver back
                // edges. Ask the existing host resolver only about static
                // requests; only the exact internal target can prove demand.
                const targetId = request.targetId;
                const requests = getEagerModuleRequests(source);
                // Do not re-resolve other normalized edges while their
                // transforms may be waiting for this owner. Relative edges
                // and ordinary configured aliases still need the actual
                // child importer to establish the exact canonical target.
                const candidates = new Set([
                  ...(requests.includes(targetId) ? [targetId] : []),
                  ...requests.filter((specifier) => {
                    if (
                      specifier === fileId ||
                      specifier === moduleId ||
                      specifier.includes("\0")
                    )
                      return false;
                    if (
                      specifier.startsWith("./") ||
                      specifier.startsWith("../")
                    )
                      return true;
                    const absolute = isAbsolute(specifier);
                    if (
                      (!absolute && specifier.includes(":")) ||
                      ownedExtractedSidecarPath(specifier)
                    )
                      return false;
                    const alias = config.resolve.alias.find(({ find }) =>
                      matchesResolveAlias(specifier, find)
                    );
                    if (
                      !alias ||
                      alias.customResolver ||
                      nativeCssAssetAliases.has(alias)
                    )
                      return false;
                    // This is a negative active-edge check only: even a
                    // matching alias must be verified by the host below.
                    const replacement = specifier.replace(
                      typeof alias.find === "string"
                        ? alias.find
                        : new RegExp(alias.find),
                      alias.replacement
                    );
                    const proposed = normalizePath(
                      replacement.startsWith(".")
                        ? resolve(dirname(moduleId), replacement)
                        : replacement
                    );
                    // An absolute alias may reach the native resolver only
                    // for the already-known target, not another active edge.
                    return (
                      proposed !== fileId &&
                      proposed !== moduleId &&
                      (!absolute || proposed === targetId)
                    );
                  })
                ]);
                let eager = false;
                for (const specifier of candidates) {
                  const dependency = await this.resolve(specifier, moduleId, {
                    skipSelf: true
                  });
                  if (dependency?.id === targetId && !dependency.external) {
                    eager = true;
                    break;
                  }
                  if (!current()) break;
                }
                if (
                  !current() ||
                  this.getModuleInfo?.(moduleId)?.code !== source
                )
                  return { watchFiles: collectWatches(), authoringId };
                return orderReceipt(eager ? [targetId] : []);
              }

              if (
                request?.purpose === "commonjs-runtime-order" &&
                this.environment?.mode === "dev"
              ) {
                const imports =
                  loaded && "deps" in loaded && Array.isArray(loaded.deps)
                    ? loaded.deps
                    : getEagerModuleRequests(source);
                const graph = this.environment.moduleGraph;
                const child = graph.getModuleById(moduleId);
                const generation = child?.lastInvalidationTimestamp;
                const target = graph.getModuleById(request.targetId);
                let eager = false;
                if (
                  target?.id === request.targetId &&
                  child?.importedModules.has(target)
                ) {
                  const pathname = (url: string) => url.split(/[?#]/, 1)[0];
                  const targetPath = pathname(target.url);
                  const clientBase =
                    this.environment.config.consumer === "client"
                      ? config.base
                      : "/";
                  // Only client import-analysis prefixes base. Match the
                  // known graph target first and let Vite canonicalize its
                  // transport query before accepting exact node membership.
                  for (const specifier of imports) {
                    const url =
                      clientBase !== "/" &&
                      clientBase.startsWith("/") &&
                      specifier.startsWith(clientBase)
                        ? specifier.slice(clientBase.length - 1)
                        : specifier;
                    if (
                      pathname(url) === targetPath &&
                      (await graph.getModuleByUrl(url)) === target
                    ) {
                      eager = true;
                      break;
                    }
                  }
                }
                if (
                  !current() ||
                  !child ||
                  graph.getModuleById(moduleId) !== child ||
                  child.lastInvalidationTimestamp !== generation ||
                  child.transformResult?.code !== source ||
                  (eager &&
                    (graph.getModuleById(request.targetId) !== target ||
                      !target ||
                      !child.importedModules.has(target)))
                )
                  return { watchFiles: collectWatches(), authoringId };
                return orderReceipt(eager ? [request.targetId] : []);
              }

              const intrinsicReceipt = await intrinsicObserver?.validate(
                moduleId,
                source,
                async (specifier, importer) => {
                  const resolved = await this.resolve(specifier, importer, {
                    skipSelf: false
                  });
                  return resolved && !resolved.external
                    ? resolved.id
                    : undefined;
                }
              );
              if (
                (ssrRead && (!current() || !published?.())) ||
                (optimized &&
                  !viteOptimizerRequest(optimizer, moduleId)?.published)
              )
                return { watchFiles: collectWatches(), authoringId };
              const files = collectWatches();
              const version = JSON.stringify([
                key,
                rootRealpath,
                config.command,
                config.mode,
                sourceHash,
                intrinsicReceipt?.key,
                ...optimizedVersions
              ]);
              return {
                source,
                sourceHash,
                authoringId,
                version,
                ...(intrinsicReceipt
                  ? {
                      validatesPatternIntrinsicEffects: (view: {
                        source: string;
                        sourceHash: string;
                        version: string;
                      }) =>
                        view.sourceHash === sourceHash &&
                        view.version === version &&
                        (!ssrRead || published?.() === true) &&
                        intrinsicReceipt.validate(view.source)
                    }
                  : {}),
                watchFiles: files
              };
            } catch {
              // No negative result is retained across host requests. The host
              // still reports its normal load error when building the module.
              return { watchFiles: collectWatches(), authoringId };
            }
          },
          deferRuleInputs: true,
          staticCssEvalSourceProvider: {
            ...sourceProvider,

            async load(id) {
              const loaded = await sourceProvider.load(id);
              const source = loaded?.sourceText ?? loaded?.source;

              if (source !== undefined)
                observeStaticCssEvalSource(
                  loaded?.realpath ?? loaded?.resolvedFile ?? id,
                  source
                );

              return loaded;
            }
          }
        };

        let transformResult: BabelTransformResult;

        if (
          await internalCanSkipMinchoTransform({
            filename: fileId,
            source: code,
            babel: transformBabelOptions
          })
        ) {
          if (!current()) return null;

          clearGeneratedCssForOwner(fileId);
          staticCssEvalProjectEngine.refreshFile({ fileId });
          rememberRuntimeModule(id, code);

          return null;
        }

        try {
          const activeOwners = new Set(staticCssEvalOwnerStack.getStore());
          activeOwners.add(fileId);
          transformResult = await staticCssEvalOwnerStack.run(
            activeOwners,
            () =>
              tracedTransform({
                filename: fileId,
                root: rootRealpath,
                commonJsToEsm: true,
                // The dev observer can return a live closure. Run this
                // transform in its owner's process before any IPC dispatch.
                keepRuntimeSourceInProcess:
                  this.environment?.mode === "dev" &&
                  intrinsicObserver !== undefined,
                source: code,
                loader: getScriptLoader(fileId) ?? "js",
                babel: diagnostics.enabled
                  ? { ...transformBabelOptions, diagnostics: true }
                  : transformBabelOptions,

                // Vite composes this map with preceding plugin maps itself.
                sourceMaps: true
              })
          );
        } catch (error) {
          addStaticCssEvalWatchFilesForOwner(this, fileId);

          throw error;
        } finally {
          scheduleDiagnosticsFlush();
        }

        if (!current())
          return {
            code: transformResult.code,
            map: transformResult.map ?? null
          };

        const [file, cssExtract] = transformResult.result;

        if (file && cssExtract) {
          if (config.command === "build" && config.build.watch) {
            this.addWatchFile(file);
          }

          const resolvedCssPath = normalizePath(join(fileId, "..", file));
          // Direct transform hooks without a host graph have no later owner
          // to reconcile. Keep their original compiler path.
          const retained =
            devProducer || this.getModuleInfo?.(id)
              ? retainedImports(
                  transformResult.code,
                  cssExtract,
                  transformResult.parserPlugins
                )
              : undefined;

          if (
            server &&
            cssState.hasSidecar(resolvedCssPath) &&
            (cssState.getSidecar(resolvedCssPath) !== cssExtract ||
              !isDeepStrictEqual(
                cssState.getRetainedImports(resolvedCssPath),
                retained
              ) ||
              !isDeepStrictEqual(
                cssState.getSidecarParserPlugins(resolvedCssPath),
                transformResult.parserPlugins
              ))
          ) {
            invalidateViteModule(resolvedCssPath);
            invalidateViteModule(extractedSidecarModuleId(resolvedCssPath));
          }

          cssState.registerSidecar(
            fileId,
            resolvedCssPath,
            cssExtract,
            transformResult.parserPlugins,
            transformResult.ruleInputs,
            retained
          );
        }

        rememberRuntimeModule(id, transformResult.code);

        if (distChunkCss.needsResourceProofs && file && cssExtract) {
          // Save the use graph before recipe folding. CSS evaluation supplies
          // this owner's serialized exports later, without loading new modules
          // from buildEnd or retaining a transform-hook context across watches.
          const proofInput: BabelTransformResult = {
            code: transformResult.code,
            result: [file, ""]
          };

          const sidecar = normalizePath(join(fileId, "..", file));
          const compilationContext = transformBabelOptions.compilationContext;
          distChunkCss.recordResourceProof(fileId, (source) =>
            diagnostics.run(fileId, "private-resource-analysis", async () => {
              const proof = await runtimeOptimizations.transform(
                {
                  filename: fileId,
                  source: proofInput.code,
                  babel: {
                    compilationCache,
                    compilationContext,
                    privateRecipes: true,
                    optimize: { staticRecipes: false, styledComponents: false }
                  }
                },
                proofInput,
                {
                  resolve: (owner, specifier) =>
                    owner === fileId && [file, `./${file}`].includes(specifier)
                      ? { id: sidecar }
                      : null,

                  load: (moduleId) => (moduleId === sidecar ? { source } : null)
                }
              );

              return {
                uses: proof.privateRecipeUses,
                references: proof.privateResourceReferences
              };
            })
          );
        }

        if (typeof this.load === "function" && !runtimeOwners.has(id)) {
          runtimeOwners.add(id);

          try {
            transformResult = await diagnostics.run(
              fileId,
              "runtime-optimization",
              () =>
                runtimeOptimizations.transform(
                  {
                    filename: fileId,
                    source: code,
                    sourceMaps: true,
                    babel: transformBabelOptions
                  },
                  transformResult,
                  {
                    resolve: async (importerId, source, options) => {
                      const resolution = await this.resolve(
                        source,
                        importerId,
                        {
                          skipSelf: false,
                          ...(options?.kind === "require"
                            ? {
                                custom: {
                                  "node-resolve": { isRequire: true }
                                }
                              }
                            : {})
                        }
                      );
                      if (!resolution || resolution.external) return null;

                      return { id: resolution.id };
                    },

                    load: async (moduleId) => {
                      // A shared read needs the owner's final host transform.
                      // Loading its sidecar from this optimization pass would
                      // ask for that proof before we have returned the owner.
                      const sidecar = ownedExtractedSidecarPath(moduleId);
                      if (
                        sidecar &&
                        cssState.isCurrentSidecar(fileId, sidecar) &&
                        cssState.getRetainedImports(sidecar)
                      )
                        return null;

                      if (runtimeOwners.has(moduleId)) {
                        const source = runtimeModules.get(moduleId);

                        return source
                          ? {
                              source,
                              symbolicTokens: runtimeTokens.get(moduleId)
                            }
                          : null;
                      }

                      const loaded =
                        this.environment?.mode === "dev"
                          ? await this.environment.transformRequest(moduleId)
                          : await this.load({ id: moduleId });

                      const source =
                        runtimeModules.get(moduleId) ?? loaded?.code;

                      return source
                        ? {
                            source,
                            symbolicTokens: runtimeTokens.get(moduleId)
                          }
                        : null;
                    }
                  }
                )
            );
          } finally {
            runtimeOwners.delete(id);
          }
        }

        const {
          code: transformedCode,
          map,
          jsxCssPropTransformed,
          commonJsTransformed,
          staticCssEval
        } = transformResult;

        if (!current()) return { code: transformedCode, map: map ?? null };

        refreshStaticCssEvalProjectEngineFromAdapterResult(
          fileId,
          staticCssEval,
          transformResult.runtimeOptimized
        );
        addStaticCssEvalWatchFilesForOwner(this, fileId);

        const extracted = cssExtract && file;
        if (!extracted) clearGeneratedCssForOwner(fileId);
        // A registered CommonJS callback may only emit CSS in its caller.
        // Its own Mincho conversion still needs an input/output receipt.
        if (!extracted && !commonJsTransformed) {
          if (
            transformResult.runtimeOptimized ||
            (babelOptions?.jsxCssProp && jsxCssPropTransformed === true)
          )
            return { code: transformedCode, map: map ?? null };
          return null;
        }

        const styleInputs = [...(transformResult.orderedStyleInputs ?? [])];
        extractedProducers.set(devProducer ?? styleInputs, {
          id,
          input: code,
          output: transformedCode
        });
        return {
          code: transformedCode,
          map: map ?? null,
          meta: { minchoOrderedStyleInputs: styleInputs }
        };
      }

      return null;
    },

    renderStart(outputOptions) {
      if (
        config.command === "build" &&
        config.build.lib &&
        (outputOptions.format === "es" || outputOptions.format === "cjs")
      ) {
        libraryCssLinker(outputOptions);
      }
    },

    outputOptions(options) {
      return cssSharing.outputOptions(options);
    },

    renderChunk: {
      order: "post" as "pre" | "post",

      async handler(code, chunk, outputOptions, meta) {
        if (distChunkCss.enabled) {
          await distChunkCss.render(this, chunk, outputOptions, meta.chunks);

          return null;
        }

        await cssSharing.renderChunk(chunk, meta.chunks);

        if (
          config.command !== "build" ||
          !config.build.lib ||
          (outputOptions.format !== "es" && outputOptions.format !== "cjs")
        )
          return null;

        const linker = libraryCssLinker(outputOptions);

        try {
          let ancestorStyleSpecifiers: string[] = [];
          let hasOwnCss = false;

          const chunkMode =
            config.build.cssCodeSplit && libraryCssMode() === "chunk";

          if (chunkMode || chunk.isEntry || chunk.isDynamicEntry) {
            const contract = collectLibraryCssSidecarContract(
              chunk,
              meta.chunks,
              this.getModuleInfo,
              chunkMode
            );

            hasOwnCss = contract.hasOwnCss;

            const analyzed =
              contract.graphModuleIds.length > 0
                ? await graphAnalysis.analyze({
                    generation: graphGeneration,
                    moduleIds: contract.graphModuleIds
                  })
                : undefined;

            ancestorStyleSpecifiers = [
              ...new Set([
                ...(analyzed?.styleSpecifiers ?? []),
                ...contract.ancestorStyleSpecifiers
              ])
            ];

            const resolvedAncestors = await Promise.all(
              ancestorStyleSpecifiers.map((specifier) =>
                this.resolve(specifier, chunk.facadeModuleId ?? undefined, {
                  skipSelf: true
                })
              )
            );

            for (const [index, resolved] of resolvedAncestors.entries()) {
              if (resolved === null)
                throw new Error(
                  `[mincho-css-vite] Library CSS sidecar ${ancestorStyleSpecifiers[index]} required by entry chunk ${chunk.fileName} is not exported by its package`
                );
            }
          }

          return await linker.renderChunk({
            clientDirective: _options?.libraryRsc
              ? await libraryRsc.clientDirective(chunk, this, meta.chunks)
              : false,
            code,
            chunk,
            chunks: meta.chunks,
            format: outputOptions.format,
            ancestorStyleSpecifiers,
            hasOwnCss,
            parse: this.parse?.bind(this)
          });
        } catch (error) {
          linker.abort(
            error instanceof Error ? error : new Error(String(error))
          );

          throw error;
        }
      }
    },
    augmentChunkHash: {
      order: "pre",

      handler() {
        if (distChunkCss.enabled && distChunkCss.chunks)
          cssSharing.reorder(distChunkCss.chunks);

        return undefined;
      }
    },
    generateBundle: {
      order: "post",

      async handler(outputOptions, bundle) {
        await diagnostics.run(config.root, "input-validation", async () =>
          compilationCache?.end()
        );

        // Vite owns final asset naming, hashing and source-map composition.
        const directory = resolve(
          config.root,
          outputOptions.dir ??
            (outputOptions.file
              ? dirname(outputOptions.file)
              : (config.build.outDir ?? "dist"))
        );

        let validatedUnsplitCss = validatedUnsplitCssByDirectory.get(directory);

        if (!validatedUnsplitCss) {
          validatedUnsplitCss = new Set();
          validatedUnsplitCssByDirectory.set(directory, validatedUnsplitCss);
        }

        outputLinkers
          .get(outputOptions)
          ?.validateBundle(bundle, { validatedUnsplitCss });
        outputLinkers.delete(outputOptions);

        const ssrManifest = _options?.appCss?.ssrManifest;

        let finalCssManifest:
          import("./ssr.js").MinchoSsrCssManifest | undefined;
        if (
          (ssrManifest || _options?.appCss?.themes) &&
          !config.build.ssr &&
          !config.build.lib
        )
          finalCssManifest = await emitSsrCssManifest(
            this,
            config,
            bundle,
            typeof ssrManifest === "string"
              ? ssrManifest
              : ".vite/mincho-css-manifest.json",
            _options?.appCss?.routes,
            (manifest) => appThemes.attach(this, manifest, bundle)
          );
        if (
          diagnostics.enabled &&
          (_options?.diagnostics?.json || _options?.diagnostics?.trace)
        )
          diagnostics.record(
            config.root,
            "bundle-size-final",
            measureOutputBundle(
              bundle,
              finalCssManifest,
              config.build.cssCodeSplit
            )
          );
      }
    },

    async buildEnd(error) {
      if (error) {
        compilationCache?.clear();
      } else {
        // Watch transforms may reuse cached owners or leave old files unreachable.
        // Only the completed build graph can distinguish those two cases.
        if (config.command === "build") {
          for (const owner of this.getModuleIds()) {
            const info = this.getModuleInfo?.(owner);
            const inputs: string[] | undefined =
              info?.meta?.minchoOrderedStyleInputs;
            if (!inputs?.length) continue;
            if (!info?.isEntry)
              throw new Error(
                `Cannot safely extract ordered style in ${owner}: host did not select the proved entry.`
              );
            const allowed = new Set([owner, ...inputs]);
            for (const id of allowed) {
              const module = this.getModuleInfo(id);
              if (
                !module ||
                (id !== owner && module.isEntry) ||
                module.dynamicImporters.length ||
                module.importers.some((importer) => !allowed.has(importer))
              ) {
                throw new Error(
                  `Cannot safely extract ordered style in ${owner}: additional or unknown importer of ${id}.`
                );
              }
            }
          }
          const liveOwners = new Set(
            Array.from(this.getModuleIds(), (id) =>
              normalizeStaticCssEvalFileId(id, rootRealpath)
            )
          );

          for (const owner of ownerScopes.keys()) {
            if (!liveOwners.has(owner)) clearScopeOwnership(owner);
          }

          for (const owners of scopeOwners.values()) {
            const origins = Array.from(owners.values());
            const first = origins[0];
            const conflict = origins.find(
              (candidate) => candidate.origin !== first?.origin
            );

            if (first && conflict)
              throw ambiguousCssScope(first.scope, [
                first.origin,
                conflict.origin
              ]);
          }
        }

        distChunkCss.setColorThemes(await appThemes.colorContract(this));
        await distChunkCss.plan(
          this,
          cssSharing.needsPreview ? cssSharing.recordArtifact : undefined
        );

        return cssSharing.plan(this);
      }
    },

    renderError(error) {
      cssSharing.abort();
      abortOutputLinkers(error ?? new Error("Vite rendering failed"));
    },

    hotUpdate(context) {
      return [
        ...new Set([
          ...context.modules,
          ...packageScopeTargets(context.file, this.environment.moduleGraph)
            .modules
        ])
      ];
    },

    watchChange(id, change?: { event: "create" | "update" | "delete" }) {
      const fileId = normalizeStaticCssEvalFileId(id, rootRealpath);
      const graph =
        this.environment?.mode === "dev"
          ? this.environment.moduleGraph
          : undefined;
      const { owners, modules } = packageScopeTargets(id, graph);

      // watchChange runs with HMR off too. With HMR on, requests may read the
      // new manifest before hotUpdate runs, so this hook owns the generation change.
      observedProviderSources.delete(fileId);
      observedTransformInputs.delete(fileId);
      // Runtime provenance also loads ordinary dependencies through Vite.
      // Discard their host output along with the dependent extraction cache.
      invalidateViteModule(fileId);
      // A manifest can also reach a watched owner through a regular import.
      const visited = new Set<string>();
      invalidateStaticCssEvalDependency(
        fileId,
        change?.event === "delete",
        visited
      );
      for (const owner of owners)
        invalidateStaticCssEvalDependency(owner, false, visited);
      for (const module of modules) graph?.invalidateModule(module);
      runtimeOptimizations.clear();
      forgetRuntimeModule(id);
    },

    async closeBundle() {
      cancelDiagnosticsFlush();
      diagnosticsClosed = true;
      transformEpoch = Symbol("closed");
      packageScopeWatches.clear();
      pendingPackageScopeWatches.clear();
      failedPackageScopeWatches.clear();
      attributedCssRoutes.clear();

      try {
        await diagnostics.flush(config.root);
      } finally {
        abortOutputLinkers(new Error("Vite bundle closed"));

        if (!config.build.watch) {
          scopeOwners.clear();
          ownerScopes.clear();
          devScopeOwners.clear();
          distChunkCss.clear();
          await execution.close();
          compilationCache?.clear();
          releaseAnalysis();
          observedProviderSources.clear();
          observedTransformInputs.clear();
          ownerVersions.clear();
          ownerRequests.clear();
          runtimeOptimizations.clear();
          clearRuntimeModules();
          graphAnalysisClosed = true;
          await graphAnalysis.close();
        }
      }
    },

    async closeWatcher() {
      cancelDiagnosticsFlush();
      diagnosticsClosed = true;
      transformEpoch = Symbol("closed");
      packageScopeWatches.clear();
      pendingPackageScopeWatches.clear();
      failedPackageScopeWatches.clear();
      attributedCssRoutes.clear();
      scopeOwners.clear();
      ownerScopes.clear();
      devScopeOwners.clear();
      distChunkCss.clear();
      await execution.close();
      compilationCache?.clear();
      releaseAnalysis();
      observedProviderSources.clear();
      observedTransformInputs.clear();
      cachedImports.clear();
      publishedBuildInputs.clear();
      ownerVersions.clear();
      ownerRequests.clear();
      runtimeOptimizations.clear();
      clearRuntimeModules();

      try {
        await diagnostics.flush(config.root);
      } finally {
        abortOutputLinkers(new Error("Vite watcher closed"));
        graphAnalysisClosed = true;
        await graphAnalysis.close();
      }
    }
  } satisfies Plugin;

  async function runRequest<T>(
    file: string,
    phase: string,
    operation: () => Promise<T>
  ): Promise<T> {
    sharedAnalysis?.owners.add(analysisOwner);

    try {
      return await diagnostics.run(file, phase, () =>
        compilationCache ? compilationCache.withInputs(operation) : operation()
      );
    } finally {
      scheduleDiagnosticsFlush();
    }
  }

  const transform = plugin.transform;
  plugin.transform = function (
    this: Rollup.TransformPluginContext,
    code: string,
    id: string
  ) {
    const moduleData = cssState.getModuleData(id);
    const owner =
      moduleData?.mainFilePath ??
      normalizeStaticCssEvalFileId(id, rootRealpath);

    const publication: CssPublication = {};

    return runRequest(id, "transform-request", () =>
      cssPublication.run(publication, () => transform.call(this, code, id))
    )
      .then((result) => {
        if (publication.current && !publication.current()) {
          if (
            !publication.rolledBack &&
            (publication.publish || moduleData?.kind === "loaded-sidecar")
          ) {
            // An obsolete build has no caller to retry. Discard its output;
            // a live request in the same generation must never fall through
            // to the original sidecar or an uncommitted stylesheet import.
            if (
              publication.buildEpoch !== undefined &&
              publication.buildEpoch !== transformEpoch
            )
              return null;
            throw new Error(
              "[mincho] CSS publication inputs changed before commit; retry the request."
            );
          }
          return result;
        }

        publication.publish?.();

        if (publication.publish) scheduleDiagnosticsFlush();

        return result;
      })
      .catch((error) => {
        // Input validation can fail before Vite delivers a watch event.
        // Retain this request's new manifests before clearing or releasing it.
        publication.retainFailedManifestWatches?.();
        if (publication.current?.()) clearGeneratedCssForOwner(owner, true);

        throw error;
      })
      .finally(() => publication.releaseManifestWatches?.());
  };

  const load = plugin.load;
  plugin.load = function (this: PluginContext, id: string) {
    return runRequest(id, "load-request", () => load.call(this, id));
  };

  return {
    plugin,
    processedCssGuard,
    directCssGuard,
    captureLoadedOriginFreeCss,
    resolvePublishedAsset
  };
}

let collectDefineRulesPresetViteRegistrySource:
  ((source: string) => void) | undefined;

async function processDefineRulesPresetViteFile(
  options: Parameters<typeof internalProcessManagedRegistryFile>[0]
): Promise<Awaited<ReturnType<typeof internalProcessManagedRegistryFile>>> {
  const result = await runDefineRulesPresetRegistryStep(() =>
    internalProcessManagedRegistryFile(options)
  );

  collectDefineRulesPresetViteRegistrySource?.(result.source);

  return result;
}

// == Tests ====================================================================
// Ignore errors when compiling to CommonJS.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
if (import.meta.vitest) {
  // Watch fixtures deliberately include partial metadata from legacy providers.
  // Keep that compatibility cast at the fixture boundary, outside production code.
  function createBabelTransformFixture(
    result: Omit<BabelTransformResult, "staticCssEval"> & {
      staticCssEval?: StaticCssEvalMetadata;
    }
  ): BabelTransformResult {
    return result as BabelTransformResult;
  }

  // Lightweight test fixtures; production hooks use Vite and Rollup types.
  interface Module {
    id?: string;
    lastHMRTimestamp?: number;
    lastInvalidationTimestamp?: number;
  }

  // Define local interfaces instead of importing directly from Vite
  interface ViteDevServer {
    watcher?: {
      add(file: string): void;
    };
    moduleGraph: {
      getModuleById(id: string): Module | undefined;

      getModulesByFile?(file: string): Set<Module> | undefined;

      idToModuleMap?: Map<string, Module>;

      invalidateModule(module: Module): void;
    };
    pluginContainer?: {
      load(id: string): Promise<string | { code: string } | null>;

      transform(code: string, id: string): Promise<{ code: string } | null>;
    };
  }

  interface ResolvedConfig {
    root: string;
    command: string;
    mode: string;
    build: {
      cssCodeSplit?: boolean;
      lib?:
        | {
            cssFileName?: string;
            entry?:
              string | readonly string[] | Readonly<Record<string, string>>;
          }
        | false;
      watch: unknown;
    };
  }

  type OutputBundleItem =
    | {
        code: string;
        facadeModuleId: string | null;
        fileName: string;
        dynamicImports?: readonly string[];
        imports?: readonly string[];
        isEntry: boolean;
        moduleIds?: readonly string[];
        type: "chunk";
        viteMetadata?: {
          importedCss: ReadonlySet<string>;
        };
      }
    | {
        fileName: string;
        names?: readonly string[];
        originalFileNames?: readonly string[];
        type: "asset";
      };

  interface OutputPluginContext {
    getModuleInfo: (id: string) => { importedIds: readonly string[] } | null;
    resolve: (
      source: string,
      importer?: string,
      options?: { skipSelf?: boolean }
    ) => Promise<{ id: string } | null>;
  }

  interface LoadedModule {
    code: string | null;
    importedIdResolutions?: readonly {
      id: string;
      external?: boolean | "absolute" | "relative";
    }[];
  }

  interface PluginContext {
    addWatchFile: (id: string) => void;
    load?: (options: {
      id: string;
      resolveDependencies?: boolean;
    }) => Promise<LoadedModule | null> | LoadedModule | null;
    resolve?: (
      source: string,
      importer?: string,
      options?: { skipSelf?: boolean }
    ) =>
      | Promise<{
          id: string;
          external?: boolean | "absolute" | "relative";
        } | null>
      | { id: string; external?: boolean | "absolute" | "relative" }
      | null;
  }

  // Simplified Plugin interface with only what we need
  interface Plugin {
    name: string;
    watchChange?: (
      this: {
        environment: { mode: "dev"; moduleGraph: ViteDevServer["moduleGraph"] };
      },
      file: string,
      change: { event: "update" }
    ) => void;
    hotUpdate?: (
      this: { environment: { moduleGraph: ViteDevServer["moduleGraph"] } },
      context: { file: string; modules: Module[] }
    ) => Module[];
    enforce?: "pre" | "post";
    buildStart?: {
      order: "post";
      sequential: true;
      handler: (this: PluginContext) => void | Promise<void>;
    };
    configureServer?: (server: ViteDevServer) => void;
    configResolved?: (config: ResolvedConfig) => void | Promise<void>;
    resolveId?: (id: string, importer?: string) => string | undefined;
    load?: (id: string) => string | null | Promise<string | null>;
    transform?: (
      code: string,
      id: string
    ) =>
      | string
      | null
      | { code: string; map?: string }
      | Promise<string | null | { code: string; map?: string }>;
    closeBundle?: () => Promise<void>;
    closeWatcher?: () => Promise<void>;
    renderChunk?: {
      order: "post";
      handler: (
        this: OutputPluginContext,
        code: string,
        chunk: Extract<OutputBundleItem, { type: "chunk" }>,
        options: { format: string },
        meta: {
          chunks: Record<string, Extract<OutputBundleItem, { type: "chunk" }>>;
        }
      ) => Promise<{ code: string; map?: unknown } | null>;
    };
    generateBundle?: {
      order: "post";
      handler: (
        this: OutputPluginContext,
        options: { format: string },
        bundle: Record<string, OutputBundleItem>
      ) => void | Promise<void>;
    };
  }

  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
  const { afterEach, beforeAll, describe, expect, it, vi } = import.meta.vitest;

  it.each([
    ".a { color: red; padding: 4px; display: flex; }",
    ".a { grid-template-columns: repeat(2, minmax(0, 1fr)); }",
    ".a { grid-auto-rows: fit-content(40px); }",
    ".a { background-image: linear-gradient(red, blue); }",
    ".a { background-image: repeating-radial-gradient(red 0px, blue 5px), none; }",
    "@media (min-width: 1px) { .a { width: calc(100% - 2px); color: rgb(1 2 3); } }"
  ])("accepts origin-independent native CSS text: %s", (source: string) => {
    expect(isOriginIndependentCss(source)).toBe(true);
  });
  it.each([
    '.a { background: url("./image.svg"); }',
    ".a { grid-template-rows: repeat(2, var(--track)); }",
    ".a { color: repeat(2, 1fr); }",
    String.raw`.a { background: u\72l("./image.svg"); }`,
    '@import "./theme.css";',
    '.a { background-image: image-set("./image.svg" 1x); }',
    '.a { background-image: -webkit-image-set("./image.svg" 1x); }',
    '.a { background-image: image("./image.svg"); }',
    '.a { background-image: linear-gradient(red, blue), url("./image.svg"); }',
    ".a { background-image: linear-gradient(red, var(--stop)); }",
    ".a { background-image: linear-gradient(to zebra, red, blue); }",
    ".a { color: linear-gradient(red, blue); }",
    ".a { color: unknown-function(red); }",
    '.a { --asset: url("./image.svg"); background: var(--asset); }',
    ".a { unknown-property: red; }",
    ".a { color: red; broken }"
  ])("rejects unproved origin-independent CSS text: %s", (source: string) => {
    expect(isOriginIndependentCss(source)).toBe(false);
  });

  const DEFINE_RULES_PRESET_SCHEMA = "mincho.defineRulesPreset";
  const explicitProviderSidecarImport =
    'import "@mincho-js-proof/define-rules-preset/shared-component.css";';

  type DefineRulesPresetSerializationCase = {
    caseId: string;
    expectedEvaluation: "serialized" | "not-serialized";
    expectedRegistryInstances: number;
    expectedSourceSnippets: readonly string[];
    relativePath: string;
  };

  type DefineRulesPresetSerializationFixtureCase =
    DefineRulesPresetSerializationCase & {
      fixturePath: string;
    };

  type DefineRulesPresetRegistryResult = Awaited<
    ReturnType<typeof internalProcessManagedRegistryFile>
  >;

  type DefineRulesPresetSerializationPaths = {
    packageDiamond: string;
    providerDistModule: string;
    providerRoot: string;
    providerSidecarCss: string;
    viteConsumerEntry: string;
    viteConsumerRoot: string;
  };

  type DefineRulesPresetSerializationManifest = {
    DEFINE_RULES_PRESET_SERIALIZATION_PATHS: DefineRulesPresetSerializationPaths;
    DEFINE_RULES_PRESET_SERIALIZATION_REGISTRY_MATRIX_CASES: readonly DefineRulesPresetSerializationCase[];
    createDefineRulesPresetSerializationFixturePath: (
      relativePath: string
    ) => string;
  };

  let providerDistModulePath: string;
  let providerRootFixturePath: string;
  let providerSidecarCssPath: string;
  let registryFixtureMatrixCases: DefineRulesPresetSerializationFixtureCase[] =
    [];

  let serializedRegistryFixtureCases: DefineRulesPresetSerializationFixtureCase[] =
    [];

  let viteConsumerEntryPath: string;
  let viteConsumerRootPath: string;
  const sharedComponentRuntimeForbiddenPatterns = [
    /mincho\.defineRulesPreset/,
    /rootNodeId\s*:/,
    /["']?nodes["']?\s*:/,
    /["']?origin["']?\s*:/,
    /["']?parents["']?\s*:/,
    /["']?condition["']?\s*:/,
    /["']?property["']?\s*:/,
    /["']?cacheKey["']?\s*:/,
    /createDefineRulesCssRuntime/,
    /createDefineRulesCxRuntime/,
    /["']?classWrites["']?\s*:/
  ];

  function getDefineRulesPresetSerializationManifestUrl(): string {
    return new URL(
      "../../integration/src/__fixtures__/defineRules-preset-serialization/manifest.ts",
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
      import.meta.url
    ).href;
  }

  function createViteFixtureCacheRoot(): string {
    return join(
      fileURLToPath(
        new URL(
          "..",
          // eslint-disable-next-line @typescript-eslint/ban-ts-comment
          // @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
          import.meta.url
        )
      ),
      ".cache"
    );
  }

  async function loadDefineRulesPresetSerializationManifest(): Promise<DefineRulesPresetSerializationManifest> {
    return (await import(
      getDefineRulesPresetSerializationManifestUrl()
    )) as DefineRulesPresetSerializationManifest;
  }

  function createFixtureMatrixCases(
    fixtureCases: readonly DefineRulesPresetSerializationCase[],
    createFixturePath: (relativePath: string) => string
  ): DefineRulesPresetSerializationFixtureCase[] {
    return fixtureCases.map((fixtureCase) => ({
      ...fixtureCase,
      fixturePath: createFixturePath(fixtureCase.relativePath)
    }));
  }

  function initializeDefineRulesPresetSerializationFixtures(
    manifest: DefineRulesPresetSerializationManifest
  ): void {
    const {
      DEFINE_RULES_PRESET_SERIALIZATION_PATHS,
      DEFINE_RULES_PRESET_SERIALIZATION_REGISTRY_MATRIX_CASES,
      createDefineRulesPresetSerializationFixturePath
    } = manifest;

    viteConsumerRootPath = createDefineRulesPresetSerializationFixturePath(
      DEFINE_RULES_PRESET_SERIALIZATION_PATHS.viteConsumerRoot
    );
    viteConsumerEntryPath = createDefineRulesPresetSerializationFixturePath(
      DEFINE_RULES_PRESET_SERIALIZATION_PATHS.viteConsumerEntry
    );
    providerRootFixturePath = createDefineRulesPresetSerializationFixturePath(
      DEFINE_RULES_PRESET_SERIALIZATION_PATHS.providerRoot
    );
    providerDistModulePath = createDefineRulesPresetSerializationFixturePath(
      DEFINE_RULES_PRESET_SERIALIZATION_PATHS.providerDistModule
    );
    providerSidecarCssPath = createDefineRulesPresetSerializationFixturePath(
      DEFINE_RULES_PRESET_SERIALIZATION_PATHS.providerSidecarCss
    );
    registryFixtureMatrixCases = createFixtureMatrixCases(
      DEFINE_RULES_PRESET_SERIALIZATION_REGISTRY_MATRIX_CASES,
      createDefineRulesPresetSerializationFixturePath
    );
    serializedRegistryFixtureCases = registryFixtureMatrixCases.filter(
      (fixtureCase) => fixtureCase.expectedEvaluation === "serialized"
    );
  }

  beforeAll(async () => {
    initializeDefineRulesPresetSerializationFixtures(
      await loadDefineRulesPresetSerializationManifest()
    );
  });

  function readFixtureSource(filePath: string): string {
    return fs.readFileSync(filePath, "utf8");
  }

  function getSharedComponentPackageRoot(): string {
    return resolve(
      dirname(fileURLToPath(getDefineRulesPresetSerializationManifestUrl())),
      "../../../../..",
      "examples/shared-component"
    );
  }

  function expectSharedComponentRuntimeChunkToOmitAuthoringGraph(
    source: string
  ): void {
    for (const pattern of sharedComponentRuntimeForbiddenPatterns) {
      expect(source).not.toMatch(pattern);
    }
  }

  function expectSharedComponentPresetChunkToContainAuthoringGraph(
    source: string
  ): void {
    expect(source).toMatch(/mincho\.defineRulesPreset/);
    expect(source).toMatch(/["']?version["']?\s*:\s*5/);
    expect(source).toMatch(/rootNodeId\s*:/);
    expect(source).toMatch(/["']?origin["']?\s*:/);
    expect(source).toMatch(/["']?parents["']?\s*:/);
    expect(source).toMatch(/["']?property["']?\s*:/);
    expect(source).toMatch(/["']?classWrites["']?\s*:/);
  }

  async function getTypeScriptDiagnostics(
    entryPath: string
  ): Promise<string[]> {
    const ts = await import("typescript");
    const options: import("typescript").CompilerOptions = {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      moduleDetection: ts.ModuleDetectionKind.Force,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      noEmit: true,
      skipLibCheck: true,
      strict: true,
      target: ts.ScriptTarget.ES2020
    };

    const program = ts.createProgram(
      [entryPath],
      options,
      ts.createCompilerHost(options)
    );

    return ts
      .getPreEmitDiagnostics(program)
      .map((diagnostic) =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")
      );
  }

  async function buildSharedComponentPackage(outDir: string): Promise<void> {
    const { execFile } = await import("node:child_process");
    const yarnBinary = process.platform === "win32" ? "yarn.cmd" : "yarn";

    await new Promise<void>((resolveCommand, rejectCommand) => {
      execFile(
        yarnBinary,
        ["run", "-T", "vite", "build", "--outDir", outDir, "--emptyOutDir"],
        { cwd: getSharedComponentPackageRoot() },
        (error, stdout, stderr) => {
          if (error != null) {
            rejectCommand(
              new Error(`shared-component build failed\n${stdout}\n${stderr}`)
            );

            return;
          }

          resolveCommand();
        }
      );
    });
  }

  function normalizeFixtureSourceWhitespace(source: string): string {
    return source.replace(/\s+/g, " ").trim();
  }

  function expectSourceToContainSnippet(source: string, snippet: string): void {
    expect(normalizeFixtureSourceWhitespace(source)).toContain(
      normalizeFixtureSourceWhitespace(snippet)
    );
  }

  function createEmptyRegistrySession(): DefineRulesPresetRegistryResult["registrySession"] {
    return {
      instances: [],
      nextRegistrationIndex: 0,
      nextRegistrationIndexByFileScope: {}
    };
  }

  function createRegistryResult(
    source: string
  ): DefineRulesPresetRegistryResult {
    return {
      ancestorStyleSpecifiers: [],
      source,
      registrySession: createEmptyRegistrySession()
    };
  }

  function createV5PresetBuildSource(className: string): string {
    return `
      export const preset = {
        schema: "${DEFINE_RULES_PRESET_SCHEMA}",
        version: 5,
        rootNodeId: "7bdcbcb5d53d00a313df32a0aa01b07a9f1c299742bfe4e0dfb9a3544db4f3e1",
        nodes: [{
          nodeId: "7bdcbcb5d53d00a313df32a0aa01b07a9f1c299742bfe4e0dfb9a3544db4f3e1",
          origin: "@mincho-js/vite:src/extracted_rules.css.ts#defineRules:0",
          contentHash: "b7ba039d454a3d92b5c99cb091a5aee8f2d6d4fa7b8ed77baa0e34010b42e9d5",
          parents: [],
          atoms: [{
            atomId: "2e3cc161ee1f1f087d413e5bb2e94d565e4ef4da65e41666af84ee05a57948db",
            cacheKey: "shared",
            className: "${className}",
            condition: {
              layer: null,
              supports: null,
              media: null,
              container: null,
              selector: "&"
            },
            property: "background"
          }]
        }]
      };
      export const shared = "${className}";
    `;
  }

  function expectSourceToContainV5PresetArtifact(source: string): void {
    expect(source).toMatch(
      new RegExp(
        `["']?schema["']?\\s*:\\s*["']${escapeRegExp(DEFINE_RULES_PRESET_SCHEMA)}["']`
      )
    );
    expect(source).toMatch(/["']?version["']?\s*:\s*5/);
    expect(source).toMatch(/["']?rootNodeId["']?\s*:\s*["'][a-f0-9]{64}["']/);
    expect(source).toMatch(/["']?nodes["']?\s*:\s*\[/);
    expect(source).toMatch(/["']?origin["']?\s*:\s*["'][^"']+#defineRules:\d+/);
    expect(source).toMatch(/["']?atoms["']?\s*:\s*\[/);

    expectSourceV5PresetArtifactToOmitRuntimeFields(source);
  }

  function expectSourceToContainV5RuntimePresetSeed(source: string): void {
    expect(source).toMatch(
      new RegExp(
        `["']?schema["']?\\s*:\\s*["']${escapeRegExp(DEFINE_RULES_PRESET_SCHEMA)}["']`
      )
    );
    expect(source).toMatch(/["']?version["']?\s*:\s*5/);
  }

  function expectSourceV5PresetArtifactToOmitRuntimeFields(
    source: string
  ): void {
    const artifactSource = extractV5PresetArtifactSource(source);

    expect(artifactSource).not.toMatch(/["']?classNameByCache["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?writeKeyByCacheKey["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?conditionById["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?propertyById["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?writeKeyById["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?registeredSegments["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?segmentCache["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?fullResultCache["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?atomicClassByClassName["']?\s*:/);
    expect(artifactSource).not.toMatch(/["']?cx["']?\s*:/);
  }

  function extractV5PresetArtifactSource(source: string): string {
    const schemaMatch = source.match(
      new RegExp(
        `["']?schema["']?\\s*:\\s*["']${escapeRegExp(DEFINE_RULES_PRESET_SCHEMA)}["']`
      )
    );
    if (schemaMatch?.index == null) {
      throw new Error("Expected defineRules preset schema in source");
    }

    const artifactStart = source.lastIndexOf("{", schemaMatch.index);
    if (artifactStart === -1) {
      throw new Error("Expected defineRules preset artifact object in source");
    }

    let depth = 0;

    for (let index = artifactStart; index < source.length; index += 1) {
      const char = source[index];

      if (char === "{") depth += 1;
      if (char === "}") depth -= 1;

      if (depth === 0) {
        return source.slice(artifactStart, index + 1);
      }
    }

    throw new Error("Expected defineRules preset artifact object to close");
  }

  function countV5PresetArtifacts(source: string): number {
    return Array.from(
      source.matchAll(
        new RegExp(
          `["']?schema["']?\\s*:\\s*["']${escapeRegExp(DEFINE_RULES_PRESET_SCHEMA)}["']`,
          "g"
        )
      )
    ).length;
  }

  function expectSourceToContainPopulatedPresetAtom(source: string): void {
    expect(source).toMatch(/["']?className["']?\s*:\s*["'][^"']+["']/);
  }

  function expectSourceToContainPresetAtomClassName(
    source: string,
    className: string
  ): void {
    expectSourceToContainV5PresetArtifact(source);

    for (const atomClassName of splitClassNames(className).filter(
      (token) => !isSegmentMarker(token)
    )) {
      expect(source).toMatch(
        new RegExp(
          `["']?className["']?\\s*:\\s*["']${escapeRegExp(atomClassName)}["']`
        )
      );
    }
  }

  function createLivePresetSmokeEntrySource(): string {
    return `
      import { css as vanillaCss, defineRules } from "@mincho-js/css";

      export const { css: presetCss, preset } = defineRules({
        debugId: "vite-build-smoke",
        properties: {
          background: true
        }
      });
      export const fillBlue = vanillaCss([
        presetCss({ background: "blue" })
      ]);
    `;
  }

  async function createLivePresetSmokeFixture(prefix: string) {
    const cacheRoot = createViteFixtureCacheRoot();
    await fs.promises.mkdir(cacheRoot, { recursive: true });

    const root = await fs.promises.mkdtemp(join(cacheRoot, prefix));
    const srcRoot = join(root, "src");
    const entryPath = join(srcRoot, "entry.ts");
    await fs.promises.mkdir(srcRoot, { recursive: true });
    await fs.promises.writeFile(entryPath, createLivePresetSmokeEntrySource());

    return {
      entryPath,
      root
    };
  }

  function createRealRegistryBuildEntrySource(
    fixtureCase: DefineRulesPresetSerializationFixtureCase,
    _fixtureSource: string
  ): string {
    if (fixtureCase.caseId === "registry-helper-wrapped-executed") {
      return `
        import { css, defineRules } from "@mincho-js/css";
        function createPresetOwner() {
          return defineRules({ properties: { color: true, display: true } });
        }
        const presetOwner = createPresetOwner();
        export const { css: presetCss, preset } = presetOwner;
        export const shared = presetCss({ color: "rebeccapurple", display: "flex" });
        export const __registryBuildMarker = css([shared]);
        export const __registryBuildPresetArtifact = JSON.stringify(preset);
      `;
    }

    if (fixtureCase.caseId === "registry-iife-executed") {
      return `
        import { css, defineRules } from "@mincho-js/css";
        const presetOwner = (() => defineRules({ properties: { color: true, display: true } }))();
        export const { css: presetCss, preset } = presetOwner;
        export const shared = presetCss({ color: "rebeccapurple", display: "flex" });
        export const __registryBuildMarker = css([shared]);
        export const __registryBuildPresetArtifact = JSON.stringify(preset);
      `;
    }

    if (fixtureCase.caseId === "registry-nested-function-executed") {
      return `
        import { css, defineRules } from "@mincho-js/css";
        function createPresetOwner() {
          return defineRules({ properties: { color: true, display: true } });
        }
        const presetOwner = createPresetOwner();
        export const { css: presetCss, preset } = presetOwner;
        export const shared = presetCss({ color: "rebeccapurple", display: "flex" });
        export const __registryBuildMarker = css([shared]);
        export const __registryBuildPresetArtifact = JSON.stringify(preset);
      `;
    }

    if (fixtureCase.caseId === "registry-multiple-instances") {
      return `
        import { css, defineRules } from "@mincho-js/css";
        const primaryPresetOwner = defineRules({ properties: { color: true, display: true } });
        const secondaryPresetOwner = defineRules({ properties: { padding: true, margin: true } });
        export const { css: primaryCss, preset: primaryPreset } = primaryPresetOwner;
        export const secondaryPreset = secondaryPresetOwner.preset;
        export const shared = primaryCss({ color: "rebeccapurple", display: "flex" });
        export const secondaryShared = secondaryPresetOwner.css({ padding: 17, margin: 7 });
        export const __registryBuildMarker = css([shared, secondaryShared]);
        export const __registryBuildPresetArtifacts = [
          JSON.stringify(primaryPreset),
          JSON.stringify(secondaryPreset)
        ];
      `;
    }

    if (fixtureCase.caseId === "registry-imported-helper-executed") {
      return `
        import { css } from "@mincho-js/css";
        import { createPresetOwner } from "./helper";
        const presetOwner = createPresetOwner();
        export const { css: presetCss, preset } = presetOwner;
        export const shared = presetCss({ color: "rebeccapurple", display: "flex" });
        export const __registryBuildMarker = css([shared]);
        export const __registryBuildPresetArtifact = JSON.stringify(preset);
      `;
    }

    return _fixtureSource;
  }

  async function createRealViteRegistryFixture(
    fixtureCase: DefineRulesPresetSerializationFixtureCase
  ) {
    const cacheRoot = createViteFixtureCacheRoot();
    await fs.promises.mkdir(cacheRoot, { recursive: true });

    const root = await fs.promises.mkdtemp(
      join(cacheRoot, `${fixtureCase.caseId}-`)
    );

    const srcRoot = join(root, "src");
    await fs.promises.cp(dirname(fixtureCase.fixturePath), srcRoot, {
      recursive: true
    });

    const fixtureSource = await fs.promises.readFile(
      join(srcRoot, "index.css.ts"),
      "utf8"
    );

    const entrySource = createRealRegistryBuildEntrySource(
      fixtureCase,
      fixtureSource
    );

    const entryPath = join(srcRoot, "entry.ts");
    await fs.promises.writeFile(entryPath, entrySource);

    return {
      entryPath,
      root
    };
  }

  async function buildRealViteRegistryFixture(
    fixtureCase: DefineRulesPresetSerializationFixtureCase
  ) {
    const { build } = await import("vite");
    const { entryPath, root } =
      await createRealViteRegistryFixture(fixtureCase);

    const fixtureSource = await fs.promises.readFile(
      join(root, "src/index.css.ts"),
      "utf8"
    );

    const integrationModule = await import("@mincho-js/integration");
    const babelTransformSpy = vi
      .spyOn(integrationModule, "babelTransformSource")
      .mockResolvedValue({
        code: 'import "extracted_registry.css.ts";\nexport const __registryBuildMarker = "entry";',
        result: ["extracted_registry.css.ts", fixtureSource]
      });

    const registrySources: string[] = [];
    collectDefineRulesPresetViteRegistrySource = (source) => {
      registrySources.push(source);
    };

    try {
      const buildResult = await build({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [minchoVitePlugin({ libraryCss: { fileName: "style.css" } })],
        build: {
          cssMinify: false,
          emptyOutDir: false,
          lib: {
            entry: entryPath,
            fileName: "index",
            cssFileName: "style",
            formats: ["es"]
          },
          minify: false,
          write: false
        },
        resolve: {
          preserveSymlinks: true
        }
      });

      type ViteRegistryOutput =
        | { code: string; fileName: string; type: "chunk" }
        | { fileName: string; source: string | Uint8Array; type: "asset" };

      const rollupOutputs = Array.isArray(buildResult)
        ? buildResult
        : [buildResult];

      const outputFiles = rollupOutputs.flatMap((rollupOutput) => {
        const possibleRollupOutput = rollupOutput as { output?: unknown };
        if (!Array.isArray(possibleRollupOutput.output)) {
          throw new Error(
            "Expected Vite registry build to return Rollup output"
          );
        }

        return possibleRollupOutput.output as ViteRegistryOutput[];
      });

      const jsOutput = outputFiles.find(
        (output) =>
          output.type === "chunk" && /\.(?:mjs|js)$/.test(output.fileName)
      );

      const cssOutput = outputFiles.find(
        (output) => output.type === "asset" && output.fileName.endsWith(".css")
      );

      if (jsOutput?.type !== "chunk") {
        throw new Error("Expected Vite registry build to emit an ES chunk");
      }

      return {
        css: cssOutput?.type === "asset" ? String(cssOutput.source) : "",
        js: jsOutput.code,
        registrySource: registrySources.join("\n")
      };
    } finally {
      collectDefineRulesPresetViteRegistrySource = undefined;
      babelTransformSpy.mockRestore();
      await fs.promises.rm(root, { force: true, recursive: true });
    }
  }

  function extractAssignedStringValueFromBuildSource(
    source: string,
    assignmentName: string
  ): string {
    const match = source.match(
      new RegExp(`${escapeRegExp(assignmentName)}\\s*=\\s*["']([^"']+)["']`)
    );
    if (match?.[1] == null) {
      throw new Error(
        `Expected build output to include a ${assignmentName} string literal`
      );
    }

    return match[1];
  }

  function extractFillBlueClassName(source: string): string {
    return extractAssignedStringValueFromBuildSource(source, "fillBlue");
  }

  function createDeferred<Value>() {
    let resolve!: (value: Value | PromiseLike<Value>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<Value>((nextResolve, nextReject) => {
      resolve = nextResolve;
      reject = nextReject;
    });

    return {
      promise,
      resolve,
      reject
    };
  }

  function createResolvedConfig(
    overrides: Partial<ResolvedConfig> = {}
  ): ResolvedConfig {
    const { build: buildOverrides, ...restOverrides } = overrides;

    return {
      root: viteConsumerRootPath,
      command: "build",
      mode: "production",
      ...restOverrides,
      build: {
        cssCodeSplit: buildOverrides?.cssCodeSplit,
        lib: buildOverrides?.lib,
        watch: buildOverrides?.watch ?? false
      }
    };
  }

  async function createViteHarness({
    configOverrides,
    getModuleInfo,
    load: loadRuntime,
    getWatchFiles,
    pluginOptions,
    resolve: resolveImport,
    server
  }: {
    configOverrides?: Partial<ResolvedConfig>;
    getModuleInfo?: OutputPluginContext["getModuleInfo"];
    load?: PluginContext["load"];
    getWatchFiles?: () => string[];
    pluginOptions?: MinchoVitePluginOptions;
    resolve?: PluginContext["resolve"];
    server?: ViteDevServer;
  } = {}) {
    const plugin = minchoVitePlugin({
      ...pluginOptions,
      libraryCss: {
        fileName: "style.css",
        analysis: "inline",

        // These synthetic fixtures exercise the legacy entry contract. Native
        // consumer builds cover the production chunk ownership contract.
        mode: "entry",
        ...pluginOptions?.libraryCss
      }
    }) as unknown as Plugin;

    const resolvedConfig = createResolvedConfig(configOverrides);
    const watchFiles: string[] = [];
    const serverWatchFiles: string[] = [];

    await plugin.configResolved?.(resolvedConfig);

    // Vite creates its watcher before configureServer, including when file
    // watching is disabled. Keep watcher-only dependencies separate from
    // transform addWatchFile entries, which Vite also treats as imports.
    if (server || resolvedConfig.command === "serve") {
      plugin.configureServer?.({
        ...server,
        moduleGraph: server?.moduleGraph ?? {
          getModuleById: () => undefined,
          invalidateModule() {}
        },
        watcher: {
          add(file: string) {
            serverWatchFiles.push(file);
          }
        }
      });
    }

    return {
      watchChange(file: string) {
        if (!server) throw new Error("Expected a server graph");
        plugin.watchChange?.call(
          { environment: { mode: "dev", moduleGraph: server.moduleGraph } },
          file,
          { event: "update" }
        );
      },
      hotUpdate(file: string, modules: Module[] = []) {
        if (!server) throw new Error("Expected a server graph");
        return plugin.hotUpdate?.call(
          { environment: { moduleGraph: server.moduleGraph } },
          { file, modules }
        );
      },
      async buildStart() {
        await plugin.buildStart?.handler.call({
          addWatchFile(file: string) {
            watchFiles.push(file);
          }
        });
      },

      async closeWatcher() {
        await plugin.closeWatcher?.();
      },

      async closeBundle() {
        await plugin.closeBundle?.();
      },

      async load(id: string) {
        return plugin.load?.(id);
      },

      async generateBundle(
        format: string,
        bundle: Record<string, OutputBundleItem>,
        resolveOutputImport: OutputPluginContext["resolve"] = async () => ({
          id: "/style.css"
        })
      ) {
        const context = {
          getModuleInfo: getModuleInfo ?? (() => null),
          resolve: resolveOutputImport
        };

        const outputOptions = { format };
        const chunks: Record<
          string,
          Extract<OutputBundleItem, { type: "chunk" }>
        > = {};

        for (const [fileName, output] of Object.entries(bundle)) {
          if (output.type !== "chunk") continue;

          output.imports ??= [];
          output.moduleIds ??= output.facadeModuleId
            ? [output.facadeModuleId]
            : [];
          chunks[fileName] = output;
        }

        await Promise.all(
          Object.values(chunks).map(async (chunk) => {
            const result = await plugin.renderChunk?.handler.call(
              context,
              chunk.code,
              chunk,
              outputOptions,
              { chunks }
            );

            if (result) chunk.code = result.code;
          })
        );

        return plugin.generateBundle?.handler.call(
          context,
          outputOptions,
          bundle
        );
      },

      resolveId(id: string, importer?: string) {
        return plugin.resolveId?.call(
          {
            resolve:
              resolveImport ??
              ((source: string, importer?: string) =>
                resolveViteHarnessImport(source, importer, resolvedConfig.root))
          },
          id,
          importer
        );
      },

      async transform(id: string, code: string) {
        return plugin.transform?.call(
          {
            load: loadRuntime,
            getWatchFiles,
            addWatchFile(file: string) {
              watchFiles.push(file);
            },

            resolve:
              resolveImport ??
              ((source, importer) =>
                resolveViteHarnessImport(
                  source,
                  importer,
                  resolvedConfig.root
                )),
            ...(server?.pluginContainer
              ? {
                  environment: {
                    mode: "dev",
                    pluginContainer: server.pluginContainer,
                    moduleGraph: {
                      ensureEntryFromUrl: async () => {},

                      getModuleById: () => undefined
                    }
                  }
                }
              : {})
          },
          code,
          id
        );
      },

      serverWatchFiles,
      watchFiles
    };
  }

  function resolveViteHarnessImport(
    source: string,
    importer: string | undefined,
    root: string
  ): { id: string } | null {
    if (isVirtualStaticCssEvalId(source)) {
      return { id: source };
    }

    if (!isProjectLocalImportPath(source)) {
      return null;
    }

    const basePath = source.startsWith("/")
      ? source
      : resolve(dirname(importer ?? root), source);

    const candidates = [
      basePath,
      `${basePath}.ts`,
      `${basePath}.tsx`,
      `${basePath}.js`,
      `${basePath}.jsx`,
      join(basePath, "index.ts"),
      join(basePath, "index.tsx"),
      join(basePath, "index.js"),
      join(basePath, "index.jsx")
    ];

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return { id: candidate };
      }
    }

    return null;
  }

  async function createExtractedCssFixture(
    harness: Awaited<ReturnType<typeof createViteHarness>>
  ) {
    return createExtractedCssFixtureFromEntry(harness, viteConsumerEntryPath);
  }

  async function createExtractedCssFixtureFromEntry(
    harness: Awaited<ReturnType<typeof createViteHarness>>,
    entryPath: string,
    ownerId = entryPath
  ) {
    // This helper exercises mocked extraction even for provider-only fixtures.
    const entrySource = `${await fs.promises.readFile(entryPath, "utf8")}\nimport { css as fixtureCss } from "@mincho-js/css";`;
    const transformedEntry = await harness.transform(ownerId, entrySource);

    if (
      transformedEntry == null ||
      typeof transformedEntry !== "object" ||
      !("code" in transformedEntry) ||
      typeof transformedEntry.code !== "string"
    ) {
      throw new Error("Expected the entry transform to return code");
    }

    const extractedImportMatch = transformedEntry.code.match(
      /import\s+["']([^"']*extracted_[^"']+\.css\.ts)["'];?/
    );
    if (extractedImportMatch == null) {
      throw new Error("Failed to locate the extracted css import");
    }

    const extractedId = harness.resolveId(extractedImportMatch[1], ownerId);
    if (typeof extractedId !== "string") {
      throw new Error("Expected the extracted css id to resolve");
    }

    const extractedSource = await harness.load(extractedId);
    if (typeof extractedSource !== "string") {
      throw new Error(
        "Expected the extracted css module to load as source text"
      );
    }

    return {
      extractedId,
      extractedSource,
      physicalPath: normalizePath(
        resolve(dirname(ownerId), extractedImportMatch[1])
      )
    };
  }

  function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  type ExtractedCssImport = {
    importedNames: string[];
    localNames: string[];
    source: string;
  };

  function createJsxCssPropFixtureSource(): string {
    return `
      function App() {
        return <div className="base" css={{ color: "red" }} />;
      }

      export { App };
    `;
  }

  function createJsxCssPropV2ClassValueFixtureSource(): string {
    return `
      const styleA = "style-a";
      const styleB = ["style-b"];
      const spreadProps = {
        className: "from-spread",
        css: "leaked-css",
        id: "root"
      };
      const motion = { div: "div" };

      function Button(props) {
        return <button {...props} />;
      }

      function App() {
        return <>
          <Button css={styleA} />
          <motion.div css={styleB} />
        </>;
      }

      function SpreadApp() {
        return <div {...spreadProps} css={styleA} />;
      }

      export { App, SpreadApp };
    `;
  }

  async function createJsxCssPropViteFixture(
    prefix: string,
    source = createJsxCssPropFixtureSource()
  ) {
    const cacheRoot = createViteFixtureCacheRoot();
    await fs.promises.mkdir(cacheRoot, { recursive: true });

    const root = await fs.promises.mkdtemp(join(cacheRoot, prefix));
    const srcRoot = join(root, "src");
    const entryPath = join(srcRoot, "entry.tsx");

    await fs.promises.mkdir(srcRoot, { recursive: true });
    await fs.promises.writeFile(entryPath, source);

    return {
      entryPath,
      root,
      source
    };
  }

  function createImportedCssPropEntrySource(
    importPath = "./styles",
    cssExpression = "button"
  ): string {
    return `
      import { button } from "${importPath}";

      function App() {
        return <div css={${cssExpression}} />;
      }

      export { App };
    `;
  }

  function createNamespaceCssPropEntrySource(
    importPath = "./barrel",
    cssExpression = "styles.button.primary"
  ): string {
    return `
      import * as styles from "${importPath}";

      function App() {
        return <div css={${cssExpression}} />;
      }

      export { App };
    `;
  }

  function createImportedCssPropStaticRuleEntrySource(
    importPath = "./styles"
  ): string {
    return `
      import { button } from "${importPath}";

      function App() {
        return <div css={{ color: button }} />;
      }

      export { App };
    `;
  }

  function createImportedStyleSource(color: string): string {
    return `export const button = { color: "${color}" } as const;`;
  }

  function createDuplicatedStaticCssEvalMetadataVariants(
    filePath: string,
    kind = "imported"
  ): StaticCssEvalMetadata {
    return {
      dependencyFiles: [`/@fs${filePath}?import#dep`],
      dependencies: [{ file: `ssr:/@fs${filePath}?dep#hash`, kind }],
      resolvedDependencies: [
        {
          resolvedFile: `/@fs${filePath}?resolved#hash`,
          canonicalModuleId: `ssr:/@fs${filePath}?canonical#hash`,
          normalizedPathKey: `/@fs${filePath}?normalized#hash`
        }
      ],
      cacheKeys: [
        {
          resolvedFile: `/@fs${filePath}?cache#hash`,
          resolvedId: `ssr:/@fs${filePath}?cache-id#hash`
        }
      ],
      resolvedModuleIds: [`ssr:/@fs${filePath}?module#hash`]
    };
  }

  function createExportStarStaticCssEvalMetadata({
    barrelPath,
    explicitDefaultPath,
    terminalLeafPath
  }: {
    readonly barrelPath: string;
    readonly explicitDefaultPath?: string;
    readonly terminalLeafPath: string;
  }): StaticCssEvalMetadata {
    const dependencyPaths = [
      barrelPath,
      ...(explicitDefaultPath ? [explicitDefaultPath] : []),
      terminalLeafPath
    ];

    return {
      dependencyFiles: dependencyPaths.map(
        (filePath) => `/@fs${filePath}?import#dep`
      ),
      dependencies: dependencyPaths.map((filePath) => ({
        file: `ssr:/@fs${filePath}?dep#hash`,
        kind: "reexported"
      })),
      resolvedDependencies: dependencyPaths.map((filePath) => ({
        resolvedFile: `/@fs${filePath}?resolved#hash`,
        canonicalModuleId: `ssr:/@fs${filePath}?canonical#hash`,
        normalizedPathKey: `/@fs${filePath}?normalized#hash`
      })),
      cacheKeys: dependencyPaths.map((filePath) => ({
        resolvedFile: `/@fs${filePath}?cache#hash`,
        resolvedId: `ssr:/@fs${filePath}?cache-id#hash`
      })),
      resolvedModuleIds: dependencyPaths.map(
        (filePath) => `ssr:/@fs${filePath}?module#hash`
      )
    };
  }

  async function createImportedCssPropViteFixture(
    prefix: string,
    options: {
      entrySource?: string;
      styleSource?: string;
    } = {}
  ) {
    const cacheRoot = createViteFixtureCacheRoot();
    await fs.promises.mkdir(cacheRoot, { recursive: true });

    const root = await fs.promises.mkdtemp(join(cacheRoot, prefix));
    const srcRoot = join(root, "src");
    const entryPath = join(srcRoot, "entry.tsx");
    const stylesPath = join(srcRoot, "styles.ts");
    const entrySource =
      options.entrySource ?? createImportedCssPropEntrySource();

    const styleSource = options.styleSource ?? createImportedStyleSource("red");

    await fs.promises.mkdir(srcRoot, { recursive: true });
    await fs.promises.writeFile(entryPath, entrySource);
    await fs.promises.writeFile(stylesPath, styleSource);

    return {
      entryPath,
      entrySource,
      root,
      srcRoot,
      stylesPath,
      styleSource
    };
  }

  async function transformImportedCssPropToVirtualCss(
    harness: Awaited<ReturnType<typeof createViteHarness>>,
    entryPath: string,
    entrySource: string
  ) {
    const transformedEntry = extractViteTransformCode(
      await harness.transform(entryPath, entrySource),
      "Expected imported css-prop entry transform to return code"
    );

    const extractedCssImport =
      extractNamedCssImportFromSource(transformedEntry);

    const extractedId = harness.resolveId(extractedCssImport.source, entryPath);
    assertString(
      extractedId,
      "Expected imported css-prop sidecar import to resolve"
    );

    const extractedSource = await harness.load(extractedId);
    assertString(
      extractedSource,
      "Expected imported css-prop sidecar source to load"
    );

    const transformedExtractedCss = await harness.transform(
      extractedId,
      extractedSource
    );

    assertString(
      transformedExtractedCss,
      "Expected imported css-prop sidecar transform to return source text"
    );

    const virtualImportMatch = transformedExtractedCss.match(
      /import\s+"([^"]+\.vanilla\.css)";/
    );

    if (virtualImportMatch?.[1] == null) {
      throw new Error(
        "Expected imported css-prop output to import virtual CSS"
      );
    }

    const resolvedVirtualId = harness.resolveId(virtualImportMatch[1]);
    assertString(
      resolvedVirtualId,
      "Expected imported css-prop virtual CSS id to resolve"
    );

    const virtualCss = await harness.load(resolvedVirtualId);
    assertString(virtualCss, "Expected imported css-prop virtual CSS to load");

    return {
      extractedCssImport,
      extractedId,
      extractedSource,
      resolvedVirtualId,
      transformedEntry,
      transformedExtractedCss,
      virtualCss
    };
  }

  async function spyOnSourceBabelTransform() {
    const sourceIntegrationUrl = new URL(
      "../../integration/src/babel" + ".ts",
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
      import.meta.url
    ).href;

    const [integrationModule, sourceIntegrationModule] = await Promise.all([
      import("@mincho-js/integration"),
      import(/* @vite-ignore */ sourceIntegrationUrl) as Promise<{
        babelTransformSource: typeof babelTransformSource;
      }>
    ]);

    return vi
      .spyOn(integrationModule, "babelTransformSource")
      .mockImplementation(sourceIntegrationModule.babelTransformSource);
  }

  function extractViteTransformCode(
    transformResult: unknown,
    message: string
  ): string {
    if (
      transformResult == null ||
      typeof transformResult !== "object" ||
      !("code" in transformResult) ||
      typeof transformResult.code !== "string"
    ) {
      throw new Error(message);
    }

    return transformResult.code;
  }

  function extractNamedCssImportFromSource(source: string): ExtractedCssImport {
    const importMatch =
      /import\s+\{\s*([^}]+?)\s*\}\s+from\s+["']([^"']*extracted_[^"']+\.css\.ts)["'];?/.exec(
        source
      );

    if (importMatch?.[1] == null || importMatch[2] == null) {
      throw new Error("Expected transformed source to import extracted css");
    }

    const importedNames: string[] = [];
    const localNames: string[] = [];

    for (const rawSpecifier of importMatch[1].split(",")) {
      const specifier = rawSpecifier.trim();
      if (specifier === "") continue;

      const specifierMatch =
        /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(specifier);

      if (specifierMatch?.[1] == null) {
        throw new Error(
          `Expected named extracted css import, got ${specifier}`
        );
      }

      importedNames.push(specifierMatch[1]);
      localNames.push(specifierMatch[2] ?? specifierMatch[1]);
    }

    return {
      importedNames,
      localNames,
      source: importMatch[2]
    };
  }

  function extractCxIdentifierFromSource(source: string): string {
    const cxImportMatch =
      /import\s+\{\s*[^}]*\bcx(?:\s+as\s+([A-Za-z_$][\w$]*))?[^}]*\}\s+from\s+["']@mincho-js\/css\/classname["'];?/.exec(
        source
      );

    if (cxImportMatch == null) {
      throw new Error("Expected transformed source to import cx");
    }

    return cxImportMatch[1] ?? "cx";
  }

  function expectSourceToContainCssPropClassNameMerge(
    source: string,
    cxIdentifier: string,
    generatedLocalNames: string[]
  ): void {
    const classNameMergeMatch = new RegExp(
      `className=\\{${escapeRegExp(cxIdentifier)}\\(\\s*"base"\\s*,\\s*([A-Za-z_$][\\w$]*)\\s*\\)\\}`
    ).exec(source);

    expect(classNameMergeMatch).not.toBeNull();
    expect(generatedLocalNames).toContain(classNameMergeMatch?.[1]);
  }

  function expectSourceToContainV2ClassValueCssPropLowering(
    source: string,
    cxIdentifier: string
  ): void {
    expect(source).toMatch(
      new RegExp(
        `<Button className=\\{${escapeRegExp(cxIdentifier)}\\(styleA\\)\\} />`
      )
    );
    expect(source).toMatch(/<motion\.div className=\{[A-Za-z_$][\w$]*\} \/>/);
    expect(source).toContain("css: _minchoCssProp");
    expect(source).toContain("..._minchoRest");
    expect(source).toMatch(
      new RegExp(
        `className=\\{${escapeRegExp(cxIdentifier)}\\(_minchoClassName, styleA\\)\\}`
      )
    );
  }

  function extractExportedVariableInitializerFromBuildSource(
    source: string,
    exportName: string
  ): string {
    const exportMatch = source.match(
      new RegExp(
        `export\\s+(?:const|let|var)\\s+${escapeRegExp(exportName)}\\s*=\\s*([^;]+);`
      )
    );

    if (exportMatch?.[1] == null) {
      throw new Error(`Failed to locate exported variable ${exportName}`);
    }

    return exportMatch[1].trim();
  }

  function extractExportedStringValueFromBuildSource(
    source: string,
    exportName: string
  ): string {
    const initializer = extractExportedVariableInitializerFromBuildSource(
      source,
      exportName
    );

    const stringLiteralMatch = initializer.match(/^(["'])(.*)\1$/);

    if (stringLiteralMatch?.[2] == null) {
      throw new Error(`Expected export ${exportName} to be a string literal`);
    }

    return stringLiteralMatch[2];
  }

  function extractVariableStringValueFromBuildSource(
    source: string,
    variableName: string
  ): string {
    const variableMatch = source.match(
      new RegExp(
        `\\b(?:export\\s+)?(?:const|let|var)\\s+${escapeRegExp(variableName)}\\s*=\\s*(["'])(.*?)\\1\\s*;`
      )
    );

    if (variableMatch?.[2] == null) {
      throw new Error(
        `Expected variable ${variableName} to be a string literal`
      );
    }

    return variableMatch[2];
  }

  function splitClassNames(className: string): string[] {
    return className.split(/\s+/).filter(Boolean);
  }

  function isSegmentMarker(className: string): boolean {
    return className.startsWith("__mincho_seg_");
  }

  function expectCssSourceToContainClassNames(
    source: string,
    className: string
  ): void {
    for (const fragmentClassName of splitClassNames(className).filter(
      (token) => !isSegmentMarker(token)
    )) {
      expect(source).toContain(`.${fragmentClassName}`);
    }
  }

  function hasCssCallWithStringProperty(
    source: string,
    propertyName: string,
    propertyValue: string
  ): boolean {
    return new RegExp(
      `\\bcss\\s*\\(\\s*\\{[\\s\\S]*?${escapeRegExp(propertyName)}\\s*:\\s*["']${escapeRegExp(propertyValue)}["'][\\s\\S]*?\\}\\s*\\)`
    ).test(source);
  }

  function assertString(
    value: unknown,
    message: string
  ): asserts value is string {
    if (typeof value !== "string") {
      throw new Error(message);
    }
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("compares a Vite development asset using the canonical encoded base", () => {
    const origin = "https://asset.example.test";
    const base = viteDevAssetBase(origin, "/caf%c3%a9/");
    expect(base).toBe(origin + "/caf%C3%A9/");
    expect(viteDevAssetBase(undefined, "/")).toBe("/");
    expect(viteDevAssetBase(origin, "/app/")).toBe(origin + "/app/");
    expect(viteDevAssetBase(undefined, "/café/")).toBe("/caf%C3%A9/");
    // Vite uses decodeURI rather than decodeURIComponent, so reserved escapes
    // remain escaped before Vite encodes the URI path.
    expect(viteDevAssetBase(undefined, "/kept%2f%23/")).toBe(
      "/kept%252f%2523/"
    );
    expect(() => viteDevAssetBase(undefined, "/bad%/")).toThrow(URIError);

    const physicalPath = "/src/percent%/icon.svg";
    const expected = base.slice(0, -1) + encodeURI(physicalPath);
    expect(expected).toBe(origin + "/caf%C3%A9/src/percent%25/icon.svg");
    expect(expected).not.toBe(origin + "/caf%c3%a9/src/percent%25/icon.svg");
    expect(expected).not.toBe(origin + "/caf%C3%A9/src/other/icon.svg");
    expect(expected).not.toBe(
      "https://other.example.test/caf%C3%A9/src/percent%25/icon.svg"
    );
  });

  it("uses the base already resolved by Vite for relative serve shortcuts", async () => {
    const { resolveConfig } = await import("vite");
    for (const base of ["", "./"]) {
      const config = await resolveConfig({ base, configFile: false }, "serve");
      expect(config.base).toBe("/");
      expect(viteDevAssetBase(config.server.origin, config.base)).toBe("/");
    }
  });

  describe("minchoVitePlugin", () => {
    describe("consumer runtime source", () => {
      async function runtimeSourceHarness(
        load: NonNullable<PluginContext["load"]>,
        precedingModule?: { id: string; source: string },
        resolve?: PluginContext["resolve"]
      ) {
        const integrationModule = await import("@mincho-js/integration");
        let runtimeSource: BabelOptions["consumerRuntimeSource"];
        vi.spyOn(integrationModule, "babelTransformSource").mockImplementation(
          async (options: Parameters<typeof babelTransformSource>[0]) => {
            runtimeSource = options.babel?.consumerRuntimeSource;

            return {
              code: "export const entry = true;",
              result: ["", ""],
              runtimeCandidates: { recipes: false, styled: false }
            };
          }
        );
        const harness = await createViteHarness({
          load,
          resolve,
          getWatchFiles: () => ["/tokens.ts"],
          configOverrides: { root: "/" },
          pluginOptions: { jsxCssProp: true }
        });
        if (precedingModule)
          await harness.transform(precedingModule.id, precedingModule.source);
        await harness.transform(
          "/app.tsx",
          'export const App = () => <div css={{color:"red"}} />;'
        );
        if (!runtimeSource) throw new Error("Missing consumer runtime loader");

        return runtimeSource;
      }

      it("observes actual host bytes, query identity and transitive watches on every request", async () => {
        let token = "red";
        const load = vi.fn(({ id }: { id: string }) => ({
          code: `export const theme = ${JSON.stringify(token + id)};`
        }));
        const runtimeSource = await runtimeSourceHarness(load);
        const red = await runtimeSource("/theme.css.ts?client");
        token = "blue";
        const blue = await runtimeSource("/theme.css.ts?client");

        expect(red?.source).toContain("red/theme.css.ts?client");
        expect(blue?.source).toContain("blue/theme.css.ts?client");
        expect(blue).toMatchObject({
          watchFiles: ["/theme.css.ts", "/tokens.ts"]
        });
        if (blue?.source === undefined || red?.source === undefined)
          throw new Error("Expected runtime source");
        expect(blue.sourceHash).toBe(
          createHash("sha256").update(blue.source).digest("hex")
        );
        expect(blue.version).not.toBe(red.version);
        expect(load).toHaveBeenCalledTimes(2);
        expect(await runtimeSource("/ordinary.ts")).toMatchObject({
          source: 'export const theme = "blue/ordinary.ts";',
          authoringId: "/ordinary.ts"
        });
      });

      it.each([
        "/theme.css.js",
        "/theme.css.mjs",
        "/theme.css.cjs",
        "/theme.css.ts?used"
      ])(
        "uses final host bytes after an earlier script transform: %s",
        async (id: string) => {
          const source = 'export const theme = "final serialized class";';
          const runtimeSource = await runtimeSourceHarness(
            async () => ({ code: source }),
            { id, source: "export const theme = authoringTheme();" }
          );

          expect(await runtimeSource(id)).toMatchObject({
            source,
            sourceHash: createHash("sha256").update(source).digest("hex")
          });
        }
      );

      it("observes non-script effects only through an exact host edge and full runtime view", async () => {
        let source = "";
        let resolvedId = "/plain.css";
        let external = false;
        const load = vi.fn(async () => ({ code: source }));
        const resolve = vi.fn(async () => ({ id: resolvedId, external }));
        const runtimeSource = await runtimeSourceHarness(
          load,
          undefined,
          resolve
        );
        const request = {
          purpose: "intrinsic-effects" as const,
          importerId: "/app.tsx",
          specifier: "./plain.css",
          resolutionMode: "import" as const,
          attributes: "none" as const
        };
        expect(await runtimeSource("/plain.css")).toBeUndefined();
        const clean = await runtimeSource("/plain.css", request);
        expect(clean).toMatchObject({
          source: "",
          watchFiles: ["/plain.css", "/tokens.ts"]
        });
        source = "Array.prototype[Symbol.iterator] = function* () {};";
        const changed = await runtimeSource("/plain.css", request);
        expect(changed?.source).toBe(source);
        if (changed?.source === undefined || clean?.source === undefined)
          throw new Error("Expected actual host runtime source");
        expect(changed.version).not.toBe(clean.version);
        expect(changed?.intrinsicEffects).toBeUndefined();
        expect(resolve).toHaveBeenCalledWith("./plain.css", "/app.tsx", {
          skipSelf: false,
          attributes: {}
        });
        resolvedId = "/other.css";
        expect(await runtimeSource("/plain.css", request)).toBeUndefined();
        resolvedId = "/plain.css";
        external = true;
        expect(await runtimeSource("/plain.css", request)).toBeUndefined();
        expect(load).toHaveBeenCalledTimes(2);
      });

      it("observes package runtime bytes only for effect requests", async () => {
        let source = "const defines = {};";
        const load = vi.fn(async () => ({ code: source }));
        const runtimeSource = await runtimeSourceHarness(load);
        const id = "/node_modules/host-runtime/env.js";
        expect(await runtimeSource(id)).toBeUndefined();
        const request = { purpose: "intrinsic-runtime" as const };
        const first = await runtimeSource(id, request);
        expect(first?.source).toBe(source);
        source = "Array.prototype[Symbol.iterator] = function*() {};";
        const second = await runtimeSource(id, request);
        expect(second?.source).toBe(source);
        if (first?.source === undefined || second?.source === undefined)
          throw new Error("Expected exact runtime views");
        expect(second.sourceHash).not.toBe(first.sourceHash);
        expect(second.version).not.toBe(first.version);
        expect(second.intrinsicEffects).toBeUndefined();
        expect(await runtimeSource(id)).toBeUndefined();
        expect(load).toHaveBeenCalledTimes(2);
      });

      it("declines unsupported final owner views without loading prepared source", async () => {
        const load = vi.fn(async () => ({
          code: "export const prepared = true;"
        }));
        const resolve = vi.fn(async () => ({
          id: "/app.tsx",
          external: false
        }));
        const runtimeSource = await runtimeSourceHarness(
          load,
          undefined,
          resolve
        );
        expect(
          await runtimeSource("/app.tsx", {
            purpose: "intrinsic-owner",
            sourceHash: "prepared-owner-hash"
          })
        ).toBeUndefined();
        expect(load).not.toHaveBeenCalled();
        expect(resolve).not.toHaveBeenCalled();
      });

      it("returns a watched unknown on host reentry and retries after failure", async () => {
        let nested: Awaited<ReturnType<typeof runtimeSource>>;
        let fail = true;
        const load = vi.fn(async () => {
          nested = await runtimeSource("/theme.css.ts");
          if (fail) throw new Error("missing dependency");

          return { code: 'export const theme = "ready";' };
        });
        const runtimeSource: NonNullable<
          BabelOptions["consumerRuntimeSource"]
        > = await runtimeSourceHarness(load);
        expect(await runtimeSource("/theme.css.ts")).toEqual({
          watchFiles: ["/theme.css.ts", "/tokens.ts"],
          authoringId: "/theme.css.ts"
        });
        expect(nested).toEqual({
          watchFiles: ["/theme.css.ts", "/tokens.ts"],
          authoringId: "/theme.css.ts"
        });
        fail = false;
        expect(await runtimeSource("/theme.css.ts")).toMatchObject({
          source: 'export const theme = "ready";'
        });
        expect(load).toHaveBeenCalledTimes(2);
      });
    });

    describe("development diagnostics", () => {
      async function createDiagnosticsHarness(
        enabled = true,
        command = "serve"
      ) {
        const integrationModule = await import("@mincho-js/integration");
        vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
          code: 'import "extracted_diagnostics.css.ts"; export const entry = true;',
          result: ["extracted_diagnostics.css.ts", "resolver contents"]
        });
        vi.spyOn(integrationModule, "compile").mockResolvedValue({
          cssScopeOrigins: [],
          source: "compiled source",
          watchFiles: []
        } as Awaited<ReturnType<typeof compile>>);
        vi.spyOn(
          integrationModule,
          "internalProcessManagedRegistryFile"
        ).mockResolvedValue(createRegistryResult("export const entry = true;"));

        const flush = vi
          .spyOn(CompilationDiagnostics.prototype, "flush")
          .mockResolvedValue();
        const harness = await createViteHarness({
          configOverrides: { command },
          pluginOptions: { diagnostics: enabled ? { console: true } : {} }
        });
        await harness.buildStart();

        return { harness, flush };
      }

      it("defers and coalesces JavaScript and sidecar report writes", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { harness, flush } = await createDiagnosticsHarness();

        try {
          const fixture = await createExtractedCssFixture(harness);
          expect(flush).not.toHaveBeenCalled();

          await vi.advanceTimersByTimeAsync(150);
          await harness.transform(fixture.extractedId, fixture.extractedSource);
          await vi.advanceTimersByTimeAsync(199);
          expect(flush).not.toHaveBeenCalled();

          await vi.advanceTimersByTimeAsync(1);
          expect(flush).toHaveBeenCalledExactlyOnceWith(viteConsumerRootPath);
        } finally {
          await harness.closeWatcher();
          vi.useRealTimers();
        }
      });

      it.each([false, true])(
        "drains the previous generation before restarting with timer fired=%s",
        async (timerFired: boolean) => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const { harness, flush } = await createDiagnosticsHarness();
          const run = vi.spyOn(CompilationDiagnostics.prototype, "run");
          const pending = createDeferred<void>();
          const reports: ReturnType<CompilationDiagnostics["snapshot"]>[] = [];
          let rebuilding: Promise<void> | undefined;

          flush.mockImplementation(function (this: CompilationDiagnostics) {
            return pending.promise.then(() => {
              reports.push(this.snapshot());
            });
          });

          try {
            await createExtractedCssFixture(harness);
            const diagnostics: CompilationDiagnostics = run.mock.contexts[0]!;

            if (timerFired) await vi.advanceTimersByTimeAsync(200);

            rebuilding = harness.buildStart();
            await Promise.resolve();

            expect(flush).toHaveBeenCalledOnce();
            expect(diagnostics.snapshot().builds[0]?.generation).toBe(1);
            expect(reports).toEqual([]);

            pending.resolve();
            await rebuilding;

            expect(reports[0]?.builds[0]).toMatchObject({
              generation: 1,
              events: expect.arrayContaining([
                expect.objectContaining({
                  file: viteConsumerEntryPath,
                  phase: "transform",
                  status: "ok"
                })
              ])
            });
            expect(diagnostics.snapshot().builds[0]).toMatchObject({
              generation: 2,
              events: []
            });

            await vi.advanceTimersByTimeAsync(500);
            expect(flush).toHaveBeenCalledOnce();

            await createExtractedCssFixture(harness);
            await vi.advanceTimersByTimeAsync(200);
            expect(reports[1]?.builds[0]?.generation).toBe(2);

            await harness.buildStart();
            expect(flush).toHaveBeenCalledTimes(2);
          } finally {
            pending.resolve();
            await rebuilding;
            await harness.closeWatcher();
            vi.useRealTimers();
          }
        }
      );

      it("logs a failed pending report and continues the next generation", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { harness, flush } = await createDiagnosticsHarness();
        const failure = new Error("diagnostic output is unavailable");
        const log = vi.spyOn(console, "error").mockImplementation(() => {});

        try {
          await createExtractedCssFixture(harness);
          flush.mockRejectedValueOnce(failure);

          await expect(harness.buildStart()).resolves.toBeUndefined();
          expect(log).toHaveBeenCalledExactlyOnceWith(failure);
          expect(flush).toHaveBeenCalledOnce();

          const diagnostics: CompilationDiagnostics = flush.mock.contexts[0]!;

          expect(diagnostics.snapshot().builds[0]).toMatchObject({
            generation: 2,
            events: []
          });

          await createExtractedCssFixture(harness);
          await vi.advanceTimersByTimeAsync(200);
          expect(flush).toHaveBeenCalledTimes(2);
          expect(log).toHaveBeenCalledOnce();
        } finally {
          flush.mockReset().mockResolvedValue();
          await harness.closeWatcher();
          vi.useRealTimers();
        }
      });

      it.each(["closeBundle", "closeWatcher"] as const)(
        "drains reports and cancels the pending timer on %s",
        async (close: "closeBundle" | "closeWatcher") => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const { harness, flush } = await createDiagnosticsHarness();
          const pending = createDeferred<void>();

          try {
            await createExtractedCssFixture(harness);
            expect(flush).not.toHaveBeenCalled();
            flush.mockReturnValueOnce(pending.promise);

            let closed = false;
            const closing = harness[close]().then(() => {
              closed = true;
            });
            await Promise.resolve();
            expect(closed).toBe(false);
            pending.resolve();
            await closing;
            await vi.advanceTimersByTimeAsync(500);
            expect(flush).toHaveBeenCalledOnce();
          } finally {
            pending.resolve();
            await harness.closeWatcher();
            vi.useRealTimers();
          }
        }
      );

      it("reports background write failures without rejecting transforms", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { harness, flush } = await createDiagnosticsHarness();
        const failure = new Error("diagnostic output is unavailable");
        const log = vi.spyOn(console, "error").mockImplementation(() => {});

        try {
          await createExtractedCssFixture(harness);
          flush.mockRejectedValueOnce(failure);
          await vi.advanceTimersByTimeAsync(200);
          expect(log).toHaveBeenCalledExactlyOnceWith(failure);
          await expect(
            createExtractedCssFixture(harness)
          ).resolves.toBeDefined();
        } finally {
          await harness.closeWatcher();
          vi.useRealTimers();
        }
      });

      it.each(["compile", "registry", "transform"] as const)(
        "flushes diagnostics after a failed %s without another transform",
        async (stage: "compile" | "registry" | "transform") => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const { harness, flush } = await createDiagnosticsHarness();
          const integrationModule = await import("@mincho-js/integration");
          const failure = new Error(`${stage} failed`);
          vi.spyOn(console, "error").mockImplementation(() => {});

          try {
            const fixture = await createExtractedCssFixture(harness);
            await vi.advanceTimersByTimeAsync(200);
            flush.mockClear();

            if (stage === "transform") {
              vi.mocked(
                integrationModule.babelTransformSource
              ).mockRejectedValueOnce(failure);
              await expect(
                harness.transform(
                  viteConsumerEntryPath,
                  'import { css } from "@mincho-js/css"; export const style = css({ color: "red" });'
                )
              ).rejects.toBe(failure);
            } else {
              if (stage === "compile")
                vi.mocked(integrationModule.compile).mockRejectedValueOnce(
                  failure
                );
              else
                vi.mocked(
                  integrationModule.internalProcessManagedRegistryFile
                ).mockRejectedValueOnce(failure);

              await expect(
                harness.transform(fixture.extractedId, fixture.extractedSource)
              ).resolves.toBeNull();
            }

            await vi.advanceTimersByTimeAsync(199);
            expect(flush).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            expect(flush).toHaveBeenCalledOnce();

            const diagnostics: CompilationDiagnostics = flush.mock.contexts[0]!;

            expect(
              diagnostics.snapshot().builds.flatMap((build) => build.events)
            ).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  phase: {
                    compile: "sidecar-compile",
                    registry: "css-evaluation",
                    transform: "transform"
                  }[stage],
                  status: "error"
                })
              ])
            );
          } finally {
            await harness.closeWatcher();
            vi.useRealTimers();
          }
        }
      );

      it.each([
        ["closeBundle", false, true],
        ["closeWatcher", true, true],
        ["closeBundle", true, false]
      ] as const)(
        "cleans up after a failed report on %s with watch=%s",
        async (
          close: "closeBundle" | "closeWatcher",
          watch: boolean,
          closesAnalysis: boolean
        ) => {
          const graphModule = await import("./packageGraphAnalysis.js");
          const analysis = graphModule.createPackageGraphAnalysis({
            mode: "inline"
          });
          const closeAnalysis = vi.spyOn(analysis, "close");
          vi.spyOn(
            graphModule,
            "createPackageGraphAnalysis"
          ).mockReturnValueOnce(analysis);

          const linkerModule = await import("./libraryCssLinker.js");
          const linker = linkerModule.createLibraryCssLinker({
            cssCodeSplit: true
          });
          const render = vi.spyOn(linker, "renderChunk");
          vi.spyOn(linkerModule, "createLibraryCssLinker").mockReturnValueOnce(
            linker
          );

          const flush = vi
            .spyOn(CompilationDiagnostics.prototype, "flush")
            .mockResolvedValue();
          const plugin = minchoVitePlugin({
            diagnostics: { console: true }
          }) as unknown as Plugin;
          await plugin.configResolved!(
            createResolvedConfig({
              build: { lib: {}, cssCodeSplit: true, watch }
            })
          );

          const entry = {
            type: "chunk" as const,
            code: "export {};",
            fileName: "entry.js",
            facadeModuleId: viteConsumerEntryPath,
            isEntry: true,
            moduleIds: [viteConsumerEntryPath]
          };
          const shared = { ...entry, fileName: "shared.js", isEntry: false };
          let renderFailure: unknown;
          const rendering = plugin
            .renderChunk!.handler.call(
              {
                getModuleInfo: () => null,
                resolve: async () => ({ id: "/unused.css" })
              },
              entry.code,
              entry,
              { format: "es" },
              { chunks: { "entry.js": entry, "shared.js": shared } }
            )
            .catch((error) => {
              renderFailure = error;
            });

          try {
            await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());
            const failure = new Error("diagnostic output is unavailable");
            flush.mockRejectedValueOnce(failure);

            await expect(plugin[close]!()).rejects.toBe(failure);
            await vi.waitFor(() => expect(renderFailure).toBeInstanceOf(Error));
            expect((renderFailure as Error).message).toBe(
              close === "closeBundle"
                ? "Vite bundle closed"
                : "Vite watcher closed"
            );
            expect(closeAnalysis).toHaveBeenCalledTimes(closesAnalysis ? 1 : 0);
          } finally {
            await plugin.closeWatcher!();
            await rendering;
          }
        }
      );

      it("does not reschedule reports when a transform finishes after shutdown", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { harness, flush } = await createDiagnosticsHarness();
        const integrationModule = await import("@mincho-js/integration");
        const pending = createDeferred<BabelTransformResult>();
        const transform = vi
          .spyOn(integrationModule, "babelTransformSource")
          .mockReturnValueOnce(pending.promise);

        try {
          const transforming = harness.transform(
            viteConsumerEntryPath,
            'import { css } from "@mincho-js/css"; export const style = css({ color: "red" });'
          );
          await vi.waitFor(() => expect(transform).toHaveBeenCalledOnce());
          await harness.closeWatcher();
          pending.resolve({ code: "export {};", result: ["", ""] });
          await transforming;
          await vi.advanceTimersByTimeAsync(500);
          expect(flush).toHaveBeenCalledOnce();
        } finally {
          pending.resolve({ code: "export {};", result: ["", ""] });
          await harness.closeWatcher();
          vi.useRealTimers();
        }
      });

      it.each([
        [false, "serve"],
        [true, "build"]
      ] as const)(
        "does not schedule reports for enabled=%s, command=%s",
        async (enabled: boolean, command: string) => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const { harness, flush } = await createDiagnosticsHarness(
            enabled,
            command
          );

          try {
            await createExtractedCssFixture(harness);
            await vi.runOnlyPendingTimersAsync();
            expect(flush).not.toHaveBeenCalled();
          } finally {
            await harness.closeWatcher();
            vi.useRealTimers();
          }
        }
      );
    });

    it.each([
      "/project/.yarn/cache/dependency.cjs",
      "C:\\project\\.yarn\\cache\\dependency.cts",
      "C:/project/.yarn\\cache/dependency.mjs",
      ".yarn\\cache\\dependency.mts",
      "/project/node_modules/dependency/index.cjs"
    ])("skips dependency transforms for %s", async (id: string) => {
      const integrationModule = await import("@mincho-js/integration");
      const babelSpy = vi
        .spyOn(integrationModule, "babelTransformSource")
        .mockResolvedValue({ code: "export {};", result: ["", ""] });
      const harness = await createViteHarness();

      await expect(
        harness.transform(id, "module.exports = 1;")
      ).resolves.toBeUndefined();
      expect(babelSpy).not.toHaveBeenCalled();

      await harness.transform(
        "/project/src/my.yarn/index.cjs",
        "module.exports = 1;"
      );
      expect(babelSpy).toHaveBeenCalledTimes(1);
    });

    it("keeps extracted module IDs opaque while compiling and resolving from the physical path", async () => {
      const integrationModule = await import("@mincho-js/integration");
      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_owned.css.ts";',
        result: ["extracted_owned.css.ts", "resolver contents"]
      });

      const compileSpy = vi
        .spyOn(integrationModule, "compile")
        .mockResolvedValue({
          cssScopeOrigins: [],
          source: "compiled source",
          watchFiles: []
        } as unknown as Awaited<ReturnType<typeof compile>>);

      const registrySpy = vi
        .spyOn(integrationModule, "internalProcessManagedRegistryFile")
        .mockResolvedValue(
          createRegistryResult("export const local = 'local';")
        );

      const resolveImport = vi.fn(async () => ({ id: "/resolved/helper.js" }));
      const harness = await createViteHarness({ resolve: resolveImport });
      const fixture = await createExtractedCssFixture(harness);

      expect(fixture.extractedId).toBe(
        `${extractedSidecarIdPrefix}${fixture.physicalPath}.js`
      );
      expect(fixture.extractedId).not.toMatch(/\.css\.[cm]?[jt]sx?$/);
      expect(harness.resolveId(fixture.physicalPath)).toBe(fixture.extractedId);
      expect(harness.resolveId(fixture.extractedId)).toBe(fixture.extractedId);
      expect(await harness.load(fixture.physicalPath)).toBe(
        fixture.extractedSource
      );

      await harness.transform(fixture.extractedId, fixture.extractedSource);

      expect(compileSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          filePath: fixture.physicalPath,
          originalPath: viteConsumerEntryPath
        })
      );
      expect(registrySpy).toHaveBeenCalledWith(
        expect.objectContaining({ filePath: fixture.physicalPath })
      );
      expect(harness.watchFiles).not.toContain(fixture.extractedId);
      await expect(
        harness.resolveId("./helper.js", fixture.extractedId)
      ).resolves.toEqual({ id: "/resolved/helper.js" });

      expect(resolveImport).toHaveBeenLastCalledWith(
        "./helper.js",
        fixture.physicalPath,
        { skipSelf: true }
      );

      await harness.resolveId("./extracted_user.css.ts", fixture.extractedId);

      expect(resolveImport).toHaveBeenLastCalledWith(
        "./extracted_user.css.ts",
        fixture.physicalPath,
        { skipSelf: true }
      );

      const unownedId = `${extractedSidecarIdPrefix}/unowned/extracted_fake.css.ts.js`;

      expect(harness.resolveId(unownedId)).toBeUndefined();
      await expect(harness.load(unownedId)).resolves.toBeNull();
      await expect(harness.transform(unownedId, "")).resolves.toBeUndefined();
    });

    it.each(["compile", "registry"] as const)(
      "skips Babel for owned extracted modules after a %s failure in dev",
      async (failureStage: "compile" | "registry") => {
        const integrationModule = await import("@mincho-js/integration");
        const babelSpy = vi
          .spyOn(integrationModule, "babelTransformSource")
          .mockResolvedValue({
            code: 'import "extracted_owned.css.ts";',
            result: ["extracted_owned.css.ts", "resolver contents"]
          });

        const compileSpy = vi
          .spyOn(integrationModule, "compile")
          .mockResolvedValue({
            cssScopeOrigins: [],
            source: "compiled source",
            watchFiles: []
          });

        const registrySpy = vi
          .spyOn(integrationModule, "internalProcessManagedRegistryFile")
          .mockResolvedValue(createRegistryResult("export {};"));

        const failure = new Error(`${failureStage} failure`);
        const consoleErrorSpy = vi
          .spyOn(console, "error")
          .mockImplementation(() => {});

        if (failureStage === "compile") {
          compileSpy.mockRejectedValueOnce(failure);
        } else {
          registrySpy.mockRejectedValueOnce(failure);
        }

        const harness = await createViteHarness({
          configOverrides: { command: "serve", mode: "development" }
        });

        const fixture = await createExtractedCssFixture(harness);
        babelSpy.mockClear();

        const result = await harness.transform(
          fixture.extractedId,
          fixture.extractedSource
        );

        expect(compileSpy).toHaveBeenCalledTimes(1);
        expect(registrySpy).toHaveBeenCalledTimes(
          failureStage === "registry" ? 1 : 0
        );
        expect(consoleErrorSpy).toHaveBeenCalledWith(failure);
        expect(babelSpy).not.toHaveBeenCalled();
        expect(result).toBeNull();
      }
    );

    it("invalidates and removes both extracted aliases and their output graph when the owner loses CSS", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const babelSpy = vi
        .spyOn(integrationModule, "babelTransformSource")
        .mockResolvedValue({
          code: 'import "extracted_owned.css.ts";',
          result: ["extracted_owned.css.ts", "resolver contents"]
        });

      vi.spyOn(integrationModule, "compile").mockResolvedValue({
        cssScopeOrigins: [],
        source: "compiled source",
        watchFiles: []
      } as unknown as Awaited<ReturnType<typeof compile>>);
      vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      ).mockResolvedValue({
        ...createRegistryResult("export const local = 'local';"),
        ancestorStyleSpecifiers: ["ancestor/style.css"],
        packageGraph: {
          packages: [{ packageName: "ancestor", firstSeen: 0 }],
          dependencies: [],
          localPackages: []
        }
      });

      const module = {};
      const getModuleById = vi.fn(() => module);
      const invalidateModule = vi.fn();
      const harness = await createViteHarness({
        configOverrides: { build: { lib: {}, watch: true } },
        server: { moduleGraph: { getModuleById, invalidateModule } }
      });

      const fixture = await createExtractedCssFixture(harness);
      await harness.load(fixture.physicalPath);
      await harness.transform(fixture.extractedId, fixture.extractedSource);
      await harness.transform(fixture.physicalPath, fixture.extractedSource);
      await harness.transform(viteConsumerEntryPath, "owner source");

      await harness.buildStart();

      expect(harness.resolveId(fixture.extractedId)).toBe(fixture.extractedId);

      babelSpy.mockResolvedValue({ code: "export {};", result: ["", ""] });
      await harness.transform(viteConsumerEntryPath, "export {};");

      expect(getModuleById).toHaveBeenCalledWith(fixture.physicalPath);
      expect(getModuleById).toHaveBeenCalledWith(fixture.extractedId);
      expect(invalidateModule).toHaveBeenCalledWith(module);

      expect(harness.resolveId(fixture.extractedId)).toBeUndefined();
      expect(harness.resolveId(fixture.physicalPath)).toBeUndefined();
      await expect(harness.load(fixture.extractedId)).resolves.toBeNull();
      await expect(harness.load(fixture.physicalPath)).resolves.toBeNull();
      await expect(
        harness.transform(fixture.extractedId, fixture.extractedSource)
      ).resolves.toBeUndefined();

      const entry: OutputBundleItem = {
        type: "chunk",
        code: "export const entry = true;",
        fileName: "entry.js",
        facadeModuleId: viteConsumerEntryPath,
        isEntry: true,
        moduleIds: [
          viteConsumerEntryPath,
          fixture.physicalPath,
          fixture.extractedId
        ]
      };

      await harness.generateBundle("es", { "entry.js": entry });

      expect(entry.code).toBe("export const entry = true;");
    });

    it("returns completed code and maps without publishing a delayed owner transform", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const older = createDeferred<BabelTransformResult>();
      const transformSpy = vi
        .spyOn(integrationModule, "babelTransformSource")
        .mockImplementationOnce(() => older.promise)
        .mockResolvedValueOnce({
          code: 'import "extracted_new.css.ts";',
          result: ["extracted_new.css.ts", "new CSS"]
        });

      const harness = await createViteHarness();
      const source = 'import {css} from "@mincho-js/css";';
      const pending = harness.transform(viteConsumerEntryPath, source);
      await vi.waitFor(() => expect(transformSpy).toHaveBeenCalledTimes(1));
      await harness.transform(
        viteConsumerEntryPath,
        `${source}\nexport const version = 2;`
      );
      const code = 'import "extracted_old.css.ts";';
      const map = {
        version: 3,
        file: viteConsumerEntryPath,
        names: [],
        sources: [viteConsumerEntryPath],
        sourcesContent: [source],
        mappings: "AAAA"
      };
      older.resolve({
        code,
        map,
        result: ["extracted_old.css.ts", "old CSS"]
      });

      expect(await pending).toEqual({ code, map });
      expect(
        await harness.load(
          join(dirname(viteConsumerEntryPath), "extracted_new.css.ts")
        )
      ).toBe("new CSS");
      expect(
        harness.resolveId("extracted_old.css.ts", viteConsumerEntryPath)
      ).toBeUndefined();
    });

    it("static css eval shared helpers normalize file ids and preserve source identity for Vite", async () => {
      const fixture = await createImportedCssPropViteFixture(
        "static-css-eval-shared-helper-identity-"
      );

      try {
        const rootRealpath = normalizePath(
          await fs.promises.realpath(fixture.root)
        );

        const stylesRealpath = normalizePath(
          await fs.promises.realpath(fixture.stylesPath)
        );

        const stat = await fs.promises.stat(stylesRealpath);
        const sourceIdentity = createStaticCssEvalSourceIdentity(stat);

        expect(
          normalizeStaticCssEvalFileId(
            `/@fs${stylesRealpath}?import#hash`,
            rootRealpath
          )
        ).toBe(stylesRealpath);
        expect(
          normalizeStaticCssEvalFileId(
            `ssr:/@fs${stylesRealpath}?used#hash`,
            rootRealpath
          )
        ).toBe(stylesRealpath);
        expect(sourceIdentity).toEqual({
          sourceHash: `mtime:${stat.mtimeMs}:size:${stat.size}`,
          version: stat.mtimeMs
        });
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("static css eval watch files include real package and outside-root dependencies for Vite", async () => {
      const fixture = await createImportedCssPropViteFixture(
        "static-css-eval-shared-helper-boundary-"
      );

      try {
        const integrationModule = await import("@mincho-js/integration");
        const stylesRealpath = normalizePath(
          await fs.promises.realpath(fixture.stylesPath)
        );

        const outsideRootFile = normalizePath(
          join(process.cwd(), "package.json")
        );

        const packagePath = join(fixture.root, "node_modules/pkg/styles.ts");
        await fs.promises.mkdir(dirname(packagePath), { recursive: true });
        await fs.promises.writeFile(
          packagePath,
          createImportedStyleSource("blue")
        );

        const packageRealpath = normalizePath(
          await fs.promises.realpath(packagePath)
        );

        vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue(
          createBabelTransformFixture({
            code: fixture.entrySource,
            result: ["", ""],
            staticCssEval: {
              dependencyFiles: [
                stylesRealpath,
                "virtual:mincho-static-css-eval-test",
                outsideRootFile
              ],
              resolvedDependencies: [
                {
                  resolvedFile: "virtual:mincho-static-css-eval-provider",
                  canonicalModuleId: "virtual:mincho-static-css-eval-provider",
                  normalizedPathKey: "virtual:mincho-static-css-eval-provider",
                  watchFiles: [packageRealpath]
                }
              ]
            }
          })
        );

        const harness = await createViteHarness({
          configOverrides: {
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        await harness.transform(fixture.entryPath, fixture.entrySource);

        expect(new Set(harness.watchFiles)).toEqual(
          new Set([stylesRealpath, packageRealpath, outsideRootFile])
        );
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("normalizes Vite static css dependency ids before cache and watch keys", () => {
      const root = "/project";

      expect(
        normalizeStaticCssEvalFileId(
          "/@fs/project/src/styles.ts?import#hash",
          root
        )
      ).toBe("/project/src/styles.ts");
      expect(normalizeStaticCssEvalFileId("/src/styles.ts?used", root)).toBe(
        "/project/src/styles.ts"
      );
      expect(
        normalizeStaticCssEvalFileId("ssr:/src/styles.ts?import", root)
      ).toBe("/project/src/styles.ts");
      expect(
        normalizeStaticCssEvalFileId("C:\\project\\src\\styles.ts?raw#hash")
      ).toBe("C:/project/src/styles.ts");
    });

    it("dedupes query, hash, /@fs, and SSR metadata variants to one watch key", async () => {
      const fixture = await createImportedCssPropViteFixture(
        "jsx-css-prop-normalized-metadata-"
      );

      try {
        const integrationModule = await import("@mincho-js/integration");
        const stylesRealpath = normalizePath(
          await fs.promises.realpath(fixture.stylesPath)
        );

        vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue(
          createBabelTransformFixture({
            code: fixture.entrySource,
            result: ["", ""],
            staticCssEval:
              createDuplicatedStaticCssEvalMetadataVariants(stylesRealpath)
          })
        );

        const harness = await createViteHarness({
          configOverrides: {
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        await harness.transform(fixture.entryPath, fixture.entrySource);

        expect(harness.watchFiles).toEqual([stylesRealpath]);
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("lowers enabled jsx css prop before React JSX lowering and serves generated CSS", async () => {
      const fixture = await createJsxCssPropViteFixture(
        "jsx-css-prop-enabled-"
      );

      try {
        const babelTransformSpy = await spyOnSourceBabelTransform();
        const harness = await createViteHarness({
          configOverrides: {
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        const transformedEntry = extractViteTransformCode(
          await harness.transform(fixture.entryPath, fixture.source),
          "Expected enabled css-prop entry transform to return code"
        );

        expect(babelTransformSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            filename: fixture.entryPath,
            source: fixture.source,
            babel: expect.objectContaining({
              jsxCssProp: true,
              staticCssEvalSourceProvider: expect.any(Object)
            })
          })
        );

        const extractedCssImport =
          extractNamedCssImportFromSource(transformedEntry);

        const cxIdentifier = extractCxIdentifierFromSource(transformedEntry);

        expect(transformedEntry).not.toContain(" css=");
        expect(transformedEntry).not.toContain("css={{");
        expect(transformedEntry).not.toContain('color: "red"');

        expectSourceToContainCssPropClassNameMerge(
          transformedEntry,
          cxIdentifier,
          extractedCssImport.localNames
        );

        const extractedId = harness.resolveId(
          extractedCssImport.source,
          fixture.entryPath
        );

        assertString(
          extractedId,
          "Expected enabled css-prop sidecar import to resolve"
        );

        const extractedSource = await harness.load(extractedId);
        assertString(
          extractedSource,
          "Expected enabled css-prop sidecar source to load"
        );

        expect(extractedSource).toMatch(
          /export var [A-Za-z_$][\w$]* = [A-Za-z_$][\w$]*css\(\{\s*color: "red"\s*\}\);/s
        );

        const transformedExtractedCss = await harness.transform(
          extractedId,
          extractedSource
        );

        assertString(
          transformedExtractedCss,
          "Expected enabled css-prop sidecar transform to return source text"
        );

        const generatedClassName = extractExportedStringValueFromBuildSource(
          transformedExtractedCss,
          extractedCssImport.importedNames[0]!
        );

        const virtualImportMatch = transformedExtractedCss.match(
          /import\s+"([^"]+\.vanilla\.css)";/
        );

        if (virtualImportMatch?.[1] == null) {
          throw new Error(
            "Expected enabled css-prop output to import virtual CSS"
          );
        }

        const resolvedVirtualId = harness.resolveId(virtualImportMatch[1]);
        assertString(
          resolvedVirtualId,
          "Expected enabled css-prop virtual CSS id to resolve"
        );

        const virtualCss = await harness.load(resolvedVirtualId);
        assertString(
          virtualCss,
          "Expected enabled css-prop virtual CSS to load"
        );
        expectCssSourceToContainClassNames(virtualCss, generatedClassName);

        expect(virtualCss).toContain("color: red;");
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("retains imported static css prop virtual CSS during builds", async () => {
      const fixture = await createImportedCssPropViteFixture(
        "jsx-css-prop-imported-build-retention-"
      );

      try {
        // Given
        await spyOnSourceBabelTransform();

        const harness = await createViteHarness({
          configOverrides: {
            command: "build",
            mode: "production",
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        const redArtifact = await transformImportedCssPropToVirtualCss(
          harness,
          fixture.entryPath,
          fixture.entrySource
        );

        const virtualImportMatch = redArtifact.transformedExtractedCss.match(
          /import\s+"([^"]+\.vanilla\.css)";/
        );

        if (virtualImportMatch?.[1] == null) {
          throw new Error(
            "Expected imported css-prop output to import virtual CSS"
          );
        }

        // When
        await harness.transform(
          fixture.stylesPath,
          await fs.promises.readFile(fixture.stylesPath, "utf8")
        );

        // Then
        const resolvedVirtualId = harness.resolveId(virtualImportMatch[1]);
        assertString(
          resolvedVirtualId,
          "Expected build-mode virtual CSS id to remain resolvable after dependency transform"
        );

        const virtualCss = await harness.load(resolvedVirtualId);
        assertString(
          virtualCss,
          "Expected build-mode virtual CSS to remain loadable after dependency transform"
        );

        expect(virtualCss).toBe(redArtifact.virtualCss);
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("refreshes imported static css prop dependencies without stale CSS", async () => {
      const fixture = await createImportedCssPropViteFixture(
        "jsx-css-prop-imported-refresh-"
      );

      const ownerModule: Module = { lastInvalidationTimestamp: 1001 };
      const sidecarModule: Module = { lastInvalidationTimestamp: 1002 };
      const virtualModule: Module = { lastInvalidationTimestamp: 1003 };
      const modules = new Map<string, Module>([
        [fixture.entryPath, ownerModule]
      ]);

      const getModuleById = vi.fn((moduleId: string) => modules.get(moduleId));
      const invalidateModule = vi.fn();

      try {
        await spyOnSourceBabelTransform();

        const harness = await createViteHarness({
          configOverrides: {
            command: "serve",
            mode: "development",
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          },
          server: {
            moduleGraph: {
              getModuleById,
              invalidateModule
            }
          }
        });

        const redArtifact = await transformImportedCssPropToVirtualCss(
          harness,
          fixture.entryPath,
          fixture.entrySource
        );

        modules.set(redArtifact.extractedId, sidecarModule);
        modules.set(redArtifact.resolvedVirtualId, virtualModule);

        expect(harness.serverWatchFiles).toContain(
          normalizePath(resolve(fixture.root, "package.json"))
        );
        expect(harness.watchFiles).not.toContain(
          normalizePath(resolve(fixture.root, "package.json"))
        );

        expect(redArtifact.extractedSource).toContain('color: "red"');
        expect(redArtifact.virtualCss).toContain("color: red;");
        expect(redArtifact.virtualCss).not.toContain("color: blue;");

        await fs.promises.writeFile(
          fixture.stylesPath,
          createImportedStyleSource("blue")
        );
        await harness.transform(
          fixture.stylesPath,
          await fs.promises.readFile(fixture.stylesPath, "utf8")
        );

        expect(invalidateModule).toHaveBeenCalledWith(ownerModule);
        expect(invalidateModule).not.toHaveBeenCalledWith(sidecarModule);
        expect(invalidateModule).not.toHaveBeenCalledWith(virtualModule);
        expect(ownerModule.lastHMRTimestamp).toBe(1001);
        expect(await harness.load(redArtifact.extractedId)).toBe(
          redArtifact.extractedSource
        );
        expect(await harness.load(redArtifact.resolvedVirtualId)).toBe(
          redArtifact.virtualCss
        );

        const blueArtifact = await transformImportedCssPropToVirtualCss(
          harness,
          fixture.entryPath,
          fixture.entrySource
        );

        expect(blueArtifact.extractedSource).toContain('color: "blue"');
        expect(blueArtifact.extractedSource).not.toContain('color: "red"');
        expect(blueArtifact.virtualCss).toContain("color: blue;");
        expect(blueArtifact.virtualCss).not.toContain("color: red;");
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("static css eval dependency invalidation removes stale owners and virtual css", async () => {
      const fixture = await createImportedCssPropViteFixture(
        "static-css-eval-dependency-invalidation-"
      );

      const ownerModule: Module = { lastInvalidationTimestamp: 2001 };
      const sidecarModule: Module = { lastInvalidationTimestamp: 2002 };
      const virtualModule: Module = { lastInvalidationTimestamp: 2003 };
      const modules = new Map<string, Module>([
        [fixture.entryPath, ownerModule]
      ]);

      const getModuleById = vi.fn((moduleId: string) => modules.get(moduleId));
      const invalidateModule = vi.fn();

      try {
        const babelTransformSpy = await spyOnSourceBabelTransform();
        const harness = await createViteHarness({
          configOverrides: {
            command: "serve",
            mode: "development",
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          },
          server: {
            moduleGraph: {
              getModuleById,
              invalidateModule
            }
          }
        });

        const redArtifact = await transformImportedCssPropToVirtualCss(
          harness,
          fixture.entryPath,
          fixture.entrySource
        );

        modules.set(redArtifact.extractedId, sidecarModule);
        modules.set(redArtifact.resolvedVirtualId, virtualModule);

        await fs.promises.writeFile(
          fixture.stylesPath,
          createImportedStyleSource("blue")
        );
        await harness.transform(
          fixture.stylesPath,
          await fs.promises.readFile(fixture.stylesPath, "utf8")
        );

        expect(invalidateModule).toHaveBeenCalledWith(ownerModule);
        expect(invalidateModule).not.toHaveBeenCalledWith(sidecarModule);
        expect(invalidateModule).not.toHaveBeenCalledWith(virtualModule);
        expect(ownerModule.lastHMRTimestamp).toBe(2001);
        expect(await harness.load(redArtifact.extractedId)).toBe(
          redArtifact.extractedSource
        );
        expect(await harness.load(redArtifact.resolvedVirtualId)).toBe(
          redArtifact.virtualCss
        );

        const blueArtifact = await transformImportedCssPropToVirtualCss(
          harness,
          fixture.entryPath,
          fixture.entrySource
        );

        modules.set(blueArtifact.extractedId, sidecarModule);
        modules.set(blueArtifact.resolvedVirtualId, virtualModule);

        expect(blueArtifact.virtualCss).toContain("color: blue;");

        babelTransformSpy.mockResolvedValue(
          createBabelTransformFixture({
            code: "export const App = () => null;",
            result: ["", ""],
            staticCssEval: undefined
          })
        );
        await harness.transform(
          fixture.entryPath,
          "export const App = () => null;"
        );

        invalidateModule.mockClear();
        await harness.transform(
          fixture.stylesPath,
          await fs.promises.readFile(fixture.stylesPath, "utf8")
        );

        expect(invalidateModule).not.toHaveBeenCalled();
        // Already resolved HMR requests receive empty CSS to clear old rules.
        expect(await harness.load(blueArtifact.resolvedVirtualId)).toBe("");
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("supplies Vite canonical resolver fields to the static css eval source provider", async () => {
      const fixture = await createImportedCssPropViteFixture(
        "jsx-css-prop-provider-canonical-"
      );

      const captured: {
        loadedSource?: StaticCssEvalLoadedSource | null;
        resolution?: StaticCssEvalSourceResolution | null;
      } = {};

      try {
        const integrationModule = await import("@mincho-js/integration");
        vi.spyOn(integrationModule, "babelTransformSource").mockImplementation(
          async ({
            babel: options = {}
          }: Parameters<typeof babelTransformSource>[0]) => {
            const sourceProvider = (options as BabelOptions | undefined)
              ?.staticCssEvalSourceProvider;

            if (!sourceProvider) {
              throw new Error("Expected Vite static css eval source provider");
            }

            captured.resolution = await sourceProvider.resolve(
              fixture.entryPath,
              "./styles"
            );

            if (!captured.resolution?.normalizedPathKey) {
              throw new Error("Expected canonical Vite source resolution");
            }

            captured.loadedSource = await sourceProvider.load(
              captured.resolution.normalizedPathKey
            );

            return createBabelTransformFixture({
              code: fixture.entrySource,
              result: ["", ""],
              staticCssEval: {
                dependencyFiles: [
                  captured.resolution.resolvedFile ??
                    captured.resolution.id ??
                    captured.resolution.normalizedPathKey
                ]
              }
            });
          }
        );

        const harness = await createViteHarness({
          configOverrides: {
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          },

          resolve(source) {
            return source === "./styles"
              ? { id: `/@fs${fixture.stylesPath}?import#hmr` }
              : null;
          }
        });

        await harness.transform(fixture.entryPath, fixture.entrySource);

        const stylesRealpath = normalizePath(
          await fs.promises.realpath(fixture.stylesPath)
        );

        const resolution = captured.resolution;
        const loadedSource = captured.loadedSource;

        if (!resolution || !loadedSource) {
          throw new Error(
            "Expected captured Vite static css provider metadata"
          );
        }

        expect(resolution).toMatchObject({
          id: stylesRealpath,
          resolvedFile: stylesRealpath,
          canonicalModuleId: stylesRealpath,
          normalizedPathKey: stylesRealpath,
          realpath: stylesRealpath,
          sourceIdentity: {
            sourceHash: expect.stringMatching(/^mtime:/)
          },
          resolverKind: "vite"
        });
        expect(loadedSource).toMatchObject({
          sourceText: fixture.styleSource,
          resolvedFile: stylesRealpath,
          canonicalModuleId: stylesRealpath,
          normalizedPathKey: stylesRealpath,
          realpath: stylesRealpath,
          sourceIdentity: {
            sourceHash: expect.stringMatching(/^mtime:/)
          },
          resolverKind: "vite"
        });
        expect(harness.watchFiles).toContain(stylesRealpath);
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("supplies Vite package data virtual and unsupported source records to static css eval", async () => {
      const fixture = await createJsxCssPropViteFixture(
        "static-css-eval-provider-package-data-virtual-",
        `
          import { button } from "@pkg/styles";
          import { token } from "@pkg/styles/styles.json";
          import rawTokens from "@pkg/styles/tokens.css?raw";
          import textToken from "@pkg/styles/token.txt?text";
          import assetUrl from "@pkg/styles/asset.svg?url";
          import wasmUrl from "@pkg/styles/icon.wasm?url";
          import initWasm from "@pkg/styles/icon.wasm?init";
          import { virtualButton } from "virtual:mincho-test-styles";
          import { externalButton } from "@pkg/external";

          function App() {
            return <>
              <div css={button} />
              <div css={token} />
              <div css={rawTokens} />
              <div css={textToken} />
              <div css={assetUrl} />
              <div css={wasmUrl} />
              <div css={initWasm} />
              <div css={virtualButton} />
              <div css={externalButton} />
            </>;
          }

          export { App };
        `
      );

      const packageRoot = join(fixture.root, "node_modules/@pkg/styles");
      const packageIndexPath = join(packageRoot, "index.ts");
      const packageJsonPath = join(packageRoot, "styles.json");
      const rawTokensPath = join(packageRoot, "tokens.css");
      const textTokenPath = join(packageRoot, "token.txt");
      const assetPath = join(packageRoot, "asset.svg");
      const wasmPath = join(packageRoot, "icon.wasm");
      const virtualId = "\0virtual:mincho-test-styles";
      const captured: {
        loaded: Record<string, StaticCssEvalLoadedSource | null | undefined>;
        resolved: Record<
          string,
          StaticCssEvalSourceResolution | null | undefined
        >;
      } = { loaded: {}, resolved: {} };

      try {
        const integrationModule = await import("@mincho-js/integration");
        await fs.promises.mkdir(packageRoot, { recursive: true });
        await fs.promises.writeFile(
          packageIndexPath,
          'export const button = { color: "red" } as const;',
          "utf8"
        );
        await fs.promises.writeFile(
          packageJsonPath,
          JSON.stringify({ token: { color: "green" } }),
          "utf8"
        );
        await fs.promises.writeFile(
          rawTokensPath,
          ".token { color: blue; }",
          "utf8"
        );
        await fs.promises.writeFile(textTokenPath, "purple", "utf8");
        await fs.promises.writeFile(assetPath, "<svg></svg>", "utf8");
        await fs.promises.writeFile(wasmPath, "wasm-init", "utf8");

        vi.spyOn(integrationModule, "babelTransformSource").mockImplementation(
          async ({
            babel: options = {}
          }: Parameters<typeof babelTransformSource>[0]) => {
            const sourceProvider = options.staticCssEvalSourceProvider;

            if (!sourceProvider) {
              throw new Error("Expected Vite static css eval source provider");
            }

            const importPaths = [
              "@pkg/styles",
              "@pkg/styles/styles.json",
              "@pkg/styles/tokens.css?raw",
              "@pkg/styles/token.txt?text",
              "@pkg/styles/asset.svg?url",
              "@pkg/styles/icon.wasm?url",
              "@pkg/styles/icon.wasm?init",
              "virtual:mincho-test-styles",
              "@pkg/external"
            ] as const;

            for (const importPath of importPaths) {
              const resolution = await sourceProvider.resolve(
                fixture.entryPath,
                importPath
              );

              captured.resolved[importPath] = resolution;
              captured.loaded[importPath] = resolution?.normalizedPathKey
                ? await sourceProvider.load(resolution.normalizedPathKey)
                : undefined;
            }

            return createBabelTransformFixture({
              code: fixture.source,
              result: ["", ""]
            });
          }
        );

        const virtualTransform = vi.fn(async (id: string) =>
          id === virtualId
            ? {
                code: 'export const virtualButton = { color: "blue" } as const;'
              }
            : null
        );

        const harness = await createViteHarness({
          configOverrides: {
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          },

          resolve(source) {
            if (source === "@pkg/styles") {
              return { id: `/@fs${packageIndexPath}?import` };
            }
            if (source === "@pkg/styles/styles.json") {
              return { id: `/@fs${packageJsonPath}?import` };
            }
            if (source === "@pkg/styles/tokens.css?raw") {
              return { id: `/@fs${rawTokensPath}?raw` };
            }
            if (source === "@pkg/styles/token.txt?text") {
              return { id: `/@fs${textTokenPath}?text` };
            }
            if (source === "@pkg/styles/asset.svg?url") {
              return { id: `/@fs${assetPath}?url` };
            }
            if (source === "@pkg/styles/icon.wasm?url") {
              return { id: `/@fs${wasmPath}?url` };
            }
            if (source === "@pkg/styles/icon.wasm?init") {
              return { id: `/@fs${wasmPath}?init` };
            }
            if (source === "virtual:mincho-test-styles") {
              return { id: virtualId };
            }
            if (source === "@pkg/external") {
              return { id: source, external: true };
            }

            return null;
          },

          server: {
            moduleGraph: {
              getModuleById: () => undefined,

              invalidateModule: vi.fn()
            },
            pluginContainer: {
              load: virtualTransform,

              transform: async (code) => ({ code })
            }
          }
        });

        await harness.transform(fixture.entryPath, fixture.source);

        const packageRealpath = normalizePath(
          await fs.promises.realpath(packageIndexPath)
        );

        const jsonRealpath = normalizePath(
          await fs.promises.realpath(packageJsonPath)
        );

        const rawRealpath = normalizePath(
          await fs.promises.realpath(rawTokensPath)
        );

        const textRealpath = normalizePath(
          await fs.promises.realpath(textTokenPath)
        );

        const assetRealpath = normalizePath(
          await fs.promises.realpath(assetPath)
        );

        const wasmRealpath = normalizePath(
          await fs.promises.realpath(wasmPath)
        );

        const assetUrl = "/node_modules/@pkg/styles/asset.svg";
        const wasmUrl = "/node_modules/@pkg/styles/icon.wasm";

        expect(captured.resolved["@pkg/styles"]).toMatchObject({
          resolvedFile: packageRealpath,
          normalizedPathKey: packageRealpath,
          realpath: packageRealpath,
          sourceKind: "package-source",
          sourceOrigin: "package",
          watchFiles: [packageRealpath],
          resolverKind: "vite"
        });
        expect(captured.loaded["@pkg/styles"]).toMatchObject({
          sourceText: 'export const button = { color: "red" } as const;',
          resolvedFile: packageRealpath,
          sourceKind: "package-source",
          sourceOrigin: "package",
          watchFiles: [packageRealpath],
          resolverKind: "vite"
        });
        expect(captured.resolved["@pkg/styles/styles.json"]).toMatchObject({
          resolvedFile: `${jsonRealpath}?import`,
          normalizedPathKey: `${jsonRealpath}?import`,
          realpath: jsonRealpath,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [jsonRealpath]
        });
        expect(captured.loaded["@pkg/styles/styles.json"]).toMatchObject({
          sourceText: JSON.stringify({ token: { color: "green" } }),
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [jsonRealpath]
        });
        expect(captured.resolved["@pkg/styles/tokens.css?raw"]).toMatchObject({
          resolvedFile: `${rawRealpath}?raw`,
          normalizedPathKey: `${rawRealpath}?raw`,
          realpath: rawRealpath,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [rawRealpath]
        });
        expect(captured.resolved["@pkg/styles/token.txt?text"]).toMatchObject({
          resolvedFile: `${textRealpath}?text`,
          normalizedPathKey: `${textRealpath}?text`,
          realpath: textRealpath,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [textRealpath]
        });
        expect(captured.loaded["@pkg/styles/token.txt?text"]).toMatchObject({
          sourceText: `export default "purple";\n`,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [textRealpath]
        });
        expect(captured.resolved["@pkg/styles/asset.svg?url"]).toMatchObject({
          resolvedFile: `${assetRealpath}?url`,
          normalizedPathKey: `${assetRealpath}?url`,
          realpath: assetRealpath,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [assetRealpath]
        });
        expect(captured.loaded["@pkg/styles/asset.svg?url"]).toMatchObject({
          sourceText: `export default ${JSON.stringify(assetUrl)};\n`,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [assetRealpath]
        });
        expect(captured.resolved["@pkg/styles/icon.wasm?url"]).toMatchObject({
          resolvedFile: `${wasmRealpath}?url`,
          normalizedPathKey: `${wasmRealpath}?url`,
          realpath: wasmRealpath,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [wasmRealpath]
        });
        expect(captured.loaded["@pkg/styles/icon.wasm?url"]).toMatchObject({
          sourceText: `export default ${JSON.stringify(wasmUrl)};\n`,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [wasmRealpath]
        });
        expect(captured.resolved["@pkg/styles/icon.wasm?init"]).toMatchObject({
          resolvedFile: `${wasmRealpath}?init`,
          normalizedPathKey: `${wasmRealpath}?init`,
          realpath: wasmRealpath,
          sourceKind: "static-data",
          sourceOrigin: "data",
          watchFiles: [wasmRealpath]
        });
        expect(captured.resolved["virtual:mincho-test-styles"]).toMatchObject({
          resolvedFile: virtualId,
          canonicalModuleId: virtualId,
          normalizedPathKey: virtualId,
          sourceKind: "provider-virtual",
          sourceOrigin: "provider"
        });
        expect(captured.loaded["virtual:mincho-test-styles"]).toMatchObject({
          sourceText:
            'export const virtualButton = { color: "blue" } as const;',
          sourceKind: "provider-virtual",
          sourceOrigin: "provider"
        });
        expect(virtualTransform).toHaveBeenCalledWith(virtualId);
        expect(captured.resolved["@pkg/external"]).toMatchObject({
          resolvedFile: "external:mincho-static-css-eval:%40pkg%2Fexternal",
          sourceKind: "external-no-source",
          sourceOrigin: "external",
          unsupportedReason: "external-no-source"
        });
        expect(captured.loaded["@pkg/external"]).toBeNull();
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("statically evaluates Vite static css eval package url wasm and provider virtual css prop imports", async () => {
      const fixture = await createJsxCssPropViteFixture(
        "static-css-eval-package-virtual-transform-",
        `
          import defaultButton, { button } from "@pkg/styles";
          import * as styles from "@pkg/styles";
          import assetUrl from "@pkg/styles/asset.svg?url";
          import wasmUrl from "@pkg/styles/icon.wasm?url";
          import { virtualButton } from "virtual:mincho-test-styles";

          function App() {
            return <>
              <div css={button} />
              <div css={defaultButton} />
              <div css={styles.card} />
              <div css={assetUrl} />
              <div css={wasmUrl} />
              <div css={virtualButton} />
            </>;
          }

          export { App };
        `
      );

      const packageRoot = join(fixture.root, "node_modules/@pkg/styles");
      const packageIndexPath = join(packageRoot, "index.ts");
      const assetPath = join(packageRoot, "asset.svg");
      const wasmPath = join(packageRoot, "icon.wasm");
      const virtualId = "\0virtual:mincho-test-styles";

      try {
        await fs.promises.mkdir(packageRoot, { recursive: true });
        await fs.promises.writeFile(
          packageIndexPath,
          `
            export const button = { color: "red" } as const;
            export const card = { color: "green" } as const;
            export default { color: "orange" } as const;
          `,
          "utf8"
        );
        await fs.promises.writeFile(assetPath, "<svg></svg>", "utf8");
        await fs.promises.writeFile(wasmPath, "wasm-binary", "utf8");
        await spyOnSourceBabelTransform();

        const harness = await createViteHarness({
          configOverrides: {
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          },

          resolve(source) {
            if (source === "@pkg/styles") {
              return { id: `/@fs${packageIndexPath}?import` };
            }
            if (source === "@pkg/styles/asset.svg?url") {
              return { id: `/@fs${assetPath}?url` };
            }
            if (source === "@pkg/styles/icon.wasm?url") {
              return { id: `/@fs${wasmPath}?url` };
            }
            if (source === "virtual:mincho-test-styles") {
              return { id: virtualId };
            }

            return null;
          },

          server: {
            moduleGraph: {
              getModuleById: () => undefined,

              invalidateModule: vi.fn()
            },
            pluginContainer: {
              async load(id) {
                return id === virtualId
                  ? {
                      code: 'export const virtualButton = { color: "blue" } as const;'
                    }
                  : null;
              },

              transform: async (code) => ({ code })
            }
          }
        });

        const artifact = await transformImportedCssPropToVirtualCss(
          harness,
          fixture.entryPath,
          fixture.source
        );

        expect(artifact.virtualCss).toContain("color: red;");
        expect(artifact.virtualCss).toContain("color: orange;");
        expect(artifact.virtualCss).toContain("color: green;");
        expect(artifact.virtualCss).not.toContain("<svg></svg>");
        expect(artifact.virtualCss).not.toContain("wasm-binary");
        expect(artifact.virtualCss).toContain("color: blue;");
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("registers dependency files for successful imported evaluations", async () => {
      const supportedFixture = await createImportedCssPropViteFixture(
        "jsx-css-prop-imported-watch-supported-"
      );

      try {
        await spyOnSourceBabelTransform();

        const supportedHarness = await createViteHarness({
          configOverrides: {
            root: supportedFixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        await transformImportedCssPropToVirtualCss(
          supportedHarness,
          supportedFixture.entryPath,
          supportedFixture.entrySource
        );

        expect(supportedHarness.watchFiles).toContain(
          normalizePath(await fs.promises.realpath(supportedFixture.stylesPath))
        );
      } finally {
        await fs.promises.rm(supportedFixture.root, {
          force: true,
          recursive: true
        });
      }
    });

    it("registers direct re-export dependency metadata without re-deriving provenance", async () => {
      const fixture = await createImportedCssPropViteFixture(
        "jsx-css-prop-imported-watch-reexport-",
        {
          entrySource: createImportedCssPropEntrySource("./barrel")
        }
      );

      const barrelPath = join(fixture.srcRoot, "barrel.ts");
      const buttonPath = join(fixture.srcRoot, "button.ts");

      try {
        const integrationModule = await import("@mincho-js/integration");
        await fs.promises.writeFile(
          barrelPath,
          'export { button } from "./button";'
        );
        await fs.promises.writeFile(
          buttonPath,
          'export const button = { color: "red" } as const;'
        );

        const barrelRealpath = normalizePath(
          await fs.promises.realpath(barrelPath)
        );

        const buttonRealpath = normalizePath(
          await fs.promises.realpath(buttonPath)
        );

        vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue(
          createBabelTransformFixture({
            code: fixture.entrySource,
            result: ["", ""],
            staticCssEval: {
              dependencyFiles: [barrelRealpath],
              dependencies: [
                { file: barrelRealpath, kind: "reexported" },
                { file: buttonRealpath, kind: "reexported" }
              ],
              resolvedDependencies: [
                {
                  resolvedFile: barrelRealpath,
                  canonicalModuleId: `/@fs${barrelRealpath}?import`,
                  normalizedPathKey: barrelRealpath
                },
                {
                  resolvedFile: buttonRealpath,
                  canonicalModuleId: `ssr:/@fs${buttonRealpath}?import`,
                  normalizedPathKey: buttonRealpath
                }
              ],
              cacheKeys: [
                {
                  resolvedFile: buttonRealpath,
                  resolvedId: `/@fs${buttonRealpath}?import`
                }
              ],
              resolvedModuleIds: [
                `/@fs${barrelRealpath}?import`,
                `ssr:/@fs${buttonRealpath}?import`
              ]
            }
          })
        );

        const harness = await createViteHarness({
          configOverrides: {
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        await harness.transform(fixture.entryPath, fixture.entrySource);

        expect(new Set(harness.watchFiles)).toEqual(
          new Set([barrelRealpath, buttonRealpath])
        );
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("refreshes export-star namespace member watch dependencies when leaf and barrel targets change", async () => {
      const fixture = await createImportedCssPropViteFixture(
        "jsx-css-prop-imported-export-star-namespace-watch-",
        {
          entrySource: createNamespaceCssPropEntrySource()
        }
      );

      const barrelPath = join(fixture.srcRoot, "barrel.ts");
      const buttonPath = join(fixture.srcRoot, "button.ts");
      const primaryButtonPath = join(fixture.srcRoot, "primaryButton.ts");

      try {
        await spyOnSourceBabelTransform();
        await fs.promises.writeFile(barrelPath, 'export * from "./button";');
        await fs.promises.writeFile(
          buttonPath,
          'export const button = { primary: { color: "red" } } as const;'
        );
        await fs.promises.writeFile(
          primaryButtonPath,
          'export const button = { primary: { color: "green" } } as const;'
        );

        const harness = await createViteHarness({
          configOverrides: {
            command: "serve",
            mode: "development",
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        const barrelRealpath = normalizePath(
          await fs.promises.realpath(barrelPath)
        );

        const buttonRealpath = normalizePath(
          await fs.promises.realpath(buttonPath)
        );

        const primaryButtonRealpath = normalizePath(
          await fs.promises.realpath(primaryButtonPath)
        );

        const redArtifact = await transformImportedCssPropToVirtualCss(
          harness,
          fixture.entryPath,
          fixture.entrySource
        );

        expect(redArtifact.virtualCss).toContain("color: red;");
        expect(new Set(harness.watchFiles)).toEqual(
          new Set([barrelRealpath, buttonRealpath])
        );

        await fs.promises.writeFile(
          buttonPath,
          'export const button = { primary: { color: "blue" } } as const;'
        );
        await harness.transform(
          buttonPath,
          await fs.promises.readFile(buttonPath, "utf8")
        );

        expect(await harness.load(redArtifact.resolvedVirtualId)).toBe(
          redArtifact.virtualCss
        );

        harness.watchFiles.length = 0;

        const blueArtifact = await transformImportedCssPropToVirtualCss(
          harness,
          fixture.entryPath,
          fixture.entrySource
        );

        expect(blueArtifact.virtualCss).toContain("color: blue;");
        expect(new Set(harness.watchFiles)).toEqual(
          new Set([barrelRealpath, buttonRealpath])
        );

        await fs.promises.writeFile(
          barrelPath,
          'export * from "./primaryButton";'
        );
        await harness.transform(
          barrelPath,
          await fs.promises.readFile(barrelPath, "utf8")
        );

        expect(await harness.load(blueArtifact.resolvedVirtualId)).toBe(
          blueArtifact.virtualCss
        );

        const greenArtifact = await transformImportedCssPropToVirtualCss(
          harness,
          fixture.entryPath,
          fixture.entrySource
        );

        expect(greenArtifact.virtualCss).toContain("color: green;");
        expect(new Set(harness.watchFiles)).toEqual(
          new Set([barrelRealpath, buttonRealpath, primaryButtonRealpath])
        );

        await harness.transform(
          buttonPath,
          await fs.promises.readFile(buttonPath, "utf8")
        );

        expect(await harness.load(greenArtifact.resolvedVirtualId)).toContain(
          "color: green;"
        );
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it.each(["provider", "transform", "disk"])(
      "keeps file source observations stable and detects changes from the %s",
      async (origin: string) => {
        const fixture = await createImportedCssPropViteFixture(
          "cjs-source-origins-",
          {
            entrySource:
              'const styles = require("./styles"); export const value = styles.value;',
            styleSource: 'exports.value = "red";'
          }
        );

        try {
          await spyOnSourceBabelTransform();

          const otherOwner = join(fixture.srcRoot, "other.ts");
          const ownerModule = {};
          const otherModule = {};
          const invalidateModule = vi.fn();
          const harness = await createViteHarness({
            configOverrides: {
              command: "serve",
              mode: "development",
              root: fixture.root
            },

            resolve(id) {
              return id === "./styles" ? { id: fixture.stylesPath } : null;
            },

            server: {
              moduleGraph: {
                getModuleById(id) {
                  if (id === fixture.entryPath) return ownerModule;
                  if (id === otherOwner) return otherModule;
                },

                invalidateModule
              }
            }
          });

          // An earlier plugin changes the transform input; the provider reads disk.
          const transformInput = `// earlier plugin\n${fixture.styleSource}`;
          await harness.transform(fixture.entryPath, fixture.entrySource);

          for (const owner of [
            fixture.entryPath,
            otherOwner,
            fixture.entryPath,
            otherOwner
          ]) {
            await harness.transform(fixture.stylesPath, transformInput);
            const code = extractViteTransformCode(
              await harness.transform(owner, fixture.entrySource),
              "Expected CommonJS owner normalization"
            );

            expect(code).toContain("_cjsImport.default");
          }

          expect(invalidateModule).not.toHaveBeenCalled();

          if (origin !== "transform") {
            await fs.promises.writeFile(
              fixture.stylesPath,
              'exports.value = "blue";'
            );
            if (origin === "disk")
              await harness.transform(fixture.stylesPath, transformInput);
            else
              await harness.transform(fixture.entryPath, fixture.entrySource);
          } else {
            await harness.transform(
              fixture.stylesPath,
              transformInput.replace("red", "blue")
            );
          }

          expect(invalidateModule.mock.calls.flat()).toContain(otherModule);

          invalidateModule.mockClear();
          await harness.transform(otherOwner, fixture.entrySource);
          expect(invalidateModule).not.toHaveBeenCalled();
        } finally {
          await fs.promises.rm(fixture.root, { force: true, recursive: true });
        }
      }
    );

    it.each(["virtual:styles.js", "\0virtual:styles.js"])(
      "keeps source observations stable when loading %s repeatedly",
      async (virtualId: string) => {
        await spyOnSourceBabelTransform();

        const source = `const styles = require(${JSON.stringify(virtualId)}); export const value = styles.value;`;
        let virtualSource = 'exports.value = "red";';
        const otherOwner = join(viteConsumerRootPath, "src/other.ts");
        const ownerModule = {};
        const otherModule = {};
        const invalidateModule = vi.fn();
        const transformedSources: string[] = [];
        const harness = await createViteHarness({
          configOverrides: { command: "serve", mode: "development" },

          resolve(id) {
            return id === virtualId ? { id } : null;
          },

          server: {
            moduleGraph: {
              getModuleById(id) {
                if (id === viteConsumerEntryPath) return ownerModule;
                if (id === otherOwner) return otherModule;
              },

              invalidateModule
            },
            pluginContainer: {
              async load(id) {
                return id === virtualId ? { code: virtualSource } : null;
              },

              async transform(code, id) {
                const result = await harness.transform(id, code);
                const transformed = result
                  ? extractViteTransformCode(result, "Expected virtual source")
                  : code;
                transformedSources.push(transformed);

                return { code: transformed };
              }
            }
          }
        });

        for (const owner of [
          viteConsumerEntryPath,
          otherOwner,
          viteConsumerEntryPath,
          otherOwner
        ]) {
          const code = extractViteTransformCode(
            await harness.transform(owner, source),
            "Expected CommonJS owner normalization"
          );

          // The evaluator still receives the provider's transformed source.
          expect(code.includes("_cjsImport.default")).toBe(
            virtualId.startsWith("\0")
          );
        }

        expect(transformedSources.length).toBeGreaterThan(0);
        if (!virtualId.startsWith("\0"))
          expect(transformedSources[0]).toContain("export default");
        expect(invalidateModule).not.toHaveBeenCalled();

        virtualSource = 'exports.value = "blue";';
        await harness.transform(virtualId, virtualSource);
        await harness.transform(viteConsumerEntryPath, source);

        expect(invalidateModule.mock.calls.flat()).toContain(otherModule);
        expect(transformedSources[transformedSources.length - 1]).toContain(
          '"blue"'
        );

        invalidateModule.mockClear();
        await harness.transform(otherOwner, source);
        expect(invalidateModule).not.toHaveBeenCalled();
      }
    );

    it("invalidates CommonJS require css prop dependencies from integration metadata", async () => {
      const fixture = await createImportedCssPropViteFixture(
        "jsx-css-prop-cjs-require-watch-",
        {
          entrySource: `
            const styles = require("./styles");

            function App() {
              return <div css={styles.button} />;
            }

            export { App };
          `,
          styleSource: `exports.button = { color: "red" };`
        }
      );

      try {
        await spyOnSourceBabelTransform();

        const harness = await createViteHarness({
          configOverrides: {
            command: "serve",
            mode: "development",
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        const stylesRealpath = normalizePath(
          await fs.promises.realpath(fixture.stylesPath)
        );

        const redArtifact = await transformImportedCssPropToVirtualCss(
          harness,
          fixture.entryPath,
          fixture.entrySource
        );

        expect(redArtifact.virtualCss).toContain("color: red;");
        expect(new Set(harness.watchFiles)).toEqual(new Set([stylesRealpath]));

        await fs.promises.writeFile(
          fixture.stylesPath,
          `exports.button = { color: "blue" };`
        );
        await harness.transform(
          fixture.stylesPath,
          await fs.promises.readFile(fixture.stylesPath, "utf8")
        );

        expect(await harness.load(redArtifact.resolvedVirtualId)).toBe(
          redArtifact.virtualCss
        );

        const blueArtifact = await transformImportedCssPropToVirtualCss(
          harness,
          fixture.entryPath,
          fixture.entrySource
        );

        expect(blueArtifact.virtualCss).toContain("color: blue;");
        expect(new Set(harness.watchFiles)).toEqual(new Set([stylesRealpath]));
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("registers whole namespace export-star watch metadata from Babel integration", async () => {
      const fixture = await createImportedCssPropViteFixture(
        "jsx-css-prop-whole-namespace-export-star-watch-",
        {
          entrySource: createNamespaceCssPropEntrySource("./barrel", "styles")
        }
      );

      const barrelPath = join(fixture.srcRoot, "barrel.ts");
      const resetPath = join(fixture.srcRoot, "reset.ts");
      const buttonPath = join(fixture.srcRoot, "button.ts");

      try {
        const integrationModule = await import("@mincho-js/integration");
        await fs.promises.writeFile(
          barrelPath,
          'export { default } from "./reset"; export * from "./button";'
        );
        await fs.promises.writeFile(
          resetPath,
          "export default { margin: 0 } as const;"
        );
        await fs.promises.writeFile(
          buttonPath,
          'export const button = { color: "red" } as const;'
        );

        const barrelRealpath = normalizePath(
          await fs.promises.realpath(barrelPath)
        );

        const resetRealpath = normalizePath(
          await fs.promises.realpath(resetPath)
        );

        const buttonRealpath = normalizePath(
          await fs.promises.realpath(buttonPath)
        );

        const transformResult: BabelTransformResult =
          createBabelTransformFixture({
            code: fixture.entrySource,
            result: ["", ""],
            staticCssEval: createExportStarStaticCssEvalMetadata({
              barrelPath: barrelRealpath,
              explicitDefaultPath: resetRealpath,
              terminalLeafPath: buttonRealpath
            })
          });

        vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue(
          transformResult
        );

        const harness = await createViteHarness({
          configOverrides: {
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        await harness.transform(fixture.entryPath, fixture.entrySource);

        expect(new Set(harness.watchFiles)).toEqual(
          new Set([barrelRealpath, resetRealpath, buttonRealpath])
        );
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("refuses virtual and third-party static css evaluation at boundaries", async () => {
      const fallbackFixture = await createJsxCssPropViteFixture(
        "jsx-css-prop-imported-boundary-fallback-",
        `
          import { button } from "virtual:styles";
          import { packageButton } from "pkg/styles";

          function App() {
            return <>
              <div css={button} />
              <div css={packageButton} />
            </>;
          }

          export { App };
        `
      );

      const staticRuleFixture = await createJsxCssPropViteFixture(
        "jsx-css-prop-imported-boundary-static-rule-",
        createImportedCssPropStaticRuleEntrySource("pkg/styles")
      );

      try {
        await spyOnSourceBabelTransform();

        const missingVirtualId = "\0virtual:styles";
        const fallbackHarness = await createViteHarness({
          configOverrides: {
            root: fallbackFixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          },

          resolve(source) {
            return source === "virtual:styles"
              ? { id: missingVirtualId }
              : null;
          },

          server: {
            moduleGraph: {
              getModuleById: () => undefined,

              invalidateModule: vi.fn()
            },
            pluginContainer: {
              load: vi.fn(async () => null),

              transform: async (code) => ({ code })
            }
          }
        });

        await expect(
          fallbackHarness.transform(
            fallbackFixture.entryPath,
            fallbackFixture.source
          )
        ).rejects.toThrow(
          "Cannot statically evaluate css prop value: provider virtual module"
        );

        expect(fallbackHarness.watchFiles).toEqual([]);

        const staticRuleHarness = await createViteHarness({
          configOverrides: {
            root: staticRuleFixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        await expect(
          staticRuleHarness.transform(
            staticRuleFixture.entryPath,
            staticRuleFixture.source
          )
        ).rejects.toThrow("Cannot statically evaluate css prop value");

        expect(staticRuleHarness.watchFiles).toEqual([]);
      } finally {
        await Promise.all([
          fs.promises.rm(fallbackFixture.root, {
            force: true,
            recursive: true
          }),
          fs.promises.rm(staticRuleFixture.root, {
            force: true,
            recursive: true
          })
        ]);
      }
    });

    it("clears stale generated CSS when a project-local dependency disappears", async () => {
      const fixture = await createImportedCssPropViteFixture(
        "jsx-css-prop-imported-deleted-dependency-"
      );

      try {
        await spyOnSourceBabelTransform();

        const harness = await createViteHarness({
          configOverrides: {
            command: "serve",
            mode: "development",
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        const redArtifact = await transformImportedCssPropToVirtualCss(
          harness,
          fixture.entryPath,
          fixture.entrySource
        );

        expect(redArtifact.virtualCss).toContain("color: red;");

        await fs.promises.rm(fixture.stylesPath, { force: true });
        await harness.transform(fixture.stylesPath, "");

        expect(await harness.load(redArtifact.extractedId)).toBeNull();
        expect(await harness.load(redArtifact.resolvedVirtualId)).toBe("");
        await expect(
          harness.transform(fixture.entryPath, fixture.entrySource)
        ).rejects.toThrow('import "./styles" could not be resolved');

        expect(await harness.load(redArtifact.extractedId)).toBeNull();
        expect(await harness.load(redArtifact.resolvedVirtualId)).toBe("");
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("lowers v2 class-value component and pre-css spread css props before React JSX handling", async () => {
      const fixture = await createJsxCssPropViteFixture(
        "jsx-css-prop-v2-class-value-",
        createJsxCssPropV2ClassValueFixtureSource()
      );

      try {
        const babelTransformSpy = await spyOnSourceBabelTransform();
        const harness = await createViteHarness({
          configOverrides: {
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        const transformedEntry = extractViteTransformCode(
          await harness.transform(fixture.entryPath, fixture.source),
          "Expected v2 class-value css-prop entry transform to return code"
        );

        const cxIdentifier = extractCxIdentifierFromSource(transformedEntry);

        expect(babelTransformSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            filename: fixture.entryPath,
            source: fixture.source,
            babel: expect.objectContaining({
              jsxCssProp: true,
              staticCssEvalSourceProvider: expect.any(Object)
            })
          })
        );
        expect(transformedEntry).not.toContain(" css=");
        expect(transformedEntry).not.toContain("css={styleA}");
        expect(transformedEntry).not.toContain("css={styleB}");
        expect(transformedEntry).not.toContain("css(styleA)");
        expect(transformedEntry).not.toContain("_css(styleA)");

        expectSourceToContainV2ClassValueCssPropLowering(
          transformedEntry,
          cxIdentifier
        );
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("preserves downstream transforms when enabled jsx css prop processing is unused", async () => {
      const fixture = await createJsxCssPropViteFixture(
        "jsx-css-prop-unused-",
        `
          function App() {
            return <div className="base" />;
          }

          export { App };
        `
      );

      try {
        const babelTransformSpy = await spyOnSourceBabelTransform();
        const harness = await createViteHarness({
          configOverrides: {
            root: fixture.root
          },
          pluginOptions: {
            jsxCssProp: true
          }
        });

        await expect(
          harness.transform(fixture.entryPath, fixture.source)
        ).resolves.toBeNull();

        expect(babelTransformSpy).not.toHaveBeenCalled();
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("leaves jsx css prop lowering disabled by default and by explicit false", async () => {
      const fixture = await createJsxCssPropViteFixture(
        "jsx-css-prop-disabled-"
      );

      const disabledCases: {
        label: string;
        pluginOptions?: MinchoVitePluginOptions;
        expectedOptions?: BabelOptions;
      }[] = [
        { label: "default" },
        {
          label: "empty optimize",
          pluginOptions: { babel: { optimize: {} } },
          expectedOptions: { optimize: {} }
        },
        {
          label: "inactive optimize",
          pluginOptions: {
            babel: { optimize: { defineRulesCxConditions: false } }
          },
          expectedOptions: { optimize: { defineRulesCxConditions: false } }
        },
        {
          label: "explicit evaluation shortcut opt-ins",
          pluginOptions: {
            optimize: { dependencyGraph: true, staticStyles: true }
          },
          expectedOptions: {
            optimize: { dependencyGraph: true, staticStyles: true }
          }
        },
        {
          label: "only defined top-level optimization fields override Babel",
          pluginOptions: {
            babel: {
              optimize: {
                pureFunctions: false,
                staticRecipes: false,
                styledComponents: false,
                defineRulesCxConditions: true
              }
            },
            optimize: { pureFunctions: undefined, styledComponents: true }
          },
          expectedOptions: {
            optimize: {
              pureFunctions: false,
              staticRecipes: false,
              styledComponents: true,
              defineRulesCxConditions: true
            }
          }
        },
        {
          label: "explicit false",
          pluginOptions: { jsxCssProp: false },
          expectedOptions: { jsxCssProp: false }
        },
        {
          label: "explicit false with optimize",
          pluginOptions: {
            babel: { optimize: { defineRulesCxConditions: true } },
            jsxCssProp: false
          },
          expectedOptions: {
            jsxCssProp: false,
            optimize: { defineRulesCxConditions: true }
          }
        }
      ];

      try {
        const babelTransformSpy = await spyOnSourceBabelTransform();
        const eligibilitySpy = vi.spyOn(
          await import("@mincho-js/integration"),
          "internalCanSkipMinchoTransform"
        );

        for (const disabledCase of disabledCases) {
          const harness = await createViteHarness({
            configOverrides: {
              root: fixture.root
            },
            pluginOptions: disabledCase.pluginOptions
          });

          await expect(
            harness.transform(fixture.entryPath, fixture.source),
            disabledCase.label
          ).resolves.toBeNull();
        }

        for (const [index, disabledCase] of disabledCases.entries()) {
          expect(eligibilitySpy).toHaveBeenNthCalledWith(
            index + 1,
            expect.objectContaining({
              filename: fixture.entryPath,
              source: fixture.source,
              babel: expect.objectContaining({
                ...disabledCase.expectedOptions,
                optimize: {
                  pureFunctions: true,
                  staticRecipes: true,
                  styledComponents: true,
                  runtimeCodegen: true,
                  jsxRuntimeGuards: true,
                  dependencyGraph: false,
                  staticStyles: false,
                  staticScopedCx: false,
                  symbolicTokens: false,
                  compactRuntime: false,
                  compactMetadata: false,
                  sizeAware: false,
                  ...disabledCase.expectedOptions?.optimize
                },
                staticCssEvalSourceProvider: expect.any(Object)
              })
            })
          );
        }

        expect(babelTransformSpy).not.toHaveBeenCalled();

        expect(fixture.source).toContain(
          '<div className="base" css={{ color: "red" }} />'
        );
      } finally {
        await fs.promises.rm(fixture.root, { force: true, recursive: true });
      }
    });

    it("defineRules preset registry steps are queued in Vite extracted transforms", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const firstDeferred = createDeferred<string>();
      const secondDeferred = createDeferred<string>();
      const processOrder: string[] = [];

      vi.spyOn(integrationModule, "babelTransformSource")
        .mockResolvedValueOnce({
          code: 'import "extracted_a.css.ts";\nexport { cssA };',
          result: ["extracted_a.css.ts", "resolver contents a"]
        })
        .mockResolvedValueOnce({
          code: 'import "extracted_b.css.ts";\nexport { cssB };',
          result: ["extracted_b.css.ts", "resolver contents b"]
        });
      vi.spyOn(integrationModule, "compile").mockImplementation(
        async (options: Parameters<typeof compile>[0]) =>
          ({
            cssScopeOrigins: [],
            source: `compiled source:${options.filePath}`,
            watchFiles: []
          }) as Awaited<ReturnType<typeof compile>>
      );

      const registrySpy = vi
        .spyOn(integrationModule, "internalProcessManagedRegistryFile")
        .mockImplementation(
          async (
            options: Parameters<typeof internalProcessManagedRegistryFile>[0]
          ) => {
            processOrder.push(`start:${options.filePath}`);

            if (options.filePath.endsWith("extracted_a.css.ts")) {
              const result = await firstDeferred.promise;
              processOrder.push(`end:${options.filePath}`);

              return createRegistryResult(result);
            }

            const result = await secondDeferred.promise;
            processOrder.push(`end:${options.filePath}`);

            return createRegistryResult(result);
          }
        );

      const harness = await createViteHarness();
      const firstFixture = await createExtractedCssFixture(harness);
      const secondHarness = await createViteHarness();
      const secondFixture = await createExtractedCssFixture(secondHarness);
      const registryStepSpy = vi.spyOn(
        integrationModule,
        "runDefineRulesPresetRegistryStep"
      );
      const pendingTransforms: Promise<string>[] = [];

      try {
        const firstTransformPromise = harness.transform(
          firstFixture.extractedId,
          firstFixture.extractedSource
        ) as Promise<string>;
        pendingTransforms.push(firstTransformPromise);

        await vi.waitFor(() => {
          expect(processOrder).toEqual([`start:${firstFixture.physicalPath}`]);
        });

        const secondTransformPromise = secondHarness.transform(
          secondFixture.extractedId,
          secondFixture.extractedSource
        ) as Promise<string>;
        pendingTransforms.push(secondTransformPromise);

        await vi.waitFor(() => {
          expect(registryStepSpy).toHaveBeenCalledTimes(2);
        });
        expect(registrySpy).toHaveBeenCalledTimes(1);
        expect(processOrder).toEqual([`start:${firstFixture.physicalPath}`]);

        firstDeferred.resolve(createV5PresetBuildSource("provider-a_class"));

        const firstTransformResult = await firstTransformPromise;
        assertString(
          firstTransformResult,
          "Expected the first queued transform to return source text"
        );

        await vi.waitFor(() => {
          expect(processOrder).toEqual([
            `start:${firstFixture.physicalPath}`,
            `end:${firstFixture.physicalPath}`,
            `start:${secondFixture.physicalPath}`
          ]);
        });

        secondDeferred.resolve(createV5PresetBuildSource("provider-b_class"));

        const secondTransformResult = await secondTransformPromise;
        assertString(
          secondTransformResult,
          "Expected the second queued transform to return source text"
        );

        expect(processOrder).toEqual([
          `start:${firstFixture.physicalPath}`,
          `end:${firstFixture.physicalPath}`,
          `start:${secondFixture.physicalPath}`,
          `end:${secondFixture.physicalPath}`
        ]);
        expect(registrySpy).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            filePath: firstFixture.physicalPath,
            identOption: "short",
            source: `compiled source:${firstFixture.physicalPath}`,
            serializeVirtualCssPath: expect.any(Function)
          })
        );
        expect(registrySpy).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            filePath: secondFixture.physicalPath,
            identOption: "short",
            source: `compiled source:${secondFixture.physicalPath}`,
            serializeVirtualCssPath: expect.any(Function)
          })
        );

        expectSourceToContainPresetAtomClassName(
          firstTransformResult,
          "provider-a_class"
        );
        expectSourceToContainPresetAtomClassName(
          secondTransformResult,
          "provider-b_class"
        );

        expect(firstTransformResult).not.toContain("provider-b_class");
        expect(secondTransformResult).not.toContain("provider-a_class");
      } finally {
        firstDeferred.resolve(createV5PresetBuildSource("provider-a_class"));
        secondDeferred.resolve(createV5PresetBuildSource("provider-b_class"));
        await Promise.allSettled(pendingTransforms);
      }
    });

    it("uses registry wrapper source for build output preset artifacts", async () => {
      const integrationModule = await import("@mincho-js/integration");

      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";\nexport { css, shared };',
        result: ["extracted_rules.css.ts", "resolver contents"]
      });

      const compileResult: Awaited<ReturnType<typeof compile>> = {
        cssScopeOrigins: [],
        source: "compiled source",
        watchFiles: []
      };

      vi.spyOn(integrationModule, "compile").mockResolvedValue(compileResult);

      const registrySpy = vi
        .spyOn(integrationModule, "internalProcessManagedRegistryFile")
        .mockResolvedValue(
          createRegistryResult(createV5PresetBuildSource("shared_class"))
        );

      const harness = await createViteHarness();
      const { extractedId, extractedSource, physicalPath } =
        await createExtractedCssFixture(harness);

      const transformedExtractedCss = await harness.transform(
        extractedId,
        extractedSource
      );

      assertString(
        transformedExtractedCss,
        "Expected extracted css transform to return source text"
      );

      expect(registrySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          filePath: physicalPath,
          identOption: "short",
          source: "compiled source",
          serializeVirtualCssPath: expect.any(Function)
        })
      );
      expect(registrySpy).toHaveBeenCalledTimes(1);

      expectSourceToContainPresetAtomClassName(
        transformedExtractedCss,
        "shared_class"
      );
    });

    it("builds a real Vite fixture with defineRules preset registry artifact", async () => {
      const { build } = await import("vite");
      const { entryPath, root } = await createLivePresetSmokeFixture(
        "define-rules-vite-smoke-"
      );

      try {
        const buildResult = await build({
          root,
          configFile: false,
          logLevel: "silent",
          plugins: [
            minchoVitePlugin({ libraryCss: { fileName: "style.css" } })
          ],
          build: {
            cssMinify: false,
            emptyOutDir: false,
            lib: {
              entry: entryPath,
              fileName: "index",
              cssFileName: "style",
              formats: ["es"]
            },
            minify: false,
            write: false
          },
          resolve: {
            preserveSymlinks: true
          }
        });

        type ViteSmokeOutput =
          | { code: string; fileName: string; type: "chunk" }
          | { fileName: string; source: string | Uint8Array; type: "asset" };

        const rollupOutputs = Array.isArray(buildResult)
          ? buildResult
          : [buildResult];

        const outputFiles = rollupOutputs.flatMap((rollupOutput) => {
          const possibleRollupOutput = rollupOutput as { output?: unknown };
          if (!Array.isArray(possibleRollupOutput.output)) {
            throw new Error(
              "Expected Vite smoke build to return Rollup output"
            );
          }

          return possibleRollupOutput.output as ViteSmokeOutput[];
        });

        const jsOutput = outputFiles.find(
          (output) =>
            output.type === "chunk" && /\.(?:mjs|js)$/.test(output.fileName)
        );

        const cssOutput = outputFiles.find(
          (output) =>
            output.type === "asset" && output.fileName.endsWith(".css")
        );

        if (jsOutput?.type !== "chunk") {
          throw new Error("Expected Vite smoke build to emit an ES chunk");
        }
        if (
          cssOutput?.type !== "asset" ||
          typeof cssOutput.source !== "string"
        ) {
          throw new Error("Expected Vite smoke build to emit a CSS asset");
        }

        const fillBlueClassName = extractFillBlueClassName(jsOutput.code);
        expectSourceToContainV5RuntimePresetSeed(jsOutput.code);

        expect(jsOutput.code).not.toContain('background: "blue"');

        expectCssSourceToContainClassNames(cssOutput.source, fillBlueClassName);

        expect(cssOutput.source).toContain("background: blue;");
      } finally {
        await fs.promises.rm(root, { force: true, recursive: true });
      }
    }, 20000);

    it("propagates non-ENOENT errors while loading virtual CSS sidecars", async () => {
      const integrationModule = await import("@mincho-js/integration");
      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";',
        result: ["extracted_rules.css.ts", "resolver contents"]
      });

      const harness = await createViteHarness();
      const fixture = await createExtractedCssFixture(harness);
      const physicalPath = `${fixture.physicalPath}.vanilla.css`;
      const resolvedVirtualId = harness.resolveId(
        `mincho-virtual-css:${physicalPath}`,
        fixture.extractedId
      );

      expect(resolvedVirtualId).toBe(physicalPath);

      if (typeof resolvedVirtualId !== "string") {
        throw new Error("Expected the trusted virtual CSS ID to resolve");
      }

      const readError = Object.assign(new Error("sidecar access denied"), {
        code: "EACCES"
      });

      vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce(readError);

      await expect(harness.load(resolvedVirtualId)).rejects.toBe(readError);
    });

    it("rejects unregistered virtual CSS IDs before filesystem access", async () => {
      const integrationModule = await import("@mincho-js/integration");
      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";',
        result: ["extracted_rules.css.ts", "resolver contents"]
      });

      const harness = await createViteHarness();
      const fixture = await createExtractedCssFixture(harness);
      const readFileSpy = vi.spyOn(fs.promises, "readFile");
      const importId = "mincho-virtual-css:/etc/passwd.vanilla.css";
      const virtualId = "\0mincho-virtual-css:/etc/passwd.vanilla.css";

      expect(
        harness.resolveId(importId, "/workspace/src/entry.ts")
      ).toBeUndefined();
      expect(harness.resolveId(importId, fixture.extractedId)).toBeUndefined();
      await expect(harness.load(virtualId)).resolves.toBeNull();

      expect(readFileSpy).not.toHaveBeenCalled();
    });

    it("waits for asynchronous plugin initialization before preloading library CSS", async () => {
      const { build } = await import("vite");
      const cacheRoot = createViteFixtureCacheRoot();
      await fs.promises.mkdir(cacheRoot, { recursive: true });

      const root = await fs.promises.mkdtemp(
        join(cacheRoot, "async-css-init-")
      );

      const entryPath = join(root, "entry.css");
      await fs.promises.writeFile(entryPath, "");

      let initialized = false;
      let loadedBeforeInitialization = false;

      try {
        const result = await build({
          root,
          configFile: false,
          logLevel: "silent",
          plugins: [
            minchoVitePlugin(),
            {
              name: "async-css-compiler",
              enforce: "post",

              async buildStart() {
                await new Promise((resolve) => setTimeout(resolve, 100));
                initialized = true;
              },

              load(id) {
                if (id !== entryPath) return null;

                loadedBeforeInitialization ||= !initialized;

                return initialized ? ".ready { color: purple; }" : "";
              }
            }
          ],
          build: {
            cssCodeSplit: true,
            cssMinify: false,
            lib: { entry: entryPath, fileName: "index", formats: ["es"] },
            write: false
          }
        });

        const css = (Array.isArray(result) ? result : [result])
          .flatMap((output) => {
            if (!("output" in output)) throw new Error("Expected build output");

            return output.output;
          })
          .filter(
            (output) =>
              output.type === "asset" && output.fileName.endsWith(".css")
          )
          .map((output) =>
            output.type === "asset" ? String(output.source) : ""
          )
          .join("\n");

        expect(loadedBeforeInitialization).toBe(false);
        expect(css).toContain("color: purple;");
      } finally {
        await fs.promises.rm(root, { force: true, recursive: true });
      }
    });

    it("preserves virtual CSS IDs across build starts", async () => {
      const integrationModule = await import("@mincho-js/integration");
      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";',
        result: ["extracted_rules.css.ts", "resolver contents"]
      });

      const harness = await createViteHarness();
      const fixture = await createExtractedCssFixture(harness);
      const physicalPath = `${fixture.physicalPath}.vanilla.css`;
      const importId = `mincho-virtual-css:${physicalPath}`;
      const resolvedVirtualId = harness.resolveId(
        importId,
        fixture.extractedId
      );

      if (typeof resolvedVirtualId !== "string") {
        throw new Error("Expected generated virtual CSS ID to resolve");
      }

      expect(await harness.load(resolvedVirtualId)).not.toBeNull();

      await harness.buildStart();

      await expect(harness.load(resolvedVirtualId)).resolves.not.toBeNull();

      expect(harness.resolveId(importId, fixture.extractedId)).toBe(
        resolvedVirtualId
      );
    });

    it("derives library sidecars from each entry graph and Vite CSS metadata", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const entryOnePath = join(viteConsumerRootPath, "sidecar-entry-one.ts");
      const entryTwoPath = join(viteConsumerRootPath, "sidecar-entry-two.ts");
      const firstOwnerPath = join(viteConsumerRootPath, "sidecar-first.ts");
      const secondOwnerPath = join(viteConsumerRootPath, "sidecar-second.ts");
      const thirdOwnerPath = join(viteConsumerRootPath, "sidecar-third.ts");
      const fixturePaths = [
        entryOnePath,
        entryTwoPath,
        firstOwnerPath,
        secondOwnerPath,
        thirdOwnerPath
      ];

      const extractedFileNameByOwner = new Map([
        [firstOwnerPath, "extracted_sidecar-first.css.ts"],
        [secondOwnerPath, "extracted_sidecar-second.css.ts"],
        [thirdOwnerPath, "extracted_sidecar-third.css.ts"]
      ]);

      const ancestorSpecifierByExtractedFileName = new Map([
        ["extracted_sidecar-first.css.ts", "@scope/first/style.css"],
        ["extracted_sidecar-second.css.ts", "@scope/second/style.css"],
        ["extracted_sidecar-third.css.ts", "@scope/third/style.css"]
      ]);

      const graph = new Map<string, { importedIds: readonly string[] }>([
        [entryOnePath, { importedIds: [firstOwnerPath, secondOwnerPath] }],
        [entryTwoPath, { importedIds: [thirdOwnerPath] }],
        [firstOwnerPath, { importedIds: [] }],
        [secondOwnerPath, { importedIds: [] }],
        [thirdOwnerPath, { importedIds: [] }]
      ]);

      vi.spyOn(integrationModule, "babelTransformSource").mockImplementation(
        async ({
          filename: filePath
        }: Parameters<typeof babelTransformSource>[0]) => {
          const extractedFileName = extractedFileNameByOwner.get(filePath);
          if (extractedFileName === undefined) {
            throw new Error(`Unexpected sidecar fixture owner: ${filePath}`);
          }

          return {
            code: `import "${extractedFileName}";`,
            result: [extractedFileName, "resolver contents"]
          };
        }
      );

      vi.spyOn(integrationModule, "compile").mockImplementation(
        async ({ filePath }: Parameters<typeof compile>[0]) => ({
          ...{
            cssScopeOrigins: [],
            source: "compiled source",
            watchFiles: []
          },
          cssScopeOrigins: [
            { fileScope: { filePath, packageName: "local" }, origin: filePath }
          ]
        })
      );
      vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      ).mockImplementation(
        async (
          options: Parameters<typeof internalProcessManagedRegistryFile>[0]
        ) => {
          const ancestorStyleSpecifier = [
            ...ancestorSpecifierByExtractedFileName
          ].find(([fileName]) => options.filePath.endsWith(fileName))?.[1];
          if (ancestorStyleSpecifier === undefined) {
            throw new Error(
              `Unexpected sidecar fixture extracted CSS: ${options.filePath}`
            );
          }

          if (!options.filePath.endsWith("extracted_sidecar-third.css.ts")) {
            await options.serializeVirtualCssPath?.({
              fileName: "style.css",
              fileScope: { filePath: options.filePath, packageName: "local" },
              source: ".local { color: red; }"
            });
          }

          return {
            ancestorStyleSpecifiers: [ancestorStyleSpecifier],
            registrySession: createEmptyRegistrySession(),
            source: "export const local = 'local';"
          };
        }
      );

      try {
        await Promise.all(
          fixturePaths.map((fixturePath) =>
            fs.promises.writeFile(fixturePath, "export const fixture = true;\n")
          )
        );

        const harness = await createViteHarness({
          configOverrides: {
            build: { cssCodeSplit: true, lib: {}, watch: false }
          },

          getModuleInfo: (id) => graph.get(id) ?? null
        });

        const firstFixture = await createExtractedCssFixtureFromEntry(
          harness,
          firstOwnerPath
        );

        const secondFixture = await createExtractedCssFixtureFromEntry(
          harness,
          secondOwnerPath
        );

        const thirdFixture = await createExtractedCssFixtureFromEntry(
          harness,
          thirdOwnerPath
        );

        await harness.transform(
          thirdFixture.extractedId,
          thirdFixture.extractedSource
        );
        await harness.transform(
          secondFixture.extractedId,
          secondFixture.extractedSource
        );
        await harness.transform(
          firstFixture.extractedId,
          firstFixture.extractedSource
        );

        const firstEntryChunk: OutputBundleItem = {
          code: "export const first = true;",
          facadeModuleId: entryOnePath,
          fileName: "entries/first.mjs",
          imports: ["chunks/shared.mjs"],
          isEntry: true,
          type: "chunk",
          viteMetadata: {
            importedCss: new Set(["entries/first.css"])
          }
        };

        const secondEntryChunk: OutputBundleItem = {
          code: "export const second = true;",
          facadeModuleId: entryTwoPath,
          fileName: "entries/second.mjs",
          isEntry: true,
          type: "chunk",
          viteMetadata: { importedCss: new Set() }
        };

        const sharedChunk: OutputBundleItem = {
          code: "export const shared = true;",
          facadeModuleId: null,
          fileName: "chunks/shared.mjs",
          isEntry: false,
          moduleIds: [],
          type: "chunk",
          viteMetadata: {
            importedCss: new Set(["entries/first-extra.css"])
          }
        };

        await harness.generateBundle("es", {
          "entries/first.mjs": firstEntryChunk,
          "entries/second.mjs": secondEntryChunk,
          "chunks/shared.mjs": sharedChunk,
          "entries/first.css": { fileName: "entries/first.css", type: "asset" },
          "entries/first-extra.css": {
            fileName: "entries/first-extra.css",
            type: "asset"
          }
        });

        const firstAncestor = 'import "@scope/first/style.css";';
        const secondAncestor = 'import "@scope/second/style.css";';
        const firstCss = 'import "./first.css";';
        const firstExtraCss = 'import "./first-extra.css";';

        expect(firstEntryChunk.code).toContain(firstAncestor);
        expect(firstEntryChunk.code).toContain(secondAncestor);
        expect(firstEntryChunk.code).toContain(firstCss);
        expect(firstEntryChunk.code).toContain(firstExtraCss);
        expect(firstEntryChunk.code).not.toContain("@scope/third/style.css");

        const firstAncestorIndex = firstEntryChunk.code.indexOf(firstAncestor);
        const secondAncestorIndex =
          firstEntryChunk.code.indexOf(secondAncestor);

        const firstCssIndex = firstEntryChunk.code.indexOf(firstCss);
        const firstExtraCssIndex = firstEntryChunk.code.indexOf(firstExtraCss);

        expect(firstAncestorIndex).toBeLessThan(secondAncestorIndex);
        expect(secondAncestorIndex).toBeLessThan(firstCssIndex);
        expect(firstExtraCssIndex).toBeLessThan(firstCssIndex);

        expect(secondEntryChunk.code).toContain(
          'import "@scope/third/style.css";'
        );
        expect(secondEntryChunk.code).not.toContain('import "./second.css";');
        expect(secondEntryChunk.code).not.toContain("@scope/first/style.css");
        expect(secondEntryChunk.code).not.toContain("@scope/second/style.css");

        const unsplitHarness = await createViteHarness({
          configOverrides: {
            build: { cssCodeSplit: false, lib: {}, watch: false }
          },

          getModuleInfo: (id) => graph.get(id) ?? null
        });

        const unsplitFirstFixture = await createExtractedCssFixtureFromEntry(
          unsplitHarness,
          firstOwnerPath
        );

        const unsplitThirdFixture = await createExtractedCssFixtureFromEntry(
          unsplitHarness,
          thirdOwnerPath
        );

        await unsplitHarness.transform(
          unsplitFirstFixture.extractedId,
          unsplitFirstFixture.extractedSource
        );
        await unsplitHarness.transform(
          unsplitThirdFixture.extractedId,
          unsplitThirdFixture.extractedSource
        );

        const unsplitOwnEntry: OutputBundleItem = {
          code: '#!/usr/bin/env node\r\n/* banner */\r\n\r\n"use client"; // client\r\n"use server";\r\nexport const own = true;',
          facadeModuleId: entryOnePath,
          fileName: "entries/own.mjs",
          isEntry: true,
          type: "chunk"
        };

        const unsplitInheritedEntry: OutputBundleItem = {
          code: "export const inherited = true;",
          facadeModuleId: entryTwoPath,
          fileName: "entries/inherited.mjs",
          isEntry: true,
          type: "chunk"
        };

        await unsplitHarness.generateBundle("es", {
          "entries/own.mjs": unsplitOwnEntry,
          "entries/inherited.mjs": unsplitInheritedEntry,
          "style.css": {
            fileName: "style.css",
            type: "asset",
            originalFileNames: ["style.css"]
          }
        });

        expect(unsplitOwnEntry.code).toContain('import "../style.css";');
        expect(unsplitOwnEntry.code).toMatch(
          /^#!\/usr\/bin\/env node\r\n\/\* banner \*\/\r\n\r\n["']use client["']; \/\/ client\r\n["']use server["'];\r\nimport /
        );
        expect(unsplitInheritedEntry.code).toContain(
          'import "@scope/third/style.css";'
        );
        expect(unsplitInheritedEntry.code).not.toContain(
          'import "../style.css";'
        );

        const cjsEntry: OutputBundleItem = {
          code: '#!/usr/bin/env node\r\n/* banner */\r\n"use strict"; // strict\r\nmodule.exports = {};',
          facadeModuleId: entryOnePath,
          fileName: "entries/own.cjs",
          isEntry: true,
          type: "chunk"
        };

        await unsplitHarness.generateBundle("cjs", {
          "entries/own.cjs": cjsEntry,
          "style.css": {
            fileName: "style.css",
            type: "asset",
            originalFileNames: ["style.css"]
          }
        });

        expect(cjsEntry.code).toMatch(
          /^#!\/usr\/bin\/env node\r\n\/\* banner \*\/\r\n["']use strict["']; \/\/ strict\r\nrequire\(/
        );

        const iifeCode = "(() => { globalThis.mincho = true; })();";
        const iifeEntry: OutputBundleItem = {
          code: iifeCode,
          facadeModuleId: entryOnePath,
          fileName: "entries/own.iife.js",
          isEntry: true,
          type: "chunk"
        };

        await unsplitHarness.generateBundle("iife", {
          "entries/own.iife.js": iifeEntry,
          "style.css": {
            fileName: "style.css",
            type: "asset",
            originalFileNames: ["style.css"]
          }
        });

        expect(iifeEntry.code).toBe(iifeCode);
      } finally {
        await Promise.all(
          fixturePaths.map((fixturePath) =>
            fs.promises.rm(fixturePath, { force: true })
          )
        );
      }
    });

    it("traverses deep cyclic module and chunk graphs in dependency order", async () => {
      const depth = 20000;
      const graph = new Map<string, { importedIds: string[] }>();
      const bundle: Record<string, OutputBundleItem> = {};

      for (let index = 0; index < depth; index += 1) {
        graph.set(`module-${index}`, {
          importedIds: [index + 1 < depth ? `module-${index + 1}` : "module-0"]
        });
        bundle[`chunk-${index}.mjs`] = {
          type: "chunk",
          code: "export const value = true;",
          facadeModuleId: index === 0 ? "module-0" : null,
          fileName: `chunk-${index}.mjs`,
          isEntry: index === 0,
          moduleIds: index === 0 ? ["module-0"] : [],
          imports: [
            index + 1 < depth ? `chunk-${index + 1}.mjs` : "chunk-0.mjs"
          ],
          viteMetadata: {
            importedCss: new Set(
              index === 0
                ? ["entry.css"]
                : index === depth - 1
                  ? ["leaf.css"]
                  : []
            )
          }
        };
      }

      for (const fileName of ["entry.css", "leaf.css"]) {
        bundle[fileName] = { type: "asset", fileName };
      }

      const harness = await createViteHarness({
        configOverrides: {
          build: { cssCodeSplit: true, lib: {}, watch: false }
        },

        getModuleInfo: (id) => graph.get(id) ?? null
      });

      await harness.generateBundle("es", bundle);

      expect(bundle["chunk-0.mjs"]).toMatchObject({
        code: 'import "./leaf.css";\nimport "./entry.css";\nexport const value = true;'
      });
    });

    it("clears library CSS sidecars when a watched owner stops emitting CSS", async () => {
      const integrationModule = await import("@mincho-js/integration");
      vi.spyOn(integrationModule, "babelTransformSource")
        .mockResolvedValueOnce({
          code: 'import "extracted_watch.css.ts";\nexport const entry = true;',
          result: ["extracted_watch.css.ts", "resolver contents"]
        })
        .mockResolvedValueOnce({
          code: "export const entry = true;",
          result: ["", ""]
        });
      vi.spyOn(integrationModule, "compile").mockResolvedValue({
        cssScopeOrigins: [],
        source: "compiled source",
        watchFiles: []
      });
      vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      ).mockResolvedValue({
        ancestorStyleSpecifiers: ["@scope/ancestor/style.css"],
        registrySession: createEmptyRegistrySession(),
        source: "export const local = true;"
      });

      const harness = await createViteHarness({
        configOverrides: { build: { lib: {}, watch: {} } }
      });

      const entryPath = viteConsumerEntryPath;
      const extractedFixture = await createExtractedCssFixtureFromEntry(
        harness,
        entryPath
      );

      await harness.transform(
        extractedFixture.extractedId,
        extractedFixture.extractedSource
      );
      await harness.transform(entryPath, "export const entry = true;");

      const entryCode = "export const entry = true;";
      const entryChunk: OutputBundleItem = {
        code: entryCode,
        facadeModuleId: entryPath,
        fileName: "entry.mjs",
        isEntry: true,
        type: "chunk"
      };

      await harness.generateBundle("es", { "entry.mjs": entryChunk });

      expect(entryChunk.code).toBe(entryCode);
    });

    it.each(["es", "cjs"] as const)(
      "injects ordered library CSS sidecars into %s entry chunks",
      async (format: "es" | "cjs") => {
        const { build } = await import("vite");
        const manifest = await loadDefineRulesPresetSerializationManifest();
        const fixturePath =
          manifest.createDefineRulesPresetSerializationFixturePath(
            manifest.DEFINE_RULES_PRESET_SERIALIZATION_PATHS.packageDiamond
          );

        const fixtureRoot = dirname(dirname(fixturePath));
        const entryPath = join(
          fixtureRoot,
          `library-css-sidecar-${format}-entry.ts`
        );
        const fixtureSource = (
          await fs.promises.readFile(fixturePath, "utf8")
        ).replace(
          /"@mincho-js-proof\/([^"]+)"/g,
          (_specifier, packageName: string) =>
            JSON.stringify(
              normalizePath(
                join(
                  fixtureRoot,
                  "node_modules",
                  "@mincho-js-proof",
                  packageName,
                  "dist/index.js"
                )
              )
            )
        );

        const integrationModule = await import("@mincho-js/integration");
        const transformSpy = vi.spyOn(
          integrationModule,
          "babelTransformSource"
        );

        try {
          await fs.promises.writeFile(
            entryPath,
            'import {css} from "@mincho-js/css"; export const entry = true;\n'
          );
          transformSpy.mockResolvedValue({
            code: 'import "extracted_diamond.css.ts";\nexport const entry = true;',
            result: ["extracted_diamond.css.ts", fixtureSource]
          });

          const buildResult = await build({
            root: fixtureRoot,
            configFile: false,
            logLevel: "silent",
            plugins: [
              minchoVitePlugin({ libraryCss: { fileName: "style.css" } })
            ],
            build: {
              cssMinify: false,
              emptyOutDir: false,
              lib: {
                entry: entryPath,
                fileName: "entry",
                cssFileName: "style",
                formats: [format]
              },
              minify: false,
              write: false
            },
            resolve: {
              alias: Object.fromEntries(
                ["diamond-a", "diamond-b", "diamond-c"].map((packageName) => [
                  `@mincho-js-proof/${packageName}/style.css`,
                  normalizePath(
                    join(
                      fixtureRoot,
                      "node_modules",
                      "@mincho-js-proof",
                      packageName,
                      "dist/index.css"
                    )
                  )
                ])
              ),
              preserveSymlinks: true
            }
          });

          type LibraryCssOutput =
            | {
                code: string;
                fileName: string;
                isEntry: boolean;
                type: "chunk";
              }
            | {
                fileName: string;
                source: string | Uint8Array;
                type: "asset";
              };

          const rollupOutput = Array.isArray(buildResult)
            ? buildResult[0]
            : buildResult;

          if (rollupOutput === undefined) {
            throw new Error("Expected Vite library build output");
          }
          if (!("output" in rollupOutput)) {
            throw new Error("Expected Vite Rollup library output");
          }

          const outputFiles = rollupOutput.output as LibraryCssOutput[];
          const entryChunk = outputFiles.find(
            (output) => output.type === "chunk" && output.isEntry
          );

          const cssAsset = outputFiles.find(
            (output) =>
              output.type === "asset" && output.fileName.endsWith(".css")
          );

          if (entryChunk?.type !== "chunk" || cssAsset?.type !== "asset") {
            throw new Error("Expected Vite library entry chunk and CSS asset");
          }

          const ownStyleSpecifier = posix.relative(
            posix.dirname(entryChunk.fileName),
            cssAsset.fileName
          );

          const normalizedOwnStyleSpecifier = ownStyleSpecifier.startsWith(".")
            ? ownStyleSpecifier
            : `./${ownStyleSpecifier}`;

          const expectedStyleSpecifiers = [
            "@mincho-js-proof/diamond-a/style.css",
            "@mincho-js-proof/diamond-b/style.css",
            "@mincho-js-proof/diamond-c/style.css",
            normalizedOwnStyleSpecifier
          ];

          const statements = expectedStyleSpecifiers.map((specifier) =>
            format === "es"
              ? `import "${specifier}";`
              : `require("${specifier}");`
          );

          const [
            firstStatement,
            secondStatement,
            thirdStatement,
            fourthStatement
          ] = statements;

          if (
            firstStatement === undefined ||
            secondStatement === undefined ||
            thirdStatement === undefined ||
            fourthStatement === undefined
          ) {
            throw new Error("Expected four library CSS sidecar statements");
          }

          for (const statement of statements) {
            expect(entryChunk.code).toContain(statement);
          }

          if (format === "cjs") {
            expect(entryChunk.code).toMatch(/^["']use strict["'];/);
            expect(entryChunk.code.indexOf("use strict")).toBeLessThan(
              entryChunk.code.indexOf(firstStatement)
            );
          }

          expect(entryChunk.code.indexOf(firstStatement)).toBeLessThan(
            entryChunk.code.indexOf(secondStatement)
          );
          expect(entryChunk.code.indexOf(secondStatement)).toBeLessThan(
            entryChunk.code.indexOf(thirdStatement)
          );
          expect(entryChunk.code.indexOf(thirdStatement)).toBeLessThan(
            entryChunk.code.indexOf(fourthStatement)
          );
          expect(String(cssAsset.source)).toContain("padding: 13px;");
          expect(String(cssAsset.source)).not.toContain("display: flex;");
          expect(String(cssAsset.source)).not.toContain(
            "color: rebeccapurple;"
          );
        } finally {
          transformSpy.mockRestore();
          await fs.promises.rm(entryPath, { force: true });
        }
      },
      20_000
    );

    it("injects each split library entry's own CSS and skips entries without CSS", async () => {
      const integrationModule = await import("@mincho-js/integration");
      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_multi-entry.css.ts";\nexport const entry = true;',
        result: ["extracted_multi-entry.css.ts", "resolver contents"]
      });

      const compileResult: Awaited<ReturnType<typeof compile>> = {
        cssScopeOrigins: [],
        source: "compiled source",
        watchFiles: []
      };

      vi.spyOn(integrationModule, "compile").mockImplementation(
        async ({ filePath }: Parameters<typeof compile>[0]) => ({
          ...compileResult,
          cssScopeOrigins: [{ fileScope: { filePath }, origin: filePath }]
        })
      );
      vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      ).mockImplementation(
        async (
          options: Parameters<
            typeof integrationModule.internalProcessManagedRegistryFile
          >[0]
        ) => {
          await options.serializeVirtualCssPath?.({
            fileName: options.filePath,
            fileScope: { filePath: options.filePath },
            source: ".local { color: red; }"
          });

          return createRegistryResult("export const local = true;");
        }
      );

      const harness = await createViteHarness({
        configOverrides: {
          build: { cssCodeSplit: true, lib: {}, watch: false }
        }
      });

      const { extractedId, extractedSource } =
        await createExtractedCssFixture(harness);

      await harness.transform(extractedId, extractedSource);

      const formats: readonly ("es" | "cjs")[] = ["es", "cjs"];

      for (const format of formats) {
        const extension = format === "es" ? "mjs" : "cjs";
        const firstCode = "export const first = true;";
        const secondCode = "export const second = true;";
        const noCssCode = "export const noCss = true;";
        const firstChunk: OutputBundleItem = {
          code: firstCode,
          facadeModuleId: viteConsumerEntryPath,
          fileName: `entries/first.${extension}`,
          isEntry: true,
          type: "chunk",
          viteMetadata: { importedCss: new Set(["assets/first.css"]) }
        };

        const secondChunk: OutputBundleItem = {
          code: secondCode,
          facadeModuleId: viteConsumerEntryPath,
          fileName: `entries/second.${extension}`,
          isEntry: true,
          type: "chunk",
          viteMetadata: { importedCss: new Set(["assets/second.css"]) }
        };

        const noCssChunk: OutputBundleItem = {
          code: noCssCode,
          facadeModuleId: join(viteConsumerRootPath, "no-css.ts"),
          fileName: `entries/no-css.${extension}`,
          isEntry: true,
          moduleIds: [],
          type: "chunk",
          viteMetadata: { importedCss: new Set() }
        };

        const firstStatement =
          format === "es"
            ? 'import "../assets/first.css";'
            : 'require("../assets/first.css");';

        const secondStatement =
          format === "es"
            ? 'import "../assets/second.css";'
            : 'require("../assets/second.css");';

        await harness.generateBundle(format, {
          [firstChunk.fileName]: firstChunk,
          [secondChunk.fileName]: secondChunk,
          [noCssChunk.fileName]: noCssChunk,
          "assets/first.css": { fileName: "assets/first.css", type: "asset" },
          "assets/second.css": {
            fileName: "assets/second.css",
            type: "asset"
          }
        });

        expect(firstChunk.code).toBe(`${firstStatement}\n${firstCode}`);
        expect(firstChunk.code).not.toContain(secondStatement);
        expect(secondChunk.code).toBe(`${secondStatement}\n${secondCode}`);
        expect(secondChunk.code).not.toContain(firstStatement);
        expect(noCssChunk.code).toBe(noCssCode);
      }
    });

    it("orders library CSS sidecars by entry module order when transforms finish in reverse", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const firstCompile =
        createDeferred<Awaited<ReturnType<typeof compile>>>();

      const compileSpy = vi
        .spyOn(integrationModule, "compile")
        .mockImplementation(
          async (options: Parameters<typeof integrationModule.compile>[0]) => {
            if (options.filePath.endsWith("extracted_a.css.ts")) {
              return firstCompile.promise;
            }

            return {
              cssScopeOrigins: [
                {
                  fileScope: { filePath: options.filePath },
                  origin: options.filePath
                }
              ],
              source: `compiled source:${options.filePath}`,
              watchFiles: []
            } as Awaited<ReturnType<typeof compile>>;
          }
        );

      vi.spyOn(integrationModule, "babelTransformSource")
        .mockResolvedValueOnce({
          code: 'import "extracted_a.css.ts";\nexport const entryA = true;',
          result: ["extracted_a.css.ts", "resolver contents a"]
        })
        .mockResolvedValueOnce({
          code: 'import "extracted_b.css.ts";\nexport const entryB = true;',
          result: ["extracted_b.css.ts", "resolver contents b"]
        });
      vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      ).mockImplementation(
        async (
          options: Parameters<
            typeof integrationModule.internalProcessManagedRegistryFile
          >[0]
        ) => {
          await options.serializeVirtualCssPath?.({
            fileName: options.filePath,
            fileScope: { filePath: options.filePath },
            source: ".local { color: red; }"
          });

          return {
            ...createRegistryResult("export const local = true;"),
            ancestorStyleSpecifiers: options.filePath.endsWith(
              "extracted_a.css.ts"
            )
              ? ["@scope/a/style.css", "@scope/shared/style.css"]
              : ["@scope/b/style.css", "@scope/shared/style.css"]
          };
        }
      );

      const harness = await createViteHarness({
        configOverrides: { build: { lib: {}, watch: false } }
      });

      const firstFixture = await createExtractedCssFixture(harness);
      const secondFixture = await createExtractedCssFixtureFromEntry(
        harness,
        viteConsumerEntryPath,
        join(dirname(viteConsumerEntryPath), "second.ts")
      );

      const firstTransform = harness.transform(
        firstFixture.extractedId,
        firstFixture.extractedSource
      );

      await vi.waitFor(() => {
        expect(compileSpy).toHaveBeenCalledWith(
          expect.objectContaining({ filePath: firstFixture.physicalPath })
        );
      });
      await harness.transform(
        secondFixture.extractedId,
        secondFixture.extractedSource
      );
      firstCompile.resolve({
        cssScopeOrigins: [
          {
            fileScope: { filePath: firstFixture.physicalPath },
            origin: firstFixture.physicalPath
          }
        ],
        source: `compiled source:${firstFixture.physicalPath}`,
        watchFiles: []
      } as Awaited<ReturnType<typeof compile>>);
      await firstTransform;

      const formats: readonly ("es" | "cjs")[] = ["es", "cjs"];

      for (const format of formats) {
        const entryChunk: OutputBundleItem = {
          code: "export const entry = true;",
          facadeModuleId: viteConsumerEntryPath,
          fileName: `entry.${format === "es" ? "mjs" : "cjs"}`,
          isEntry: true,
          moduleIds: [firstFixture.extractedId, secondFixture.extractedId],
          type: "chunk"
        };

        await harness.generateBundle(format, {
          [entryChunk.fileName]: entryChunk,
          "style.css": {
            fileName: "style.css",
            type: "asset",
            originalFileNames: ["style.css"]
          }
        });

        const expectedStyleSpecifiers = [
          "@scope/a/style.css",
          "@scope/shared/style.css",
          "@scope/b/style.css",
          "./style.css"
        ];

        const expectedStatements = expectedStyleSpecifiers.map((specifier) =>
          format === "es"
            ? `import ${JSON.stringify(specifier)};`
            : `require(${JSON.stringify(specifier)});`
        );

        expect(entryChunk.code).toBe(
          `${expectedStatements.join("\n")}\nexport const entry = true;`
        );
      }
    });

    it("injects static shared-chunk library CSS ancestors once and excludes dynamic chunks", async () => {
      const integrationModule = await import("@mincho-js/integration");
      vi.spyOn(integrationModule, "babelTransformSource")
        .mockResolvedValueOnce({
          code: 'import "extracted_shared-first.css.ts";\nexport const first = true;',
          result: ["extracted_shared-first.css.ts", "shared first resolver"]
        })
        .mockResolvedValueOnce({
          code: 'import "extracted_shared-second.css.ts";\nexport const second = true;',
          result: ["extracted_shared-second.css.ts", "shared second resolver"]
        })
        .mockResolvedValueOnce({
          code: 'import "extracted_dynamic.css.ts";\nexport const dynamic = true;',
          result: ["extracted_dynamic.css.ts", "dynamic resolver"]
        });

      const compileResult: Awaited<ReturnType<typeof compile>> = {
        cssScopeOrigins: [],
        source: "compiled source",
        watchFiles: []
      };

      vi.spyOn(integrationModule, "compile").mockImplementation(
        async ({ filePath }: Parameters<typeof compile>[0]) => ({
          ...compileResult,
          cssScopeOrigins: [{ fileScope: { filePath }, origin: filePath }]
        })
      );

      const ancestorStyleSpecifiersByFilePath = new Map<string, string[]>();
      vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      ).mockImplementation(
        async (
          options: Parameters<
            typeof integrationModule.internalProcessManagedRegistryFile
          >[0]
        ) => {
          await options.serializeVirtualCssPath?.({
            fileName: options.filePath,
            fileScope: { filePath: options.filePath },
            source: ".local { color: red; }"
          });

          return {
            ...createRegistryResult("export const local = true;"),
            ancestorStyleSpecifiers:
              ancestorStyleSpecifiersByFilePath.get(options.filePath) ?? []
          };
        }
      );

      const harness = await createViteHarness({
        configOverrides: { build: { lib: {}, watch: false } }
      });

      const fixtureFor = (name: string) =>
        createExtractedCssFixtureFromEntry(
          harness,
          viteConsumerEntryPath,
          join(dirname(viteConsumerEntryPath), `${name}.ts`)
        );

      const firstSharedFixture = await fixtureFor("shared-first");
      const secondSharedFixture = await fixtureFor("shared-second");
      const dynamicFixture = await fixtureFor("dynamic");
      ancestorStyleSpecifiersByFilePath.set(firstSharedFixture.physicalPath, [
        "@scope/shared-first/style.css"
      ]);
      ancestorStyleSpecifiersByFilePath.set(secondSharedFixture.physicalPath, [
        "@scope/shared-second/style.css"
      ]);
      ancestorStyleSpecifiersByFilePath.set(dynamicFixture.physicalPath, [
        "@scope/dynamic/style.css"
      ]);
      await harness.transform(
        firstSharedFixture.extractedId,
        firstSharedFixture.extractedSource
      );
      await harness.transform(
        secondSharedFixture.extractedId,
        secondSharedFixture.extractedSource
      );
      await harness.transform(
        dynamicFixture.extractedId,
        dynamicFixture.extractedSource
      );

      const entryChunk: OutputBundleItem = {
        code: "export const entry = true;",
        dynamicImports: ["dynamic.mjs"],
        facadeModuleId: viteConsumerEntryPath,
        fileName: "entry.mjs",
        imports: ["shared-first.mjs", "shared-second.mjs"],
        isEntry: true,
        moduleIds: [viteConsumerEntryPath],
        type: "chunk"
      };

      const firstSharedChunk: OutputBundleItem = {
        code: "export const first = true;",
        facadeModuleId: null,
        fileName: "shared-first.mjs",
        imports: ["shared-second.mjs"],
        isEntry: false,
        moduleIds: [firstSharedFixture.extractedId],
        type: "chunk"
      };

      const secondSharedChunk: OutputBundleItem = {
        code: "export const second = true;",
        facadeModuleId: null,
        fileName: "shared-second.mjs",
        imports: ["shared-first.mjs"],
        isEntry: false,
        moduleIds: [secondSharedFixture.extractedId],
        type: "chunk"
      };

      const dynamicChunkCode = "export const dynamic = true;";
      const dynamicChunk: OutputBundleItem = {
        code: dynamicChunkCode,
        facadeModuleId: null,
        fileName: "dynamic.mjs",
        isEntry: false,
        moduleIds: [dynamicFixture.extractedId],
        type: "chunk"
      };

      await harness.generateBundle("es", {
        [entryChunk.fileName]: entryChunk,
        [firstSharedChunk.fileName]: firstSharedChunk,
        [secondSharedChunk.fileName]: secondSharedChunk,
        [dynamicChunk.fileName]: dynamicChunk,
        "style.css": {
          fileName: "style.css",
          type: "asset",
          originalFileNames: ["style.css"]
        }
      });

      expect(entryChunk.code).toBe(
        [
          'import "@scope/shared-first/style.css";',
          'import "@scope/shared-second/style.css";',
          'import "./style.css";',
          "export const entry = true;"
        ].join("\n")
      );
      expect(entryChunk.code).not.toContain("@scope/dynamic/style.css");
      expect(dynamicChunk.code).toBe(dynamicChunkCode);
    });

    it("does not retain library CSS sidecar behavior between watch builds", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const manifest = normalizePath(
        join(viteConsumerRootPath, "package.json")
      );
      vi.spyOn(integrationModule, "babelTransformSource")
        .mockResolvedValueOnce({
          code: 'import "extracted_watch-first.css.ts";\nexport const entry = true;',
          result: ["extracted_watch-first.css.ts", "first resolver contents"]
        })
        .mockResolvedValueOnce({
          code: 'import "extracted_watch-second.css.ts";\nexport const entry = true;',
          result: ["extracted_watch-second.css.ts", "second resolver contents"]
        });
      vi.spyOn(integrationModule, "compile").mockImplementation(
        async ({ filePath }: Parameters<typeof compile>[0]) => ({
          ...({
            cssScopeOrigins: [],
            source: "compiled source",
            watchFiles: [manifest]
          } as Awaited<ReturnType<typeof compile>>),
          cssScopeOrigins: [{ fileScope: { filePath }, origin: filePath }]
        })
      );
      vi.spyOn(integrationModule, "internalProcessManagedRegistryFile")
        .mockImplementationOnce(
          async (
            options: Parameters<
              typeof integrationModule.internalProcessManagedRegistryFile
            >[0]
          ) => {
            await options.serializeVirtualCssPath?.({
              fileName: options.filePath,
              fileScope: { filePath: options.filePath },
              source: ".first { color: red; }"
            });

            return createRegistryResult("export const first = true;");
          }
        )
        .mockResolvedValueOnce(
          createRegistryResult("export const second = true;")
        );

      const harness = await createViteHarness({
        configOverrides: {
          build: { lib: { cssFileName: "style" }, watch: true }
        }
      });

      await harness.buildStart();

      const firstFixture = await createExtractedCssFixture(harness);
      await harness.transform(
        firstFixture.extractedId,
        firstFixture.extractedSource
      );

      expect(harness.watchFiles).toContain(manifest);
      const firstChunk: OutputBundleItem = {
        code: "export const first = true;",
        facadeModuleId: viteConsumerEntryPath,
        fileName: "first.mjs",
        isEntry: true,
        moduleIds: [firstFixture.extractedId],
        type: "chunk"
      };

      await harness.generateBundle("es", {
        [firstChunk.fileName]: firstChunk,
        "style.css": {
          fileName: "style.css",
          type: "asset",
          originalFileNames: ["style.css"]
        }
      });

      expect(firstChunk.code).toBe(
        'import "./style.css";\nexport const first = true;'
      );

      await harness.buildStart();

      const secondFixture = await createExtractedCssFixture(harness);
      await harness.transform(
        secondFixture.extractedId,
        secondFixture.extractedSource
      );

      const secondChunk: OutputBundleItem = {
        code: "export const second = true;",
        facadeModuleId: viteConsumerEntryPath,
        fileName: "second.mjs",
        isEntry: true,
        moduleIds: [secondFixture.extractedId],
        type: "chunk"
      };

      await harness.generateBundle("es", {
        [secondChunk.fileName]: secondChunk
      });

      expect(secondChunk.code).toBe("export const second = true;");
    });

    it("counts V5 preset artifacts when schema and version property order differs", () => {
      expect(
        countV5PresetArtifacts(
          `{ version: 5, schema: "${DEFINE_RULES_PRESET_SCHEMA}" } { schema: "${DEFINE_RULES_PRESET_SCHEMA}", version: 5 }`
        )
      ).toBe(2);
    });

    it.each([false, true])(
      "discards deferred registry results after a new build (reopen: %s)",
      async (reopen: boolean) => {
        const integrationModule = await import("@mincho-js/integration");
        vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
          code: 'import "extracted_stale.css.ts"; export const entry = true;',
          result: ["extracted_stale.css.ts", "resolver contents"]
        });
        vi.spyOn(integrationModule, "compile").mockImplementation(
          async ({ filePath }: Parameters<typeof compile>[0]) => ({
            ...({
              cssScopeOrigins: [],
              source: "compiled source",
              watchFiles: []
            } as Awaited<ReturnType<typeof compile>>),
            cssScopeOrigins: [{ fileScope: { filePath }, origin: filePath }]
          })
        );

        let release = () => {};

        const pendingRegistry = new Promise<void>((resolve) => {
          release = resolve;
        });

        const registrySpy = vi
          .spyOn(integrationModule, "internalProcessManagedRegistryFile")
          .mockImplementation(
            async (
              options: Parameters<
                typeof integrationModule.internalProcessManagedRegistryFile
              >[0]
            ) => {
              await pendingRegistry;
              await options.serializeVirtualCssPath?.({
                fileName: options.filePath,
                fileScope: { filePath: options.filePath },
                source: ".stale { color: red; }"
              });

              return {
                ...createRegistryResult("export const stale = true;"),
                ancestorStyleSpecifiers: ["@scope/stale/style.css"]
              };
            }
          );

        const harness = await createViteHarness({
          configOverrides: {
            build: { lib: {}, watch: true, cssCodeSplit: true }
          }
        });

        await harness.buildStart();

        const { extractedId, extractedSource, physicalPath } =
          await createExtractedCssFixture(harness);

        const transforming = harness.transform(extractedId, extractedSource);
        await vi.waitFor(() => expect(registrySpy).toHaveBeenCalledOnce());

        if (reopen) {
          await harness.closeWatcher();
          await harness.buildStart();
        }

        await harness.buildStart();
        release();

        expect(await transforming).toBeNull();

        const virtualId = harness.resolveId(
          `mincho-virtual-css:${physicalPath}.vanilla.css`,
          extractedId
        );

        assertString(virtualId, "Expected an authorized sidecar path");

        expect(await harness.load(virtualId)).toBe("");

        const chunk: OutputBundleItem = {
          type: "chunk",
          fileName: "entry.mjs",
          isEntry: true,
          facadeModuleId: viteConsumerEntryPath,
          moduleIds: [extractedId],
          code: "export const entry = true;"
        };

        await harness.generateBundle("es", { "entry.mjs": chunk });

        expect(chunk.code).toBe("export const entry = true;");
      }
    );

    it("injects the emitted unsplit library CSS asset into each output format", async () => {
      const integrationModule = await import("@mincho-js/integration");
      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_unsplit.css.ts";\nexport const entry = true;',
        result: ["extracted_unsplit.css.ts", "resolver contents"]
      });
      vi.spyOn(integrationModule, "compile").mockImplementation(
        async ({ filePath }: Parameters<typeof compile>[0]) => ({
          ...({
            cssScopeOrigins: [],
            source: "compiled source",
            watchFiles: []
          } as Awaited<ReturnType<typeof compile>>),
          cssScopeOrigins: [{ fileScope: { filePath }, origin: filePath }]
        })
      );
      vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      ).mockImplementation(
        async (
          options: Parameters<
            typeof integrationModule.internalProcessManagedRegistryFile
          >[0]
        ) => {
          await options.serializeVirtualCssPath?.({
            fileName: options.filePath,
            fileScope: { filePath: options.filePath },
            source: ".entry { color: red; }"
          });

          return createRegistryResult("export const entry = true;");
        }
      );

      const harness = await createViteHarness({
        pluginOptions: { libraryCss: { fileName: "relocated/style.css" } },
        configOverrides: {
          build: {
            cssCodeSplit: false,
            lib: { cssFileName: "configured-style" },
            watch: false
          }
        }
      });

      await harness.buildStart();

      const { extractedId, extractedSource } =
        await createExtractedCssFixture(harness);

      await harness.transform(extractedId, extractedSource);

      const esChunk: OutputBundleItem = {
        code: "export const entry = true;",
        facadeModuleId: viteConsumerEntryPath,
        fileName: "entries/entry.mjs",
        isEntry: true,
        moduleIds: [extractedId],
        type: "chunk"
      };

      const cjsChunk: OutputBundleItem = {
        code: "exports.entry = true;",
        facadeModuleId: viteConsumerEntryPath,
        fileName: "entries/entry.cjs",
        isEntry: true,
        moduleIds: [extractedId],
        type: "chunk"
      };

      await harness.generateBundle("es", {
        [esChunk.fileName]: esChunk,
        "relocated/style.css": {
          fileName: "relocated/style.css",
          names: ["configured-style.css"],
          originalFileNames: ["style.css"],
          type: "asset"
        },
        "plugin.css": { fileName: "plugin.css", type: "asset" }
      });
      await harness.generateBundle("cjs", {
        [cjsChunk.fileName]: cjsChunk,
        "plugin.css": { fileName: "plugin.css", type: "asset" }
      });

      expect(esChunk.code).toBe(
        'import "../relocated/style.css";\nexport const entry = true;'
      );
      expect(cjsChunk.code).toBe(
        'require("../relocated/style.css");\nexports.entry = true;'
      );
    });

    it("reports missing library CSS assets and ancestor style exports", async () => {
      const integrationModule = await import("@mincho-js/integration");
      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_failure.css.ts";\nexport const entry = true;',
        result: ["extracted_failure.css.ts", "resolver contents"]
      });
      vi.spyOn(integrationModule, "compile").mockImplementation(async () => ({
        ...{
          cssScopeOrigins: [],
          source: "compiled source",
          watchFiles: []
        },
        cssScopeOrigins: [
          {
            fileScope: { filePath: "local.css.ts", packageName: "local" },
            origin: join(viteConsumerRootPath, "local.css.ts")
          }
        ]
      }));
      vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      ).mockImplementation(
        async (
          options: Parameters<typeof internalProcessManagedRegistryFile>[0]
        ) => {
          await options.serializeVirtualCssPath?.({
            fileName: "style.css",
            fileScope: { filePath: "local.css.ts", packageName: "local" },
            source: ".local { color: red; }"
          });

          return {
            ancestorStyleSpecifiers: ["@scope/ancestor/style.css"],
            registrySession: {
              instances: [],
              nextRegistrationIndex: 0,
              nextRegistrationIndexByFileScope: {}
            },
            source: "export const local = 'local';"
          };
        }
      );

      const harness = await createViteHarness({
        configOverrides: { build: { lib: {}, watch: false } }
      });

      const entryPath = viteConsumerEntryPath;
      const transformedEntry = await harness.transform(
        entryPath,
        "entry source"
      );

      const transformedCode = extractViteTransformCode(
        transformedEntry,
        "Expected failure fixture entry transform"
      );

      const extractedImport = transformedCode.match(
        /import\s+["']([^"']*extracted_[^"']+\.css\.ts)["']/
      );
      if (extractedImport?.[1] === undefined) {
        throw new Error("Expected failure fixture extracted CSS import");
      }

      const extractedId = harness.resolveId(extractedImport[1], entryPath);
      if (extractedId === undefined) {
        throw new Error("Expected failure fixture extracted CSS id");
      }

      const extractedSource = await harness.load(extractedId);
      assertString(
        extractedSource,
        "Expected failure fixture extracted CSS source"
      );
      await harness.transform(extractedId, extractedSource);

      const entryChunk: OutputBundleItem = {
        code: "export const entry = true;",
        facadeModuleId: entryPath,
        fileName: "entry.mjs",
        isEntry: true,
        type: "chunk"
      };

      await expect(
        harness.generateBundle("es", { "entry.mjs": entryChunk })
      ).rejects.toThrow("was linked before hashing but was not emitted");
      await expect(
        harness.generateBundle("es", {
          "entry.mjs": entryChunk,
          "plugin.css": { fileName: "plugin.css", type: "asset" }
        })
      ).rejects.toThrow("was linked before hashing but was not emitted");
      await expect(
        harness.generateBundle(
          "es",
          {
            "entry.mjs": entryChunk,
            "style.css": {
              fileName: "style.css",
              type: "asset",
              originalFileNames: ["style.css"]
            }
          },
          async () => null
        )
      ).rejects.toThrow(
        "@scope/ancestor/style.css required by entry chunk entry.mjs is not exported"
      );

      const splitHarness = await createViteHarness({
        configOverrides: {
          build: { cssCodeSplit: true, lib: {}, watch: false }
        }
      });

      await expect(
        splitHarness.generateBundle("es", {
          "entry.mjs": { ...entryChunk, moduleIds: ["local.css"] }
        })
      ).rejects.toThrow("entry chunk entry.mjs expected one emitted CSS asset");
    });

    it.each([
      "registry-helper-wrapped-executed",
      "registry-iife-executed",
      "registry-nested-function-executed",
      "registry-multiple-instances",
      "registry-imported-helper-executed"
    ])("real Vite registry builds %s", async (caseId: string) => {
      const fixtureCase = serializedRegistryFixtureCases.find(
        (candidate) => candidate.caseId === caseId
      );
      if (fixtureCase == null) {
        throw new Error(`Missing registry fixture case ${caseId}`);
      }

      const { registrySource } =
        await buildRealViteRegistryFixture(fixtureCase);

      expect(registrySource).not.toBe("");

      expectSourceToContainV5PresetArtifact(registrySource);
      expectSourceToContainPopulatedPresetAtom(registrySource);

      if (fixtureCase.expectedRegistryInstances > 1) {
        const artifactCount = Array.from(
          registrySource.matchAll(
            /["']?schema["']?\s*:\s*["']mincho\.defineRulesPreset["']/g
          )
        ).length;

        expect(artifactCount).toBeGreaterThanOrEqual(
          fixtureCase.expectedRegistryInstances
        );
      }
    });

    it("real Vite function-valued config build skips registry artifacts", async () => {
      const fixtureCase = registryFixtureMatrixCases.find(
        (candidate) => candidate.caseId === "registry-function-config-invalid"
      );
      if (fixtureCase == null) {
        throw new Error("Missing registry function config fixture case");
      }

      const { js, registrySource } =
        await buildRealViteRegistryFixture(fixtureCase);

      expect(registrySource).not.toBe("");
      expect(countV5PresetArtifacts(registrySource)).toBe(0);
      expect(countV5PresetArtifacts(js)).toBe(0);
      expect(registrySource).toContain("rebeccapurple");
    }, 20000);

    it("serializes live preset output through the Vite build artifact path", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const livePresetBuildSource = `
        import { defineRules } from "@mincho-js/css";

        export const { css } = defineRules({ properties: { background: true } });
        export const fillBlue = css({ background: "blue" });
      `;

      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";\nexport { css, fillBlue };',
        result: ["extracted_rules.css.ts", "resolver contents"]
      });

      const compileFixtureSource: typeof compile = integrationModule.compile;

      const compileLivePresetFixture: typeof compile = (
        options: Parameters<typeof compile>[0]
      ) =>
        compileFixtureSource({
          ...options,
          contents: livePresetBuildSource
        });

      vi.spyOn(integrationModule, "compile").mockImplementation(
        compileLivePresetFixture
      );

      const registrySpy = vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      );

      const harness = await createViteHarness();
      const { extractedId, extractedSource } =
        await createExtractedCssFixture(harness);

      const transformedExtractedCss = await harness.transform(
        extractedId,
        extractedSource
      );

      assertString(
        transformedExtractedCss,
        "Expected extracted css transform to return source text"
      );

      const fillBlueClassName = extractExportedStringValueFromBuildSource(
        transformedExtractedCss,
        "fillBlue"
      );

      const fillBlueInitializer =
        extractExportedVariableInitializerFromBuildSource(
          transformedExtractedCss,
          "fillBlue"
        );

      expect(registrySpy).toHaveBeenCalledTimes(1);

      expectSourceToContainPresetAtomClassName(
        transformedExtractedCss,
        fillBlueClassName
      );

      const fillBlueClassNames = splitClassNames(fillBlueClassName);

      expect(fillBlueClassNames.filter(isSegmentMarker)).toHaveLength(1);
      expect(
        fillBlueClassNames.filter((token) => !isSegmentMarker(token))
      ).toHaveLength(1);
      expect(fillBlueInitializer).not.toMatch(/\bcss\s*\(/);
      expect(
        hasCssCallWithStringProperty(
          transformedExtractedCss,
          "background",
          "blue"
        )
      ).toBe(false);
    });

    it("defineRules exported css skips function-valued registry artifacts", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const functionValuedConfigBuildSource = `
        import { defineRules } from "@mincho-js/css";

        const invalid = defineRules({
          properties: {
            color(value: "brand" | "neutral") {
              return value === "brand" ? "blue" : "gray";
            }
          }
        });
        export const raw = invalid.css.raw({ color: "brand" });
      `;

      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";\nexport { raw };',
        result: ["extracted_rules.css.ts", "resolver contents"]
      });

      const compileFixtureSource: typeof compile = integrationModule.compile;
      vi.spyOn(integrationModule, "compile").mockImplementation(
        (options: Parameters<typeof compileFixtureSource>[0]) =>
          compileFixtureSource({
            ...options,
            contents: functionValuedConfigBuildSource
          })
      );

      const registrySpy = vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      );

      const harness = await createViteHarness();
      const { extractedId, extractedSource } =
        await createExtractedCssFixture(harness);

      const transformedExtractedCss = await harness.transform(
        extractedId,
        extractedSource
      );

      assertString(
        transformedExtractedCss,
        "Expected function-valued config transform to return source text"
      );

      expect(registrySpy).toHaveBeenCalledTimes(1);
      expect(countV5PresetArtifacts(transformedExtractedCss)).toBe(0);
      expect(transformedExtractedCss).toContain("blue");
    });

    it("bubbles registry processing errors from build-time preset serialization", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const consoleErrorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});

      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";\nexport { raw };',
        result: ["extracted_rules.css.ts", "resolver contents"]
      });
      vi.spyOn(integrationModule, "compile").mockResolvedValue({
        cssScopeOrigins: [],
        source: "compiled source",
        watchFiles: []
      } as Awaited<ReturnType<typeof compile>>);

      const registrySpy = vi
        .spyOn(integrationModule, "internalProcessManagedRegistryFile")
        .mockRejectedValue(new Error("registry processing failure"));

      const harness = await createViteHarness();
      const { extractedId, extractedSource } =
        await createExtractedCssFixture(harness);

      await expect(
        harness.transform(extractedId, extractedSource)
      ).rejects.toThrow("registry processing failure");

      expect(registrySpy).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it("serializes supported fixture matrix cases through the Vite extracted-css registry path", async () => {
      for (const fixtureCase of serializedRegistryFixtureCases) {
        vi.restoreAllMocks();

        const fixtureSource = readFixtureSource(fixtureCase.fixturePath);

        for (const expectedSourceSnippet of fixtureCase.expectedSourceSnippets) {
          expectSourceToContainSnippet(fixtureSource, expectedSourceSnippet);
        }

        const integrationModule = await import("@mincho-js/integration");
        vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
          code: 'import "extracted_rules.css.ts";\nexport { css, preset, shared };',
          result: ["extracted_rules.css.ts", "resolver contents"]
        });

        const compileFixtureSource: typeof compile = integrationModule.compile;
        vi.spyOn(integrationModule, "compile").mockImplementation(
          (options: Parameters<typeof compileFixtureSource>[0]) =>
            compileFixtureSource({
              ...options,
              filePath: fixtureCase.fixturePath,
              originalPath: fixtureCase.fixturePath,
              contents: fixtureSource
            })
        );

        const registrySpy = vi.spyOn(
          integrationModule,
          "internalProcessManagedRegistryFile"
        );

        const harness = await createViteHarness({
          configOverrides: {
            root: resolve(getSharedComponentPackageRoot(), "../..")
          }
        });

        const { extractedId, extractedSource, physicalPath } =
          await createExtractedCssFixture(harness);

        const transformedExtractedCss = await harness.transform(
          extractedId,
          extractedSource
        );

        assertString(
          transformedExtractedCss,
          "Expected extracted css transform to return source text"
        );

        expect(registrySpy).toHaveBeenCalledWith(
          expect.objectContaining({
            filePath: physicalPath,
            identOption: "short",
            serializeVirtualCssPath: expect.any(Function)
          })
        );
        expect(registrySpy).toHaveBeenCalledTimes(1);

        expectSourceToContainV5PresetArtifact(transformedExtractedCss);
      }
    });

    it("keeps function-valued config fixture artifact-free through the Vite registry path", async () => {
      const fixtureCase = registryFixtureMatrixCases.find(
        (candidate) => candidate.caseId === "registry-function-config-invalid"
      );
      if (fixtureCase == null) {
        throw new Error("Missing registry function config fixture case");
      }

      const fixtureSource = readFixtureSource(fixtureCase.fixturePath);

      for (const expectedSourceSnippet of fixtureCase.expectedSourceSnippets) {
        expectSourceToContainSnippet(fixtureSource, expectedSourceSnippet);
      }

      const integrationModule = await import("@mincho-js/integration");
      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";\nexport { raw };',
        result: ["extracted_rules.css.ts", "resolver contents"]
      });

      const compileFixtureSource: typeof compile = integrationModule.compile;
      vi.spyOn(integrationModule, "compile").mockImplementation(
        (options: Parameters<typeof compileFixtureSource>[0]) =>
          compileFixtureSource({
            ...options,
            filePath: fixtureCase.fixturePath,
            originalPath: fixtureCase.fixturePath,
            contents: fixtureSource
          })
      );

      const registrySpy = vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      );

      const harness = await createViteHarness({
        configOverrides: {
          root: resolve(getSharedComponentPackageRoot(), "../..")
        }
      });

      const { extractedId, extractedSource } =
        await createExtractedCssFixture(harness);

      const transformedExtractedCss = await harness.transform(
        extractedId,
        extractedSource
      );

      assertString(
        transformedExtractedCss,
        "Expected function-valued fixture transform to return source text"
      );

      expect(registrySpy).toHaveBeenCalledTimes(1);
      expect(countV5PresetArtifacts(transformedExtractedCss)).toBe(0);
      expect(transformedExtractedCss).toContain("rebeccapurple");
    }, 20000);

    it("keeps root css alias reuse paired with the explicit css asset import when no local extraction is needed", async () => {
      const harness = await createViteHarness();
      const entrySource = await fs.promises.readFile(
        viteConsumerEntryPath,
        "utf8"
      );

      const transformedEntry = await harness.transform(
        viteConsumerEntryPath,
        entrySource
      );

      const {
        code,
        result: [extractedFile, extractedCss]
      } = await babelTransformSource({
        filename: viteConsumerEntryPath,
        source: entrySource
      });

      expect(transformedEntry).toBeNull();
      expect(extractedFile).toMatch(/^extracted_[^/]+\.css\.ts$/);
      expect(extractedCss).toBe("");
      expect(code).toContain(
        'import "@mincho-js-proof/define-rules-preset/shared-component.css";'
      );
      expect(code).toContain(
        'import { css, shared } from "@mincho-js-proof/define-rules-preset";'
      );
      expect(code).toContain("export { css, shared };");
    });

    it("defineRules provider sidecar import contract", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const entrySource = readFixtureSource(viteConsumerEntryPath);
      const providerDistModuleSource = readFixtureSource(
        providerDistModulePath
      );

      const providerSidecarCssSource = readFixtureSource(
        providerSidecarCssPath
      );

      const providerSharedClassName = extractVariableStringValueFromBuildSource(
        providerDistModuleSource,
        "shared"
      );

      expect(entrySource).toContain(explicitProviderSidecarImport);

      expectCssSourceToContainClassNames(
        providerSidecarCssSource,
        providerSharedClassName
      );

      expect(providerSidecarCssSource).toContain("color: rebeccapurple;");
      expect(providerSidecarCssSource).toContain("display: flex;");

      const {
        code,
        result: [extractedFile, extractedCss]
      } = await babelTransformSource({
        filename: viteConsumerEntryPath,
        source: entrySource
      });

      expect(extractedFile).toMatch(/^extracted_[^/]+\.css\.ts$/);
      expect(extractedCss).toBe("");
      expect(code).toContain(explicitProviderSidecarImport);
      expect(code).toContain(
        'import { css, shared } from "@mincho-js-proof/define-rules-preset";'
      );
      expect(code).toContain("export { css, shared };");
      expect(code).not.toContain(providerSharedClassName);

      const missingSidecarSource = entrySource.replace(
        explicitProviderSidecarImport,
        ""
      );

      expect(missingSidecarSource).not.toContain(explicitProviderSidecarImport);
      expect(missingSidecarSource).toContain(
        'import { css, shared } from "@mincho-js-proof/define-rules-preset";'
      );

      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: missingSidecarSource,
        result: ["", ""]
      });

      const harness = await createViteHarness();
      const missingSidecarTransform = await harness.transform(
        viteConsumerEntryPath,
        missingSidecarSource
      );

      expect(missingSidecarTransform).toBeNull();
      expect(missingSidecarSource).not.toContain(providerSharedClassName);
    });

    describe("shared-component package entry contracts", () => {
      let installedPackageRoot = "";
      let suiteRoot = "";

      beforeAll(async () => {
        const { tmpdir } = await import("node:os");

        // Keep this node_modules consumer outside the workspace's PnP graph.
        suiteRoot = await fs.promises.mkdtemp(
          join(tmpdir(), "shared-component-package-")
        );
        installedPackageRoot = join(
          suiteRoot,
          "node_modules/@examples/shared-component"
        );
        await fs.promises.mkdir(installedPackageRoot, { recursive: true });
        await fs.promises.copyFile(
          join(getSharedComponentPackageRoot(), "package.json"),
          join(installedPackageRoot, "package.json")
        );
        await buildSharedComponentPackage(join(installedPackageRoot, "dist"));
        await fs.promises.cp(
          join(getSharedComponentPackageRoot(), "dist/esm"),
          join(installedPackageRoot, "dist/esm"),
          {
            recursive: true,

            filter: (source) =>
              fs.statSync(source).isDirectory() || source.endsWith(".d.ts")
          }
        );

        return async () => {
          await fs.promises.rm(suiteRoot, { force: true, recursive: true });
        };
      }, 30000);

      it("splits runtime, preset, and stylesheet package outputs", () => {
        const packageJson = JSON.parse(
          readFixtureSource(join(installedPackageRoot, "package.json"))
        ) as unknown;

        expect(packageJson).toMatchObject({
          exports: {
            ".": {
              import: {
                types: "./dist/esm/index.d.ts",
                default: "./dist/esm/index.mjs"
              },
              require: {
                types: "./dist/esm/index.d.ts",
                default: "./dist/cjs/index.cjs"
              }
            },
            "./preset": {
              import: {
                types: "./dist/esm/preset.d.ts",
                default: "./dist/esm/preset.mjs"
              },
              require: {
                types: "./dist/esm/preset.d.ts",
                default: "./dist/cjs/preset.cjs"
              }
            },
            "./style.css": {
              default: "./dist/style.css"
            }
          },
          files: ["dist/"],
          sideEffects: ["./dist/style.css"]
        });

        const distRoot = join(installedPackageRoot, "dist");
        const runtimeEsm = readFixtureSource(join(distRoot, "esm/index.mjs"));
        const runtimeCjs = readFixtureSource(join(distRoot, "cjs/index.cjs"));
        const runtimeTypes = readFixtureSource(
          join(distRoot, "esm/index.d.ts")
        );

        const presetEsm = readFixtureSource(join(distRoot, "esm/preset.mjs"));
        const presetCjs = readFixtureSource(join(distRoot, "cjs/preset.cjs"));

        expect(runtimeEsm).toContain("SharedExampleCard");
        expect(runtimeEsm).toContain("sharedCardClassName");
        expect(runtimeEsm).toContain('import "../style.css";');
        expect(runtimeCjs).toContain('require("../style.css");');
        expect(presetEsm).toContain('import "../style.css";');
        expect(presetCjs).toContain('require("../style.css");');
        expect(runtimeTypes).not.toMatch(/\b(?:css|cx|preset)\b(?=\s*(?:,|}))/);

        expectSharedComponentRuntimeChunkToOmitAuthoringGraph(runtimeEsm);
        expectSharedComponentRuntimeChunkToOmitAuthoringGraph(runtimeCjs);
        expectSharedComponentPresetChunkToContainAuthoringGraph(presetEsm);
        expectSharedComponentPresetChunkToContainAuthoringGraph(presetCjs);

        expect(fs.existsSync(join(distRoot, "style.css"))).toBe(true);
      });

      it("keeps unused preset data out of a runtime-only Vite consumer bundle", async () => {
        const { build } = await import("vite");
        const root = await fs.promises.mkdtemp(
          join(suiteRoot, "shared-component-runtime-")
        );

        const entryPath = join(root, "entry.tsx");

        try {
          await fs.promises.writeFile(
            entryPath,
            `
              import { SharedExampleCard, sharedCardClassName } from "@examples/shared-component";

              export { SharedExampleCard, sharedCardClassName };
            `
          );

          const buildResult = await build({
            root,
            configFile: false,
            logLevel: "silent",
            build: {
              emptyOutDir: false,
              lib: {
                entry: entryPath,
                fileName: "runtime-consumer",
                formats: ["es"]
              },
              minify: false,
              rollupOptions: {
                external: [/^react(?:\/.*)?$/]
              },
              write: false
            },
            resolve: {
              // Vite's workspace PnP resolver cannot locate this isolated install.
              alias: [
                {
                  find: /^@examples\/shared-component$/,
                  replacement: installedPackageRoot
                }
              ],
              preserveSymlinks: true
            }
          });

          const rollupOutputs = Array.isArray(buildResult)
            ? buildResult
            : [buildResult];

          const bundledJs = rollupOutputs
            .flatMap((rollupOutput) => {
              const possibleOutput = rollupOutput as { output?: unknown };
              if (!Array.isArray(possibleOutput.output)) {
                throw new Error("Expected runtime consumer build output");
              }

              return possibleOutput.output;
            })
            .filter(
              (output): output is { code: string; type: "chunk" } =>
                typeof output === "object" &&
                output !== null &&
                "type" in output &&
                output.type === "chunk" &&
                "code" in output &&
                typeof output.code === "string"
            )
            .map((output) => output.code)
            .join("\n");

          expect(bundledJs).toContain("SharedExampleCard");

          expectSharedComponentRuntimeChunkToOmitAuthoringGraph(bundledJs);
        } finally {
          await fs.promises.rm(root, { force: true, recursive: true });
        }
      }, 20000);

      it("rejects root preset imports while the preset subpath resolves", async () => {
        const root = await fs.promises.mkdtemp(
          join(suiteRoot, "shared-component-types-")
        );

        const invalidEntryPath = join(root, "invalid-root-preset.ts");
        const validEntryPath = join(root, "valid-preset-subpath.ts");

        try {
          await fs.promises.writeFile(
            invalidEntryPath,
            'import { preset } from "@examples/shared-component";\nvoid preset;\n'
          );
          await fs.promises.writeFile(
            validEntryPath,
            'import { preset } from "@examples/shared-component/preset";\nvoid preset;\n'
          );

          const invalidDiagnostics =
            await getTypeScriptDiagnostics(invalidEntryPath);

          const validDiagnostics =
            await getTypeScriptDiagnostics(validEntryPath);

          expect(invalidDiagnostics.join("\n")).toContain(
            "has no exported member 'preset'"
          );
          expect(validDiagnostics).toEqual([]);
        } finally {
          await fs.promises.rm(root, { force: true, recursive: true });
        }
      });
    });

    it("drops stale registry artifacts during repeated HMR-style transforms", async () => {
      const integrationModule = await import("@mincho-js/integration");

      const createStaleRegistrySource = (includeRemovedOwner: boolean) => {
        const removedOwnerSource = includeRemovedOwner
          ? `
              const removedOwner = defineRules({
                debugId: "vite-removed-stale",
                properties: {
                  padding: true
                }
              });
              export const removedClass = removedOwner.css({ padding: 12 });
              export const removedPreset = removedOwner.preset;
            `
          : "";

        return `
          import { defineRules } from "@mincho-js/css";

          const currentOwner = defineRules({
            debugId: "vite-current-stale",
            properties: {
              color: true
            }
          });
          ${removedOwnerSource}
          export const currentClass = currentOwner.css({ color: "navy" });
          export const currentPreset = currentOwner.preset;
        `;
      };

      const firstRegistrySource = createStaleRegistrySource(true);
      const secondRegistrySource = createStaleRegistrySource(false);

      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_stale.css.ts";\nexport { currentClass };',
        result: ["extracted_stale.css.ts", "resolver contents"]
      });

      const registrySpy = vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      );

      const harness = await createViteHarness({
        configOverrides: {
          command: "serve",
          mode: "development"
        }
      });

      const { extractedId, extractedSource, physicalPath } =
        await createExtractedCssFixture(harness);

      expect(extractedSource).toBe("resolver contents");

      const firstTransform = await harness.transform(
        extractedId,
        firstRegistrySource
      );

      assertString(
        firstTransform,
        "Expected first repeated transform to return source text"
      );

      const firstVirtualImportMatch = firstTransform.match(
        /import\s+"([^"]+\.vanilla\.css)";/
      );
      if (firstVirtualImportMatch?.[1] == null) {
        throw new Error(
          "Expected first repeated transform to import virtual CSS"
        );
      }

      const resolvedVirtualId = harness.resolveId(firstVirtualImportMatch[1]);
      assertString(
        resolvedVirtualId,
        "Expected repeated transform virtual CSS id to resolve"
      );

      const currentClassName = extractVariableStringValueFromBuildSource(
        firstTransform,
        "currentClass"
      );

      const removedClassName = extractVariableStringValueFromBuildSource(
        firstTransform,
        "removedClass"
      );

      expect(removedClassName).not.toBe(currentClassName);

      const firstVirtualCss = await harness.load(resolvedVirtualId);
      assertString(
        firstVirtualCss,
        "Expected first repeated transform virtual CSS to load"
      );

      expect(registrySpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          filePath: physicalPath,
          identOption: "debug",
          serializeVirtualCssPath: expect.any(Function)
        })
      );
      expect(countV5PresetArtifacts(firstTransform)).toBe(2);

      expectSourceToContainPresetAtomClassName(
        firstTransform,
        currentClassName
      );
      expectSourceToContainPresetAtomClassName(
        firstTransform,
        removedClassName
      );
      expectCssSourceToContainClassNames(firstVirtualCss, currentClassName);
      expectCssSourceToContainClassNames(firstVirtualCss, removedClassName);

      const secondTransform = await harness.transform(
        extractedId,
        secondRegistrySource
      );

      assertString(
        secondTransform,
        "Expected second repeated transform to return source text"
      );

      const secondCurrentClassName = extractVariableStringValueFromBuildSource(
        secondTransform,
        "currentClass"
      );

      const secondVirtualCss = await harness.load(resolvedVirtualId);
      assertString(
        secondVirtualCss,
        "Expected second repeated transform virtual CSS to load"
      );

      expect(registrySpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          filePath: physicalPath,
          identOption: "debug",
          serializeVirtualCssPath: expect.any(Function)
        })
      );
      expect(countV5PresetArtifacts(secondTransform)).toBe(1);

      expectSourceToContainPresetAtomClassName(
        secondTransform,
        secondCurrentClassName
      );

      expect(secondTransform).not.toContain(removedClassName);
      expect(secondTransform).not.toContain("removedClass");
      expect(secondTransform).not.toContain("removedPreset");

      expectCssSourceToContainClassNames(
        secondVirtualCss,
        secondCurrentClassName
      );

      for (const removedFragmentClassName of splitClassNames(
        removedClassName
      )) {
        expect(secondVirtualCss).not.toContain(`.${removedFragmentClassName}`);
      }

      expect(registrySpy).toHaveBeenCalledTimes(2);
    });

    it("defineRules presets survive cross-module HMR without stale preset duplication", async () => {
      const { defineRules } = await import("@mincho-js/css");
      const integrationModule = await import("@mincho-js/integration");
      const fileScopeModule = await import("@vanilla-extract/css/fileScope");

      fileScopeModule.setFileScope("hmr-provider.css.ts");

      const providerV1 = defineRules({
        debugId: "hmr-provider",
        properties: {
          color: true,
          display: true
        }
      });

      const staleProviderClassName = providerV1.css({
        color: "rebeccapurple",
        display: "block"
      });

      const providerV2 = defineRules({
        debugId: "hmr-provider",
        properties: {
          color: true,
          display: true
        }
      });

      const updatedProviderClassName = providerV2.css({
        color: "mediumseagreen",
        display: "flex"
      });

      const providerVirtualCssId =
        "node_modules/@mincho-js-proof/define-rules-preset/extracted_provider.css.ts.vanilla.css";

      const providerVirtualFilePath = providerVirtualCssId.replace(
        /\.vanilla\.css$/,
        ""
      );

      const providerOrigin = normalizePath(
        join(viteConsumerRootPath, providerVirtualFilePath)
      );
      const providerScopeIdentity = createHash("sha256")
        .update(
          JSON.stringify([
            undefined,
            normalizePath(providerVirtualFilePath),
            providerOrigin
          ])
        )
        .digest("hex");
      const expectedProviderVirtualModuleId = `${providerOrigin}.mincho-scope-${providerScopeIdentity}.vanilla.css`;

      const providerVersions = [
        {
          className: staleProviderClassName,
          color: "rebeccapurple"
        },
        {
          className: updatedProviderClassName,
          color: "mediumseagreen"
        }
      ];

      let providerVersionIndex = 0;

      const createProviderCssSource = (className: string, color: string) =>
        splitClassNames(className)
          .map(
            (fragmentClassName) => `.${fragmentClassName} { color: ${color}; }`
          )
          .join("\n");

      const hmrModule: Module = {
        lastInvalidationTimestamp: 987
      };

      const getModuleById = vi.fn((id: string) =>
        id === expectedProviderVirtualModuleId ? hmrModule : undefined
      );
      const invalidateModule = vi.fn();

      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_provider.css.ts";\nexport { css, shared };',
        result: ["extracted_provider.css.ts", "provider resolver contents"]
      });
      vi.spyOn(integrationModule, "compile").mockImplementation(
        async () =>
          ({
            cssScopeOrigins: [
              {
                fileScope: { filePath: providerVirtualFilePath },
                origin: join(viteConsumerRootPath, providerVirtualFilePath)
              }
            ],
            source: `export const shared = ${JSON.stringify(providerVersions[providerVersionIndex]?.className)};`,
            watchFiles: []
          }) as Awaited<ReturnType<typeof compile>>
      );

      vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      ).mockImplementation(
        async ({
          source,
          serializeVirtualCssPath
        }: Parameters<typeof internalProcessManagedRegistryFile>[0]) => {
          const providerVersion = providerVersions[providerVersionIndex];
          if (providerVersion == null) {
            throw new Error(
              "Expected a provider version for HMR serialization"
            );
          }

          const virtualImport =
            (await serializeVirtualCssPath?.({
              fileName: providerVirtualFilePath,
              fileScope: {
                filePath: providerVirtualFilePath
              },
              // This mock stands in for an evaluator that observed the producer.
              origin: providerOrigin,
              source: createProviderCssSource(
                providerVersion.className,
                providerVersion.color
              )
            })) ?? "";

          return createRegistryResult(`${virtualImport}\n${source}`);
        }
      );

      const harness = await createViteHarness({
        configOverrides: {
          command: "serve",
          mode: "development"
        },
        server: {
          moduleGraph: {
            getModuleById,
            invalidateModule
          }
        }
      });

      const { extractedId, extractedSource } =
        await createExtractedCssFixtureFromEntry(
          harness,
          providerRootFixturePath
        );

      const transformedProviderV1 = await harness.transform(
        extractedId,
        extractedSource
      );

      assertString(
        transformedProviderV1,
        "Expected first provider HMR transform to return source text"
      );

      const virtualImportMatch = transformedProviderV1.match(
        /import\s+"([^"]+\.vanilla\.css)";/
      );
      if (virtualImportMatch?.[1] == null) {
        throw new Error("Expected provider HMR output to import virtual CSS");
      }

      const resolvedVirtualId = harness.resolveId(virtualImportMatch[1]);

      expect(resolvedVirtualId).toBe(expectedProviderVirtualModuleId);
      expect(transformedProviderV1).toContain(staleProviderClassName);
      expect(transformedProviderV1).not.toContain(updatedProviderClassName);
      expect(await harness.load(resolvedVirtualId!)).toBe(
        createProviderCssSource(staleProviderClassName, "rebeccapurple")
      );
      expect(getModuleById).toHaveBeenCalledWith(
        expectedProviderVirtualModuleId
      );
      expect(invalidateModule).toHaveBeenCalledWith(hmrModule);
      expect(invalidateModule).toHaveBeenCalledTimes(1);
      expect(hmrModule.lastHMRTimestamp).toBe(987);

      providerVersionIndex = 1;

      const transformedProviderV2 = await harness.transform(
        extractedId,
        extractedSource
      );

      assertString(
        transformedProviderV2,
        "Expected updated provider HMR transform to return source text"
      );

      expect(transformedProviderV2).toContain(updatedProviderClassName);
      expect(transformedProviderV2).not.toContain(staleProviderClassName);
      expect(await harness.load(resolvedVirtualId!)).toBe(
        createProviderCssSource(updatedProviderClassName, "mediumseagreen")
      );
      expect(invalidateModule).toHaveBeenCalledTimes(2);
      expect(hmrModule.lastHMRTimestamp).toBe(987);

      const consumer = defineRules({
        debugId: "hmr-consumer",
        presets: providerV2.preset,
        properties: {
          color: true,
          display: true,
          padding: true
        }
      });

      const reusedUpdatedClassName = consumer.css({
        color: "mediumseagreen",
        display: "flex"
      });

      const getClassNameByCacheKey = (preset: typeof providerV2.preset) => {
        const classNameByCacheKey: Record<string, string> = {};

        for (const node of preset.nodes) {
          for (const atom of node.atoms) {
            classNameByCacheKey[atom.cacheKey] = atom.className;
          }
        }

        return classNameByCacheKey;
      };

      const providerClassNameByCache = getClassNameByCacheKey(
        providerV2.preset
      );

      const consumerClassNameByCache = getClassNameByCacheKey(consumer.preset);
      const seededEntryCount = Object.keys(providerClassNameByCache).length;
      const staleOnlyClassNames = splitClassNames(
        staleProviderClassName
      ).filter(
        (fragmentClassName) =>
          !splitClassNames(updatedProviderClassName).includes(fragmentClassName)
      );

      expect(reusedUpdatedClassName).toBe(updatedProviderClassName);
      expect(Object.keys(consumerClassNameByCache)).toHaveLength(
        seededEntryCount
      );
      expect(consumerClassNameByCache).toEqual(
        expect.objectContaining(providerClassNameByCache)
      );

      for (const staleClassName of staleOnlyClassNames) {
        expect(Object.values(consumerClassNameByCache)).not.toContain(
          staleClassName
        );
      }

      fileScopeModule.endFileScope();
    });

    it("retires replaced sidecar package watches but preserves them after failure", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const { tmpdir } = await import("node:os");
      const { onTestFinished } = await import("vitest");
      const root = await fs.promises.mkdtemp(
        join(tmpdir(), "mincho-watch-event-")
      );
      onTestFinished(() =>
        fs.promises.rm(root, { recursive: true, force: true })
      );
      const manifest = normalizePath(join(root, "package.json"));
      const before = '{"name":"before"}';
      const after = '{"name":"after"}';
      await fs.promises.writeFile(manifest, before);
      let revision = 0;
      let failedAttempt = false;
      const newManifest = normalizePath(
        join(viteConsumerRootPath, "src/package.json")
      );
      vi.spyOn(integrationModule, "babelTransformSource").mockImplementation(
        async () => ({
          code: `import "extracted_revision${revision}.css.ts";export const value=true;`,
          result: [`extracted_revision${revision}.css.ts`, "resolver contents"]
        })
      );
      vi.spyOn(integrationModule, "compile").mockImplementation(
        async () =>
          ({
            source: await fs.promises.readFile(manifest, "utf8"),
            watchFiles: failedAttempt ? [manifest, newManifest] : [manifest],
            cssScopeOrigins: []
          }) as Awaited<ReturnType<typeof compile>>
      );
      const registry = vi
        .spyOn(integrationModule, "internalProcessManagedRegistryFile")
        .mockResolvedValue(createRegistryResult("export const value=true;"));
      const getModuleById = vi.fn((id: string) => ({ id }));
      const invalidateModule = vi.fn();
      const harness = await createViteHarness({
        configOverrides: { command: "serve", mode: "development" },
        pluginOptions: { cache: false },
        server: { moduleGraph: { getModuleById, invalidateModule } }
      });
      const first = await createExtractedCssFixture(harness);
      const pendingRead = () => {
        const started = createDeferred<string>();
        const finish = createDeferred<void>();
        registry.mockImplementationOnce(
          async ({
            source
          }: Parameters<typeof internalProcessManagedRegistryFile>[0]) => {
            started.resolve(source);
            await finish.promise;
            return createRegistryResult(`export default ${source};`);
          }
        );
        const result = harness.transform(
          first.extractedId,
          first.extractedSource
        );
        return {
          started: started.promise,
          finish: () => finish.resolve(),
          result
        };
      };

      const stale = pendingRead();
      expect(await stale.started).toBe(before);
      await fs.promises.writeFile(manifest, after);
      harness.watchChange(manifest);
      stale.finish();
      await expect(stale.result).rejects.toThrow(
        /publication inputs changed.*retry/i
      );

      // Another watchChange hook can still be waiting while this request
      // reads the edited manifest. hotUpdate belongs to the same file event.
      const fresh = pendingRead();
      expect(await fresh.started).toBe(after);
      invalidateModule.mockClear();
      const imported = { id: "/also-imports-package-json.js" };
      const targets = harness.hotUpdate(manifest, [imported]);
      fresh.finish();
      expect(await fresh.result).toContain(after);
      expect(targets).toEqual([
        imported,
        { id: viteConsumerEntryPath },
        { id: first.extractedId }
      ]);
      expect(invalidateModule).not.toHaveBeenCalled();
      const afterUpdate = pendingRead();
      expect(await afterUpdate.started).toBe(after);
      afterUpdate.finish();
      expect(await afterUpdate.result).toContain(after);

      let latest!: Awaited<ReturnType<typeof createExtractedCssFixture>>;
      for (; revision < 3; revision++) {
        latest = await createExtractedCssFixture(harness);
        await harness.transform(latest.extractedId, latest.extractedSource);
      }
      getModuleById.mockClear();
      invalidateModule.mockClear();
      harness.watchChange(manifest);
      expect(getModuleById.mock.calls.map(([id]: [string]) => id)).toEqual([
        viteConsumerEntryPath,
        latest.extractedId,
        manifest
      ]);
      expect(invalidateModule).toHaveBeenCalledTimes(3);

      failedAttempt = true;
      registry.mockRejectedValueOnce(new Error("failed replacement"));
      vi.spyOn(console, "error").mockImplementation(() => {});
      const failed = await createExtractedCssFixture(harness);
      await harness.transform(failed.extractedId, failed.extractedSource);
      getModuleById.mockClear();
      invalidateModule.mockClear();
      harness.watchChange(manifest);
      expect(getModuleById.mock.calls.map(([id]: [string]) => id)).toEqual([
        viteConsumerEntryPath,
        latest.extractedId,
        manifest
      ]);
      expect(invalidateModule).toHaveBeenCalledTimes(3);
      getModuleById.mockClear();
      harness.watchChange(newManifest);
      expect(getModuleById.mock.calls.map(([id]: [string]) => id)).toEqual([
        viteConsumerEntryPath,
        failed.extractedId,
        newManifest
      ]);

      failedAttempt = false;
      const recovered = await createExtractedCssFixture(harness);
      await harness.transform(recovered.extractedId, recovered.extractedSource);
      getModuleById.mockClear();
      harness.watchChange(newManifest);
      // Activation still invalidates a directly imported manifest module.
      // Retired watch entries must no longer reach any extracted owner.
      expect(getModuleById.mock.calls).toEqual([[newManifest]]);
    });

    it.each(["watch event first", "input validation first"] as const)(
      "keeps pending manifest watches through outer input validation (%s)",
      async (ordering: "watch event first" | "input validation first") => {
        const { onTestFinished } = await import("vitest");
        const { tmpdir } = await import("node:os");
        const watchRoot = await fs.promises.mkdtemp(
          join(tmpdir(), "mincho-manifest-watch-")
        );
        onTestFinished(() =>
          fs.promises.rm(watchRoot, { recursive: true, force: true })
        );
        const integration = await import("@mincho-js/integration");
        const manifest = normalizePath(
          join(viteConsumerRootPath, "package.json")
        );
        const newManifest = normalizePath(join(watchRoot, "package.json"));
        const before = '{"name":"before-change"}';
        await fs.promises.writeFile(newManifest, before);
        const marker = "export const stalePackageCss = true;";
        vi.spyOn(integration, "babelTransformSource").mockResolvedValue({
          code: 'import "extracted_rules.css.ts";',
          result: ["extracted_rules.css.ts", "resolver contents"]
        });
        vi.spyOn(integration, "compile").mockResolvedValue({
          source: "compiled source",
          watchFiles: [manifest, newManifest],
          cssScopeOrigins: []
        } as Awaited<ReturnType<typeof compile>>);
        let cssImport: string | undefined;
        vi.spyOn(
          integration,
          "internalProcessManagedRegistryFile"
        ).mockImplementation(
          async ({
            serializeVirtualCssPath
          }: Parameters<typeof internalProcessManagedRegistryFile>[0]) => {
            cssImport = await serializeVirtualCssPath!({
              fileName: "pending.css.ts",
              fileScope: { filePath: "pending.css.ts" },
              source: ".pending { color: red; }"
            });
            return createRegistryResult(`${cssImport}\n${marker}`);
          }
        );
        const getModuleById = vi.fn((_id: string) => ({}));
        const harness = await createViteHarness({
          pluginOptions: { cache: { type: "memory" } },
          configOverrides: { command: "serve", mode: "development" },
          server: {
            moduleGraph: {
              getModuleById,
              invalidateModule: vi.fn()
            }
          }
        });
        const fixture = await createExtractedCssFixture(harness);
        const cache = integration.InternalCompilationCache.prototype;
        const withInputs = cache.withInputs;
        let invalidated = false;
        vi.spyOn(cache, "withInputs").mockImplementation(async function (
          this: InstanceType<typeof integration.InternalCompilationCache>,
          operation: () => Promise<unknown>
        ) {
          const holdsPublication = (value: unknown) =>
            !invalidated && typeof value === "string" && value.includes(marker);
          const result = await withInputs.call(this, async () => {
            const value = await operation();
            if (
              ordering === "input validation first" &&
              holdsPublication(value)
            ) {
              invalidated = true;
              expect(
                Buffer.from(
                  (await this.readOptionalFile(newManifest))!
                ).toString()
              ).toBe(before);
              await fs.promises.writeFile(
                newManifest,
                '{"name":"after-change"}'
              );
            }
            return value;
          });
          if (ordering === "watch event first" && holdsPublication(result)) {
            invalidated = true;
            harness.watchChange(manifest);
          }
          return result;
        });
        await expect(
          harness.transform(fixture.extractedId, fixture.extractedSource)
        ).rejects.toThrow(
          ordering === "watch event first"
            ? /publication.*changed.*retry/i
            : /Mincho inputs changed during compilation: .*package\.json/i
        );
        expect(invalidated).toBe(true);
        expect(cssImport).toBeDefined();
        const specifier = cssImport!.match(/import "([^"]+)";/)?.[1];
        expect(specifier).toBeDefined();
        expect(harness.resolveId(specifier!)).toBeUndefined();
        getModuleById.mockClear();
        harness.hotUpdate(newManifest);
        expect(getModuleById.mock.calls.map(([id]: [string]) => id)).toEqual([
          viteConsumerEntryPath,
          fixture.extractedId
        ]);
      }
    );

    it("permits only self-contained URLs in Vite-processed inline CSS", () => {
      expect(
        hasSelfContainedCssResources(
          '.a{background:url("data:image/svg+xml,%3Csvg%3E")}'
        )
      ).toBe(true);
      expect(
        hasSelfContainedCssResources(
          '.a{background:image-set("https://example.test/image.png" 1x)}'
        )
      ).toBe(true);
      expect(
        hasSelfContainedCssResources(
          '.a{background:url("/image.svg?no-inline#mark")}',
          true
        )
      ).toBe(true);
      expect(
        hasSelfContainedCssResources('.a{background:url("./image.svg")}', true)
      ).toBe(false);
      expect(
        hasSelfContainedCssResources('@import "./relative.css";', true)
      ).toBe(false);
      expect(
        hasSelfContainedCssResources(
          '.a{background:image-set("relative.svg" 1x)}',
          true
        )
      ).toBe(false);
      const networkPath = '.a{background:url("//localhost:43210/image.svg")}';
      expect(hasSelfContainedCssResources(networkPath, true)).toBe(true);
      expect(hasSelfContainedCssResources(networkPath)).toBe(false);
      expect(
        hasSelfContainedCssResources('.a{background:url("///image.svg")}', true)
      ).toBe(false);
      for (const css of [
        '.a{background:url("/image.png")}',
        '.a{background:url("#local")}',
        '@import "/theme.css";',
        '@import url("./theme.css");',
        '.a{background:image-set("/image.png" 1x)}',
        '.a{background:-webkit-image-set("/image.png" 1x)}'
      ])
        expect(hasSelfContainedCssResources(css)).toBe(false);
    });

    it("publishes origin-free native text only as an asset-free cache-only module", async () => {
      const integrationModule = await import("@mincho-js/integration");
      let css =
        ".plain { color: red; padding: 4px; grid-template-columns: repeat(2, 1fr); }";
      const babel = vi
        .spyOn(integrationModule, "babelTransformSource")
        .mockResolvedValue({
          code: 'import "extracted_rules.css.ts";export const value=true;',
          result: ["extracted_rules.css.ts", "resolver contents"]
        });
      vi.spyOn(integrationModule, "compile").mockImplementation(
        async () =>
          ({
            source: "compiled source",
            watchFiles: [],
            cssScopeOrigins: []
          }) as Awaited<ReturnType<typeof compile>>
      );
      vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      ).mockImplementation(
        async ({
          serializeVirtualCssPath
        }: Parameters<typeof internalProcessManagedRegistryFile>[0]) =>
          createRegistryResult(
            await serializeVirtualCssPath!({
              fileName: "logical.css.ts",
              fileScope: { filePath: "logical.css.ts", packageName: "dynamic" },
              source: css
            })
          )
      );
      const idToModuleMap = new Map<string, Module>();
      const invalidateModule = vi.fn();
      const harness = await createViteHarness({
        configOverrides: { command: "serve", mode: "development" },
        server: {
          moduleGraph: {
            idToModuleMap,
            getModuleById: (id) => idToModuleMap.get(id),
            invalidateModule
          }
        }
      });
      const fixture = await createExtractedCssFixture(harness);
      const source = await harness.transform(
        fixture.extractedId,
        fixture.extractedSource
      );
      assertString(source, "Expected native text publication");
      const request = source.match(/import\s+"([^"\n]+\.vanilla\.css)";/)![1];
      const id = harness.resolveId(request)!;
      expect(id).toMatch(
        /^\0mincho-virtual-css:mincho-unattributed\/[a-f0-9]{64}\.vanilla\.css$/
      );
      expect(id).not.toContain("logical.css.ts");
      expect(await harness.load(id)).toBe(css);
      expect(await harness.load(id + "?raw")).toBe(
        `export default ${JSON.stringify(css)};`
      );
      const publicUrl = `/@id/${id.replace("\0", "__x00__")}?direct`;
      expect(await harness.load(id + "?url")).toBe(
        `export default ${JSON.stringify(publicUrl)};`
      );
      const read = vi.spyOn(fs.promises, "readFile");
      read.mockClear();
      expect(
        await harness.load(id.replace(/[a-f0-9]{64}/, "0".repeat(64)))
      ).toBeNull();
      expect(read).not.toHaveBeenCalled();
      const variants = [
        id,
        id + "?raw",
        id + "?url",
        id + "?url&inline",
        id + "?direct&t=123#fragment"
      ];
      for (const variant of variants)
        idToModuleMap.set(variant, { id: variant });
      const unrelated = { id: "unrelated" };
      idToModuleMap.set(
        id.replace(".vanilla.css", "-other.vanilla.css"),
        unrelated
      );
      invalidateModule.mockClear();
      css = ".plain {color: blue}";
      await harness.transform(fixture.extractedId, fixture.extractedSource);
      expect(await harness.load(id)).toBe(css);
      for (const variant of variants)
        expect(invalidateModule).toHaveBeenCalledWith(
          idToModuleMap.get(variant)
        );
      expect(invalidateModule).not.toHaveBeenCalledWith(unrelated);
      invalidateModule.mockClear();
      babel.mockResolvedValue({ code: "export {};", result: ["", ""] });
      await harness.transform(viteConsumerEntryPath, "export {};");
      for (const variant of variants) {
        expect(invalidateModule).toHaveBeenCalledWith(
          idToModuleMap.get(variant)
        );
        expect(await harness.load(variant)).toBe(
          variant.includes("?url&inline")
            ? 'export default "data:text/css;charset=utf-8;base64,";'
            : variant.includes("?url")
              ? `export default ${JSON.stringify(publicUrl)};`
              : variant.includes("?raw")
                ? 'export default "";'
                : ""
        );
      }
      expect(invalidateModule).not.toHaveBeenCalledWith(unrelated);
    });

    it.each([0, 1, 2])(
      "does not borrow resource provenance from matching static scopes (static producers: %s)",
      async (producerCount: number) => {
        const integrationModule = await import("@mincho-js/integration");
        const fileScope = {
          filePath: "logical.css.ts",
          packageName: "dynamic"
        };
        vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
          code: 'import "extracted_rules.css.ts";',
          result: ["extracted_rules.css.ts", "resolver contents"]
        });
        vi.spyOn(integrationModule, "compile").mockImplementation(
          async () =>
            ({
              source: "compiled source",
              watchFiles: [],
              cssScopeOrigins: ["/first.js", "/second.js"]
                .slice(0, producerCount)
                .map((origin) => ({ origin, fileScope }))
            }) as Awaited<ReturnType<typeof compile>>
        );
        vi.spyOn(
          integrationModule,
          "internalProcessManagedRegistryFile"
        ).mockImplementation(
          async ({
            serializeVirtualCssPath
          }: Parameters<typeof internalProcessManagedRegistryFile>[0]) =>
            createRegistryResult(
              await serializeVirtualCssPath!({
                fileName: "logical.css.ts",
                fileScope,
                source: '.a {background:url("./image.svg")}'
              })
            )
        );
        const harness = await createViteHarness();
        const fixture = await createExtractedCssFixture(harness);
        await expect(
          harness.transform(fixture.extractedId, fixture.extractedSource)
        ).rejects.toThrow("Missing CSS scope provenance");
      }
    );

    it.each([false, true])(
      "emits resolved virtual css imports while keeping dev HMR bookkeeping (file index: %s)",
      async (fileIndex: boolean) => {
        const integrationModule = await import("@mincho-js/integration");
        const cssSource = ".shared { color: rebeccapurple; }";
        const virtualCssId = "src/extracted_rules.css.ts.vanilla.css";
        const fileScopePath = normalizePath(
          join(viteConsumerRootPath, virtualCssId)
        ).slice(0, -".vanilla.css".length);
        const scopeIdentity = createHash("sha256")
          .update(JSON.stringify([undefined, fileScopePath, fileScopePath]))
          .digest("hex");
        const expectedModuleId = `${fileScopePath}.mincho-scope-${scopeIdentity}.vanilla.css`;
        const hmrModule: Module = {
          lastInvalidationTimestamp: 123
        };

        const getModuleById = vi.fn((id: string) =>
          id === expectedModuleId ? hmrModule : undefined
        );
        const rawModule: Module = { id: expectedModuleId + "?raw" };
        const urlModule: Module = { id: expectedModuleId + "?url&t=123" };
        const getModulesByFile = vi.fn((id: string) =>
          id === expectedModuleId
            ? new Set([hmrModule, rawModule, urlModule])
            : undefined
        );
        const invalidateModule = vi.fn();

        vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
          code: 'import "extracted_rules.css.ts";\nexport { css, shared };',
          result: ["extracted_rules.css.ts", "resolver contents"]
        });
        vi.spyOn(integrationModule, "compile").mockImplementation(async () => ({
          ...({
            cssScopeOrigins: [],
            source: "compiled source",
            watchFiles: []
          } as Awaited<ReturnType<typeof compile>>),
          cssScopeOrigins: [
            { fileScope: { filePath: fileScopePath }, origin: fileScopePath }
          ]
        }));

        const registrySpy = vi
          .spyOn(integrationModule, "internalProcessManagedRegistryFile")
          .mockImplementation(
            async ({
              serializeVirtualCssPath
            }: Parameters<typeof internalProcessManagedRegistryFile>[0]) => {
              return createRegistryResult(
                (await serializeVirtualCssPath?.({
                  fileName: "src/extracted_rules.css.ts",
                  fileScope: {
                    filePath: fileScopePath
                  },
                  origin: fileScopePath,
                  source: cssSource
                })) ?? ""
              );
            }
          );

        const harness = await createViteHarness({
          configOverrides: {
            command: "serve",
            mode: "development"
          },
          server: {
            moduleGraph: {
              getModuleById,
              ...(fileIndex ? { getModulesByFile } : {}),
              invalidateModule
            }
          }
        });

        const { extractedId, extractedSource, physicalPath } =
          await createExtractedCssFixture(harness);

        const transformedExtractedCss = await harness.transform(
          extractedId,
          extractedSource
        );

        assertString(
          transformedExtractedCss,
          "Expected extracted css transform to return source text"
        );

        const virtualImportMatch = transformedExtractedCss.match(
          /import\s+"([^"]+\.vanilla\.css)";/
        );
        if (virtualImportMatch == null) {
          throw new Error("Expected a virtual css import in dev mode");
        }

        expect(transformedExtractedCss).toContain(
          `import "mincho-virtual-css:${expectedModuleId}";`
        );
        expect(transformedExtractedCss).not.toContain("presets");

        const resolvedVirtualId = harness.resolveId(virtualImportMatch[1]);

        expect(resolvedVirtualId).toBe(expectedModuleId);
        expect(await harness.load(resolvedVirtualId!)).toBe(cssSource);
        if (fileIndex) {
          expect(getModulesByFile).toHaveBeenCalledWith(expectedModuleId);
          expect(invalidateModule).toHaveBeenCalledWith(rawModule);
          expect(invalidateModule).toHaveBeenCalledWith(urlModule);
        } else expect(getModuleById).toHaveBeenCalledWith(expectedModuleId);
        expect(invalidateModule).toHaveBeenCalledWith(hmrModule);
        expect(hmrModule.lastHMRTimestamp).toBe(123);
        expect(registrySpy).toHaveBeenCalledWith(
          expect.objectContaining({
            filePath: physicalPath,
            identOption: "debug",
            source: "compiled source",
            serializeVirtualCssPath: expect.any(Function)
          })
        );
        expect(registrySpy).toHaveBeenCalledTimes(1);
      }
    );

    it("keys native CSS by scope identity without moving its physical directory", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const origin = normalizePath(
        join(viteConsumerRootPath, "published/index.mjs")
      );
      const scopes = [
        { filePath: "original/first.css.ts", packageName: "published" },
        { filePath: "original/second.css.ts", packageName: "published" }
      ];
      let sources = [".first { color: red; }", ".second { color: blue; }"];
      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";export const value = true;',
        result: ["extracted_rules.css.ts", "resolver contents"]
      });
      vi.spyOn(integrationModule, "compile").mockImplementation(
        async () =>
          ({
            source: "compiled source",
            watchFiles: [],
            cssScopeOrigins: scopes.map((fileScope) => ({ fileScope, origin }))
          }) as Awaited<ReturnType<typeof compile>>
      );
      vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      ).mockImplementation(
        async ({
          serializeVirtualCssPath
        }: Parameters<typeof internalProcessManagedRegistryFile>[0]) =>
          createRegistryResult(
            (
              await Promise.all(
                sources.map((source, index) =>
                  serializeVirtualCssPath!({
                    fileName: scopes[index].filePath,
                    fileScope: scopes[index],
                    // The evaluator reports the physical producer for each scope.
                    origin,
                    source
                  })
                )
              )
            ).join("\n")
          )
      );
      const harness = await createViteHarness({
        configOverrides: { command: "serve", mode: "development" }
      });
      const { extractedId, extractedSource } =
        await createExtractedCssFixture(harness);
      const emit = async () => {
        const source = await harness.transform(extractedId, extractedSource);
        assertString(source, "Expected CSS imports");
        return [...source.matchAll(/import\s+"([^"\n]+\.vanilla\.css)";/g)].map(
          (match) => harness.resolveId(match[1])!
        );
      };
      const ids = await emit();
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      for (const id of ids) expect(dirname(id)).toBe(dirname(origin));
      expect(await harness.load(ids[0])).toBe(sources[0]);
      expect(await harness.load(ids[1])).toBe(sources[1]);
      sources = [".first { color: green; }"];
      const replacement = await emit();
      expect(replacement).toEqual([ids[0]]);
      expect(await harness.load(ids[0])).toBe(sources[0]);
      expect(await harness.load(ids[1])).not.toBe(".second { color: blue; }");
    });

    it("emits virtual css imports for Windows file scopes", async () => {
      const integrationModule = await import("@mincho-js/integration");
      const cssSource = ".shared { color: rebeccapurple; }";
      const windowsRootPath = "C:\\workspace\\mincho";
      const windowsFileScopePath =
        "C:\\workspace\\mincho\\src\\extracted_rules.css.ts";

      vi.spyOn(integrationModule, "babelTransformSource").mockResolvedValue({
        code: 'import "extracted_rules.css.ts";\nexport { css, shared };',
        result: ["extracted_rules.css.ts", "resolver contents"]
      });
      vi.spyOn(integrationModule, "compile").mockImplementation(async () => ({
        ...({
          cssScopeOrigins: [],
          source: "compiled source",
          watchFiles: []
        } as Awaited<ReturnType<typeof compile>>),
        cssScopeOrigins: [
          {
            fileScope: { filePath: windowsFileScopePath },
            origin: windowsFileScopePath
          }
        ]
      }));
      vi.spyOn(
        integrationModule,
        "internalProcessManagedRegistryFile"
      ).mockImplementation(
        async ({
          serializeVirtualCssPath
        }: Parameters<typeof internalProcessManagedRegistryFile>[0]) => {
          return createRegistryResult(
            (await serializeVirtualCssPath?.({
              fileName: "src/extracted_rules.css.ts",
              fileScope: {
                filePath: windowsFileScopePath
              },
              source: cssSource
            })) ?? ""
          );
        }
      );

      const harness = await createViteHarness({
        configOverrides: {
          command: "serve",
          mode: "development",
          root: windowsRootPath
        }
      });

      const { extractedId, extractedSource } =
        await createExtractedCssFixture(harness);

      const transformedExtractedCss = await harness.transform(
        extractedId,
        extractedSource
      );

      assertString(
        transformedExtractedCss,
        "Expected Windows virtual css transform to return source text"
      );

      expect(transformedExtractedCss).toContain('import "mincho-virtual-css:');
      expect(transformedExtractedCss).not.toMatch(
        /import\s+"(?:\/\/|\/[A-Z]:)/
      );
    });
  });
}
