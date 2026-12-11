import { numberWithUnit } from "../numericUnits.js";
import { initTransformContext } from "../transform-object/index.js";
import type {
  TransformContext,
  CSSRuleExistValue
} from "../transform-object/index.js";
import { createLiteralScanner } from "./css-literals.js";

// == Interface ================================================================
const LITERAL_PROPERTY_REFERENCE_REGEX = /^@[\w\-_]+$/;
const PROPERTY_REFERENCE_REGEX = /\B@[\w\-_]+/g;

export type ReferenceValue = CSSRuleExistValue | ReferenceValue[];

export interface ReferenceContext extends TransformContext {
  referenceProperties?: ReadonlyMap<string, string>;
}

export function replacePropertyReference(
  value: ReferenceValue,
  context: ReferenceContext
): ReferenceValue {
  if (Array.isArray(value)) {
    return value.map((item) => replacePropertyReference(item, context));
  }
  if (typeof value !== "string") return value;
  if (LITERAL_PROPERTY_REFERENCE_REGEX.test(value)) {
    return getReplacement(value, context);
  }

  return replaceInlineReferences(value, (matched) => {
    const result = getReplacement(matched, context);
    if (typeof result === "object") return JSON.stringify(result);
    // A whole reference keeps its number for the destination declaration.
    // Inside text this is the last point where the source property is known.
    if (typeof result === "number") {
      const key = matched.slice(1);
      const property = context.referenceProperties?.get(key) ?? key;
      return String(numberWithUnit(property, result));
    }
    return String(result);
  });
}

function replaceInlineReferences(
  value: string,
  resolve: (reference: string) => string
) {
  if (!value.includes("@")) return value;
  const literalEnd = createLiteralScanner(value);
  return value.replace(PROPERTY_REFERENCE_REGEX, (match, offset: number) =>
    literalEnd(offset) > offset ? match : resolve(match)
  );
}

function getReplacement(
  reference: string,
  context: ReferenceContext
): ReferenceValue {
  const withoutPrefix = reference.substring(1);
  if (isPropertyKeyExist(withoutPrefix, context)) {
    const target = context.propertyReference[withoutPrefix];
    return replacePropertyReference(target as CSSRuleExistValue, context);
  } else {
    throw new Error(`Property reference not found: ${reference}`);
  }
}

function isPropertyKeyExist(
  key: string,
  context: TransformContext
): key is keyof typeof context.propertyReference {
  return key in context.propertyReference;
}

// == Tests ====================================================================
// Ignore errors when compiling to CommonJS.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
if (import.meta.vitest) {
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
  const { describe, it, expect } = import.meta.vitest;

  describe.concurrent("propertyReference", () => {
    it("Not used", () => {
      expect(
        replacePropertyReference("50px", {
          ...initTransformContext
        })
      ).toBe("50px");
    });

    it("No reference value", () => {
      expect(() =>
        replacePropertyReference("@width", {
          ...initTransformContext
        })
      ).toThrowError("Property reference not found: @width");
    });

    it("One reference value", () => {
      expect(
        replacePropertyReference("@width", {
          ...initTransformContext,
          propertyReference: {
            width: "50px"
          }
        })
      ).toBe("50px");
    });

    it("One reference with literal type", () => {
      // Number
      expect(
        replacePropertyReference("@width", {
          ...initTransformContext,
          propertyReference: {
            width: 10
          }
        })
      ).toBe(10);

      // Array
      expect(
        replacePropertyReference("@width", {
          ...initTransformContext,
          propertyReference: {
            width: [1, 2]
          }
        })
      ).toStrictEqual([1, 2]);
    });

    it("With complex string", () => {
      expect(
        replacePropertyReference("calc(@width / 2)", {
          ...initTransformContext,
          propertyReference: {
            width: "50px"
          }
        })
      ).toBe("calc(50px / 2)");
    });

    it("keeps literal references in URLs and quoted text", () => {
      const context = {
        ...initTransformContext,
        propertyReference: { width: 8 }
      };
      const url = String.raw`UrL(/assets/\)@width.svg?label=@logo)`;
      const text = String.raw`"say \"@width\"" 'it\'s @width'`;
      expect(replacePropertyReference(`${url} calc(@width / 2)`, context)).toBe(
        `${url} calc(8px / 2)`
      );
      expect(replacePropertyReference(`${text} @width`, context)).toBe(
        `${text} 8px`
      );
    });

    it("reports missing references outside literals", () => {
      expect(() =>
        replacePropertyReference(
          'url(/@asset) "@label" calc(@missing / 2)',
          initTransformContext
        )
      ).toThrowError("Property reference not found: @missing");
    });

    it("With multiple", () => {
      expect(
        replacePropertyReference("calc(@width + @height)", {
          ...initTransformContext,
          propertyReference: {
            width: "50px",
            height: "100px"
          }
        })
      ).toBe("calc(50px + 100px)");
    });

    it("With multiple, but not exist value", () => {
      expect(() =>
        replacePropertyReference("calc(@width + @height)", {
          ...initTransformContext,
          propertyReference: {
            width: "50px"
          }
        })
      ).toThrowError("Property reference not found: @height");

      expect(() =>
        replacePropertyReference("calc(@width + @height)", {
          ...initTransformContext,
          propertyReference: {
            height: "100px"
          }
        })
      ).toThrowError("Property reference not found: @width");
    });

    it("With recursive", () => {
      expect(
        replacePropertyReference("calc(@width + @height)", {
          ...initTransformContext,
          propertyReference: {
            width: "50px",
            height: "@width"
          }
        })
      ).toBe("calc(50px + 50px)");

      expect(
        replacePropertyReference("@height", {
          ...initTransformContext,
          propertyReference: {
            width: "50px",
            height: ["@width", "@width"]
          }
        })
      ).toStrictEqual(["50px", "50px"]);
    });
  });
}
