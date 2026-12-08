// @ts-check

const { defineConfig } = require("@yarnpkg/types");
const {
  ensureDependencyConsistency,
  enforceWorkspaceDependenciesWhenPossible,
  enforcePeerDependencyPresence
} = require("yarn-constraints-rules");

module.exports = defineConfig({
  constraints: async (ctx) => {
    // The scoped preset requires the automatic JSX runtime. The classic adapter
    // supports earlier React versions. Keep all other peer comparisons intact.
    /** @param {ReturnType<typeof ctx.Yarn.dependencies>[number]} dep */
    const scopedReactPeer = (dep) =>
      (dep.workspace.ident === "@mincho-js/preset-theme-ui-react" ||
        dep.workspace.ident === "@mincho-js/preset-tailwind-react") &&
      dep.type === "peerDependencies" &&
      dep.ident === "react";
    /** @type {typeof ctx.Yarn.dependencies} */
    const dependencies = (filter) =>
      ctx.Yarn.dependencies(filter).filter((dep) => !scopedReactPeer(dep));
    for (const dep of ctx.Yarn.dependencies({
      ident: "react",
      type: "peerDependencies"
    })) {
      if (scopedReactPeer(dep)) dep.update(">=16.14.0");
    }
    ensureDependencyConsistency(
      { Yarn: { ...ctx.Yarn, dependencies } },
      {
        workspace: {
          dependencies: true,
          devDependencies: true,
          peerDependencies: true
        },
        external: {
          dependencies: false,
          devDependencies: false,
          peerDependencies: true
        }
      }
    );
    enforceWorkspaceDependenciesWhenPossible(ctx);
    enforcePeerDependencyPresence(ctx);
  }
});
