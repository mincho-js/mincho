import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "@babel/core";
import {
  minchoBabelPlugin,
  internalResolveExtractCallsFile
} from "@mincho-js/babel";

const pkg = "@mincho-js-proof/conditional-palette";
const root = await mkdtemp(join(process.cwd(), "standalone-babel-"));
const filename = join(root, "app.mjs");
const require = createRequire(filename);
function compile(provider, initialized = true) {
  const options = { extractCalls: { [provider]: ["make"] }, result: ["", ""] };
  const source = initialized
    ? `import {initialize, events} from "${pkg}/initialize";
       import {make} from "${provider}";
       initialize(); export const cls = make({color:"red"}); export {events};`
    : `import {make} from "${provider}"; export const cls = make({color:"red"});`;
  const { code } = transformSync(source, {
    filename,
    root,
    configFile: false,
    babelrc: false,
    plugins: [[minchoBabelPlugin(), options]]
  });
  if (initialized) assert.equal(options.result[1], "");
  return { code, result: options.result };
}

try {
  const runtime = compile(pkg);
  assert.match(runtime.code, /\bmake\(/);
  await writeFile(filename, runtime.code);
  const { cls, events } = await import(pathToFileURL(filename));
  assert.equal(events, (await import(pkg + "/initialize")).events);
  assert.deepEqual([cls, events], ["class-blue", ["init", "make:blue"]]);
  assert.equal(
    internalResolveExtractCallsFile(filename, pkg, "import"),
    fileURLToPath(import.meta.resolve(pkg)).replaceAll("\\", "/")
  );
  assert.equal(
    internalResolveExtractCallsFile(filename, pkg, "require"),
    require.resolve(pkg).replaceAll("\\", "/")
  );
  assert.match(import.meta.resolve(pkg), /\/runtime\.mjs$/);
  assert.match(require.resolve(pkg), /[\\/]wrapper\.mjs$/);
  assert.equal(
    import.meta.resolve(pkg + "/condition"),
    import.meta.resolve(
      pkg + (process.argv[2] === "default" ? "/initialize" : "/same")
    )
  );
  assert.notEqual(
    import.meta.resolve(pkg),
    pathToFileURL(require.resolve(pkg)).href
  );
  assert.equal(
    internalResolveExtractCallsFile(filename, pkg + "/condition", "import"),
    fileURLToPath(import.meta.resolve(pkg + "/condition")).replaceAll("\\", "/")
  );
  assert.throws(
    () => compile(pkg + "/same"),
    /build-time provider .*\/same\.make: unproven initialization order/
  );
  assert.equal(
    internalResolveExtractCallsFile(filename, pkg + "/require-only", "import"),
    null
  );
  assert.match(compile(pkg + "/require-only").code, /make\(\{/);

  const { make } = require(pkg + "/commonjs");
  const {
    setFileScope,
    endFileScope
  } = require("@vanilla-extract/css/fileScope");
  const { setAdapter, removeAdapter } = require("@vanilla-extract/css/adapter");
  async function inFileScope(run) {
    const cssObjs = [],
      localClassNames = [];
    setAdapter({
      appendCss: (rule) => cssObjs.push(rule),
      registerClassName: (name) => localClassNames.push(name),
      registerComposition() {},
      markCompositionUsed() {},
      onEndFileScope() {},
      getIdentOption: () => "short"
    });
    setFileScope("control.css.ts", "conditional-palette");
    try {
      const value = await run();
      const { transformCss } = require("@vanilla-extract/css/transformCss");
      return {
        value,
        css: transformCss({ cssObjs, localClassNames, composedClassLists: [] })
      };
    } finally {
      endFileScope();
      removeAdapter();
    }
  }
  const control = await inFileScope(() => make({ color: "red" }));
  assert.deepEqual(control.css, [`.${control.value} {\n  color: red;\n}`]);
  assert.throws(() => make({ color: "red" }), /file scope|\.css\.ts/i);

  const {
    code,
    result: [id, sheet]
  } = compile(pkg + "/same", false);
  assert.ok(id && sheet);
  assert.doesNotMatch(code, /\bmake\(/);
  const sidecar = join(root, "sheet.mjs");
  await writeFile(sidecar, sheet);
  const { value: generated, css } = await inFileScope(
    () => import(pathToFileURL(sidecar))
  );
  const owner = join(root, "owner.mjs");
  await writeFile(owner, code.replace(JSON.stringify(id), '"./sheet.mjs"'));
  const app = await import(pathToFileURL(owner));
  assert.ok(Object.values(generated).includes(app.cls));
  assert.deepEqual(css, [`.${app.cls} {\n  color: red;\n}`]);
  if (process.versions.pnp) {
    const fromProvider = createRequire(require.resolve(pkg));
    assert.equal(
      internalResolveExtractCallsFile(
        require.resolve(pkg),
        "@babel/core",
        "import"
      ),
      null
    );
    assert.throws(
      () => fromProvider.resolve("@babel/core"),
      /isn't declared|not declared/
    );
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
