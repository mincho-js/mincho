import { types as t, type NodePath } from "@babel/core";
import {
  publishedCall,
  type ProviderPrefix
} from "../extractionCalls/providerPrefix.js";
import type { ImportedStyle } from "../extractionCalls/importedStyle.js";
import { registerImportMethod } from "../utils.js";
import type { ProgramScope } from "../types.js";
import { publishExtractionCall } from "./callExpression.js";
import {
  assertExtractionPublications,
  requireExtractionPublication
} from "./extractionPublication.js";

/** Bind the closed modules in the sidecar from the exact trees that were
 * inspected. The child bundler need only resolve its stock authoring endpoint. */
export function publishProviderPrefix(
  program: NodePath<t.Program>,
  prefix: ProviderPrefix | ImportedStyle
) {
  if (program.toString() !== prefix.owner)
    throw program.buildCodeFrameError(
      "Provider initialization changed before publication."
    );
  const body = program.get("body");
  const data = (program.scope as ProgramScope).minchoData;
  if ("publications" in prefix) {
    for (const statement of body)
      if (statement.isImportDeclaration())
        data.effectImports?.add(statement.node.source.value);
    // Register a real binding so later JSX lowering and scope crawls see the
    // selected style import when allocating their own helper identifiers.
    const sdk = registerImportMethod(program, "style", prefix.endpoint);
    for (const index of prefix.publications) {
      const call = publishedCall(body[index]!);
      if (!call)
        throw program.buildCodeFrameError("Missing provider publication.");
      requireExtractionPublication(call);
      call.node.callee = t.cloneNode(sdk);
      call.node.arguments = [t.cloneNode(prefix.rule, true)];
      publishExtractionCall(call);
    }
    assertExtractionPublications(program);
    program.scope.crawl();
    return;
  }
  const sdk = program.scope.generateUidIdentifier("css");
  const cells = prefix.cells.map(() =>
    program.scope.generateUidIdentifier("cell")
  );
  const declare = (id: t.Identifier, init: t.Expression) =>
    t.variableDeclaration("const", [t.variableDeclarator(id, init)]);
  const source = t.stringLiteral("@mincho-js/css");
  data.nodes.push(
    prefix.sdkMode === "import"
      ? t.importDeclaration(
          [t.importSpecifier(sdk, t.identifier("css"))],
          source
        )
      : declare(
          sdk,
          t.memberExpression(
            t.callExpression(t.identifier("require"), [source]),
            t.identifier("css")
          )
        )
  );
  prefix.cells.forEach((value, index) =>
    data.nodes.push(declare(cells[index]!, t.cloneNode(value)))
  );
  for (const factory of [prefix.writer, prefix.reader]) {
    const parameters = [t.identifier(factory.parameter)];
    const args = [cells[factory.cell]!];
    if ("css" in factory) {
      parameters.push(t.identifier(factory.css));
      args.push(sdk);
    }
    data.nodes.push(
      declare(
        t.identifier(factory.binding.local),
        t.callExpression(
          t.arrowFunctionExpression(parameters, t.cloneNode(factory.value)),
          args
        )
      )
    );
  }

  const moved: NodePath<t.ExpressionStatement>[] = [];
  const lastPublication = prefix.operations.findLast(
    (operation) => operation.kind === "publish"
  )!.index;
  for (const { index, kind } of prefix.operations) {
    const statement = body[index]!;
    if (kind === "write") {
      if (!statement.isExpressionStatement())
        throw statement.buildCodeFrameError("Missing provider initializer.");
      if (index < lastPublication) {
        data.nodes.push(statement.node);
        moved.push(statement);
      }
    } else {
      const call = publishedCall(statement);
      if (!call)
        throw statement.buildCodeFrameError("Missing provider publication.");
      requireExtractionPublication(call);
      publishExtractionCall(call, "captured");
    }
  }
  assertExtractionPublications(program);
  for (const statement of moved) statement.remove();
  program.scope.crawl();
}
