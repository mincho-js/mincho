import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import esbuild from "esbuild";
import { expect, it, onTestFinished, vi } from "vitest";
import { compile } from "./compile.js";
import { CompilationCache } from "./compilationCache.js";
import { CompilationDiagnostics } from "./diagnostics.js";

function evaluate<T>(source: string): T {
  const instance = { exports: {} };
  const require = createRequire(join(process.cwd(), "package.json"));
  new Function("require", "module", "exports", source)(
    require,
    instance,
    instance.exports
  );
  return instance.exports as T;
}

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), "mincho-attributes-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const file = join(cwd, "swatch.txt");
  const binary = join(cwd, "sample.txt");
  const json = join(cwd, "data.json");
  const filePath = join(cwd, "owner.js");
  await writeFile(join(cwd, "package.json"), '{"name":"data-attributes"}');
  await writeFile(file, '{"color":"green"}');
  await writeFile(binary, Uint8Array.of(255, 0, 128));
  await writeFile(json, '{"color":"green"}');
  const options = {
    cwd,
    originalPath: filePath,
    filePath,
    resolverCache: new Map<string, string>()
  };
  return { cwd, file, binary, json, options };
}

it.each([
  ["json", true, true],
  ["json", false, true],
  ["paint", true, true],
  ["paint", false, true],
  ["json", true, false]
] as const)(
  "respects the native browser choice for .%s data (disabled %s, metafile %s)",
  async (ext, disabled, metafile) => {
    const { cwd, options } = await fixture();
    const name = "theme." + ext;
    const file = join(cwd, name);
    const contents = `import data from "./${name}";export const shade=typeof data==="string"?data:(data?.shade ?? "disabled-blue");`;
    const writeColor = (shade: string) =>
      writeFile(file, ext === "json" ? JSON.stringify({ shade }) : shade);
    await writeColor("enabled-green");
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "browser-data",
        ...(disabled && { browser: { ["./" + name]: false } })
      })
    );
    const loader: esbuild.BuildOptions["loader"] = { ".paint": "text" };
    const observe = vi.fn(() => undefined);
    const decline: esbuild.Plugin = {
      name: "observe-browser-data",
      setup(build) {
        build.onLoad(
          { filter: /theme[.](json|paint)$/, namespace: "file" },
          observe
        );
      }
    };
    const browser = {
      platform: ext === "json" ? ("browser" as const) : undefined,
      loader,
      format: "cjs" as const
    };
    const stock = await esbuild.build({
      ...browser,
      absWorkingDir: cwd,
      stdin: { contents, resolveDir: cwd },
      bundle: true,
      write: false,
      plugins: [decline]
    });
    const shade = (source: string) => evaluate<{ shade: string }>(source).shade;
    expect(shade(stock.outputFiles[0].text)).toBe(
      disabled ? "disabled-blue" : "enabled-green"
    );
    expect(observe).toHaveBeenCalledTimes(1);
    const cache = new CompilationCache();
    const request = {
      ...options,
      cache,
      contents,
      plugins: [decline],
      esbuild: {
        ...esbuild,
        build: (opts: esbuild.BuildOptions) =>
          esbuild.build({
            ...opts,
            ...browser,
            metafile,
            plugins: opts.plugins?.map((plugin) => ({
              ...plugin,
              setup: (build: esbuild.PluginBuild) => plugin.setup(build)
            }))
          })
      } as typeof esbuild
    };
    cache.begin();
    const first = await compile(request);
    expect(shade(first.source)).toBe(shade(stock.outputFiles[0].text));
    const unused = disabled && metafile;
    expect(first.watchFiles.includes(file)).toBe(!unused);
    expect(observe).toHaveBeenCalledTimes(2);
    await writeColor("updated-blue");
    if (unused) await cache.end();
    else
      await expect(cache.end()).rejects.toThrow(
        /inputs changed during compilation/
      );
    cache.begin();
    const next = await compile(request);
    await cache.end();
    expect(shade(next.source)).toBe(
      disabled ? "disabled-blue" : "updated-blue"
    );
    expect(observe).toHaveBeenCalledTimes(3);
  }
);

