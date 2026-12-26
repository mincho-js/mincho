import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertConsumerBrowser,
  assertPackedSquircleBrowser
} from "./browser.js";
import { assertBuildArtifacts } from "./artifacts.js";
import { installedPackageDirectory } from "./artifact-sources.js";
import { reportCssSizes } from "./css-sizes.js";
import { packFixturePackages } from "./fixture-packages.js";
import { packRealProducerPackages } from "./real-producers.js";
import { assertRealBuildArtifacts } from "./real-artifacts.js";
import { assertInstalledPackageContract } from "./installed-package-contract.js";
import { runCommand } from "./process.js";
import { assertVerifierFailurePaths } from "./verifier-failures.js";
import { collectWorkspaceClosure, packWorkspaceClosure } from "./workspace.js";

const scriptRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptRoot, "..", "..");

async function writeConsumerManifest(
  consumerRoot: string,
  archives: readonly {
    readonly archivePath: string;
    readonly manifest: { readonly name: string };
  }[]
): Promise<void> {
  const packedResolutions = Object.fromEntries(
    archives.map((archive) => [
      archive.manifest.name,
      `file:${archive.archivePath}`
    ])
  );

  const dependencies = { ...packedResolutions };
  Object.assign(dependencies, {
    "@babel/core": "7.29.7",
    "@vanilla-extract/css": "1.21.3",
    "@vanilla-extract/integration": "8.0.11",
    "@vanilla-extract/dynamic": "2.1.5",
    "@vanilla-extract/recipes": "0.5.7",
    "@vanilla-extract/sprinkles": "1.7.1",
    "@vanilla-extract/vite-plugin": "5.2.6",
    esbuild: "0.28.2",
    react: "19.3.1",
    "react-dom": "19.3.1",
    "react-server-dom-webpack": "19.3.1",
    webpack: "5.112.2",
    vite: "7.3.7"
  });
  await writeFile(
    join(consumerRoot, "package.json"),
    `${JSON.stringify(
      {
        name: "mincho-package-contract",
        private: true,
        type: "module",
        packageManager: "yarn@4.18.1",
        dependencies,
        // Yarn resolves transitive semver descriptors separately from root file
        // dependencies. Keep the complete test closure on these exact tarballs.
        resolutions: {
          ...packedResolutions,
          "@vanilla-extract/integration": "8.0.11"
        },
        overrides: {
          "@vanilla-extract/integration": "$@vanilla-extract/integration"
        },
        devDependencies: {
          typescript: "5.9.3",
          "@types/node": "26.6.6",
          "@types/react": "19.3.0"
        }
      },
      null,
      2
    )}\n`
  );
}

