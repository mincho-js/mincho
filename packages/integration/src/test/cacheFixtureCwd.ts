import { onTestFinished, vi } from "vitest";

// Babel watches its config root's directory entries. Keep other workers' files
// outside that root when a test expects a cache hit between builds.
export function useCacheFixtureCwd(root: string) {
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  onTestFinished(() => cwd.mockRestore());
}
