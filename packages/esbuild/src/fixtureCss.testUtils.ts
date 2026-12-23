import { createRequire } from "node:module";
import { resolve } from "node:path";
import { expect } from "vitest";

interface FixtureCssNode {
  type: string;
  name?: string;
  selectors?: string[];
  nodes?: FixtureCssNode[];
  prop?: string;
  value?: string;
}

// Resolve through the workspace's declared Vite dependency.
const { parse: parseFixtureCss } = createRequire(
  createRequire(resolve("package.json")).resolve("vite/package.json")
)("postcss") as { parse: (css: string) => FixtureCssNode };

export function classDeclarationValues(
  cls: string,
  css: string,
  property: string
) {
  expect(cls).toMatch(/^[\w-]+$/);
  const values: string[] = [];
  let conditional = false;
  function visit(node: FixtureCssNode, unconditional: boolean) {
    if (node.type === "root") {
      node.nodes?.forEach((child) => visit(child, unconditional));
    } else if (node.type === "atrule") {
      node.nodes?.forEach((child) =>
        visit(child, unconditional && node.name?.toLowerCase() === "layer")
      );
    } else if (node.type === "rule") {
      const matches = node.selectors?.includes(`.${cls}`);
      for (const child of node.nodes ?? []) {
        if (
          matches &&
          child.type === "decl" &&
          child.prop === property &&
          typeof child.value === "string"
        ) {
          if (unconditional) values.push(child.value);
          else conditional = true;
        }
        visit(child, false);
      }
    }
  }
  visit(parseFixtureCss(css), true);
  return conditional ? [] : values;
}
