// The compiler selects this entry only after proving that no own css survives.
import nativeRuntime from "react/jsx-runtime";

export const Fragment: typeof nativeRuntime.Fragment = nativeRuntime.Fragment;
export const jsx: typeof nativeRuntime.jsx = nativeRuntime.jsx;
export const jsxs: typeof nativeRuntime.jsxs = nativeRuntime.jsxs;
export type { JSX } from "./jsx-namespace.js";
