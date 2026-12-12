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
function objectExpression(value: unknown): string {
  if (Array.isArray(value))
    return "[" + value.map(objectExpression).join(",") + "]";
  if (value && typeof value === "object") {
    return (
      "{" +
      Object.entries(value)
        .map(
          ([key, child]) =>
            "[" + JSON.stringify(key) + "]:" + objectExpression(child)
        )
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value) ?? "void 0";
}

function assignClientLiteral(
  object: Record<string, unknown>,
  path: string[],
  source: string | undefined
) {
  const last = path.pop()!;
  if (source === undefined || last === "__proto__") return false;
  let target = object;
  for (const segment of path) {
    if (!Object.hasOwn(target, segment) && segment in target) return false;
    const nested = (target[segment] ||= Object.create(null));
    if (typeof nested !== "object") return false;
    target = nested as Record<string, unknown>;
  }
  target[last] = source === "undefined" ? undefined : JSON.parse(source);
  return true;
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
    // Vite serializes bootstrap keys in sorted order. A dotted assignment
    // mutates the object seen through aliases of an explicitly defined parent.
    const parents = new Map<string, Record<string, unknown>>();
    for (const key of Object.keys(user).sort()) {
      if (key.startsWith("import.meta.")) continue;
      const parts = key.split(".");
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join(".");
        if (
          !Object.hasOwn(user, parent) ||
          !defined[parent]?.trimStart().startsWith("{")
        )
          continue;
        const object: Record<string, unknown> =
          parents.get(parent) ?? JSON.parse(defined[parent]);
        if (assignClientLiteral(object, parts.slice(i), user[key]))
          parents.set(parent, object);
        else {
          parents.delete(parent);
          delete defined[parent];
        }
      }
    }
    for (const [key, object] of parents) publishObject(key, object);
    // Client injection uses the same NODE_ENV replacement for all three spellings.
    const replacement = defined["process.env.NODE_ENV"];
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
    define: defined,
    defineSource: bindings.length ? bindings.join("\n") : undefined
  };
}
