import { style } from "@vanilla-extract/css";
import { palette } from "./palette.mjs";

export function chip() {
  return style({ color: palette.color });
}
