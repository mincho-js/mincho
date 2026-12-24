import { hstack } from "@mincho-js/css/layout";
import { selectors } from "@mincho-js/css/selectors";
import { selectors as rootSelectors } from "@mincho-js/css";
import { normalizeStack } from "@mincho-js/css/layout/core";
import type { ComponentPropsWithRef } from "react";
import { HStack, type BoxProps, type ItemProps } from "@mincho-js/react/layout";
import { squircle } from "@mincho-js/css/squircle";
import { getSquirclePath } from "@mincho-js/css/squircle/core";
import * as squircleReact from "@mincho-js/react/squircle";

const squircleAnchor: squircleReact.SquircleMaskProps<"a"> = {
  as: "a",
  href: "/",
  radius: 16
};
const invalidSquircle: squircleReact.SquircleMaskProps<"button"> = {
  as: "button",
  // @ts-expect-error the selected target determines the allowed attributes
  href: "/"
};
void [
  squircle,
  getSquirclePath,
  squircleReact.SquircleMask,
  squircleAnchor,
  invalidSquircle
];

const anchor: BoxProps<"a"> = { as: "a", href: "/", width: 100 };
void [hstack, normalizeStack, HStack, anchor];

declare const Link: (
  props: ComponentPropsWithRef<"a"> & { to: string }
) => import("react").ReactElement;
const custom: ItemProps<typeof Link> = { as: Link, to: "/", width: 100 };
// @ts-expect-error the chosen target requires to
const missing: ItemProps<typeof Link> = { as: Link };
void [custom, missing];

const condition: selectors.Condition = rootSelectors.first();
const selector: string = selectors.children(".list", ".item", condition);
void selector;

// Both independent entries and legacy paths expose the same layout contract.
import { normalizeStack as independentNormalizeStack } from "@mincho-js/layout";
import { normalizeStack as independentCoreNormalizeStack } from "@mincho-js/layout/core";
import { hstack as independentHStackPattern } from "@mincho-js/layout/css";
import {
  HStack as IndependentHStack,
  type BoxProps as IndependentBoxProps
} from "@mincho-js/layout/react";

const independentBox: IndependentBoxProps<"a"> = {
  as: "a",
  href: "/",
  width: 100
};
void [
  independentNormalizeStack,
  independentCoreNormalizeStack,
  independentHStackPattern,
  IndependentHStack,
  independentBox
];
