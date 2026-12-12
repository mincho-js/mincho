import { transformSync as transformModule } from "esbuild";

export function executeModule(
  source: string,
  modules: Record<string, unknown>
) {
  const { code } = transformModule(source, { format: "cjs" });
  const module = { exports: {} as Record<string, unknown> };

  new Function("require", "exports", "module", code)(
    (specifier: string) => {
      if (!(specifier in modules))
        throw new Error(`Unexpected module: ${specifier}`);

      return modules[specifier];
    },
    module.exports,
    module
  );

  return module.exports;
}
