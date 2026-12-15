import { expect, it } from "vitest";
import { executeModule } from "../testUtils/executeModule.js";
import { prepareModuleSourceFixture } from "../testUtils/moduleSourceFixture.js";
import { babelTransform } from "../testUtils/plugin.js";

const preset = `import { record } from "effects";
  function group(name) {
    let recipe;
    const rules = padding => recipe = { padding: record(name + ".rules", padding) };
    rules.extends = (parent, offset) => {
      if (parent !== recipe) throw new Error("different recipe");
      return [parent.padding, record(name + ".extends", offset)];
    };
    return { rules, css: offset => record(name + ".css", offset),
      cx: (theme, cls) => theme + " " + record(name + ".cx", cls) };
  }
  export const base = group("base"), system = group("system");
  export const baseClass = "base-theme", systemClass = "system-theme";`;

it.each(["ordinary", "alias", "mutate", "throw", "throw in argument"] as const)(
  "preserves nested registered publications with %s setup",
  (mode) => {
    const throws = mode === "throw" || mode === "throw in argument";
    const effects = `export const events = [];
      let color = "red";
      export function record(name, value) { events.push(name + ":" + color); return value; }
      function configure() {
        events.push("setup");
        if (${throws}) throw new Error("setup-stop");
        color = "blue";
      }
      export function setup(value = configure()) { return value; }`;
    const hasSetup = mode === "mutate" || throws;
    const source = `import {base, baseClass, ${mode === "alias" ? "base as system, baseClass as systemClass" : "system, systemClass"}} from "preset";
      ${hasSetup ? 'import {setup} from "effects";' : ""}
      ${hasSetup && mode !== "throw in argument" ? "setup();" : ""}
      const parent = system.rules(2);
      export const styles = {
        first: base.cx(${mode === "throw in argument" ? "setup()" : "baseClass"}, base.css("offset-7")),
        second: system.cx(systemClass, system.css("offset-9")),
        button: system.rules.extends(parent, "offset-10")
      };`;
    const extractCalls = {
      preset: ["base", "system"].flatMap((name) =>
        ["cx", "css", "rules", "rules.extends"].map(
          (method) => name + "." + method
        )
      )
    };
    const { code, result } = babelTransform(source, {
      preparedExtractCalls: prepareModuleSourceFixture(
        source,
        { preset, effects },
        extractCalls,
        true
      )
    });
    const run = (entry: string, sheet = "") => {
      const effectsModule = executeModule(effects, {});
      const modules = {
        effects: effectsModule,
        preset: executeModule(preset, { effects: effectsModule })
      };
      const events = effectsModule.events as string[];
      const sidecar = executeModule(sheet, modules);
      const build = events.slice();
      const owner = () =>
        executeModule(entry, { ...modules, [result[0]]: sidecar });
      if (throws) {
        expect(owner).toThrow("setup-stop");
        return { build, events };
      }
      return { build, styles: owner().styles, events };
    };
    const original = run(source);
    const compiled = run(code, result[1]);
    expect(compiled.styles).toEqual(original.styles);
    expect(compiled.events).toEqual(original.events);
    const second = mode === "alias" ? "base" : "system";
    const calls = [
      second + ".rules",
      "base.css",
      "base.cx",
      second + ".css",
      second + ".cx",
      second + ".extends"
    ];
    if (mode === "throw in argument") {
      expect(compiled.events).toEqual(["system.rules:red", "setup"]);
      expect(compiled.build).toEqual([]);
    } else if (hasSetup) {
      expect(compiled.build).toEqual([]);
      expect(compiled.events).toEqual(
        mode === "throw"
          ? ["setup"]
          : ["setup", ...calls.map((name) => name + ":blue")]
      );
    } else {
      expect(compiled.build).toEqual(calls.map((name) => name + ":red"));
      expect(compiled.events).toEqual(compiled.build);
    }
  }
);