it.each([true, false])(
  "delegates mixed browser text, bytes and JSON to their native loaders (disabled %s)",
  async (disabled) => {
    const { cwd, file, options } = await fixture();
    const alias = join(cwd, "alias.txt");
    await symlink(file, alias);
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "browser-attributes",
        ...(disabled && { browser: { "./alias.txt": false } })
      })
    );
    const src = "./alias.txt#palette";
    const contents = `import plain from "${src}";import text from "${src}" with {type:"text"};import bytes from "${src}" with {type:"bytes"};export const result=[typeof plain==="string"?plain:"disabled-blue",text||"disabled-blue",new TextDecoder().decode(bytes)||"disabled-blue"]`;
    const browser = {
      platform: "browser",
      format: "cjs",
      target: "es2020",
      preserveSymlinks: true
    } as const;
    const cache = new CompilationCache();
    const request = {
      ...options,
      cache,
      contents,
      esbuild: {
        ...esbuild,
        build: (o: esbuild.BuildOptions) => esbuild.build({ ...o, ...browser })
      } as typeof esbuild
    };
    const stock = await esbuild.build({
      ...browser,
      absWorkingDir: cwd,
      bundle: true,
      write: false,
      stdin: { contents, resolveDir: cwd }
    });
    const values = (s: string) => evaluate<{ result: string[] }>(s).result;
    const marker = '{"color":"green"}';
    expect(values(stock.outputFiles[0].text)).toEqual(
      Array(3).fill(disabled ? "disabled-blue" : marker)
    );
    cache.begin();
    const first = await compile(request);
    expect(values(first.source)).toEqual(values(stock.outputFiles[0].text));
    expect(first.watchFiles.includes(alias)).toBe(!disabled);
    expect(first.watchFiles.includes(file)).toBe(!disabled);
    await writeFile(file, '{"color":"blue"}');
    if (disabled) await cache.end();
    else
      await expect(cache.end()).rejects.toThrow(
        /inputs changed during compilation/
      );
    expect(values((await compile(request)).source)).toEqual(
      Array(3).fill(disabled ? "disabled-blue" : '{"color":"blue"}')
    );
    const jsonCompile = compile({
      ...request,
      contents: `import data from "${src}" with {type:"json"}; export const color=data.color;`
    });
    if (disabled)
      await expect(jsonCompile).rejects.toThrow(/end of file in JSON/i);
    else
      expect(
        evaluate<{ color: string }>((await jsonCompile).source).color
      ).toBe("blue");
  }
);

it.each(
  (["browser", "node"] as const).flatMap((platform) =>
    (["declared", "wrapped", "reader", "session", "appended"] as const).map(
      (mode) => ({
        platform,
        mode
      })
    )
  )
)(
  "honors the $mode owner and a real decline for $platform attributes",
  async ({ platform, mode }) => {
    // A text or bytes attribute can select data on a script extension.
    const { cwd, options } = await fixture();
    const name = platform === "node" ? "sample.js" : "swatch.txt";
    const file = join(cwd, name);
    await writeFile(file, "disk");
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "attribute-owner",
        browser: { "./swatch.txt": false }
      })
    );
    const contents = `import t from "./${name}" with {type:"text"};import b from "./${name}" with {type:"bytes"};export const colors=[t||"disabled",new TextDecoder().decode(b)||"disabled"];`;
    const ownsBytes = mode === "reader" || mode === "session";
    for (const supplies of ownsBytes ? [true] : [true, false]) {
      const load = vi.fn(
        (args: esbuild.OnLoadArgs): esbuild.OnLoadResult | undefined => {
          if (supplies)
            return {
              contents: "host-" + args.with.type,
              loader: args.with.type === "bytes" ? "binary" : "text"
            };
        }
      );
      const host: esbuild.Plugin = {
        name: "attribute-owner",
        setup(b) {
          b.onLoad({ filter: /(?:swatch[.]txt|sample[.]js)$/ }, load);
        }
      };
      const reader = vi.fn(async (path: string) =>
        path === file ? Buffer.from("reader") : readFile(path)
      );
      const cache = mode === "session" ? new CompilationCache() : undefined;
      cache?.begin(reader);
      const result = await compile({
        cache,
        ...options,
        contents,
        ...(mode === "reader" && { readFileBytes: reader }),
        plugins: mode === "declared" ? [host] : [],
        esbuild: {
          ...esbuild,
          build: (o: esbuild.BuildOptions) =>
            esbuild.build({
              ...o,
              platform,
              format: "cjs",
              target: "es2020",
              plugins:
                mode === "declared"
                  ? o.plugins
                  : [
                      ...(o.plugins ?? []).map((p) =>
                        mode === "appended"
                          ? p
                          : {
                              ...p,
                              setup: (b: esbuild.PluginBuild) => p.setup(b)
                            }
                      ),
                      host
                    ]
            })
        } as typeof esbuild
      });
      expect(evaluate<{ colors: string[] }>(result.source).colors).toEqual(
        ownsBytes
          ? ["reader", "reader"]
          : supplies
            ? ["host-text", "host-bytes"]
            : platform === "browser"
              ? ["disabled", "disabled"]
              : ["disk", "disk"]
      );
      expect(load.mock.calls.map(([a]) => a.with.type).sort()).toEqual(
        ownsBytes ? [] : ["bytes", "text"]
      );
      expect(reader.mock.calls.filter(([p]) => p === file)).toHaveLength(
        mode === "reader" ? 2 : mode === "session" ? 1 : 0
      );
      if (cache)
        await expect(cache.end()).rejects.toThrow(
          /inputs changed during compilation/
        );
    }
  }
);

