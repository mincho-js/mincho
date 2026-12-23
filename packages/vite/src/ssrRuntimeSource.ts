import { internalIsVirtualStaticCssEvalId as isVirtualId } from "@mincho-js/integration";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { isAbsolute } from "node:path";
import {
  isCSSRequest,
  normalizePath,
  type DevEnvironment,
  type EnvironmentModuleNode,
  type Plugin,
  type Rollup,
  type TransformResult
} from "vite";
import { extractedSidecarIdPrefix } from "./cssState.js";

interface NativeRequest {
  url: string;
  load?: LoadObservation;
  retry?: EnvironmentModuleNode;
  imports?: {
    owner: EnvironmentModuleNode;
    sidecar: EnvironmentModuleNode;
    receipt: { code: string; current: () => boolean };
  };
}

interface LoadObservation {
  generation?: number;
  superseded?: boolean;
  node?: EnvironmentModuleNode;
  context: Rollup.PluginContext;
  revision: number;
  overlapping: boolean;
  priorWatchless: boolean;
  watchless?: boolean;
  possibleWatches?: string[];
}

interface Attempt {
  environment: DevEnvironment;
  generation: number;
  hmr: number;
  capture?: Capture;
  probe?: TransformRequest;
}

interface TransformRequest {
  input: string;
  supersededNode?: EnvironmentModuleNode;
  started?: { node: EnvironmentModuleNode; attempt: Attempt };
  finishProbe?: (failed: boolean) => void;
}

interface Delivery {
  generation: number;
  hmr: number;
  readers: WeakSet<object>;
}

interface Capture {
  input: string;
  revision: number;
  source: string;
  marker?: string;
  result?: TransformResult;
  publishedCode?: string;
  dependencies: Set<EnvironmentModuleNode>;
  edges: EnvironmentModuleNode[];
  inputs: ReadonlySet<string>;
  possibleWatches: string[];
}

// Vite 7 keeps addWatchFile calls on each hook context. getWatchFiles()
// instead includes watches from unrelated requests in this environment.
function addedImports(context: Rollup.PluginContext) {
  const files: unknown = Object.getOwnPropertyDescriptor(
    context,
    "_addedImports"
  )?.value;
  if (files === null) return [];
  if (!(files instanceof Set)) return;
  const watched: unknown[] = [...files];
  if (watched.every((file) => typeof file === "string")) return watched;
}

class StaleWatch extends Error {
  constructor(
    readonly node: EnvironmentModuleNode,
    file: string
  ) {
    super(`[mincho] SSR watch changed during transform of ${node.id}: ${file}`);
  }
}

function observeWatchChanges(
  env: DevEnvironment,
  attempts: WeakMap<EnvironmentModuleNode, Attempt>,
  native: AsyncLocalStorage<NativeRequest>
) {
  const graph = env.moduleGraph;
  let active = 0;
  const changes = {
    revision: 0,
    files: new Map<string, number>(),
    // Standalone transforms aren't inside duringRequest. Keep the last
    // notification for graph-owned inputs without retaining retired nodes.
    revisions: new WeakMap<EnvironmentModuleNode, number>(),
    record(file: string, beforeGraphUpdate = false) {
      const revision = ++changes.revision;
      for (const node of graph.getModulesByFile(file) ?? [])
        changes.revisions.set(node, revision);
      // Import analysis may not have created a node for this file yet.
      if (active && !beforeGraphUpdate) changes.files.set(file, revision);
    }
  };
  const onFileChange = graph.onFileChange;
  graph.onFileChange = function (file) {
    const path = normalizePath(file);
    changes.record(path);
    const result = onFileChange.call(this, file);

    // Vite merges a watch and a static import of the same file. It can
    // replay the parent's previous SSR result for the import, but a plugin
    // also consumed the file while producing those bytes.
    for (const child of this.getModulesByFile(path) ?? []) {
      for (const parent of child.importers) {
        const attempt = attempts.get(parent);
        const capture = attempt?.capture;
        if (
          !capture?.inputs.has(path) ||
          attempt?.environment !== env ||
          capture.dependencies !== parent.importedModules ||
          !parent.id ||
          this.getModuleById(parent.id) !== parent
        )
          continue;
        // Vite 7 stores the previous result here only for a soft invalidation.
        const pending = (
          parent as EnvironmentModuleNode & {
            invalidationState?: TransformResult | "HARD_INVALIDATED";
          }
        ).invalidationState;
        if (
          pending &&
          typeof pending === "object" &&
          typeof pending.code === "string" &&
          publishedSource(capture, pending, parent.id) !== undefined
        )
          this.invalidateModule(parent);
      }
    }
    return result;
  };

  async function duringRequest<T>(url: string, run: () => Promise<T>) {
    active++;
    try {
      return await native.run({ url }, run);
    } finally {
      if (--active === 0) changes.files.clear();
    }
  }

  const transform = env.transformRequest;
  env.transformRequest = function (url) {
    return duringRequest(url, async () => {
      try {
        return await transform.call(this, url);
      } catch (error) {
        if (
          !(error instanceof StaleWatch) ||
          (await graph.getModuleByUrl(url)) !== error.node
        )
          throw error;
        // Vite has released the failed pending request. Retry through the
        // host once, including load, so the new watch set belongs to it.
        const request = native.getStore();
        if (request) request.retry = error.node;
        return transform.call(this, url);
      }
    });
  };
  // Vite's warmup calls its internal transformRequest directly.
  const warmup = env.warmupRequest;
  env.warmupRequest = function (url) {
    return duringRequest(url, () => warmup.call(this, url));
  };
  return changes;
}

