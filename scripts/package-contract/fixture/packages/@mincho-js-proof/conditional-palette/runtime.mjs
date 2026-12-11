import { events, palette } from "./initialize.mjs";

export function make() {
  events.push("make:" + palette.color);
  return "class-" + palette.color;
}
