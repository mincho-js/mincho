// The compiler selects this entry only after proving that no own css survives.
import nativeRuntime from "react/jsx-dev-runtime";

export const Fragment: typeof import("react/jsx-dev-runtime").Fragment =
  nativeRuntime.Fragment;
export const jsxDEV: typeof import("react/jsx-dev-runtime").jsxDEV =
  nativeRuntime.jsxDEV;
export type { JSX } from "./jsx-namespace.js";