it.each(["browser", "node"] as const)(
  "watches the original link of a canonical native %s attribute input",
  async (platform) => {
    const { cwd, file, options } = await fixture();
    const alias = join(cwd, "alias.txt"),
      blue = join(cwd, "blue.txt");
    await symlink(file, alias);
    await writeFile(blue, "blue");
    const cache = new CompilationCache();
    const request = {
      ...options,
      cache,
      contents:
        'import text from "./alias.txt#palette" with {type:"text"};export const color=text;',
      esbuild: {
        ...esbuild,
        build: (o: esbuild.BuildOptions) =>
          esbuild.build({ ...o, platform, format: "cjs" })
      } as typeof esbuild
    };
    cache.begin();
    const first = await compile(request);
    expect(evaluate<{ color: string }>(first.source).color).toBe(
      '{"color":"green"}'
    );
    expect(first.watchFiles).toEqual(expect.arrayContaining([alias, file]));
    await unlink(alias);
    await symlink(blue, alias);
    await expect(cache.end()).rejects.toThrow(
      /inputs changed during compilation/
    );
    expect(
      evaluate<{ color: string }>((await compile(request)).source).color
    ).toBe("blue");
  }
);

it("keeps a literal delimiter and a resolver redirect distinct from a stripped lexical link", async () => {
  const { cwd, options } = await fixture();
  const literal = join(cwd, "data#tone"),
    decoy = join(cwd, "data"),
    selected = join(cwd, "host.txt");
  await writeFile(literal, "literal");
  await writeFile(selected, "redirect");
  await symlink(selected, decoy);
  const result = await compile({
    ...options,
    contents:
      'import literal from "./data#tone" with {type:"text"};import redirected from "./data?host" with {type:"text"};export const values=[literal,redirected];',
    plugins: [
      {
        name: "host-file",
        setup(build) {
          build.onResolve({ filter: /data[?]host$/ }, () => ({
            path: selected
          }));
        }
      }
    ]
  });
  expect(evaluate<{ values: string[] }>(result.source).values).toEqual([
    "literal",
    "redirect"
  ]);
  expect(result.watchFiles).toEqual(
    expect.arrayContaining([literal, selected])
  );
  expect(result.watchFiles).not.toContain(decoy);
});

it("follows intermediate directory links before the parent component of a selected JSON link", async () => {
  const { cwd, options } = await fixture();
  const alias = join(cwd, "alias.txt"),
    via = join(cwd, "via");
  for (const color of ["green", "blue"]) {
    const dir = join(cwd, color, "child");
    await mkdir(dir, { recursive: true });
    await symlink("../selected.txt", join(dir, "input"));
    await writeFile(
      join(cwd, color, "selected.txt"),
      JSON.stringify({ color })
    );
  }
  await symlink("green/child", via, "dir");
  await symlink("via/input", alias);
  const contents =
    'import value from "./alias.txt" with {type:"json"};export const color=value.color;';
  const stock = await esbuild.build({
    absWorkingDir: cwd,
    platform: "node",
    format: "cjs",
    preserveSymlinks: true,
    stdin: { contents, resolveDir: cwd },
    bundle: true,
    write: false
  });
  expect(evaluate<{ color: string }>(stock.outputFiles[0].text).color).toBe(
    "green"
  );
  const cache = new CompilationCache();
  const run = () =>
    compile({
      ...options,
      cache,
      contents,
      esbuild: {
        ...esbuild,
        build: (child) => esbuild.build({ ...child, preserveSymlinks: true })
      }
    });
  cache.begin();
  const first = await run();
  expect(evaluate<{ color: string }>(first.source).color).toBe("green");
  expect(first.watchFiles).toEqual(expect.arrayContaining([alias, via]));
  await writeFile(join(cwd, "sibling.txt"), "unrelated");
  await cache.end();
  cache.begin();
  await run();
  await rename(via, join(cwd, "previous-via"));
  await symlink("blue/child", via, "dir");
  await expect(cache.end()).rejects.toThrow(
    /inputs changed during compilation/
  );
  expect(evaluate<{ color: string }>((await run()).source).color).toBe("blue");
});

