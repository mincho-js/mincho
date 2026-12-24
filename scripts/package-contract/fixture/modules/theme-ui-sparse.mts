import { defineRules } from "@mincho-js/css";
import { themeSpec } from "@mincho-js/theme-ui";

const sparsePoints = [
  "40em",
  undefined,
  "64em"
] as const satisfies import("@mincho-js/theme-ui").Breakpoints;
const sparseSpace = [
  0,
  undefined,
  8
] as const satisfies import("@mincho-js/theme-ui").Scale<number>;
const sparseSource = {
  space: sparseSpace,
  breakpoints: sparsePoints
} satisfies import("@mincho-js/theme-ui").Theme;
const sparseSpec = themeSpec({}, sparseSource.breakpoints);
const present = { sm: true, lg: true } satisfies Record<
  keyof typeof sparseSpec.conditions,
  true
>;
sparseSpec.conditions satisfies Record<
  keyof typeof present,
  { "@media": string }
>;

declare const maybePoints: readonly [string, string?];
const maybe = themeSpec({}, maybePoints).conditions;
maybe.sm["@media"] satisfies string;
maybe.md?.["@media"] satisfies string | undefined;
// @ts-expect-error The optional position may be absent.
maybe.md["@media"];

const sparseDefinition = defineRules(sparseSpec);
sparseDefinition.css({ _lg: { width: 12 } });
sparseDefinition.css(() => ({ _lg: { width: 12 } }));
// @ts-expect-error The omitted middle breakpoint has no condition.
sparseDefinition.css({ _md: { width: 12 } });
