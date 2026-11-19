import {
  CompilationDiagnostics,
  compile,
  InternalCompilationCache
} from "@mincho-js/integration";
import esbuild from "esbuild";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { EsbuildAssets } from "./assets.js";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

it.each(["memory", "filesystem"] as const)(
  "publishes only the accepted attempt's raw bytes (%s)",
  async (storage) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "asset-receipt-"))
    );
    roots.push(root);
    // Babel's config root is a cache input. Keep other workers' fixture directories outside it.
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    onTestFinished(() => cwd.mockRestore());
    const file = join(root, "icon.svg"),
      filePath = join(root, "owner.js");
    await writeFile(join(root, "package.json"), '{"name":"raw-owner"}');
    let assets!: EsbuildAssets;
    await esbuild.build({
      absWorkingDir: root,
      stdin: { contents: "" },
      write: false,
      plugins: [
        {
          name: "bridge",
          setup(b) {
            assets = new EsbuildAssets(b);
          }
        }
      ]
    });
    const cacheFor = () => {
      const c = new InternalCompilationCache();
      c.configure({ type: storage }, join(root, "cache"), "raw");
      return c;
    };
    let cache = cacheFor();
    let restores = 0;
    const run = async (decline: boolean) => {
      const diagnostics = new CompilationDiagnostics({ json: "unused.json" });
      const { plugin, cacheBridge } = assets.createCompileBridge(new Set());
      const r = await diagnostics.run(filePath, "bridge", () =>
        compile({
          cache,
          cwd: root,
          filePath,
          originalPath: filePath,
          resolverCache: new Map(),
          plugins: [plugin],
          cacheBridge: {
            ...cacheBridge,
            async restore(data) {
              restores++;
              if (decline) {
                await writeFile(file, "B");
                return false;
              }
              return cacheBridge.restore(data);
            }
          },
          contents: 'export {default as value} from "./icon.svg?raw";'
        })
      );
      const events = diagnostics
        .snapshot()
        .builds.flatMap((b) => b.events)
        .filter((e) =>
          String((e.detail as { key?: string })?.key).startsWith("compile-")
        )
        .map((e) => e.phase);
      if (decline) {
        expect(events).toContain("cache-hit");
        if (storage === "filesystem")
          expect(events).toContain("disk-cache-hit");
        expect(events).not.toContain("cache-created");
      } else expect(events).toContain("cache-created");
      expect(r.watchFiles).toContain(file);
      const m = { exports: { value: "" } };
      new Function("require", "module", "exports", r.source)(
        createRequire(expect.getState().testPath!),
        m,
        m.exports
      );
      return m.exports.value;
    };
    for (const edit of [false, true]) {
      await writeFile(file, "A");
      cache.begin();
      expect(await run(false)).toBe("A");
      await cache.end();
      if (storage === "filesystem") cache = cacheFor();
      cache.begin();
      expect(await run(true)).toBe("B");
      if (edit) {
        await writeFile(file, "C");
        await expect(cache.end()).rejects.toThrow(file);
      } else await cache.end();
      expect(await run(false)).toBe(edit ? "C" : "B");
    }
    expect(restores).toBe(6);
  }
);

const configurations = [
  { name: "omitted", cache: undefined, persistent: true },
  { name: "enabled", cache: true, persistent: true },
  { name: "filesystem", cache: { type: "filesystem" }, persistent: true },
  { name: "memory", cache: { type: "memory" }, persistent: false },
  { name: "disabled", cache: false, persistent: false }
];

