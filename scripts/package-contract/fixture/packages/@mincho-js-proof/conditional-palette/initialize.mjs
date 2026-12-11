export const palette = { color: "red" };
export const events = [];

export function initialize() {
  events.push("init");
  palette.color = "blue";
}