async function main(): Promise<void> {
  assertVerifierFailurePaths();

  const tempRoot = await mkdtemp(join(tmpdir(), "mincho-package-contract-"));
  console.log(`[package-contract] temp isolation: ${tempRoot}`);

  try {
    const workspaces = await collectWorkspaceClosure(repoRoot);
    const packed = [
      ...(await packWorkspaceClosure(repoRoot, tempRoot, workspaces)),
      ...(await packFixturePackages(scriptRoot, tempRoot)),
      ...(await packRealProducerPackages(tempRoot))
    ];

    console.log(
      `[package-contract] packed packages: ${packed.map((entry) => entry.manifest.name).join(", ")}`
    );

    for (const linker of ["npm", "pnp"] as const) {
      const consumerRoot = join(tempRoot, linker);
      await mkdir(consumerRoot);
      await writeConsumerManifest(consumerRoot, packed);
      await cp(join(scriptRoot, "fixture"), join(consumerRoot, "fixture"), {
        recursive: true
      });
      await cp(
        join(repoRoot, "scripts", "benchmark-css"),
        join(consumerRoot, "fixture", "css-bundling"),
        {
          recursive: true
        }
      );

      for (const name of [
        "vanilla-extract",
        "extract-calls",
        "extract-calls-commonjs",
        "commonjs-conditions"
      ]) {
        await cp(
          join(repoRoot, "packages/integration/src/__fixtures__", name),
          join(consumerRoot, "fixture/extraction", name),
          { recursive: true }
        );
      }

      const yarnPath = join(repoRoot, ".yarn", "releases", "yarn-4.18.1.cjs");

      if (linker === "pnp") {
        await writeFile(
          join(consumerRoot, ".yarnrc.yml"),
          [
            "nodeLinker: pnp",
            "pnpMode: strict",
            "pnpFallbackMode: none",
            "enableGlobalCache: false",
            "enableScripts: false",
            ""
          ].join("\n")
        );
        await runCommand({
          command: "node",
          args: [yarnPath, "install"],
          cwd: consumerRoot,
          env: { YARN_ENABLE_IMMUTABLE_INSTALLS: "false" }
        });
      } else
        await runCommand({
          command: "npm",
          args: ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
          cwd: consumerRoot,
          artifactPath: join(consumerRoot, "node_modules")
        });

      await assertInstalledPackageContract({ consumerRoot, packed, repoRoot });

      const runNode = (
        args: readonly string[],
        artifactPath: string,
        reportOutput = false
      ) =>
        runCommand({
          command: "node",
          args: linker === "pnp" ? [yarnPath, "node", ...args] : args,
          cwd: consumerRoot,
          artifactPath,
          reportOutput
        });

      await runNode(
        ["fixture/modules/package-graph.mjs"],
        join(consumerRoot, "fixture", "modules")
      );
      await runNode(
        ["fixture/modules/package-graph-worker.mjs"],
        join(consumerRoot, "fixture", "modules")
      );
      await runNode(
        ["fixture/modules/library-css.mjs"],
        join(consumerRoot, "fixture", "modules")
      );
      await runNode(
        ["fixture/modules/runtime.mjs"],
        join(consumerRoot, "fixture", "modules")
      );
      await runNode(
        ["fixture/modules/theme-ui.mjs"],
        join(consumerRoot, "fixture", "theme-ui"),
        true
      );
      await runNode(
        ["fixture/modules/theme-ui-react.mjs"],
        join(consumerRoot, "fixture", "theme-ui-react"),
        true
      );
      await assertConsumerBrowser(consumerRoot, linker);
      await runNode(
        ["fixture/modules/tailwind.mjs"],
        join(consumerRoot, "fixture", "tailwind"),
        true
      );
      await runNode(
        ["fixture/modules/tailwind-react.mjs"],
        join(consumerRoot, "fixture", "tailwind-react"),
        true
      );
      await runNode(
        ["fixture/modules/define-rules-language-service.mjs"],
        join(consumerRoot, "fixture", "modules"),
        true
      );
      await runNode(
        [
          "fixture/modules/styled-recipe-docs.mjs",
          join(
            repoRoot,
            "site/src/content",
            linker === "npm" ? "" : "ko",
            "styled.mdx"
          )
        ],
        join(consumerRoot, "fixture", "modules", "styled-recipe-docs"),
        true
      );
      await runNode(
        ["fixture/modules/squircle.mjs"],
        join(consumerRoot, "fixture", "modules")
      );
      await assertPackedSquircleBrowser(consumerRoot);
      await runNode(
        ["fixture/modules/selectors.mjs"],
        join(consumerRoot, "fixture", "modules")
      );
      await runNode(
        ["fixture/modules/extraction.mjs"],
        join(consumerRoot, "fixture", "extraction")
      );
      const standalone = "fixture/modules/standalone-babel.mjs";
      for (const args of [
        ["--conditions=palette-test", standalone],
        [standalone, "default"],
        ["--trace-deprecation", standalone, "default"],
        ["--trace-uncaught", standalone, "default"]
      ])
        await runNode(args, join(consumerRoot, "fixture", "modules"));
      await runNode(
        ["fixture/modules/esbuild-selection.mjs"],
        join(consumerRoot, "fixture", "modules")
      );
      await runNode(
        ["fixture/modules/imported-initializer.mjs"],
        join(consumerRoot, "fixture", "modules")
      );
      // Build once and load each condition's CJS in its own stock Node process.
      if (linker === "npm") {
        const root = await mkdtemp(
          join(consumerRoot, "provider-initialization-")
        );
        try {
          for (const action of [
            "build",
            "esm",
            "commonjs",
            "api",
            "watch",
            "client",
            "ssr-bundled",
            "ssr-external"
          ])
            await runNode(
              ["fixture/modules/provider-initialization.mjs", action, root],
              root
            );
        } finally {
          if (process.env.MINCHO_KEEP_PACKAGE_CONTRACT !== "1") {
            await rm(root, { recursive: true, force: true });
          }
        }
      }
      await runNode(
        ["fixture/modules/compiler-execution.mjs"],
        join(consumerRoot, "fixture", "modules")
      );
      await runNode(
        ["fixture/modules/guarded-evaluation.mjs"],
        join(consumerRoot, "fixture", "modules")
      );
      await runNode(
        ["fixture/modules/persistent-cache.mjs"],
        join(consumerRoot, "fixture", "modules")
      );
      await runNode(
        ["fixture/modules/runtime-treeshaking.mjs"],
        join(consumerRoot, "fixture", "modules"),
        true
      );
      await runNode(
        ["fixture/modules/styled-flatten.mjs"],
        join(consumerRoot, "fixture", "modules"),
        true
      );
      await runNode(
        ["fixture/modules/ssr-resources.mjs"],
        join(consumerRoot, "fixture", "modules", "ssr-resources"),
        true
      );
      await runNode(
        ["fixture/modules/themes-browser.mjs"],
        join(consumerRoot, "fixture", "modules", "themes-browser"),
        true
      );
      await runNode(
        ["fixture/modules/runtime-codegen.mjs"],
        join(consumerRoot, "fixture", "modules"),
        true
      );
      await runNode(
        ["fixture/modules/compiler-classes.mjs"],
        join(consumerRoot, "fixture", "modules", "compiler-classes"),
        true
      );

      for (const args of [
        ["--profile", "atoms"],
        ["--profile", "gates", "--format", "cjs"],
        ["--profile", "all"],
        ["--profile", "off", "--format", "cjs"],
        ["--profile", "all", "--bundler", "vite", "--workers", "1", "--cache"],
        ["--profile", "all", "--bundler", "vite", "--format", "cjs", "--cache"]
      ]) {
        await runNode(
          ["fixture/modules/atomic-runtime.mjs", ...args],
          join(consumerRoot, "fixture", "modules", "atomic-runtime"),
          true
        );
      }

      await runNode(
        ["fixture/modules/compilation-benchmark.mjs"],
        join(consumerRoot, "fixture", "modules"),
        true
      );

      for (const args of [
        ["--scenario", "variants", "--workers", "1"],
        ["--scenario", "variants", "--format", "cjs"],
        ["--scenario", "tokens"],
        ["--scenario", "keyframes"],
        ["--scenario", "conditional"],
        ["--browser"]
      ]) {
        await runNode(
          [
            "fixture/modules/component-systems.mjs",
            "--profile",
            "all",
            ...args
          ],
          join(consumerRoot, "fixture", "modules", "component-systems"),
          true
        );
      }

      await runNode(
        ["fixture/modules/css-bundling.mjs"],
        join(consumerRoot, "fixture", "modules", "css-bundling-output"),
        true
      );
      await runNode(
        [
          join(
            installedPackageDirectory(consumerRoot, "typescript"),
            "bin",
            "tsc"
          ),
          "--project",
          "fixture/modules/tsconfig.json"
        ],
        join(consumerRoot, "fixture", "modules")
      );
      console.log(
        `[package-contract] ${linker}: ESM/CJS imports and strict declarations passed`
      );

      await runNode(
        [
          join(
            installedPackageDirectory(consumerRoot, "typescript"),
            "bin",
            "tsc"
          ),
          "--project",
          "fixture/modules/tsconfig.layout-node10.json"
        ],
        join(consumerRoot, "fixture", "modules")
      );

      for (const minified of [false, true]) {
        const output = minified ? "dist-minified" : "dist";
        await runNode(
          [
            join(
              installedPackageDirectory(consumerRoot, "vite"),
              "bin",
              "vite.js"
            ),
            "build",
            "--config",
            "fixture/vite/vite.config.ts",
            ...(minified ? ["--minify", "esbuild"] : [])
          ],
          join(consumerRoot, "fixture", "vite", output)
        );
        await runNode(
          ["fixture/esbuild/build.mjs", ...(minified ? ["--minify"] : [])],
          join(consumerRoot, "fixture", "esbuild", output)
        );
        console.log(
          `[package-contract] ${linker}: Vite/esbuild ${output} passed`
        );
      }

      await assertBuildArtifacts({ consumerRoot });
      console.log("[package-contract] artifact assertions: passed");
      await reportCssSizes(consumerRoot);
      await runNode(
        ["fixture/real/build.mjs"],
        join(consumerRoot, "fixture", "real")
      );
      await assertRealBuildArtifacts(consumerRoot);
      await runNode(
        ["fixture/real/cjs-worker.mjs"],
        join(consumerRoot, "fixture", "real", "dist-vite-cjs-plugin")
      );
    }
  } finally {
    if (process.env.MINCHO_KEEP_PACKAGE_CONTRACT !== "1") {
      await rm(tempRoot, { force: true, recursive: true });
    }
  }
}

void main();
