// The compiler selects this entry only after proving that no own css survives.
import nativeRuntime from "react/jsx-runtime";

export const Fragment: typeof import("react/jsx-runtime").Fragment =
  nativeRuntime.Fragment;
export const jsx: typeof import("react/jsx-runtime").jsx = nativeRuntime.jsx;
export const jsxs: typeof import("react/jsx-runtime").jsxs = nativeRuntime.jsxs;
export type { JSX } from "./jsx-namespace.js";