function publishedSource(
  capture: Capture,
  result: TransformResult,
  id: string
) {
  if (capture.result && capture.result !== result) return;
  if (capture.publishedCode === result.code && capture.result === result)
    return capture.source;
  if (!capture.marker) {
    if (result.ssr || result.code !== capture.source) return;
  } else {
    if (result.ssr !== true) return;
    // Vite's runner can append its inline map to this same cached object.
    // The map is never a source of ESM or evidence of provenance.
    if (!result.code.endsWith(capture.marker)) {
      // Vite's module runner scans bundled text for the complete inline-map directive.
      const trailer = [
        `\n//# sourceURL=${id}\n//# sourceMappingSource=vite-generated\n//#`,
        "sourceMappingURL=data:application/json;base64,"
      ].join(" ");
      const end = result.code.lastIndexOf(trailer);
      if (
        end < 0 ||
        (capture.result &&
          result.code.slice(0, end) !== capture.publishedCode) ||
        !result.code.endsWith(capture.marker, end) ||
        !/^[A-Za-z0-9+/]+=*\n$/.test(result.code.slice(end + trailer.length))
      )
        return;
    } else if (capture.result) return;
  }
  capture.result = result;
  capture.publishedCode = result.code;
  return capture.source;
}

export function createSsrRuntimeSourceObserver() {
  const issuers = new WeakSet<Plugin>();
  const changes = new WeakMap<
    DevEnvironment,
    ReturnType<typeof observeWatchChanges>
  >();
  const pendingLoads = new WeakMap<
    DevEnvironment,
    Map<string, LoadObservation>
  >();
  const loadContexts = new WeakMap<object, LoadObservation>();
  const native = new AsyncLocalStorage<NativeRequest>();
  const requestLoad = new AsyncLocalStorage<{
    observation?: LoadObservation;
  }>();
  const requestTransform = new AsyncLocalStorage<TransformRequest>();
  const attempts = new WeakMap<EnvironmentModuleNode, Attempt>();
  const prepared = new WeakSet<EnvironmentModuleNode>();
  const delivered = new WeakMap<TransformResult, Delivery>();
  const transforms = new WeakMap<
    object,
    { attempt: Attempt; load: LoadObservation; input: string }
  >();

  // Keep the committed watch edges visible to onFileChange while a direct
  // transform is pending, but don't let readers consume that publication.
  function readable(node: EnvironmentModuleNode) {
    const attempt = attempts.get(node);
    return attempt?.probe ? undefined : attempt;
  }

  const serverOnly: Plugin["applyToEnvironment"] = (environment) =>
    environment.config.consumer === "server";

  const input: Plugin = {
    name: "mincho-ssr-runtime-input",
    applyToEnvironment: serverOnly,
    perEnvironmentWatchChangeDuringDev: true,
    watchChange(file, { event }) {
      // Updates reach onFileChange after watchChange has settled.
      if (this.environment.mode === "dev")
        changes
          .get(this.environment)
          ?.record(normalizePath(file), event === "update");
    },
    configureServer(server) {
      for (const env of Object.values(server.environments)) {
        if (env.config.consumer !== "server") continue;
        changes.set(env, observeWatchChanges(env, attempts, native));
        // Vite 7 passes the invocation's options object to fetchModule.
        // The hot channel identifies the runner that owns its evaluated
        // modules. A standalone fetch has no such client.
        const clients = new WeakMap<object, object>();
        env.hot.on(
          "vite:invoke",
          (payload: { name?: string; data?: unknown[] }, client) => {
            if (payload?.name !== "fetchModule") return;
            const options = payload.data?.[2];
            if (options && typeof options === "object")
              clients.set(options, client);
          }
        );
        const fetch = env.fetchModule;
        env.fetchModule = async function (url, importer, options) {
          let result = await fetch.call(this, url, importer, options);
          const client = options && clients.get(options);
          if (!client) return result;
          const node =
            "id" in result
              ? env.moduleGraph.getModuleById(result.id)
              : env.moduleGraph.urlToModuleMap.get(url);
          const current = node?.transformResult;
          if (!node || !current) return result;
          // Soft invalidation can republish the same forwarding transform.
          // Its evaluated imports still belong to the earlier generation.
          const generation = node.lastInvalidationTimestamp;
          const hmr = node.lastHMRTimestamp;
          let delivery = delivered.get(current);
          if (delivery?.generation !== generation || delivery.hmr !== hmr) {
            delivery = { generation, hmr, readers: new WeakSet() };
            delivered.set(current, delivery);
          }
          if (delivery.readers.has(client)) return result;

          // A warm transform can still be new to this runner. Verify the
          // actual publication, including a replacement warmed after the
          // sidecar read, before overriding Vite's evaluated-cache hit.
          if ("cache" in result && prepared.has(node) && node.id) {
            const attempt = readable(node);
            const capture = attempt?.capture;
            if (
              attempt?.environment !== env ||
              !capture ||
              capture.dependencies !== node.importedModules ||
              publishedSource(capture, current, node.id) === undefined
            )
              throw new Error(
                "[mincho] Cannot verify published CSS dependency " + node.id
              );
            result = await fetch.call(this, url, importer, {
              ...options,
              cached: false
            });
            if (
              !("id" in result) ||
              result.id !== node.id ||
              node.transformResult !== current ||
              node.lastInvalidationTimestamp !== generation ||
              node.lastHMRTimestamp !== hmr ||
              readable(node) !== attempt ||
              capture.dependencies !== node.importedModules ||
              result.code !== current.code
            )
              throw new Error(
                "[mincho] SSR publication changed during fetch of " + url
              );
            result = { ...result, invalidate: true };
          }
          if ("id" in result && result.code === current.code)
            delivery.readers.add(client);
          return result;
        };
        // Vite 7 commits import and watch edges before checking whether the
        // request can publish its result. A displaced load still owes its
        // caller transformed JS, but cannot replace the live node's edges.
        const graph = env.moduleGraph;
        const updateModuleInfo = graph.updateModuleInfo;
        graph.updateModuleInfo = function (...args) {
          if (requestTransform.getStore()?.supersededNode === args[0])
            return Promise.resolve(undefined);
          return updateModuleInfo.apply(this, args);
        };
        const container = env.pluginContainer;
        const load = container.load;
        container.load = function (id) {
          const request: { observation?: LoadObservation } = {};
          return requestLoad.run(request, async () => {
            try {
              return await load.call(this, id);
            } catch (error) {
              const pending = pendingLoads.get(env);
              if (
                request.observation &&
                !request.observation.overlapping &&
                pending?.get(id) === request.observation
              )
                pending.delete(id);
              throw error;
            }
          });
        };
        const transform = container.transform;
        container.transform = function (...args) {
          const request: TransformRequest = { input: args[0] };
          return requestTransform.run(request, async () => {
            try {
              const result = await transform.apply(this, args);
              request.finishProbe?.(false);
              return result;
            } catch (error) {
              request.finishProbe?.(true);
              // A later hook failed before publication. Only this invocation
              // can release its attempt for a retry in the same generation.
              const started = request.started;
              if (started && attempts.get(started.node) === started.attempt)
                attempts.delete(started.node);
              throw error;
            } finally {
              request.supersededNode = undefined;
            }
          });
        };
      }
    },
    load: {
      order: "pre",
      handler(id) {
        const env = this.environment;
        if (env.mode !== "dev") return;
        let loads = pendingLoads.get(env);
        if (!loads) {
          loads = new Map();
          pendingLoads.set(env, loads);
        }
        const prior = loads.get(id);
        const node = env.moduleGraph.getModuleById(id);
        const request = native.getStore();
        const owned =
          request &&
          !request.load &&
          node &&
          env.moduleGraph.urlToModuleMap.get(request.url) === node;
        const generation = owned ? node.lastInvalidationTimestamp : undefined;
        // Vite drops an invalidated pending request without cancelling its
        // loader. Only a newer native request for this node can displace it.
        if (
          prior &&
          !prior.overlapping &&
          prior.node === node &&
          prior.generation !== undefined &&
          generation !== undefined &&
          prior.generation < generation
        )
          prior.superseded = true;
        const load: LoadObservation = {
          node,
          generation,
          context: this,
          revision: changes.get(env)?.revision ?? 0,
          overlapping: !!prior && !prior.superseded,
          priorWatchless: !prior || prior.watchless === true
        };
        if (owned) request.load = load;
        loads.set(id, load);
        loadContexts.set(this, load);
        const invocation = requestLoad.getStore();
        if (invocation) invocation.observation = load;
      }
    },
    transform: {
      order: "pre",
      handler(source, id) {
        const env = this.environment;
        if (env.mode !== "dev") return;
        const own = native.getStore()?.load;
        const request = requestTransform.getStore();
        // A superseded transform can still run, but cannot publish. Leave
        // the live request and its capture intact in either completion order.
        if (own?.superseded && own.node?.id === id) {
          if (request) request.supersededNode = own.node;
          return;
        }
        const loads = pendingLoads.get(env);
        const load = loads?.get(id);
        loads?.delete(id);
        const node = env.moduleGraph.getModuleById(id);
        if (node?.id !== id) return;
        const prior = attempts.get(node);
        const generation = node.lastInvalidationTimestamp;
        const hmr = node.lastHMRTimestamp;
        const attempt = { environment: env, generation, hmr };
        const capture = prior?.capture;
        const result = node.transformResult;
        const events = changes.get(env);
        if (
          request &&
          !load &&
          !native.getStore() &&
          prior &&
          !prior.probe &&
          prior.environment === env &&
          prior.generation === generation &&
          prior.hmr === hmr &&
          capture &&
          capture.input === request.input &&
          result &&
          capture.result === result &&
          events &&
          publishedSource(capture, result, id) !== undefined
        ) {
          // A successful direct transform can change graph ownership even
          // when Vite keeps the same result and the input bytes match.
          const code = result.code;
          const unchanged = (edge: EnvironmentModuleNode) =>
            (events.revisions.get(edge) ?? 0) <= capture.revision;
          prior.probe = request;
          request.finishProbe = (failed) => {
            if (attempts.get(node) !== prior || prior.probe !== request) return;
            prior.probe = undefined;
            if (
              failed &&
              !loads?.has(id) &&
              env.moduleGraph.getModuleById(id) === node &&
              node.transformResult === result &&
              result.code === code &&
              node.lastInvalidationTimestamp === generation &&
              node.lastHMRTimestamp === hmr &&
              node.importedModules === capture.dependencies &&
              node.importedModules.size === capture.edges.length &&
              unchanged(node) &&
              capture.edges.every(
                (edge) => node.importedModules.has(edge) && unchanged(edge)
              ) &&
              addedImports(this)?.every((file) =>
                capture.inputs.has(normalizePath(file))
              )
            )
              return;
            attempts.set(node, attempt);
          };
          return;
        }
        attempts.set(node, attempt);
        // A direct or overlapping invocation can replace graph watch edges
        // without publishing a replacement for the cached transform result.
        if (
          load &&
          !load.overlapping &&
          (load.generation === undefined || load === own) &&
          !node.transformResult &&
          !(prior?.generation === generation && prior.hmr === hmr)
        ) {
          if (request) request.started = { node, attempt };
          transforms.set(this, {
            attempt,
            load,
            input: request?.input ?? source
          });
        }
      }
    }
  };

  const terminal: Plugin = {
    name: "mincho-ssr-runtime-source",
    applyToEnvironment: serverOnly,
    load(id) {
      const env = this.environment;
      if (env.mode !== "dev" || env.moduleGraph.getModuleById(id)) return;
      const loaders = env.pluginContainer.getSortedPlugins("load");
      // A bare transformRequest can load before Vite creates its node. For
      // file fallthrough, sample possible watches before the async disk read.
      // Our client-effect issuer can only add the requested file itself.
      if (
        loaders.at(-1) !== terminal &&
        !(loaders.at(-2) === terminal && issuers.has(loaders.at(-1)!))
      )
        return;
      const load = pendingLoads.get(env)?.get(id);
      if (load && !load.overlapping && loadContexts.get(this) === load) {
        load.possibleWatches = addedImports(this) ?? this.getWatchFiles();
      }
    },
    transform: {
      order: "post",
      handler(source, id) {
        const env = this.environment;
        if (env.mode !== "dev") return;
        const node = env.moduleGraph.getModuleById(id);
        if (node?.id !== id || node.type !== "js") return;
        if (
          (!isAbsolute(id) || isVirtualId(id)) &&
          !id.startsWith(extractedSidecarIdPrefix)
        )
          return;
        const started = transforms.get(this);
        const order = env.pluginContainer.getSortedPlugins("transform");
        if (
          !started ||
          attempts.get(node) !== started.attempt ||
          order.at(-1) !== terminal
        )
          return;
        const { attempt, load } = started;
        // A load without a node can lose its watches on transfer to transform.
        const inputs = new Set(
          [
            ...(addedImports(load.context) ?? []),
            ...(addedImports(this) ?? [])
          ].map(normalizePath)
        );
        const events = changes.get(env);
        if (events && events.revision !== load.revision) {
          // Check from load entry, including reads before registration.
          for (const file of inputs) {
            if ((events.files.get(file) ?? 0) > load.revision) {
              // Invalidating the cache alone still returns stale bytes to
              // the caller. Abort before publication and allow a fresh attempt.
              attempts.delete(node);
              throw new StaleWatch(node, file);
            }
          }
        }
        // Vite 7 commits script watches in import analysis and plain CSS
        // watches in CSS analysis. A query can itself match a skipped suffix.
        const atTail = (name: string, position: number) => {
          const index = order.findIndex((plugin) => plugin.name === name);
          return index >= 0 && index === order.length - position;
        };
        const graphOwnsWatches =
          atTail("vite:import-analysis", 2) &&
          !/\.(?:map|json)(?:$|\?)/.test(id) &&
          (!isCSSRequest(id) ||
            // Vite publishes raw stylesheets as JS through import analysis.
            (/[?&]raw(?:&|$)/.test(id) && !/[?&]direct\b/.test(id)) ||
            (id.endsWith(".css") &&
              !/[?#]/.test(id) &&
              atTail("vite:css-analysis", 3)));
        const loadWatches = load.node === node ? [] : load.possibleWatches;
        const possibleWatches =
          graphOwnsWatches && loadWatches ? loadWatches : this.getWatchFiles();
        const marker = env.config.dev.moduleRunnerTransform
          ? `\n/* mincho-ssr-generation:${randomUUID()} */`
          : undefined;
        attempt.capture = {
          input: started.input,
          revision: load.revision,
          source,
          marker,
          dependencies: node.importedModules,
          edges: [...node.importedModules],
          inputs,
          possibleWatches
        };
        // A new line after EOF moves no mapped token. Vite keeps the incoming
        // map chain for map: null, including a map supplied by a load hook.
        if (marker) return { code: source + marker, map: null };
      }
    }
  };

  async function read(
    env: DevEnvironment,
    id: string,
    watches: Set<string>,
    purpose: "runtime" | "sidecar" | "imports" = "runtime"
  ) {
    const graph = env.moduleGraph;
    const node =
      graph.getModuleById(id) ?? (await graph.ensureEntryFromUrl(id));
    if (node.id !== id || node.environment !== env.name) return;
    const generation = node.lastInvalidationTimestamp;
    const hmr = node.lastHMRTimestamp;
    const result =
      node.transformResult ?? (await env.transformRequest(node.url));
    const issued = readable(node);
    const root = issued?.capture;
    if (
      !result ||
      node.transformResult !== result ||
      !root ||
      issued.environment !== env ||
      ((issued.generation !== generation || issued.hmr !== hmr) &&
        !(
          result.ssr &&
          root.result === result &&
          root.dependencies === node.importedModules
        )) ||
      node.lastInvalidationTimestamp !== generation ||
      node.lastHMRTimestamp !== hmr
    )
      return;
    const source = publishedSource(root, result, id);
    if (source === undefined) return;
    if (purpose === "imports") {
      // The running issuer already selected its bindings. Refreshing a child
      // can clear the issuer's transform while its sidecar is loading. Reject
      // a new transform or graph, and check the selected child's bytes separately.
      return {
        code: source,
        current: () =>
          graph.getModuleById(id) === node &&
          readable(node) === issued &&
          issued.capture === root &&
          node.importedModules === root.dependencies &&
          (!node.transformResult || node.transformResult === result) &&
          publishedSource(root, result, id) !== undefined
      };
    }
    const seen = new Set<EnvironmentModuleNode>();
    const checks: (() => boolean)[] = [];
    const pending = [node];
    while (pending.length) {
      const child = pending.pop()!;
      if (seen.has(child)) continue;
      seen.add(child);
      if (child.file) watches.add(child.file);
      pending.push(...child.importedModules);
      const attempt = readable(child);
      const cached = child.transformResult;
      const dependencies = child.importedModules;
      const invalidation = child.lastInvalidationTimestamp;
      const hmrTimestamp = child.lastHMRTimestamp;
      const capture = attempt?.capture;
      // A cold descendant has no bytes to authenticate yet. Its first
      // publication gets its own receipt when the sidecar reads that edge.
      // Still reject an intervening invalidation or replacement of the node.
      if (purpose === "sidecar" && !cached && child.id) {
        const childId = child.id;
        checks.push(
          () =>
            graph.getModuleById(childId) === child &&
            child.lastInvalidationTimestamp === invalidation &&
            child.lastHMRTimestamp === hmrTimestamp
        );
        continue;
      }
      checks.push(
        () =>
          child.lastInvalidationTimestamp === invalidation &&
          child.lastHMRTimestamp === hmrTimestamp &&
          child.transformResult === cached &&
          readable(child) === attempt &&
          attempt?.capture === capture &&
          child.importedModules === dependencies
      );
      // A graph edge can be a file watch, including an invalidated or still
      // loading ancestor. Only modules with published bytes have a generation
      // to authenticate. Keep their graph watches in either case.
      if (cached) {
        if (
          !capture ||
          !child.id ||
          attempt.environment !== env ||
          capture.dependencies !== dependencies ||
          publishedSource(capture, cached, child.id) === undefined
        )
          return;
        checks.push(
          () => publishedSource(capture, cached, child.id!) !== undefined
        );
      }
      if (capture?.possibleWatches.length) {
        const owned = new Set([
          child.file,
          ...Array.from(dependencies, (edge) => edge.file)
        ]);
        if (capture.possibleWatches.some((file) => !owned.has(file))) return;
      }
    }
    if (purpose === "sidecar" && (generation || hmr)) prepared.add(node);
    return {
      code: source,
      current: () =>
        graph.getModuleById(id) === node && checks.every((check) => check())
    };
  }

  // A stale watch retries the sidecar inside the same native request.
  // The runner is still executing the original owner, even if its cached
  // transform was cleared. Never carry its selection to another request.
  async function ownerImports(
    env: DevEnvironment,
    owner: EnvironmentModuleNode,
    sidecar: EnvironmentModuleNode | undefined,
    watches: Set<string>
  ) {
    const request = native.getStore();
    if (request?.retry && request.imports) {
      const saved = request.imports;
      if (
        request.retry === sidecar &&
        saved.sidecar === sidecar &&
        saved.owner === owner &&
        owner.importedModules.has(sidecar)
      )
        return saved.receipt;
      return;
    }
    if (!owner.id || !owner.transformResult) return;
    const receipt = await read(env, owner.id, watches, "imports");
    if (request && receipt && sidecar && owner.importedModules.has(sidecar))
      request.imports = { owner, sidecar, receipt };
    return receipt;
  }

  function observedWatchlessLoad(context: Rollup.PluginContext, owner: Plugin) {
    const env = context.environment;
    if (env?.mode !== "dev") return;
    const load = loadContexts.get(context);
    if (!load?.priorWatchless) return;
    const loaders = env.pluginContainer.getSortedPlugins("load");
    if (loaders[0] !== input || loaders[1] !== owner) return;
    // This loader returned cached CSS without registering a watch. Repeated
    // direct loads of the sheet can only have transferred an empty watch set.
    load.watchless = true;
    load.overlapping = false;
    load.possibleWatches = [];
  }

  return {
    input,
    terminal,
    issuers,
    observedWatchlessLoad,
    read,
    ownerImports
  };
}
