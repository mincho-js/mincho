import { types } from "node:util";
import { parseAst, type ResolvedConfig, type DevEnvironment } from "vite";

const envPrefix = "import.meta.env.";
const identifier = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u;
const processEnvs = [
  "process.env",
  "global.process.env",
  "globalThis.process.env"
];

// JSON serialization can call getters and toJSON. Leave executable config to
// Vite itself; a second invocation could produce a different value.
function jsonData(value: unknown, parents: Set<object>): boolean {
  if (value === null || typeof value !== "object")
    return (
      value === null ||
      ["boolean", "number", "string", "undefined"].includes(typeof value)
    );
  if (types.isProxy(value) || parents.has(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (
    prototype !== null &&
    prototype !== Object.prototype &&
    prototype !== Array.prototype
  )
    return false;
  parents.add(value);
  const plain = Object.values(Object.getOwnPropertyDescriptors(value)).every(
    (property) => "value" in property && jsonData(property.value, parents)
  );
  parents.delete(value);
  return plain;
}

// Client dev accepts arbitrary JavaScript in its globals bootstrap. Only pass
// immutable JSON inputs (and undefined) to the static sidecar; never run that
// bootstrap or resolve a replacement identifier against the compiler process.
function literal(value: unknown): string | undefined {
  if (value === undefined || value === "undefined") return "undefined";
  if (typeof value !== "string")
    return jsonData(value, new Set()) ? JSON.stringify(value) : undefined;
  try {
    // esbuild also accepts a single-quoted string literal as a define value.
    if (value.trimStart().startsWith("'")) {
      const { body } = parseAst(`(${value})`);
      const statement = body[0];
      if (
        body.length === 1 &&
        statement?.type === "ExpressionStatement" &&
        statement.expression.type === "Literal" &&
        typeof statement.expression.value === "string"
      ) {
        return JSON.stringify(statement.expression.value);
      }
      return undefined;
    }
    JSON.parse(value);
    return value;
  } catch {
    return undefined;
  }
}

function configuredLiterals(
  definitions: ResolvedConfig["define"],
  clientDev = false
) {
  const result: Record<string, string | undefined> = Object.create(null);
  if (!definitions || types.isProxy(definitions)) return result;
  for (const [key, property] of Object.entries(
    Object.getOwnPropertyDescriptors(definitions)
  )) {
    // Vite's client transform picks its default NODE_ENV for a falsy option.
    if (
      clientDev &&
      key === "process.env.NODE_ENV" &&
      "value" in property &&
      !property.value
    )
      continue;
    if (property.enumerable)
      result[key] = "value" in property ? literal(property.value) : undefined;
  }
  return result;
}

// esbuild accepts JSON in a define. An object with an own undefined property
// needs a module binding, otherwise JSON.stringify silently removes the key.
function objectExpression(value: unknown, client = false): string {
  if (Array.isArray(value)) {
    const indices = client ? Object.keys(value) : undefined;
    if (!indices || indices.length === value.length)
      return (
        "[" +
        value.map((item) => objectExpression(item, client)).join(",") +
        "]"
      );
    // A client index write can grow a sparse array. Emit only occupied slots.
    const slots = indices.map(
      (index) => `a[${index}]=${objectExpression(value[Number(index)], true)};`
    );
    return `(()=>{const a=[];a.length=${value.length};${slots.join("")}return a})()`;
  }
  if (client && typeof value === "number") {
    if (Object.is(value, -0)) return "-0";
    if (!Number.isFinite(value)) return value < 0 ? "-1e999" : "1e999";
  }
  if (value && typeof value === "object") {
    return (
      "{" +
      Object.entries(value)
        .map(
          ([key, child]) =>
            "[" + JSON.stringify(key) + "]:" + objectExpression(child, client)
        )
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value) ?? "void 0";
}

const unproven = Symbol("unproven client define");
const globalNames = new Set(["globalThis", "window", "self", "global"]);

function clientValue(source: string | undefined): unknown {
  if (source === undefined) return unproven;
  if (source === "undefined") return undefined;
  // Vite emits an object literal, where __proto__ can select a prototype.
  return JSON.parse(source, (key, value) => {
    if (key === "__proto__") return unproven;
    if (
      value &&
      typeof value === "object" &&
      Object.values(value).includes(unproven)
    )
      return unproven;
    return value;
  });
}

function assignClientLiteral(target: unknown, path: string[], value: unknown) {
  if (target === unproven || value === unproven) return unproven;
  const root = target || {};
  let current: unknown = root;
  for (const [i, key] of path.entries()) {
    if (!current || typeof current !== "object" || key === "__proto__")
      return unproven;
    if (!Object.hasOwn(current, key) && key in current) return unproven;
    if (Array.isArray(current)) {
      const index = Number(key) >>> 0;
      if (String(index) !== key || index === 0xffffffff) return unproven;
    }
    const object = current as Record<string, unknown>;
    if (i === path.length - 1) object[key] = value;
    else current = object[key] ||= {};
  }
  return root;
}

function projectClientDefines(
  user: Record<string, string | undefined>,
  defined: Record<string, string>,
  bindings: string[]
) {
  // The bootstrap captures its context, then walks the sorted *original*
  // keys. Only equate a qualified path with a separately owned global root.
  const stableGlobal =
    !Object.hasOwn(user, "globalThis") &&
    !Object.hasOwn(user, "globalThis.globalThis");
  const keys = Object.keys(user)
    .sort()
    .filter((key) => !key.startsWith("import.meta."));
  const sharedRoots = new Set<string>();
  if (stableGlobal) {
    for (const key of keys) {
      const root = key.replace(/^globalThis\./, "");
      if (
        identifier.test(root) &&
        !(root in Object.prototype) &&
        !globalNames.has(root)
      )
        sharedRoots.add(root);
    }
  }
  const writes = keys.map((key) => {
    const parts = key.split(".");
    if (parts[0] === "globalThis" && sharedRoots.has(parts[1]!)) parts.shift();
    return { key, parts };
  });
  // A configured dotted owner also supports its own descendants. Never infer
  // a value for an undeclared parent from an assignment to one of its leaves.
  const configured = new Set(writes.map(({ parts }) => parts.join(".")));
  const snapshots = new Map<string, unknown>();
  for (const { key, parts } of writes) {
    delete defined[key];
    // Other global spellings may overlap an owned root. A write through one
    // cannot prove its new value or justify keeping the old snapshot.
    const data = parts.findIndex((part) => !globalNames.has(part));
    if (data > 0 && snapshots.has(parts[data]!))
      snapshots.set(parts[data]!, unproven);
    let end = 1;
    let owner = parts[0]!;
    while (!configured.has(owner)) owner += "." + parts[end++];
    if (
      !parts
        .slice(0, end)
        .every((part) => identifier.test(part) && part !== "__proto__")
    )
      continue;
    const value = clientValue(user[key]);
    if (end === parts.length) snapshots.set(owner, value);
    else if (snapshots.has(owner))
      snapshots.set(
        owner,
        assignClientLiteral(snapshots.get(owner), parts.slice(end), value)
      );
  }
  for (const [owner, value] of snapshots) {
    if (value === unproven) continue;
    const names = sharedRoots.has(owner)
      ? [owner, "globalThis." + owner]
      : [owner];
    if (value !== null && typeof value === "object") {
      // Both spellings must refer to the same object, including sparse arrays
      // and own undefined properties which cannot round-trip through JSON.
      const name = "value" + bindings.length;
      const exports = names.map((key) => name + " as " + JSON.stringify(key));
      bindings.push(
        `const ${name} = ${objectExpression(value, true)}; export { ${exports.join(", ")} };`
      );
    } else {
      for (const key of names)
        defined[key] =
          value === undefined ? "undefined" : objectExpression(value, true);
    }
  }
}

/** Finite reads in the authoring graph. Runtime identifiers and the existing
 * contents of browser global namespaces remain owned by Vite's client. */
export function sidecarDefines(
  config: ResolvedConfig,
  environment:
    Pick<DevEnvironment["config"], "define" | "keepProcessEnv"> | undefined,
  server: boolean,
  nodeEnv = process.env.NODE_ENV || config.mode
) {
  const build = config.command === "build";
  const clientDev = !build && !server;
  const defined: Record<string, string> = Object.create(null);
  const bindings: string[] = [];
  const publishObject = (key: string, object: object) => {
    let hasUndefined = false;
    const json = JSON.stringify(object, (_key, value) => {
      if (value === undefined) hasUndefined = true;
      return value;
    });
    if (!hasUndefined) {
      defined[key] = json;
      return;
    }
    delete defined[key];
    const name = "value" + bindings.length;
    bindings.push(
      `const ${name} = ${objectExpression(object)}; export { ${name} as ${JSON.stringify(key)} };`
    );
  };
  const definitions = environment ? environment.define : config.define;
  const user = configuredLiterals(definitions, clientDev);
  const processDefaults =
    !(build && config.build.lib) && !(environment?.keepProcessEnv ?? server);

  for (const key of processEnvs) {
    if (processDefaults && !clientDev) defined[key] = "{}";
    if (processDefaults || clientDev)
      defined[key + ".NODE_ENV"] = JSON.stringify(nodeEnv);
  }
  if (build) defined["import.meta.hot"] = "undefined";

  // Build serializes the namespace with environment overrides. Dev import
  // analysis injects the top-level namespace, after SSR's define transform.
  const namespace: Record<string, unknown> = Object.assign(
    Object.create(null),
    config.env,
    { SSR: server }
  );
  let completeNamespace = true;
  const namespaceDefines =
    build || definitions === config.define
      ? user
      : configuredLiterals(config.define);
  for (const [key, source] of Object.entries(namespaceDefines)) {
    if (!key.startsWith(envPrefix)) continue;
    const name = key.slice(envPrefix.length);
    if (source === undefined) {
      completeNamespace = false;
      delete namespace[name];
    } else {
      namespace[name] = source === "undefined" ? undefined : JSON.parse(source);
    }
  }

  for (const [key, value] of Object.entries(namespace)) {
    // Names such as VITE_API-URL are readable with [] on the namespace only.
    if (identifier.test(key))
      defined[envPrefix + key] = JSON.stringify(value) ?? "undefined";
  }
  for (const [key, source] of Object.entries(user)) {
    if (
      !key.split(".").every((part) => identifier.test(part)) ||
      key === "import.meta.env" ||
      (clientDev && key.startsWith(envPrefix))
    )
      continue;
    if (source !== undefined) defined[key] = source;
    else delete defined[key];
  }
  if (clientDev) {
    // This replacement belongs to the client source transform, independently
    // of writes to the browser global object.
    const replacement = defined["process.env.NODE_ENV"];
    projectClientDefines(user, defined, bindings);
    for (const key of processEnvs) {
      if (replacement === undefined) delete defined[key + ".NODE_ENV"];
      else defined[key + ".NODE_ENV"] = replacement;
    }
  }
  // Vite's direct build replacement for SSR takes precedence over userDefine.
  if (build || (!clientDev && Object.hasOwn(user, envPrefix + "SSR"))) {
    defined[envPrefix + "SSR"] = String(server);
  }
  if (completeNamespace) publishObject("import.meta.env", namespace);
  return {
    // A skipped runtime expression cannot be reconstructed from the child
    // definitions, even when Vite was the only producer of the final JS.
    canReplayBuildDefines:
      build &&
      !types.isProxy(definitions) &&
      completeNamespace &&
      Object.keys(user).every(
        (key) => user[key] !== undefined && Object.hasOwn(defined, key)
      ),
    define: defined,
    defineSource: bindings.length ? bindings.join("\n") : undefined
  };
}