it.each(
  ["development", "production"].flatMap((mode) =>
    ["esm/index.mjs", "cjs/index.cjs"].flatMap((entry) =>
      configurations.map((configuration) => ({ ...configuration, mode, entry }))
    )
  )
)(
  "revalidates CSS and assets through $entry with $name cache in $mode",
  async ({ entry, mode, cache, persistent }) => {
    const parent = join(process.cwd(), ".cache");
    await mkdir(parent, { recursive: true });

    const root = await mkdtemp(join(parent, "persistent-esbuild-"));
    roots.push(root);
    await mkdir(join(root, "reports"));
    await writeFile(
      join(root, "package.json"),
      '{"name":"persistent-fixture"}'
    );
    await writeFile(
      join(root, "entry.ts"),
      'import { css } from "@mincho-js/css"; import image from "./icon.png?url"; export const className = css({ backgroundImage: `url("${image}")` });'
    );
    await writeFile(join(root, "icon.png"), "original asset");

    const script = `
      import { build } from "esbuild";
      import { minchoEsbuildPlugins } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "dist", entry)).href)};
      const root = process.argv[1];
      const result = await build({
        absWorkingDir: root,
        entryPoints: ["entry.ts"],
        outdir: root + "/out",
        bundle: true,
        write: false,
        metafile: true,
        format: "esm",
        define: { "process.env.NODE_ENV": ${JSON.stringify(JSON.stringify(mode))} },
        logLevel: "silent",
        external: ["@mincho-js/css"],
        loader: { ".png": "file" },
        plugins: minchoEsbuildPlugins({
          cache: ${JSON.stringify(cache)},
          diagnostics: { json: "reports/build.json" }
        })
      });
      process.stdout.write(JSON.stringify(result.outputFiles.map(file => [file.path, file.text])));
    `;

    const run = async () => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--input-type=module", "--eval", script, root],
        { cwd: root, timeout: 25_000 }
      );
      const report = JSON.parse(
        await readFile(join(root, "reports/build.json"), "utf8")
      ) as {
        builds: Array<{
          events: Array<{
            phase: string;
            detail?: { key?: string; retained?: boolean };
          }>;
        }>;
      };

      const events = report.builds.flatMap((build) => build.events);
      const keys = (phase: string, retainedOnly = false) =>
        events.flatMap((event) =>
          event.phase === phase &&
          event.detail?.key &&
          (!retainedOnly || event.detail.retained === true)
            ? [event.detail.key]
            : []
        );

      return {
        files: JSON.parse(stdout) as Array<[string, string]>,
        hits: keys("cache-hit"),
        created: keys("cache-created"),
        retained: keys("cache-created", true),
        diskWrites: keys("disk-cache-write"),
        diskHits: keys("disk-cache-hit")
      };
    };

    const cold = await run();
    const warm = await run();

    expect(warm.files).toEqual(cold.files);

    if (persistent) {
      for (const family of [/^transform:/, /^compile-v\d+-[^:]+:/]) {
        const coldKeys = cold.created.filter((key) => family.test(key));
        expect(
          coldKeys,
          `cold creations for ${family} among ${cold.created.join(", ")}`
        ).toHaveLength(1);
        const [key] = coldKeys;
        expect(cold.retained, `cold build retained ${key}`).toContain(key);
        expect(cold.diskWrites, `cold build wrote ${key}`).toContain(key);
        expect(warm.diskHits, `new process loaded ${key}`).toContain(key);
        expect(warm.hits, `new process reused ${key}`).toContain(key);
        expect(warm.created, `warm build recreated ${key}`).not.toContain(key);
      }
    } else {
      expect(warm.hits).toEqual([]);
    }

    expect(
      warm.files.some(
        ([path, text]) =>
          path.endsWith(".css") && text.includes("background-image")
      )
    ).toBe(true);
    expect(warm.files.find(([path]) => path.endsWith(".png"))?.[1]).toBe(
      "original asset"
    );

    await writeFile(join(root, "icon.png"), "modified asset");

    const changed = await run();

    expect(changed.files).not.toEqual(warm.files);
    const changedPng = changed.files.find(([path]) => path.endsWith(".png"));
    expect(changedPng?.[1]).toBe("modified asset");
    const changedCss = changed.files.find(([path]) => path.endsWith(".css"));
    const imageUrl = changedCss?.[1].match(
      /\bbackground-image:\s*url\(\s*["']?([^"')\s]+)["']?\s*\)/
    )?.[1];
    assert(changedCss && imageUrl, "edited CSS has a background-image URL");
    expect(fileURLToPath(new URL(imageUrl, pathToFileURL(changedCss[0])))).toBe(
      changedPng?.[0]
    );
  },
  90_000
);