it.each(["explicit", "session"] as const)(
  "retains the selected %s reader for browser data",
  async (owner) => {
    const { cwd, json, options } = await fixture();
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "browser-reader",
        browser: { "./data.json": false }
      })
    );
    const cache = new CompilationCache();
    const reader = vi.fn(async (file: string) =>
      owner === "explicit" && file === json
        ? Buffer.from('{"color":"blue"}')
        : readFile(file)
    );
    cache.begin(owner === "session" ? reader : undefined);
    const result = await compile({
      ...options,
      cache,
      ...(owner === "explicit" && { readFileBytes: reader }),
      esbuild: {
        ...esbuild,
        build: (o: esbuild.BuildOptions) =>
          esbuild.build({ ...o, platform: "browser", format: "cjs" })
      } as typeof esbuild,
      contents:
        'import data from "./data.json"; export const color=data?.color ?? "disabled";'
    });
    expect(evaluate<{ color: string }>(result.source).color).toBe(
      owner === "explicit" ? "blue" : "green"
    );
    expect(reader.mock.calls.filter(([path]) => path === json)).toHaveLength(1);
    await cache.end();
  }
);

it.each(["disk", "reader"])(
  "retains the native attributed module shapes and actual %s bytes",
  async (mode) => {
    const f = await fixture();
    const readFileBytes = vi.fn(async (file: string) =>
      file === f.file || file === f.json
        ? Buffer.from('{"color":"blue"}')
        : file === f.binary
          ? Uint8Array.of(254, 0, 192)
          : readFile(file)
    );
    const request = {
      ...f.options,
      ...(mode === "reader" && { readFileBytes }),
      esbuild: {
        ...esbuild,
        build: (opts: esbuild.BuildOptions) =>
          esbuild.build({ ...opts, target: "node20" })
      } as typeof esbuild,
      contents: `import plain from "./swatch.txt";
    import text from "./data.json" with {type:"text"};
    import json from "./data.json";
    import bytes from "./sample.txt" with {type:"bytes"};
    export const result=[plain, text, json, bytes];`
    };
    const compiled = await compile(request);
    const color = mode === "reader" ? "blue" : "green";
    const text = JSON.stringify({ color });
    const { result } = evaluate<{ result: unknown[] }>(compiled.source);
    expect(result.slice(0, 3)).toEqual([text, text, { color }]);
    expect(result[3]).toBeInstanceOf(Uint8Array);
    expect(Array.from(result[3] as Uint8Array)).toEqual(
      mode === "reader" ? [254, 0, 192] : [255, 0, 128]
    );
    if (mode === "reader") expect(readFileBytes).toHaveBeenCalledWith(f.file);

    for (const [contents, message] of [
      [
        'export {default as red} from "./swatch.txt" with {type:"unknown"}',
        /type attribute of "unknown" is not supported/
      ],
      [
        'export {default as red} from "./swatch.txt" with {flavor:"fruit"}',
        /"flavor" attribute is not supported/
      ]
    ] as const) {
      await expect(compile({ ...request, contents })).rejects.toThrow(message);
    }
  }
);

it.each([
  ["declared", true, true, "host", 1],
  ["declared", false, true, "reader", 1],
  ["appended", true, true, "reader", 0],
  ["appended", true, false, "host", 1],
  ["appended", false, false, "green", 1],
  ["wrapped", true, false, "host", 1],
  ["wrapped", false, false, "green", 1],
  ["wrapped", true, true, "reader", 0]
] as const)(
  "preserves the %s host and reader priorities (supply %s, reader %s)",
  async (order, supplies, caller, expected, calls) => {
    const { file, options } = await fixture();
    const load = vi.fn((args: esbuild.OnLoadArgs) => {
      expect(args.with).toEqual(order === "wrapped" ? {} : { type: "text" });
      if (supplies)
        return {
          loader: "text" as const,
          contents: '{"color":"host"}'
        };
    });
    const host: esbuild.Plugin = {
      name: "swatch",
      setup(b) {
        b.onLoad({ filter: /swatch[.]txt$/, namespace: "file" }, load);
      }
    };
    const sdk: typeof esbuild = {
      ...esbuild,
      build: (options) =>
        esbuild.build({
          ...options,
          plugins: [
            ...(options.plugins ?? []).map((plugin) =>
              order === "wrapped"
                ? {
                    ...plugin,
                    setup: (build: esbuild.PluginBuild) => plugin.setup(build)
                  }
                : plugin
            ),
            host
          ]
        })
    };
    const readFileBytes = vi.fn(async (p: string) =>
      p === file ? Buffer.from('{"color":"reader"}') : readFile(p)
    );
    const cache =
      order === "wrapped" && !caller ? new CompilationCache() : undefined;
    cache?.begin();
    const request = {
      ...options,
      cache,
      plugins: order === "declared" ? [host] : [],
      ...(order !== "declared" && { esbuild: sdk }),
      ...(caller && { readFileBytes }),
      contents:
        'import x from "./swatch.txt" ' +
        (order === "wrapped" ? "" : 'with {type:"text"}') +
        ";export const color=JSON.parse(x).color;"
    };
    const result = await compile(request);
    expect(evaluate<{ color: string }>(result.source).color).toBe(expected);
    expect(load).toHaveBeenCalledTimes(calls);
    expect(readFileBytes.mock.calls.some(([p]) => p === file)).toBe(
      expected === "reader"
    );
    if (cache) {
      await writeFile(file, '{"color":"blue"}');
      await expect(cache.end()).rejects.toThrow(
        /backing changed while the data loader was unobserved/
      );
      const current = await compile(request);
      expect(evaluate<{ color: string }>(current.source).color).toBe(
        supplies ? "host" : "blue"
      );
      expect(load).toHaveBeenCalledTimes(2);
    }
  }
);

