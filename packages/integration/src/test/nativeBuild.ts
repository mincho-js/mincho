import esbuild from "esbuild";
import { onTestFinished, vi } from "vitest";

// Count real compilations at the SDK boundary without injecting an opaque
// build wrapper into the API under test.
vi.mock("esbuild", async (importOriginal) => {
  const sdk = await importOriginal<{ default: typeof esbuild }>();
  return {
    ...sdk,
    default: { ...sdk.default, build: vi.fn(sdk.default.build) }
  };
});

export function countNativeBuilds() {
  const build = vi.mocked(esbuild.build).mockClear();
  onTestFinished(() => {
    build.mockReset();
  });
  return build;
}

export async function originalBuild() {
  return (await vi.importActual<{ default: typeof esbuild }>("esbuild")).default
    .build;
}
