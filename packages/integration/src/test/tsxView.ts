import type { OnLoadResult } from "esbuild";

export function tsxView(contents: string): OnLoadResult {
  return {
    contents,
    loader: "tsx"
  };
}