it.each([false, true])(
  "rejects a changed backing for the selected attributed bytes and recovers (caller %s)",
  async (caller) => {
    const { options, file } = await fixture();
    let edit = true;
    const host: esbuild.Plugin = {
      name: "change-after-compile",
      setup(build) {
        build.onEnd(async () => {
          if (edit) await writeFile(file, '{"color":"blue"}');
        });
      }
    };
    const request = {
      ...options,
      plugins: [host],
      ...(caller && { readFileBytes: readFile }),
      contents:
        'import x from "./swatch.txt" with {type:"text"};export const color=JSON.parse(x).color;'
    };
    await expect(compile(request)).rejects.toThrow(
      /inputs changed during compilation/
    );
    edit = false;
    const result = await compile(request);
    expect(evaluate<{ color: string }>(result.source).color).toBe("blue");
  }
);

it("leaves default-only JSON imports to the native linker for every source extension", async () => {
  const { options, file, json } = await fixture();
  const data = '{"field_":"green","large":1e400}';
  await Promise.all([writeFile(file, data), writeFile(json, data)]);
  const host: typeof esbuild = {
    ...esbuild,
    build: (opts) =>
      esbuild.build({
        ...opts,
        define: { Infinity: "0" },
        mangleProps: /_$/,
        logLevel: "silent"
      })
  };
  const request = {
    ...options,
    esbuild: host,
    contents: `import plain from "./swatch.txt";
    import * as ns from "./swatch.txt" with {type:"json"};
    import other from "./data.json" with {type:"json"};
    export const data=[plain,Object.keys(ns),ns.default,ns.default===other];`
  };
  const out = await compile(request);
  expect(evaluate<{ data: unknown[] }>(out.source).data).toEqual([
    data,
    ["default"],
    { field_: "green", large: Infinity },
    false
  ]);
  expect(out.watchFiles).toContain(file);
  expect(out.watchFiles).toContain(json);
  await expect(
    compile({
      ...request,
      contents:
        'import {field_} from "./data.json" with {type:"json"};export default [field_];'
    })
  ).rejects.toThrow(/No matching export/);
  await writeFile(file, "{");
  await expect(compile(request)).rejects.toThrow(/JSON/);
  await writeFile(file, data);
  expect(
    evaluate<{ data: unknown[] }>((await compile(request)).source).data[2]
  ).toEqual({ field_: "green", large: Infinity });
});

it("exposes only default on a dynamic attributed namespace and keeps plain JSON named exports", async () => {
  const { cwd, json, options } = await fixture();
  await writeFile(json, '{"tone":"plum"}');
  const contents = `import {tone} from "./data.json";
    import * as statically from "./data.json" with {type:"json"};
    export async function inspect() {
      const ns = await import("./data.json", {with:{type:"json"}});
      return [Object.keys(ns), ns.default.tone, ns === statically, tone];
    }`;
  const native = await esbuild.build({
    absWorkingDir: cwd,
    stdin: { contents, resolveDir: cwd },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs"
  });
  type Inspects = { inspect(): Promise<unknown[]> };
  const expected = await evaluate<Inspects>(
    native.outputFiles[0]!.text
  ).inspect();
  expect(expected).toEqual([["default"], "plum", true, "plum"]);
  const compiled = await compile({ ...options, contents });
  expect(await evaluate<Inspects>(compiled.source).inspect()).toEqual(expected);
  expect(compiled.watchFiles).toContain(json);
});

