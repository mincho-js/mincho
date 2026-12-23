import { relative, sep } from "node:path";
import { NodePath, types as t } from "@babel/core";
import hash from "@emotion/hash";
import type { ProgramScope } from "../types.js";
import type { PreparedExtractCalls } from "../extractionCalls/types.js";

/**
 * Process the program before Babel applies transformations
 * @param path - The program path to process
 */
export default function preprocess(
  path: NodePath<t.Node>,
  extractCalls?: PreparedExtractCalls,
  file?: { filename?: string | null; root?: string | null }
) {
  // Identical source in separate modules still owns distinct public classes.
  const owner = file?.filename
    ? relative(file.root ?? process.cwd(), file.filename)
        .split(sep)
        .join("/")
    : "";
  const source = owner ? `${owner}\0${path.toString()}` : path.toString();
  const cssFileHash = hash(
    extractCalls?.fingerprint
      ? `${source}\0${extractCalls.fingerprint}`
      : source
  );

  // Create a clean CSS file path without any null bytes
  const cssFilePath = `extracted_${cssFileHash}.css.ts`;

  // Initialize the program scope with the CSS file path
  (path.scope as ProgramScope).minchoData = {
    imports: new Map(),
    effectImports: new Set(
      t.isProgram(path.node)
        ? path.node.body.flatMap((statement) =>
            t.isImportDeclaration(statement) &&
            statement.importKind !== "type" &&
            !statement.specifiers.length
              ? [statement.source.value]
              : []
          )
        : []
    ),
    cssFile: cssFilePath,
    ...(file?.filename && { filename: file.filename }),
    nodes: [],
    bindings: [],
    ...(extractCalls ? { extractCalls } : {})
  };
}
