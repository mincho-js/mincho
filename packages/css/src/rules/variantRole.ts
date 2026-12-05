import {
  variantRecipeSerializers,
  type OwnDataReceipt
} from "./variantRoleRegistry.js";
import { addFunctionSerializer } from "@vanilla-extract/css/functionSerializer";
import type { createRuntimeFn } from "./createRuntimeFn.js";
import type {
  ComplexPropDefinitions,
  PatternResult,
  PropTarget,
  RuntimeFn,
  Serializable,
  VariantGroups
} from "./types.js";

export function createSerializedVariant<
  Variants extends VariantGroups,
  Props extends ComplexPropDefinitions<PropTarget | undefined>
>(
  config: Omit<PatternResult<Variants, Props>, "propVars">,
  propVars: PatternResult<Variants, Props>["propVars"],
  construct: typeof createRuntimeFn
): RuntimeFn<Variants, Props> {
  const recipe = {
    importPath: "@mincho-js/css/rules/createRuntimeFn",
    importName: "createCompiledRuntimeFn",
    args: [config as Serializable & object, propVars] as const
  };
  const callable = construct<Variants, Props>({ ...config, propVars });
  return addFunctionSerializer(
    noteVariantRecipeSerializer(callable, recipe),
    recipe
  );
}

const ordinaryFunctionPrototype = Function.prototype;
const ordinaryObjectPrototype = Object.prototype;

function snapshotRecipeArgs(args: readonly [object, object]): OwnDataReceipt[] {
  // These are the three containers allocated by the recipe factory itself.
  // In particular, compat may hand through authored defaults/compound
  // selections, so never reflect on the object behind a property value.
  return [args, args[0], args[1]].map((object) => ({
    object,
    prototype: Object.getPrototypeOf(object) as object | null,
    own: Reflect.ownKeys(object).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(object, key)!
    ])
  }));
}

function matchesRecipeArgs(receipts: OwnDataReceipt[]): boolean {
  return receipts.every(({ object, prototype, own }) => {
    if (Object.getPrototypeOf(object) !== prototype) return false;
    const keys = Reflect.ownKeys(object);
    return (
      keys.length === own.length &&
      own.every(([key, original], index) => {
        if (key !== keys[index]) return false;
        const current = Object.getOwnPropertyDescriptor(object, key);
        return Boolean(
          current &&
          Object.prototype.hasOwnProperty.call(current, "value") &&
          current.enumerable === original.enumerable &&
          Object.is(current.value, original.value)
        );
      })
    );
  });
}

// The Vanilla recipe is non-enumerable but its descriptor cannot establish
// the callable's role. Branded identity alone would also mistake a caller's
// replacement serializer for the original one.
function noteVariantRecipeSerializer<T extends object>(
  callable: T,
  recipe: { args: readonly [object, object] }
): T {
  const args = recipe.args;
  variantRecipeSerializers.set(callable, {
    recipe,
    args,
    isStock: (current) => internalIsStockVariantRecipe(callable, current),
    receipt: snapshotRecipeArgs(args)
  });
  return callable;
}

const alternateSerializer = "__function_serializer__";

/** @internal Reserved for compiler-generated implicit class merging. */
function internalIsStockVariantRecipe(
  callable: object,
  recipe: unknown
): boolean {
  const original = variantRecipeSerializers.get(callable);
  if (!original || recipe !== original.recipe) return false;
  // Vanilla prefers the newer serializer property. Do not read it, or
  // classify a function with a custom prototype where it could be inherited.
  if (
    Object.getPrototypeOf(callable) !== ordinaryFunctionPrototype ||
    Object.getPrototypeOf(ordinaryFunctionPrototype) !==
      ordinaryObjectPrototype ||
    Object.getOwnPropertyDescriptor(callable, alternateSerializer) ||
    Object.getOwnPropertyDescriptor(
      ordinaryFunctionPrototype,
      alternateSerializer
    ) ||
    Object.getOwnPropertyDescriptor(
      ordinaryObjectPrototype,
      alternateSerializer
    )
  )
    return false;

  const own = (key: string) =>
    Object.getOwnPropertyDescriptor(original.recipe, key)?.value;
  return (
    own("importPath") === "@mincho-js/css/rules/createRuntimeFn" &&
    own("importName") === "createCompiledRuntimeFn" &&
    own("args") === original.args &&
    matchesRecipeArgs(original.receipt)
  );
}

/** @internal Compiler-created implicit class merge selection, never an author export. */
export function prepareImplicitCxRole(candidate: unknown): {
  readonly value: object | null;
} {
  if (typeof candidate !== "function") return { value: null };
  const issued = variantRecipeSerializers.get(candidate);
  // Read own data at materialization: a host may install its serializer after
  // selection. Vanilla gives the preferred descriptor precedence on any callable.
  return {
    get value() {
      if (
        Object.getOwnPropertyDescriptor(candidate, alternateSerializer)?.value
      )
        return candidate;
      const recipe: unknown = Object.getOwnPropertyDescriptor(
        candidate,
        "__recipe__"
      )?.value;
      if (!recipe) return null;
      return issued &&
        (issued.isStock?.(recipe) ??
          internalIsStockVariantRecipe(candidate, recipe))
        ? null
        : candidate;
    }
  };
}