it("defaults to native JSON only in the absence of a caller-owned snapshot", async () => {
  const { file, options } = await fixture();
  const request = {
    ...options,
    contents:
      'import x from "./swatch.txt" with {type:"json"};export const value=x;'
  };
  const native = await compile(request);
  expect(evaluate<{ value: unknown }>(native.source).value).toEqual({
    color: "green"
  });
  const readFileBytes = vi.fn(async (p: string) =>
    p === file ? Buffer.from('{"color":"caller"}') : readFile(p)
  );
  const explicit = await compile({ ...request, readFileBytes });
  expect(evaluate<{ value: unknown }>(explicit.source).value).toBe(
    '{"color":"caller"}'
  );
  expect(readFileBytes).toHaveBeenCalledWith(file);

  const cache = new CompilationCache();
  const frozen = vi.fn((p: string) => readFile(p));
  cache.begin(frozen);
  const custom = await compile({ ...request, cache });
  expect(evaluate<{ value: unknown }>(custom.source).value).toBe(
    '{"color":"green"}'
  );
  expect(frozen).toHaveBeenCalledWith(file);
  await cache.end();
  const diagnostics = new CompilationDiagnostics({ json: "unused.json" });
  for (let i = 0; i < 3; i++) {
    const out = await diagnostics.run(options.filePath, "native-json", () =>
      compile({ ...request, cache })
    );
    expect(evaluate<{ value: unknown }>(out.source).value).toEqual({
      color: "green"
    });
    expect(out.watchFiles).toContain(file);
  }
  const events = diagnostics.snapshot().builds.flatMap((build) => build.events);
  expect(events.filter((event) => event.phase === "esbuild")).toHaveLength(3);
  expect(events).toContainEqual(
    expect.objectContaining({
      phase: "cache-bypass",
      detail: { reason: "native-json-read", file }
    })
  );
  expect(events.filter((event) => event.phase === "cache-hit")).toHaveLength(0);
});

it.each([false, true])(
  "rejects a native JSON change or rapid restoration through publication (outer transaction %s)",
  async (outer) => {
    const { cwd, file, options } = await fixture();
    const cache = new CompilationCache();
    const write = async (color: string) =>
      writeFile(file, JSON.stringify({ color }));
    for (const restore of [false, true]) {
      await write("green");
      const replacement = join(cwd, "restored.txt");
      if (restore) {
        await writeFile(replacement, await readFile(file));
        expect((await stat(replacement, { bigint: true })).ino).not.toBe(
          (await stat(file, { bigint: true })).ino
        );
      }
      const change = async () => {
        await write("blue");
        if (restore) await rename(replacement, file);
      };
      const request = {
        ...options,
        contents:
          'import x from "./swatch.txt" with {type:"json"};export const color=x.color;'
      };
      if (outer) {
        cache.begin();
        const out = await compile({ ...request, cache });
        expect(evaluate<{ color: string }>(out.source).color).toBe("green");
        await change();
        await expect(cache.end()).rejects.toThrow(
          /inputs changed during compilation/
        );
      } else {
        const host: esbuild.Plugin = {
          name: "edit-after-native-read",
          setup(b) {
            b.onEnd(change);
          }
        };
        await expect(compile({ ...request, plugins: [host] })).rejects.toThrow(
          /inputs changed during compilation/
        );
      }
      const next = await compile({ ...request, cache });
      expect(evaluate<{ color: string }>(next.source).color).toBe(
        restore ? "green" : "blue"
      );
    }
  }
);

it.each(["txt", "customdata"])(
  "retains a transaction reader for a compiler-owned .%s selection and delegates an unknown loader",
  async (extension) => {
    const { cwd, options } = await fixture();
    const file = join(cwd, "palette." + extension);
    await writeFile(file, '{"tone":"green"}');
    const cache = new CompilationCache();
    const reader = vi.fn((p: string) => readFile(p));
    const load = vi.fn(() => ({
      loader: "js" as const,
      contents: 'export default {tone:"host"}'
    }));
    const host: esbuild.Plugin = {
      name: "data-supplier",
      setup(b) {
        b.onLoad({ filter: /palette[.]/ }, load);
      }
    };
    const sdk: typeof esbuild = {
      ...esbuild,
      build: (o) =>
        esbuild.build({ ...o, plugins: [...(o.plugins ?? []), host] })
    };
    cache.begin(reader);
    const result = await compile({
      ...options,
      cache,
      esbuild: sdk,
      contents: `import value from "./palette.${extension}" with {type:"json"};export {value};`
    });
    const owned = extension === "txt";
    expect(evaluate<{ value: unknown }>(result.source).value).toEqual(
      owned ? '{"tone":"green"}' : { tone: "host" }
    );
    expect(load).toHaveBeenCalledTimes(owned ? 0 : 1);
    expect(reader.mock.calls.some(([p]) => p === file)).toBe(owned);
    await writeFile(file, '{"tone":"blue"}');
    if (owned)
      await expect(cache.end()).rejects.toThrow(
        /inputs changed during compilation/
      );
    else await cache.end();
  }
);

