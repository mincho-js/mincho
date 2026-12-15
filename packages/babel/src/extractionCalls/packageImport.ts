import { moduleResolve } from "@dual-bundle/import-meta-resolve";
import { readFileSync, statSync } from "node:fs";
import Module, { isBuiltin } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isMainThread } from "node:worker_threads";

interface IssuerPnpApi {
  resolveToUnqualified(source: string, issuer: string): string | null;
  resolveRequest(
    source: string,
    issuer: string,
    options: { conditions: Set<string>; extensions?: string[] }
  ): string | null;
}

const nodeModule = Module as typeof Module & {
  findPnpApi?(issuer: string): IssuerPnpApi | null;
};

// A bare preload name is a package request, even when a file by that name
// also exists in the current directory.
function launchPath(value: string) {
  if (isAbsolute(value) || /^\.{1,2}[/\\]/.test(value)) return resolve(value);
}

// Stock Node assumes unmodified launch inputs. Where available, a process
// record can contradict that assumption, but it cannot describe a worker.
function launchConflict(env: string, argv: string[]) {
  if (process.platform !== "linux" || !isMainThread) return false;
  try {
    const entries = readFileSync("/proc/self/environ", "utf8").split("\0");
    const options = entries.find((entry) => entry.startsWith("NODE_OPTIONS="));
    if (
      (options ?? "NODE_OPTIONS=") !== "NODE_OPTIONS=" + env ||
      entries.includes("NODE_PRESERVE_SYMLINKS=1")
    )
      return true;
  } catch {
    // No independent environment observation.
  }
  try {
    const [bin, ...args] = readFileSync("/proc/self/cmdline", "utf8").split(
      "\0"
    );
    // Setting the process title can replace the command line.
    if (bin === process.argv0) {
      const next = args[argv.length];
      return (
        argv.some((arg, index) => arg !== args[index]) ||
        (next?.startsWith("-") && next !== "-" && next !== "--")
      );
    }
  } catch {
    // No independent command line observation.
  }
  return false;
}

// Node freezes its conditions at launch. Only model launch options whose
// effect on package resolution we know, including Yarn's own ESM loader.
function importLaunch(env: string, argv: string[]) {
  if (launchConflict(env, argv)) return;
  if (env.includes("\\") || (env.match(/"/g)?.length ?? 0) % 2) return;
  const words = env.match(/(?:[^ "]+|"[^"]*")+/g) ?? [];
  const string = { type: "string" } as const;
  const boolean = { type: "boolean" } as const;
  const repeated = { ...string, multiple: true } as const;
  try {
    const { values } = parseArgs({
      args: [
        ...words.map((word) => word.replaceAll('"', "")).filter(Boolean),
        ...argv
      ],
      options: {
        conditions: { ...repeated, short: "C" },
        require: { ...repeated, short: "r" },
        loader: repeated,
        "experimental-loader": repeated,
        "no-addons": boolean,
        "no-require-module": boolean,
        "no-experimental-require-module": boolean,
        "experimental-require-module": boolean,
        "require-module": boolean,
        "no-warnings": boolean,
        "no-deprecation": boolean,
        "enable-source-maps": boolean,
        "trace-warnings": boolean,
        "trace-deprecation": boolean,
        "trace-uncaught": boolean,
        title: string,
        // Some runners enable the optional second argument of import.meta.resolve.
        // It does not change selection and this resolver never uses it.
        "experimental-import-meta-resolve": boolean,
        "max-old-space-size": string,
        "input-type": string,
        eval: { ...string, short: "e" },
        print: { ...string, short: "p" }
      }
    });
    const loaders = [
      ...(values.loader ?? []),
      ...(values["experimental-loader"] ?? [])
    ];
    const preloads = values.require ?? [];
    if (loaders.length || preloads.length) {
      if (!loaders.length || !preloads.length) return;
      const preload = launchPath(preloads[0]!);
      if (!preload) return;
      const api = nodeModule.findPnpApi?.(preload);
      if (
        api?.resolveToUnqualified("pnpapi", preload) !== preload ||
        preloads.some((file) => launchPath(file) !== preload)
      )
        return;
      const loader = join(dirname(preload), ".pnp.loader.mjs");
      if (
        loaders.some(
          (file) =>
            /[?#]/.test(file) ||
            (file.startsWith("file:")
              ? fileURLToPath(file)
              : launchPath(file)) !== loader
        )
      )
        return;
    }
    return {
      pnpLoader: loaders.length > 0,
      conditions: new Set([
        "node",
        "import",
        ...(values["no-addons"] ? [] : ["node-addons"]),
        ...(process.features.require_module ? ["module-sync"] : []),
        ...(values.conditions ?? [])
      ])
    };
  } catch {
    return;
  }
}

const initialEnv = process.env.NODE_OPTIONS ?? "";
const preserveSymlinks = process.env.NODE_PRESERVE_SYMLINKS === "1";
const initialArgv = [...process.execArgv];
let launch: ReturnType<typeof importLaunch> | null;

/** Select only a public file from the requesting issuer. A failed import
 * cannot establish the identity of the provider through a require lookup. */
export function resolvePackageImport(
  issuer: string,
  source: string
): string | null {
  if (
    preserveSymlinks ||
    process.env.NODE_PRESERVE_SYMLINKS === "1" ||
    initialEnv !== (process.env.NODE_OPTIONS ?? "") ||
    initialArgv.length !== process.execArgv.length ||
    initialArgv.some((arg, index) => arg !== process.execArgv[index]) ||
    isBuiltin(source) ||
    /[#:?%\\]/.test(source) ||
    source.split("/").some((part) => !part || part === "." || part === "..")
  )
    return null;
  if (launch === undefined)
    launch = importLaunch(initialEnv, initialArgv) ?? null;
  if (!launch) return null;
  try {
    const pnp = nodeModule.findPnpApi?.(issuer);
    let file: string | null;
    if (pnp) {
      if (!launch.pnpLoader || source === "pnpapi") return null;
      // Yarn permits extension lookup for legacy root entries only.
      let extensions: string[] | undefined = [];
      if (/^(?:@[^/]+\/)?[^/]+$/.test(source)) {
        const manifest = pnp.resolveToUnqualified(
          source + "/package.json",
          issuer
        );
        if (!manifest) return null;
        if (JSON.parse(readFileSync(manifest, "utf8")).exports == null)
          extensions = undefined;
      }
      file = pnp.resolveRequest(source, issuer, {
        conditions: launch.conditions,
        extensions
      });
    } else {
      const url = moduleResolve(
        source,
        pathToFileURL(issuer),
        launch.conditions
      );
      if (url.protocol !== "file:" || url.search || url.hash) return null;
      file = fileURLToPath(url);
    }
    return file && statSync(file).isFile() ? file.replaceAll("\\", "/") : null;
  } catch {
    return null;
  }
}
