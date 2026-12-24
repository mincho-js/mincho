import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { removeAdapter, setAdapter } from "@vanilla-extract/css/adapter";
import { endFileScope, setFileScope } from "@vanilla-extract/css/fileScope";
import { transformCss } from "@vanilla-extract/css/transformCss";
import { expect, it } from "vitest";
import { babelTransform } from "../testUtils/plugin.js";

function render(primitive: boolean, transform: boolean) {
  const css = createRequire(join(process.cwd(), "package.json")).resolve(
    "@mincho-js/css"
  );
  const root = mkdtempSync(join(realpathSync(tmpdir()), "mincho-prefix-"));
  const filename = join(root, "owner.mjs");
  const load = createRequire(filename);
  const write = (name: string, text: string) =>
    writeFileSync(join(root, name), text);
  try {
    // A self-reference is a local package with real conditional exports.
    const value = "./value.mjs",
      object = "./object.mjs";
    write(
      "package.json",
      JSON.stringify({
        name: "palette",
        exports: {
          ".": {
            import: primitive ? value : object,
            require: primitive ? object : value
          }
        }
      })
    );
    write("value.mjs", 'export const theme = "leaf";');
    write("cell.mjs", 'export const events=[], palette={color:"red"};');
    write(
      "object.mjs",
      `import {events,palette} from "./cell.mjs";
      export const theme = {toString() {events.push("coerce"); palette.color="blue"; return "leaf"}};`
    );
    write(
      "provider.mjs",
      `import mincho from ${JSON.stringify(pathToFileURL(css).href)};
      import {palette} from "./cell.mjs";
      export function make(rule) { return mincho.css({...rule,color:palette.color}) }`
    );
    const source = `import {make} from "./provider.mjs";
      import {theme} from "palette";
      const prefix="theme-"+theme;
      export {prefix};
      export const label=make({display:"block"});`;
    expect(load.resolve("palette")).toBe(
      join(root, primitive ? object : value)
    );
    if (transform) {
      const { code, result } = babelTransform(
        source,
        { extractCalls: { "./provider.mjs": ["make"] } },
        { root, filename }
      );
      expect(Boolean(result[1])).toBe(primitive);
      if (result[1]) write("sheet.mjs", result[1]);
      write(
        "owner.mjs",
        result[1]
          ? code.replace(JSON.stringify(result[0]), '"./sheet.mjs"')
          : code
      );
    } else write("owner.mjs", source);
    const events: string[] = load("./cell.mjs").events;
    const cssObjs: Parameters<typeof transformCss>[0]["cssObjs"] = [];
    setAdapter({
      appendCss(rule) {
        if (rule.type === "local") {
          cssObjs.push(rule);
          events.push("css " + rule.rule.color);
        }
      },
      registerClassName() {},
      registerComposition() {},
      markCompositionUsed() {},
      onEndFileScope() {},
      getIdentOption: () => "short"
    });
    setFileScope("owner.css.ts", "conditional-prefix");
    try {
      const { label, prefix } = load(filename);
      const sheet = transformCss({
        cssObjs,
        localClassNames: [label],
        composedClassLists: []
      }).join("\n");
      expect(sheet).toContain("." + label + " {");
      return { label, prefix, events, sheet };
    } finally {
      endFileScope();
      removeAdapter();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it.each([false, true])(
  "uses the imported theme before publishing CSS (primitive=%s)",
  (primitive) => {
    const native = render(primitive, false);
    expect(native.prefix).toBe("theme-leaf");
    expect(native.events).toEqual(
      primitive ? ["css red"] : ["coerce", "css blue"]
    );
    expect(native.sheet).toContain(primitive ? "color: red;" : "color: blue;");
    expect(render(primitive, true)).toEqual(native);
  }
);