it.each(["attributed JSON", "browser text"] as const)(
  "keeps a preserved %s link through publication, independently of sibling writes",
  async (mode) => {
    const { cwd, file, options } = await fixture();
    const alias = join(cwd, "alias.txt");
    const blue = join(cwd, "blue.txt");
    await writeFile(blue, '{"color":"blue"}');
    await symlink(file, alias);
    const cache = new CompilationCache();
    const request = {
      ...options,
      cache,
      esbuild: {
        ...esbuild,
        build: (o: esbuild.BuildOptions) =>
          esbuild.build({
            ...o,
            preserveSymlinks: true,
            ...(mode === "browser text" && {
              platform: "browser",
              format: "cjs"
            })
          })
      } as typeof esbuild,
      contents:
        mode === "browser text"
          ? 'import data from "./alias.txt#swatch";export const color=JSON.parse(data).color;'
          : 'import data from "./alias.txt#swatch" with {type:"json"};export const color=data.color;'
    };
    async function point(to: string) {
      await unlink(alias);
      await symlink(to, alias);
    }
    cache.begin();
    const first = await compile(request);
    expect(evaluate<{ color: string }>(first.source).color).toBe("green");
    expect(first.watchFiles).toContain(alias);
    await writeFile(join(cwd, "sibling.json"), "{}");
    await cache.end();
    cache.begin();
    await compile(request);
    const original = await lstat(alias, { bigint: true });
    await rename(alias, join(cwd, "original-link"));
    await symlink(blue, alias);
    await point(file);
    const restored = await lstat(alias, { bigint: true });
    expect([original.dev, original.ino]).not.toEqual([
      restored.dev,
      restored.ino
    ]);
    await expect(cache.end()).rejects.toThrow(
      /inputs changed during compilation/
    );
    await point(blue);
    expect(
      evaluate<{ color: string }>((await compile(request)).source).color
    ).toBe("blue");
  }
);

it.each(["end", "decline", "supply", "declared"] as const)(
  "validates managed JSON publication and recovers on the next request (%s)",
  async (mode) => {
    const { options, file } = await fixture();
    const cache = new CompilationCache();
    const load = vi.fn(() =>
      mode === "decline"
        ? undefined
        : {
            contents: '{"color":"green"}',
            loader: "json" as const
          }
    );
    const end = vi.fn(() => {});
    const observer: esbuild.Plugin = {
      name: "data-provider",
      setup(b) {
        if (mode !== "end") b.onLoad({ filter: /swatch[.]txt$/ }, load);
        b.onEnd(end);
      }
    };
    const sdk: typeof esbuild = {
      ...esbuild,
      build: (o) =>
        esbuild.build({
          ...o,
          plugins: [
            ...(o.plugins ?? []),
            ...(mode === "declared" ? [] : [observer])
          ]
        })
    };
    const read = async () => {
      cache.begin();
      const child = await compile({
        ...options,
        cache,
        esbuild: sdk,
        plugins: mode === "declared" ? [observer] : [],
        contents:
          'import data from "./swatch.txt" with {type:"json"}; export const color=data.color;'
      });
      expect(child.watchFiles).toContain(file);
      return evaluate<{ color: string }>(child.source).color;
    };
    expect(await read()).toBe("green");
    await cache.end();
    expect(await read()).toBe("green");
    // The last asynchronous resolver check may run after the child returned.
    await cache.withInputs(async (inputs) => {
      inputs.observeResolutions(async () => {
        await writeFile(file, '{"color":"blue"}');
        return [];
      });
    });
    // A later supplier still returned its own valid green. Without a receipt
    // distinguishing it from native green the managed request is rejected.
    if (mode === "declared") await cache.end();
    else
      await expect(cache.end()).rejects.toThrow(
        /swatch\.txt .*backing changed/
      );
    expect(await read()).toBe(
      mode === "supply" || mode === "declared" ? "green" : "blue"
    );
    await cache.end();
    expect(load).toHaveBeenCalledTimes(mode === "end" ? 0 : 3);
    expect(end).toHaveBeenCalledTimes(3);
  }
);

