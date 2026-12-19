import { style } from "@vanilla-extract/css";
import { current, palette } from "./palette.mjs";

export function chip() {
  return style({ color: palette.color });
}

export function helperChip() {
  return style({ color: current() });
}
