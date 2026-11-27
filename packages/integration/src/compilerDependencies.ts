import { internalResolveFromModule as resolveFromModule } from "@mincho-js/babel";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import Module, { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { types } from "node:util";

interface CompilerPackage {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

async function privatePackageManifest(
  issuer: string,
  name: string
): Promise<string> {
  const pnp = (
    Module as typeof Module & {
      findPnpApi?: (path: string) => {
        resolveToUnqualified(request: string, issuer: string): string | null;
      } | null;
    }
  ).findPnpApi?.(issuer);
  if (pnp) {
    const directory = pnp.resolveToUnqualified(name, issuer);
    if (directory) {
      const manifest = join(directory, "package.json");
      try {
        // PnP can locate optional platform packages that were not installed.
        await readFile(manifest);
        return manifest;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  } else {
    // Node's lookup paths also cover packages that export only subpaths.
    for (const directory of createRequire(issuer).resolve.paths(name) ?? []) {
      const manifest = join(directory, name, "package.json");
      try {
        await readFile(manifest);
        return manifest;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  throw Object.assign(new Error(`Cannot resolve compiler dependency ${name}`), {
    code: "MODULE_NOT_FOUND"
  });
}

async function packageManifest(file: string): Promise<string> {
  let directory = dirname(file);
  while (true) {
    const manifest = join(directory, "package.json");
    try {
      const value = JSON.parse(await readFile(manifest, "utf8"));
      // Build directories can contain a package.json that only sets `type`.
      if (typeof value.name === "string" && typeof value.version === "string")
        return manifest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = dirname(directory);
    if (parent === directory)
      throw new Error(`Cannot identify compiler package for ${file}`);
    directory = parent;
  }
}

/** Resolve from each issuer, including PnP peer contexts, without hashing checkout paths. */
async function compilerDependencyGraph(
  entries: readonly string[],
  resolve: typeof resolveFromModule
) {
  const manifests = new Map<string, number>();
  const packages: [string, string, [string, number | null][]][] = [];
  const visit = async (manifest: string): Promise<number> => {
    const previous = manifests.get(manifest);
    if (previous !== undefined) return previous;
    const index = manifests.size;
    manifests.set(manifest, index);
    const value: CompilerPackage = JSON.parse(await readFile(manifest, "utf8"));
    const dependencies = {
      ...value.peerDependencies,
      ...value.dependencies,
      ...value.optionalDependencies
    };
    const edges: [string, number | null][] = [];
    packages[index] = [value.name, value.version, edges];
    for (const name of Object.keys(dependencies).sort()) {
      const optional =
        Object.hasOwn(value.optionalDependencies ?? {}, name) ||
        (!Object.hasOwn(value.dependencies ?? {}, name) &&
          value.peerDependenciesMeta?.[name]?.optional === true);
      let dependency: string;
      try {
        try {
          dependency = resolve(manifest, `${name}/package.json`);
        } catch {
          try {
            dependency = await packageManifest(resolve(manifest, name));
          } catch (error) {
            if (
              !["ERR_PACKAGE_PATH_NOT_EXPORTED", "MODULE_NOT_FOUND"].includes(
                (error as NodeJS.ErrnoException).code ?? ""
              )
            )
              throw error;
            try {
              dependency = await privatePackageManifest(manifest, name);
            } catch (fallbackError) {
              if (
                (fallbackError as NodeJS.ErrnoException).code ===
                "MODULE_NOT_FOUND"
              )
                throw error;
              throw fallbackError;
            }
          }
        }
      } catch (error) {
        if (
          !optional ||
          (error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND"
        )
          throw error;
        edges.push([name, null]);
        continue;
      }
      edges.push([name, await visit(dependency)]);
    }
    return index;
  };
  const roots: number[] = [];
  for (const entry of entries)
    roots.push(await visit(await packageManifest(entry)));
  return { roots, packages };
}

export async function fingerprintCompilerDependencies(
  entries: readonly string[],
  resolve: typeof resolveFromModule = resolveFromModule
): Promise<string> {
  const { roots, packages } = await compilerDependencyGraph(entries, resolve);
  return createHash("sha256")
    .update(JSON.stringify([roots, packages]))
    .digest("hex");
}

/** Undefined denotes an alias shape whose native meaning cannot be proven. */
export function plainBuildAliases(options: {
  alias?: Readonly<Record<string, string>>;
}): [string, string][] | undefined {
  if (types.isProxy(options)) return;
  const property = Object.getOwnPropertyDescriptor(options, "alias");
  if (!property) return "alias" in options ? undefined : [];
  if (!Object.prototype.hasOwnProperty.call(property, "value")) return;
  const alias: unknown = property.value;
  if (alias === undefined) return [];
  if (alias === null || typeof alias !== "object" || types.isProxy(alias))
    return;
  const prototype = Object.getPrototypeOf(alias);
  if (prototype !== null && prototype !== Object.prototype) return;
  const result: [string, string][] = [];
  // esbuild enumerates with for..in; inherited enumerable aliases are real.
  for (const name in alias) {
    const property = Object.getOwnPropertyDescriptor(alias, name);
    if (
      !property ||
      !Object.prototype.hasOwnProperty.call(property, "value") ||
      typeof property.value !== "string"
    )
      return;
    result.push([name, property.value]);
  }
  return result;
}

export async function cssCompilerDependencyNames(
  owner: string
): Promise<ReadonlySet<string>> {
  const entry = resolveFromModule(owner, "@mincho-js/css");
  const { packages } = await compilerDependencyGraph(
    [entry],
    resolveFromModule
  );
  return new Set([
    "@mincho-js/css",
    ...packages.flatMap(([name, , edges]) => [
      name,
      ...edges.map(([request]) => request)
    ])
  ]);
}

export function captureBuildAliases(
  options: Parameters<typeof plainBuildAliases>[0]
) {
  const entries = plainBuildAliases(options);
  if (!entries) return;
  const alias = entries.length
    ? (Object.freeze(
        Object.assign(Object.create(null), Object.fromEntries(entries))
      ) as Readonly<Record<string, string>>)
    : undefined;
  return {
    entries,
    alias,
    matches(options: Parameters<typeof plainBuildAliases>[0]) {
      const actual = plainBuildAliases(options);
      return (
        actual?.length === entries.length &&
        entries.every(
          ([name, target], i) =>
            actual[i]?.[0] === name && actual[i]?.[1] === target
        )
      );
    }
  };
}
