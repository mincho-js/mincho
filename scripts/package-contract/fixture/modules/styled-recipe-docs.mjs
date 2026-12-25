import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
const root = join(import.meta.dirname, "styled-recipe-docs");
const page = readFileSync(process.argv[2], "utf8").replaceAll("\r\n", "\n");
const section = page
  .split(/^## /m)
  .find((text) =>
    /^(?:Recipe Patterns|[^\n]+ \[#recipe-patterns\])\n/.test(text)
  );
assert.ok(section, "Missing Recipe Patterns section");
const blocks = [...section.matchAll(/^```tsx?\n([\s\S]*?)^```$/gm)].map(
  (match) => match[1]
);
assert.equal(
  blocks.length,
  3,
  "Expected shared options and two alternative uses"
);
const [options, styled, direct] = blocks;

const consumer = `import { Button } from "./styled.js";
<Button disabled type="button" color="primary" />;
// @ts-expect-error Unknown button color.
<Button color="typo" />;
`;

// TSX takes its NodeNext declaration mode from the nearest package.json.
for (const type of ["module", "commonjs"]) {
  const dir = join(root, type);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type }));
  writeFileSync(
    join(dir, "styled.tsx"),
    `${options}\n${styled}\nexport { Button };\n`
  );
  writeFileSync(
    join(dir, "direct.tsx"),
    `${options}\n${direct}\nexport { buttonRecipe };\n`
  );
  const filename = join(dir, "consumer.tsx");
  writeFileSync(filename, consumer);

  test(`documented JSX completions (${type})`, () => {
    const settings = {
      strict: true,
      skipLibCheck: true,
      types: [],
      module: ts.ModuleKind.NodeNext,
      jsx: ts.JsxEmit.ReactJSX
    };
    const host = ts.createCompilerHost(settings);
    const service = ts.createLanguageService({
      ...host,
      getCompilationSettings: () => settings,
      getScriptFileNames: () => [filename, join(dir, "direct.tsx")],
      getScriptVersion: () => "0",
      getScriptSnapshot(file) {
        const text = ts.sys.readFile(file);
        return text === undefined
          ? undefined
          : ts.ScriptSnapshot.fromString(text);
      }
    });
    try {
      const program = service.getProgram();
      const diagnostics = ts.getPreEmitDiagnostics(program);
      assert.equal(
        diagnostics.length,
        0,
        ts.formatDiagnostics(diagnostics, host)
      );
      const declaration =
        type === "module" ? "esm/index.d.ts" : "cjs/index.d.cts";
      for (const pkg of ["react", "css"]) {
        assert.ok(
          program
            .getSourceFiles()
            .some((file) =>
              file.fileName.endsWith(`/@mincho-js/${pkg}/dist/${declaration}`)
            ),
          `Missing ${pkg}/dist/${declaration}`
        );
      }
      const position = consumer.indexOf('"primary"') + 1;
      const result = service.getCompletionsAtPosition(filename, position, {});
      const colors = result?.entries.filter(
        (entry) => entry.kind === ts.ScriptElementKind.string
      );
      assert.deepEqual(colors?.map((entry) => entry.name).sort(), [
        "primary",
        "secondary"
      ]);
    } finally {
      service.dispose();
    }
  });
}

test("documented buttons render the selected CSS", async () => {
  const { build } = await import("esbuild");
  const { minchoEsbuildPlugins } = await import("@mincho-js/esbuild");
  const { createElement } = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const { parse } = createRequire(require.resolve("vite/package.json"))(
    "postcss"
  );
  const outdir = join(root, "dist");
  await build({
    absWorkingDir: join(root, "module"),
    entryPoints: ["styled.tsx", "direct.tsx"],
    bundle: true,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    packages: "external",
    outdir,
    outExtension: { ".js": ".cjs" },
    plugins: minchoEsbuildPlugins({ cache: false })
  });

  for (const name of ["styled", "direct"]) {
    const api = require(join(outdir, `${name}.cjs`));
    const sheet = parse(readFileSync(join(outdir, `${name}.css`), "utf8"));
    const renderedRules = new Set();
    function checkCss(html, color) {
      assert.match(html, /^<button\b/);
      assert.doesNotMatch(html, /\scolor="/);
      const className = html.match(/\sclass="([^"]+)"/)?.[1];
      assert.ok(className, html);
      const classes = className.trim().split(/\s+/);
      const selectors = new Set(classes.map((token) => `.${token}`));
      const declarations = [];
      sheet.walkRules((rule) => {
        if (rule.selectors.some((selector) => selectors.has(selector))) {
          for (
            let parent = rule.parent;
            parent && parent.type !== "root";
            parent = parent.parent
          ) {
            assert.ok(
              parent.type === "atrule" && parent.name.toLowerCase() === "layer",
              `Conditional or nested ${name} CSS: ${rule.selector}`
            );
          }
          renderedRules.add(rule);
          rule.walkDecls((decl) => {
            assert.equal(decl.parent, rule, `Nested ${name} CSS: ${decl.prop}`);
            declarations.push(`${decl.prop}: ${decl.value}`);
          });
        }
      });
      assert.deepEqual(declarations.sort(), [
        `background-color: ${color === "secondary" ? "gray" : "blue"}`,
        "border-radius: 4px",
        `color: ${color === "secondary" ? "black" : "white"}`,
        "font-weight: bold",
        "padding: 10px 20px"
      ]);
      return classes;
    }
    checkCss(
      renderToStaticMarkup(createElement(api.ConfirmButton)),
      name === "styled" ? "secondary" : "primary"
    );
    for (const color of [undefined, "primary", "secondary"]) {
      const props = { type: "button", className: "caller" };
      const element =
        name === "styled"
          ? createElement(api.Button, { ...props, color })
          : createElement("button", {
              ...props,
              className: `${api.buttonRecipe({ color })} caller`
            });
      const html = renderToStaticMarkup(element);
      assert.match(html, / type="button"/);
      assert.ok(checkCss(html, color).includes("caller"));
    }
    sheet.walkRules((rule) => {
      assert.ok(
        renderedRules.has(rule),
        `Unreferenced ${name} CSS: ${rule.selector}`
      );
    });
  }
});
