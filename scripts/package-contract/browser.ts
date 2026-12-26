import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { Page } from "playwright";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { installedPackageDirectory } from "./artifact-sources.js";

const runBrowser = promisify(execFile);

function insideRoot(root: string, path: string): boolean {
  const local = relative(root, path);

  return local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
      })[character]!
  );
}

/** Optional real-browser check; the caller selects an installed Chromium binary. */
export async function assertBrowserCss({
  consumerRoot,
  cssFile,
  classes
}: {
  consumerRoot: string;
  cssFile: string;
  classes: { b: string; c: string; d: string; local: string };
}): Promise<void> {
  const binary = process.env.MINCHO_BROWSER_BINARY;

  if (!binary) {
    console.log(
      "[package-contract] browser CSS check skipped: MINCHO_BROWSER_BINARY is unset"
    );

    return;
  }

  const root = await realpath(consumerRoot);
  const stylesheet = await realpath(cssFile);

  assert(
    insideRoot(root, stylesheet),
    "Browser CSS file must be inside consumerRoot"
  );

  const cssUrl = `/${relative(root, stylesheet).split(sep).map(encodeURIComponent).join("/")}`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="${escapeHtml(cssUrl)}"></head><body>
${Object.entries(classes)
  .map(
    ([id, className]) =>
      `<div id="${id}" class="${escapeHtml(className)}"></div>`
  )
  .join("\n")}
<pre id="result"></pre><script>
window.addEventListener("load", function () {
  var output = {};
  ["b", "c", "d", "local"].forEach(function (id) {
    var style = getComputedStyle(document.getElementById(id));
    output[id] = { color: style.color, padding: style.padding, display: style.display, margin: style.margin };
  });
  document.getElementById("result").textContent = JSON.stringify(output);
});
</script></body></html>`;

  const requestErrors: string[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== "GET") {
        response.writeHead(405).end();

        return;
      }

      const pathname = decodeURIComponent(
        new URL(request.url ?? "/", "http://localhost").pathname
      );

      if (pathname === "/") {
        response
          .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
          .end(html);

        return;
      }

      const requested = resolve(root, `.${pathname}`);

      if (!insideRoot(root, requested)) {
        requestErrors.push(`${request.url}: outside consumerRoot`);
        response.writeHead(403).end();

        return;
      }

      // Also check resolved symlinks before opening a requested asset.
      const actual = await realpath(requested);

      if (!insideRoot(root, actual)) {
        requestErrors.push(`${request.url}: symlink outside consumerRoot`);
        response.writeHead(403).end();

        return;
      }

      const bytes = await readFile(actual);
      response
        .writeHead(200, {
          "Content-Type": actual.endsWith(".css")
            ? "text/css; charset=utf-8"
            : "application/octet-stream"
        })
        .end(bytes);
    })().catch((error: unknown) => {
      if (request.url !== "/favicon.ico")
        requestErrors.push(`${request.url}: ${String(error)}`);

      response.writeHead(404).end();
    });
  });

  const profile = await mkdtemp(join(tmpdir(), "mincho-browser-"));
  let stdout = "";
  let stderr = "";

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address();

    assert(address && typeof address === "object");

    const output = await runBrowser(
      binary,
      [
        "--headless",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${profile}`,
        "--virtual-time-budget=5000",
        "--dump-dom",
        `http://127.0.0.1:${address.port}/`
      ],
      {
        encoding: "utf8",
        timeout: 30_000,
        killSignal: "SIGKILL",
        maxBuffer: 2 * 1024 * 1024
      }
    );

    stdout = output.stdout;
    stderr = output.stderr;

    const result = stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];

    assert(result, "Chromium did not report computed styles");

    const styles = JSON.parse(result) as Record<
      string,
      { color: string; padding: string; display: string; margin: string }
    >;

    for (const id of ["b", "c"]) {
      assert.equal(styles[id]?.color, "rgb(255, 0, 0)", `${id} color`);
      assert.equal(styles[id]?.padding, "4px", `${id} padding`);
    }

    assert.equal(styles.d?.padding, "4px", "d padding");
    assert.equal(styles.d?.display, "grid", "d display");
    assert.equal(styles.local?.margin, "2px", "local margin");
    assert.deepEqual(requestErrors, [], "Browser resource requests failed");

    console.log(
      `[package-contract] browser computed styles passed: ${relative(root, stylesheet)}`
    );
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };

    throw new Error(
      `Browser CSS check failed: ${String(error)}\nRequests: ${JSON.stringify(requestErrors)}\nChromium stderr:\n${failure.stderr ?? stderr}\nDOM:\n${failure.stdout ?? stdout}`,
      { cause: error }
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true });
  }
}