it.each(["decline", "manifest", "wrapped-unknown", "sdk-loader"] as const)(
  "preserves independent trailing data supply on host-managed paths (%s)",
  async (mode) => {
    const { options, cwd } = await fixture();
    const name =
      mode === "decline" || mode === "manifest"
        ? "swatch.txt"
        : "data.customdata";
    const file = join(cwd, name);
    await writeFile(file, '{"color":"green"}');
    const cache = new CompilationCache();
    const supply = vi.fn(() => ({
      contents: 'export default "host"',
      loader: "js" as const
    }));
    const decline = vi.fn(() => undefined);
    const caller: esbuild.Plugin = {
      name: "declared-decline",
      setup(b) {
        b.onLoad({ filter: /swatch[.]txt$/ }, decline);
      }
    };
    const tail: esbuild.Plugin = {
      name: "independent-source",
      setup(b) {
        b.onLoad({ filter: /swatch[.]txt$|data[.]customdata$/ }, supply);
      }
    };
    cache.begin();
    const child = await compile({
      ...options,
      cache,
      contents:
        'import data from "./' +
        name +
        '" with {type:"json"};export const color=data;',
      ...(mode === "decline" ? { plugins: [caller] } : {}),
      ...(mode === "manifest"
        ? {
            readPackageFile: async (p: string) =>
              readFile(p, "utf8").catch(() => undefined)
          }
        : {}),
      esbuild: {
        ...esbuild,
        build: (o) =>
          esbuild.build({
            ...o,
            ...(mode === "sdk-loader"
              ? { loader: { ".customdata": "text" } }
              : {}),
            plugins: [
              ...(o.plugins ?? []).map((plugin) =>
                mode === "wrapped-unknown"
                  ? {
                      name: plugin.name,
                      setup: (b: esbuild.PluginBuild) => plugin.setup(b)
                    }
                  : plugin
              ),
              tail
            ]
          })
      }
    });
    expect(evaluate<{ color: string }>(child.source).color).toBe("host");
    await writeFile(file, '{"color":"blue"}');
    await cache.end();
    expect(supply).toHaveBeenCalledTimes(1);
    expect(decline).toHaveBeenCalledTimes(mode === "decline" ? 1 : 0);
  }
);

it.each(["json", "text"])(
  "keeps the source supplied by a composed SDK for an unregistered file with type %s",
  async (type) => {
    const { cwd, options } = await fixture();
    const file = join(cwd, "palette.customdata");
    await writeFile(file, '{"color":"disk"}');
    const supply = vi.fn(() => ({
      loader: "js" as const,
      contents: 'export default "host"'
    }));
    const cache = new CompilationCache();
    cache.begin();
    const compiled = await compile({
      ...options,
      cache,
      contents: `import value from "./palette.customdata" with {type:"${type}"}; export {value};`,
      esbuild: {
        ...esbuild,
        build(opts) {
          const final = opts.plugins!.at(-1)!;
          const setup = final.setup;
          final.setup = async (build) => {
            await setup(build);
            build.onLoad({ filter: /palette[.]customdata$/ }, supply);
          };
          return esbuild.build(opts);
        }
      }
    });
    expect(evaluate<{ value: string }>(compiled.source).value).toBe("host");
    expect(supply).toHaveBeenCalledTimes(1);
    await writeFile(file, '{"color":"changed"}');
    await cache.end();
  }
);

it.each([false, true])(
  "preserves the transaction reader and an independently appended loader when wrapping setup (tail %s)",
  async (tail) => {
    const { file, options } = await fixture();
    const cache = new CompilationCache();
    const reader = vi.fn((path: string) => readFile(path));
    const supply = vi.fn(() => ({
      loader: "js" as const,
      contents: 'export default "host"'
    }));
    const host: esbuild.Plugin = {
      name: "host-source",
      setup(b) {
        b.onLoad({ filter: /swatch[.]txt$/ }, supply);
      }
    };
    cache.begin(reader);
    const compiled = await compile({
      ...options,
      cache,
      readPackageFile: (p) => readFile(p, "utf8").catch(() => undefined),
      contents:
        'import value from "./swatch.txt" with {type:"json"};export {value};',
      esbuild: {
        ...esbuild,
        build(opts) {
          const final = opts.plugins!.at(-1)!;
          const setup = final.setup;
          final.setup = (b) => setup(b);
          return esbuild.build({
            ...opts,
            plugins: [...opts.plugins!, ...(tail ? [host] : [])]
          });
        }
      }
    });
    expect(evaluate<{ value: string }>(compiled.source).value).toBe(
      tail ? "host" : '{"color":"green"}'
    );
    expect(supply).toHaveBeenCalledTimes(tail ? 1 : 0);
    expect(reader.mock.calls.filter(([p]) => p === file)).toHaveLength(
      tail ? 0 : 1
    );
    await cache.end();
  }
);

it("rechecks a selected alias when attributed JSON prevents cache reuse", async () => {
  const { cwd, options } = await fixture();
  const selected = join(cwd, "selected.js");
  for (const tone of ["green", "blue"])
    await writeFile(
      join(cwd, tone + ".js"),
      "export default " + JSON.stringify(tone)
    );
  await symlink("green.js", selected);
  const cache = new CompilationCache();
  const request = {
    ...options,
    cache,
    alias: { palette: selected },
    contents:
      'import tone from "palette"; import data from "./data.json" with {type:"json"};export const color=data.color && tone;'
  };
  cache.begin();
  expect(
    evaluate<{ color: string }>((await compile(request)).source).color
  ).toBe("green");
  await unlink(selected);
  await symlink("blue.js", selected);
  await expect(cache.end()).rejects.toThrow(
    /inputs changed during compilation/
  );
  expect(
    evaluate<{ color: string }>((await compile(request)).source).color
  ).toBe("blue");
});
