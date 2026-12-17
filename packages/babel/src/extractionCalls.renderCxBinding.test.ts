import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { analyzeExtractCalls } from "./extractionCalls/analysis.js";

const owner = `
  import { cx as merge, rules, unused } from "preset";
  import { cx as other } from "unregistered";
  const recipe = rules({});
`;
const render = `export const Box = x =>
  <div className={merge(recipe(), x)}><i css={x} /></div>;`;

function prepare(body: string, producer: string | null) {
  const flow = analyzeExtractCalls({
    source: owner + body,
    filename: "/app/view.tsx",
    root: "/app",
    jsx: true,
    extractCalls: { preset: ["cx", "rules", "unused"] }
  });
  const selected = "/runtime/preset";
  const slots: string[] = [];
  let step = flow.next();
  while (!step.done) {
    const request = step.value;
    if (request.kind === "resolve") {
      const scope =
        request.purpose === "consumer-runtime" ? "/runtime/" : "/author/";
      step = flow.next(scope + request.source);
    } else if (request.kind === "load" && request.bindingSlotsOnly) {
      slots.push(request.id);
      const source =
        request.id === selected
          ? 'export { merger as cx } from "provider"; export const unused = 1;'
          : producer;
      step = flow.next(
        source && {
          source,
          sourceHash: createHash("sha256").update(source).digest("hex"),
          version: "1",
          watchFiles: [request.id + ".watch"]
        }
      );
    } else step = flow.next(null);
  }
  return {
    slots,
    stable: step.value.exportOrigins?.[selected]?.stableNamedBindings ?? [],
    watches: step.value.dependencies
  };
}

it.each([
  ["export const merger = (...xs) => xs.join(' ');", ["cx"]],
  ["export const { cx: merger } = defineRules({});", ["cx"]],
  ["const { cx: merger } = defineRules({}); export { merger };", ["cx"]],
  ["export let { cx: merger } = defineRules({});", []],
  [
    "export let merger = first; export function set(next) { merger = next; }",
    []
  ],
  [null, []]
] as const)(
  "checks the selected producer %s for a retained recipe merger",
  (producer, stable) => {
    const result = prepare(render, producer);
    expect(result.slots).toEqual(["/runtime/preset", "/runtime/provider"]);
    expect(result.stable).toEqual(stable);
    if (producer) expect(result.watches).toContain("/runtime/provider.watch");
  }
);

it("requests a registered named cx used through a dynamic css value", () => {
  const result = prepare(
    `export function Box(x) {
    const classes = merge(x); return <div css={classes} />;
  }`,
    "export const merger = x => x;"
  );
  expect(result.stable).toEqual(["cx"]);
});

it.each([
  "export const Box = x => <div className={merge(recipe(), x)} />;",
  "export const Box = x => <div css={x} className={merge(x)} />;",
  "export const Box = x => <div css={x} className={merge(x(), x)} />;",
  "export const Box = x => <div css={x} className={other(recipe(), x)} />;",
  'export const Box = x => <div css={merge("static")} title={merge(x)} />;'
])("skips binding slots for ordinary uses in %s", (body) => {
  expect(prepare(body, "export const merger = x => x;").slots).toEqual([]);
});