async function assertDevFactoryColors(consumerRoot: string, page: Page) {
  const consumerRequire = createRequire(join(consumerRoot, "package.json"));
  const { createServer } = consumerRequire("vite") as typeof import("vite");
  const adapter = "@mincho-js/vite";
  const entry = consumerRequire.resolve(adapter);
  const directory = await realpath(
    installedPackageDirectory(consumerRoot, adapter)
  );
  assert(
    insideRoot(directory, await realpath(entry)),
    `Expected the consumer's installed ${adapter} in ${directory}, resolved ${entry}`
  );
  const { minchoVitePlugin } = consumerRequire(entry);
  const server = await createServer({
    root: join(consumerRoot, "fixture/extraction/commonjs-conditions"),
    configFile: false,
    server: { host: "127.0.0.1", port: 0 },
    plugins: [
      minchoVitePlugin({
        extractCalls: { "./import.cjs": ["make"], "./require.cjs": ["make"] }
      })
    ]
  });
  const errors: string[] = [];
  try {
    await server.listen();
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    page.on("response", (res) => {
      if (res.status() >= 400)
        errors.push(`${res.status()} ${res.statusText()} ${res.url()}`);
    });
    page.on("requestfailed", (req) =>
      errors.push(`${req.url()} ${req.failure()?.errorText}`)
    );
    await page.goto(server.resolvedUrls!.local[0]!, {
      waitUntil: "networkidle"
    });
    await page.locator("#required[class]").waitFor();
    const { imported, required } = await server.ssrLoadModule("/entry.js");
    assert.ok(imported && required && imported !== required);
    const styles = await page
      .locator("#imported, #required")
      .evaluateAll((nodes) =>
        nodes.map((node) => [node.className, getComputedStyle(node).color])
      );
    assert.deepEqual(styles, [
      [imported, "rgb(255, 0, 0)"],
      [required, "rgb(0, 0, 255)"]
    ]);
    assert.equal(await page.locator("vite-error-overlay").count(), 0);
    assert.deepEqual(errors, []);
  } catch (cause) {
    throw new Error(
      ["Default Vite dev factory check failed", ...errors].join("\n"),
      { cause }
    );
  } finally {
    await server.close();
  }
}

export async function assertConsumerBrowser(
  consumerRoot: string,
  linker: "npm" | "pnp"
): Promise<void> {
  const executablePath = process.env.MINCHO_BROWSER_BINARY;
  if (!executablePath) return;

  const { chromium } = await import("playwright");
  const browser = await chromium.launch({
    executablePath,
    args: ["--no-sandbox"]
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 }
    });
    const app = join(consumerRoot, "fixture", "theme-ui-react", "dist-browser");
    await page.setContent('<div id="root"></div>');
    await page.addStyleTag({ path: join(app, "app.css") });
    await page.addScriptTag({ path: join(app, "app.js") });
    await page.locator("#ratioOmitted").waitFor({ state: "attached" });

    const read = (id: string) =>
      page.locator(`#${id}`).evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          padding: [style.paddingLeft, style.paddingRight],
          color: style.color,
          opacity: style.opacity,
          ratio: style.aspectRatio,
          width: style.width
        };
      });
    const primary = "rgb(51, 51, 238)";
    const secondary = "rgb(17, 17, 153)";
    for (const [id, left] of [
      ["keyBefore", "8px"],
      ["keyAfter", "8px"],
      ["keyBeforeCss", "16px"],
      ["keyAfterCss", "16px"]
    ] as const) {
      const computed = await read(id);
      assert.equal(computed.color, primary, id);
      assert.deepEqual(computed.padding, [left, "8px"], id);
    }
    for (const [id, width, opacity] of [
      ["defaultStyle", "12px", "0.5"],
      ["emptyStyle", "12px", "1"],
      ["callerStyle", "24px", "0.75"]
    ] as const) {
      const computed = await read(id);
      assert.equal(computed.width, width, id);
      assert.equal(computed.opacity, opacity, id);
    }
    for (const [flat, variants, expected] of [
      ["flat16", ["parent", "alone", "before", "beforePx"], ["16px", "8px"]],
      ["flat8", ["after", "reversed"], ["8px", "8px"]],
      ["flat32", ["afterPx"], ["32px", "32px"]]
    ] as const) {
      const { padding } = await read(flat);
      assert.deepEqual(padding, expected, flat);
      for (const variant of variants)
        assert.deepEqual((await read(variant)).padding, padding, variant);
    }

    for (const [id, ratio, width] of [
      ["ratioNumeric", "1.5 / 1", "24px"],
      ["ratioParent", "2 / 1", "36px"],
      ["ratioOmitted", "1.5 / 1", "12px"],
      ["ratioSibling", "3 / 2", "16px"],
      ["ratioDecimal", "1.5 / 1"],
      ["ratioStringFallback", "3 / 2"],
      ["ratioDecimalFallback", "1.5 / 1"],
      ["reactRatio", "1.5 / 1"]
    ] as const) {
      const computed = await read(id);
      assert.equal(computed.ratio, ratio, id);
      if (width) assert.equal(computed.width, width, id);
    }

    for (const wide of [true, false]) {
      await page.setViewportSize({ width: wide ? 1280 : 375, height: 900 });
      assert.deepEqual(
        await page.evaluate(() => [
          matchMedia("(min-width: 64em)").matches,
          CSS.supports("display", "grid"),
          CSS.supports("display", "mincho-unsupported")
        ]),
        [wide, true, false]
      );
      for (const [id, left, right] of [
        ["inline", "16px", "16px"],
        ["grouped", "16px", "16px"],
        ["named", "16px", "16px"],
        ["responsive", "32px", "32px"],
        ["falseQuery", "4px", "4px"],
        ["inlineLast", "32px", "16px"],
        ["groupedLast", "16px", "16px"]
      ] as const) {
        const computed = await read(id);
        assert.deepEqual(
          computed.padding,
          wide ? [left, right] : ["4px", "4px"],
          id
        );
        assert.equal(
          computed.color,
          wide && ["inline", "grouped", "named", "responsive"].includes(id)
            ? primary
            : secondary,
          id
        );
      }
      for (const id of ["hoverInline", "hoverGrouped"]) {
        await page.mouse.move(0, 0);
        assert.equal((await read(id)).color, secondary, id);
        await page.locator(`#${id}`).hover();
        assert.equal((await read(id)).color, wide ? primary : secondary, id);
        await page.mouse.move(0, 0);
        assert.equal((await read(id)).color, secondary, id);
      }
    }
    console.log(
      "[package-contract] Theme UI computed variant order, query and hover branches, and dynamic aspect ratios passed"
    );
    if (linker === "npm") await assertDevFactoryColors(consumerRoot, page);
  } finally {
    await browser.close();
  }
}

/** Optional real-browser check of the mixed installed Squircle fixture. */
export async function assertPackedSquircleBrowser(
  consumerRoot: string
): Promise<void> {
  const executablePath = process.env.MINCHO_BROWSER_BINARY;
  if (!executablePath) return;

  const { chromium } = await import("playwright");
  const browser = await chromium.launch({
    executablePath,
    args: ["--no-sandbox"]
  });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setContent('<div id="first"></div><div id="second"></div>');
    await page.addScriptTag({
      path: join(
        consumerRoot,
        "fixture",
        "modules",
        "squircle-mixed-browser.js"
      )
    });
    const initial = await page.evaluate("window.SquircleMixedFixture.mount()");
    const supportsShape = initial.supportsShape;
    assert.deepEqual(initial, {
      sameCore: true,
      sameAsset: true,
      supportsShape,
      observers: 1,
      active: 2,
      disconnected: 0,
      sheets: supportsShape ? 1 : 0,
      rules: supportsShape ? 1 : 0
    });
    assert.deepEqual(
      await page.evaluate("window.SquircleMixedFixture.unmountFirst()"),
      { ...initial, active: 1 }
    );
    assert.deepEqual(
      await page.evaluate("window.SquircleMixedFixture.unmountSecond()"),
      { ...initial, active: 0, disconnected: 1 }
    );
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
