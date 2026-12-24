import type {
  NonNullableString,
  CSSProperties,
  CSSRule,
  CSSPropertiesWithVars,
  AtRulesKeywords,
  ToplevelSelectors
} from "@mincho-js/transform-to-vanilla";
import type {
  DefineRulesConditionAliasKey,
  DefineRulesConditions,
  NormalizedCondition
} from "./conditions.js";
export type DefineRulesEmptyConditions = Record<never, never>;
export type {
  DefineRulesCondition,
  DefineRulesConditionAliasKey,
  DefineRulesConditions
} from "./conditions.js";

type CSSPropertiesKeys = keyof CSSProperties;

type DefineRulesValueResolver<
  Out = CSSPropertiesWithVars | undefined,
  Arg = unknown
> = {
  bivarianceHack(arg: Arg): Out;
}["bivarianceHack"];

type DefineRulesCssProperties = {
  [Property in CSSPropertiesKeys]?: DefineRulesCssPropertiesValue<
    CSSProperties[Property]
  >;
};
type DefineRulesCssPropertiesValue<Value> =
  | ReadonlyArray<Value>
  | Record<string, Value | CSSPropertiesWithVars>
  | DefineRulesValueResolver<Value>
  | true
  | false;

type DefineRulesCustomProperties = Partial<
  Record<
    Exclude<NonNullableString, CSSPropertiesKeys>,
    Record<string, CSSPropertiesWithVars> | DefineRulesValueResolver
  >
>;
export type DefineRulesProperties =
  DefineRulesCssProperties | DefineRulesCustomProperties;

export interface DefineRulesPropertyValuesEntry<
  Source = unknown,
  Property extends CSSPropertiesKeys = CSSPropertiesKeys
> {
  source: Source;
  properties: readonly Property[];
  condition?: never;
}

export type DefineRulesPropertyValuesEntries =
  readonly DefineRulesPropertyValuesEntry[];

export type DefineRulesPropertyValuesResult<
  Entries extends DefineRulesPropertyValuesEntries
> = ResolveDefineRulesPropertyValuesResult<Entries>;

type ResolveDefineRulesPropertyValuesResult<
  Entries extends DefineRulesPropertyValuesEntries,
  Result extends object = Record<never, never>
> = Entries extends readonly []
  ? Simplify<Result>
  : Entries extends readonly [
        infer Entry extends DefineRulesPropertyValuesEntry,
        ...infer Rest extends DefineRulesPropertyValuesEntries
      ]
    ? ResolveDefineRulesPropertyValuesResult<
        Rest,
        MergeDefineRulesPropertyValuesEntry<Result, Entry>
      >
    : Simplify<
        UnionToIntersection<
          DefineRulesPropertyValuesEntryResult<Entries[number]>
        >
      >;

type MergeDefineRulesPropertyValuesEntry<
  Result extends object,
  Entry extends DefineRulesPropertyValuesEntry
> = Simplify<
  Omit<Result, keyof DefineRulesPropertyValuesEntryResult<Entry>> &
    DefineRulesPropertyValuesEntryResult<Entry>
>;

type DefineRulesPropertyValuesEntryResult<
  Entry extends DefineRulesPropertyValuesEntry
> = {
  [Property in Entry["properties"][number]]: Entry["source"];
};

type UnionToIntersection<Union> = (
  Union extends unknown ? (value: Union) => void : never
) extends (value: infer Intersection) => void
  ? Intersection
  : never;

type Simplify<Value> = { [Key in keyof Value]: Value[Key] };

type ShortcutValue<
  Properties extends DefineRulesProperties,
  Shortcuts extends object,
  ShortcutsKey extends keyof Shortcuts,
  Conditions extends DefineRulesConditions = DefineRulesEmptyConditions
> =
  | keyof Properties
  | Exclude<keyof Shortcuts, ShortcutsKey>
  | ReadonlyArray<keyof Properties | Exclude<keyof Shortcuts, ShortcutsKey>>
  | DefineRulesNestedCssInput<Properties, Shortcuts, Conditions>
  | DefineRulesValueResolver<
      DefineRulesNestedCssInput<Properties, Shortcuts, Conditions>
    >;

export type DefineRulesShortcuts<
  Properties extends DefineRulesProperties,
  Shortcuts extends object,
  Conditions extends DefineRulesConditions = DefineRulesEmptyConditions
> = {
  [ShortcutsKey in keyof Shortcuts]: ShortcutValue<
    Properties,
    Shortcuts,
    ShortcutsKey,
    Conditions
  >;
};

export interface DefineRulesPresetCompiledKnownEntry {
  kind: "known";
  className: string;
  writeKeyId: number;
}

export interface DefineRulesPresetCompiledUnknownEntry {
  kind: "unknown";
  className: string;
}

export type DefineRulesPresetCompiledEntry =
  DefineRulesPresetCompiledKnownEntry | DefineRulesPresetCompiledUnknownEntry;

export interface DefineRulesPresetCompiledSegment {
  entries: DefineRulesPresetCompiledEntry[];
  hasKnownAtomicClass: boolean;
}

declare const presetNodeIdBrand: unique symbol;
declare const presetOriginIdBrand: unique symbol;
declare const presetContentHashBrand: unique symbol;
declare const presetAtomIdBrand: unique symbol;

export type PresetNodeId = string & {
  readonly [presetNodeIdBrand]: "PresetNodeId";
};

export type PresetOriginId = string & {
  readonly [presetOriginIdBrand]: "PresetOriginId";
};

export type PresetContentHash = string & {
  readonly [presetContentHashBrand]: "PresetContentHash";
};

export type PresetAtomId = string & {
  readonly [presetAtomIdBrand]: "PresetAtomId";
};

export type DefineRulesPresetAtomV5 = {
  readonly atomId: PresetAtomId;
  readonly cacheKey: string;
  readonly className: string;
  readonly condition: Readonly<NormalizedCondition>;
  readonly property: string;
};

export type DefineRulesPresetNodeV5 = {
  readonly nodeId: PresetNodeId;
  readonly origin: PresetOriginId;
  readonly contentHash: PresetContentHash;
  readonly parents: readonly PresetNodeId[];
  readonly atoms: readonly DefineRulesPresetAtomV5[];
};

export type DefineRulesPresetArtifactV5 = {
  readonly schema: "mincho.defineRulesPreset";
  readonly version: 5;
  readonly rootNodeId: PresetNodeId;
  readonly nodes: readonly DefineRulesPresetNodeV5[];
};

export type DefineRulesPresetInput =
  DefineRulesPresetArtifactV5 | readonly DefineRulesPresetInput[];

type DefineRulesNestedCallback = (...args: never[]) => unknown;

// Function parameter types are erased at runtime. Keep their input type on
// condition maps so an empty map cannot be passed to a scalar resolver, while
// resolvers whose object argument accepts {} keep that valid input.
declare const defineRulesResolverInput: unique symbol;

type ResolverConditionMap<Expected> = Expected extends unknown
  ? typeof defineRulesResolverInput extends keyof Expected
    ? Expected
    : never
  : never;

type ResolverConditionMetadata<Expected> = Exclude<
  ExpectedProperty<
    ResolverConditionMap<Expected>,
    typeof defineRulesResolverInput
  >,
  undefined
>;

type ResolverArgument<Metadata> = Metadata extends { input: infer Arg }
  ? Arg
  : never;

// With declared conditions, a factory can accept its own conditional field
// and transform it before CSS sees it. A passthrough field retains the native
// resolver metadata in its parameter type and still validates empty input.
export type DefineRulesFactoryExpected<Field, Native> = [
  Extract<ResolverConditionMetadata<Native>, { declaredConditions: true }>
] extends [never]
  ? Native
  : Field;

type ExpectedProperty<
  Expected,
  Key extends PropertyKey
> = Expected extends unknown
  ? Key extends keyof Expected
    ? Expected[Key]
    : never
  : never;

// Style lists reuse the object contract; resolver arrays use their item contract.
type ExpectedArrayItem<Expected> = [
  Extract<Expected, readonly unknown[]>
] extends [never]
  ? Expected
  : Extract<Expected, readonly unknown[]>[number];

type DefineRulesAllowsEmptyInput<Args, Expected> =
  typeof defineRulesResolverInput extends keyof Args
    ? true
    : Record<never, never> extends Args
      ? [ResolverConditionMetadata<Expected>] extends [never]
        ? true
        : ResolverConditionMetadata<Expected> extends { input: infer Input }
          ? Record<never, never> extends Input
            ? true
            : false
          : true
      : true;

// The resolver owns data at a final leaf. Untyped parameters provide no
// evidence that a method belongs to the payload.
type ResolverObjectArgument<Expected> =
  ResolverArgument<ResolverConditionMetadata<Expected>> extends infer Arg
    ? unknown extends Arg
      ? never
      : Extract<Arg, object>
    : never;

type IsResolverObject<Args, Expected> =
  Args extends ResolverObjectArgument<Expected>
    ? [keyof Args] extends [keyof ResolverConditionMap<Expected>]
      ? false
      : true
    : false;

// A condition map's base goes straight to the resolver, even when the payload
// has condition-like keys. Other conditions recur through normal dispatch.
type FinalResolverObject<Value, Expected> =
  Value extends DefineRulesNestedCallback
    ? never
    : Extract<Value, ResolverObjectArgument<Expected>>;

export type DefineRulesDirectCssInput<
  Args,
  Expected = Args,
  PreserveArrayShape extends boolean = false
> = Args extends DefineRulesNestedCallback
  ? never
  : IsResolverObject<Args, Expected> extends true
    ? Args
    : Args extends readonly [infer Head, ...infer Tail]
      ? readonly [
          DefineRulesDirectCssInput<
            Head,
            ExpectedArrayItem<Expected>,
            PreserveArrayShape
          >,
          ...DefineRulesDirectCssInput<Tail, Expected, PreserveArrayShape>
        ]
      : Args extends ReadonlyArray<infer Item>
        ? PreserveArrayShape extends true
          ? {
              [K in keyof Args]: DefineRulesDirectCssInput<
                Args[K],
                ExpectedArrayItem<Expected>,
                true
              >;
            }
          : DefineRulesDirectCssInput<Item, ExpectedArrayItem<Expected>>[]
        : Args extends object
          ? DefineRulesAllowsEmptyInput<Args, Expected> extends false
            ? never
            : {
                [Key in keyof Args]:
                  | (Key extends "base"
                      ? FinalResolverObject<Args[Key], Expected>
                      : never)
                  | DefineRulesDirectCssInput<
                      Args[Key],
                      ExpectedProperty<Expected, Key>,
                      PreserveArrayShape
                    >;
              }
          : Args;

// Without resolver metadata, validate only the authored CSS structure.
type DefineRulesStructuralCssInput<Args> =
  Args extends DefineRulesNestedCallback
    ? never
    : Args extends readonly [infer Head, ...infer Tail]
      ? readonly [
          DefineRulesStructuralCssInput<Head>,
          ...DefineRulesStructuralCssInput<Tail>
        ]
      : Args extends ReadonlyArray<infer Item>
        ? DefineRulesStructuralCssInput<Item>[]
        : Args extends object
          ? { [Key in keyof Args]: DefineRulesStructuralCssInput<Args[Key]> }
          : Args;

// A style with optional keys accepts {}. Inferring its literal against this
// small bound avoids instantiating the entire conditional shortcut graph.
// Preserve the bound for inputs with required keys and for scalar inputs.
type StyleInferenceBound<
  Input,
  ValidateEmptyInputs extends boolean
> = true extends ValidateEmptyInputs
  ? Input
  : NonNullable<unknown> extends Input
    ? NonNullable<unknown> | Extract<null | undefined, Input>
    : Input;

type CheckedStyle<
  Args,
  Input,
  ValidateEmptyInputs extends boolean
> = true extends ValidateEmptyInputs
  ? DefineRulesDirectCssInput<Args, Input>
  : Args &
      Input &
      ([Args] extends [Input]
        ? [Args] extends [DefineRulesStructuralCssInput<Args>]
          ? unknown
          : never
        : never);

// An explicit argument type may allow callbacks that the supplied value omits.
// Check that value against the existing callback-free projection.
type ExplicitStyle<
  Args,
  Context,
  ValidateEmptyInputs extends boolean
> = true extends ValidateEmptyInputs
  ? never
  : [Args] extends [DefineRulesStructuralCssInput<Args>]
    ? never
    : | DefineRulesStructuralCssInput<Args>
      | ((context: Context) => DefineRulesStructuralCssInput<Args>);

type NeedsEmptyInputValidation<Definition> = Definition extends (
  arg: infer Input
) => unknown
  ? Record<never, never> extends Input
    ? false
    : true
  : false;

// Only resolvers that reject {} need the extra expected-input traversal.
// Token maps and object payloads retain the ordinary CSS inference path.
export type DefineRulesNeedsEmptyInputValidation<
  Properties extends DefineRulesProperties,
  Shortcuts extends object
> =
  true extends NeedsEmptyInputValidation<
    Properties[keyof Properties] | Shortcuts[keyof Shortcuts]
  >
    ? true
    : false;

export interface DefineRulesCss<
  CssInput,
  Context = undefined,
  ValidateEmptyInputs extends boolean = true
> {
  <const Args extends StyleInferenceBound<CssInput, ValidateEmptyInputs>>(
    args: (
      context: Context
    ) => CheckedStyle<Args, CssInput, ValidateEmptyInputs>
  ): string;
  // Match object literals before expanding the explicit argument's projection.
  <const Args extends StyleInferenceBound<CssInput, ValidateEmptyInputs>>(
    args: object & CheckedStyle<Args, CssInput, ValidateEmptyInputs>
  ): string;
  <const Args extends CssInput = never>(
    args: ExplicitStyle<NoInfer<Args>, Context, ValidateEmptyInputs>
  ): string;
  // JSX consumers infer the direct style parameter from the last overload.
  <const Args extends StyleInferenceBound<CssInput, ValidateEmptyInputs>>(
    args: CheckedStyle<Args, CssInput, ValidateEmptyInputs>
  ): string;
  raw<const Args extends StyleInferenceBound<CssInput, ValidateEmptyInputs>>(
    args: (
      context: Context
    ) => CheckedStyle<Args, CssInput, ValidateEmptyInputs>
  ): CSSRule;
  raw<const Args extends StyleInferenceBound<CssInput, ValidateEmptyInputs>>(
    args: object & CheckedStyle<Args, CssInput, ValidateEmptyInputs>
  ): CSSRule;
  raw<const Args extends CssInput = never>(
    args: ExplicitStyle<NoInfer<Args>, Context, ValidateEmptyInputs>
  ): CSSRule;
  raw<const Args extends StyleInferenceBound<CssInput, ValidateEmptyInputs>>(
    args: CheckedStyle<Args, CssInput, ValidateEmptyInputs>
  ): CSSRule;
}

export interface DefineRulesCtx<
  Properties extends DefineRulesProperties,
  Shortcuts extends DefineRulesShortcuts<Properties, Shortcuts, Conditions>,
  Conditions extends DefineRulesConditions = DefineRulesEmptyConditions,
  Context = undefined
> {
  debugId?: string;
  presets?: DefineRulesPresetInput;
  context?: Context;
  conditions?: Conditions;
  properties?: Properties;
  shortcuts?: Shortcuts;
}

type PropertiesInput<
  Properties extends DefineRulesProperties,
  Conditions extends DefineRulesConditions
> = {
  [Key in keyof Properties]?: ResolveConditionableValue<
    ResolvePropertiesValue<Key, Properties[Key]>,
    Conditions,
    Properties[Key] extends (arg: infer Arg) => unknown ? { input: Arg } : never
  >;
};

type ResolveConditionableValue<
  Value,
  Conditions extends DefineRulesConditions,
  ResolverInput = never
> = Value | DefineRulesPropertyConditionInput<Value, Conditions, ResolverInput>;

type DefineRulesPropertyConditionInput<
  Value,
  Conditions extends DefineRulesConditions,
  ResolverInput
> = {
  base?: Value;
  [defineRulesResolverInput]?: ResolverInput & {
    declaredConditions: keyof Conditions extends never ? false : true;
  };
} & ToplevelSelectors<
  ResolveConditionableValue<Value, Conditions, ResolverInput>
> & {
    [
      Condition in
        | DefineRulesConditionAliasKey<Conditions>
        | `@${AtRulesKeywords} ${string}`
    ]?: ResolveConditionableValue<Value, Conditions, ResolverInput>;
  } & {
    [Group in `@${AtRulesKeywords}` | "selectors"]?: {
      [query: string]: ResolveConditionableValue<
        Value,
        Conditions,
        ResolverInput
      >;
    };
  };

type ResolvePropertiesValue<Key, Value> =
  Value extends ReadonlyArray<infer Item>
    ? Item
    : Value extends (arg: infer Arg) => unknown
      ? Arg
      : true extends Value
        ? Key extends CSSPropertiesKeys
          ? CSSProperties[Key]
          : never
        : false extends Value
          ? never
          : Value extends Record<infer StyleObjectKey, unknown>
            ? StyleObjectKey
            : never;

type ShortcutsInput<
  Properties extends Record<string, unknown>,
  Shortcuts extends object,
  Conditions extends DefineRulesConditions
> = {
  [Key in keyof Shortcuts]?: ResolveConditionableValue<
    ResolveShortcutValue<Properties, Shortcuts, Conditions, Shortcuts[Key]>,
    Conditions,
    Shortcuts[Key] extends (arg: infer Arg) => unknown ? { input: Arg } : never
  >;
};

type ResolveShortcutValue<
  Properties extends Record<string, unknown>,
  Shortcuts extends object,
  Conditions extends DefineRulesConditions,
  Value
> = Value extends readonly unknown[]
  ? ResolveShortcutArrayRef<Properties, Shortcuts, Conditions, Value>
  : Value extends (arg: infer Arg) => unknown
    ? Arg
    : Value extends Record<string, unknown>
      ? boolean
      : ResolveShortcutRef<Properties, Shortcuts, Conditions, Value>;

type ResolveShortcutArrayRef<
  Properties extends Record<string, unknown>,
  Shortcuts extends object,
  Conditions extends DefineRulesConditions,
  Targets extends readonly unknown[]
> = Targets extends readonly [infer H, ...infer R]
  ? ResolveShortcutRef<Properties, Shortcuts, Conditions, H> &
      ResolveShortcutArrayRef<Properties, Shortcuts, Conditions, R>
  : unknown;

type ResolveShortcutRef<
  Properties extends Record<string, unknown>,
  Shortcuts extends object,
  Conditions extends DefineRulesConditions,
  Ref
> = [Ref] extends [keyof Properties]
  ? Properties[Ref]
  : [Ref] extends [keyof Shortcuts]
    ? ShortcutsInput<Properties, Shortcuts, Conditions>[Ref]
    : never;

type DefineRulesNestedConditionInput<
  Properties extends DefineRulesProperties,
  Shortcuts extends object,
  Conditions extends DefineRulesConditions
> = keyof Conditions extends never
  ? DefineRulesEmptyConditions
  : {
      [
        Alias in DefineRulesConditionAliasKey<Conditions>
      ]?: DefineRulesNestedCssInput<Properties, Shortcuts, Conditions>;
    };

type DefineRulesNestedCssInput<
  Properties extends DefineRulesProperties,
  Shortcuts extends object,
  Conditions extends DefineRulesConditions
> = DefineRulesCssInput<Properties, Shortcuts, Conditions> &
  DefineRulesTransformNestedInput;

type DefineRulesTransformNestedInput = Record<string, unknown>;

export type DefineRulesCssInput<
  Properties extends DefineRulesProperties,
  Shortcuts extends object,
  Conditions extends DefineRulesConditions = DefineRulesEmptyConditions
> = PropertiesInput<Properties, Conditions> &
  ShortcutsInput<
    PropertiesInput<Properties, Conditions>,
    Shortcuts,
    Conditions
  > &
  DefineRulesNestedConditionInput<Properties, Shortcuts, Conditions>;

export type DefineRulesInlineCssInput<
  Properties extends DefineRulesProperties,
  Shortcuts extends object,
  Conditions extends DefineRulesConditions = DefineRulesEmptyConditions,
  CssInput = DefineRulesCssInput<Properties, Shortcuts, Conditions>
> = keyof {
  [
    Key in keyof CssInput as boolean extends CssInput[Key] ? Key : never
  ]: CssInput[Key];
};

export type DefineRulesComplexCssInput<
  Properties extends DefineRulesProperties,
  Shortcuts extends object,
  Conditions extends DefineRulesConditions = DefineRulesEmptyConditions
> =
  | DefineRulesCssInput<Properties, Shortcuts, Conditions>
  | DefineRulesInlineCssInput<Properties, Shortcuts, Conditions>
  | Array<
      | DefineRulesCssInput<Properties, Shortcuts, Conditions>
      | DefineRulesInlineCssInput<Properties, Shortcuts, Conditions>
    >;

// == Tests ====================================================================
// Ignore errors when compiling to CommonJS.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
if (import.meta.vitest) {
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore error TS1343: The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', or 'nodenext'.
  const { describe, it, assertType } = import.meta.vitest;

  describe.concurrent("DefineRules Type Test", () => {
    function createDefineRulesTypeCase<
      const Properties extends DefineRulesProperties,
      const Shortcuts extends DefineRulesShortcuts<
        Properties,
        Shortcuts,
        Conditions
      >,
      const Conditions extends DefineRulesConditions =
        DefineRulesEmptyConditions
    >(defineRulesCtx: DefineRulesCtx<Properties, Shortcuts, Conditions>) {
      return {
        defineRulesCtx,
        _cssInput: defineRulesCtx as unknown as DefineRulesComplexCssInput<
          Properties,
          Shortcuts,
          Conditions
        >
      };
    }

    describe.concurrent("DefineRulesProperties Type", () => {
      it("Array values for CSS properties", () => {
        const { defineRulesCtx, _cssInput } = createDefineRulesTypeCase({
          properties: {
            display: ["none", "inline", "block"],
            paddingLeft: [0, 2, 4, 8, 16, 32, 64]
          }
        });
        assertType<{
          properties?: {
            readonly display: readonly ["none", "inline", "block"];
            readonly paddingLeft: readonly [0, 2, 4, 8, 16, 32, 64];
          };
        }>(defineRulesCtx);

        assertType<typeof _cssInput>({
          display: "inline",
          paddingLeft: 4
        });
        assertType<typeof _cssInput>({
          // @ts-expect-error: invalid value
          display: "flex",
          // @ts-expect-error: invalid value
          paddingLeft: 5
        });
      });

      it("Object values for CSS properties", () => {
        const { defineRulesCtx, _cssInput } = createDefineRulesTypeCase({
          properties: {
            color: {
              "indigo-800": "rgb(55, 48, 163)",
              "red-500": "rgb(239, 68, 68)"
            }
          }
        });
        assertType<{
          properties?: {
            color: {
              "indigo-800": string;
              "red-500": string;
            };
          };
        }>(defineRulesCtx);

        assertType<typeof _cssInput>({
          color: "indigo-800"
        });
        assertType<typeof _cssInput>({
          // @ts-expect-error: invalid value
          color: "blue-500"
        });
      });

      it("Object values with CSSPropertiesWithVars", () => {
        const alpha = "--alpha";
        const { defineRulesCtx, _cssInput } = createDefineRulesTypeCase({
          properties: {
            background: {
              red: {
                vars: { [alpha]: "1" },
                background: `rgba(255, 0, 0, var(${alpha}))`
              }
            }
          }
        });
        assertType<{
          properties?: {
            background: {
              red: {
                vars: { "--alpha": string };
                background: string;
              };
            };
          };
        }>(defineRulesCtx);

        assertType<typeof _cssInput>({
          background: "red"
        });
        assertType<typeof _cssInput>({
          // @ts-expect-error: invalid value
          background: "blue"
        });
      });

      it("Boolean values for entire properties", () => {
        const { defineRulesCtx, _cssInput } = createDefineRulesTypeCase({
          properties: {
            border: false,
            margin: true
          }
        });
        assertType<{
          properties?: {
            border: false;
            margin: true;
          };
        }>(defineRulesCtx);

        assertType<typeof _cssInput>({
          margin: "inherit"
        });
        // @ts-expect-error: `border` is false, so it should not accept any value.
        assertType<typeof _cssInput>({
          border: "1px solid black"
        });
      });

      it("Custom properties with CSSPropertiesWithVars", () => {
        const alpha = "--alpha";
        const { defineRulesCtx, _cssInput } = createDefineRulesTypeCase({
          properties: {
            backgroundOpacity: {
              full: { vars: { [alpha]: "1" } },
              half: { vars: { [alpha]: "0.5" } }
            }
          }
        });
        assertType<{
          properties?: {
            backgroundOpacity: {
              full: { vars: { "--alpha": string } };
              half: { vars: { "--alpha": string } };
            };
          };
        }>(defineRulesCtx);

        assertType<typeof _cssInput>({
          backgroundOpacity: "full"
        });
        assertType<typeof _cssInput>({
          // @ts-expect-error: invalid value
          backgroundOpacity: "quarter"
        });
      });

      it("Function values return CSS properties", () => {
        const { defineRulesCtx, _cssInput } = createDefineRulesTypeCase({
          properties: {
            color(arg: "primary" | "secondary") {
              if (arg === "primary") {
                return { color: "blue" } as const;
              } else {
                return { color: "gray" } as const;
              }
            }
          }
        });
        assertType<{
          properties?: {
            color: (arg: "primary" | "secondary") =>
              | {
                  color: string;
                }
              | undefined;
          };
        }>(defineRulesCtx);

        assertType<typeof _cssInput>({
          color: "primary"
        });
      });

      it("Function values return Style objects", () => {
        const { defineRulesCtx, _cssInput } = createDefineRulesTypeCase({
          properties: {
            color(arg: "primary" | "secondary") {
              if (arg === "primary") {
                return "blue";
              } else {
                return "gray";
              }
            },
            otherColor(arg: "primary" | "secondary") {
              if (arg === "primary") {
                return { color: "red" } as const;
              } else {
                return { color: "green" } as const;
              }
            }
          }
        });
        assertType<{
          properties?: {
            color: (arg: "primary" | "secondary") => "blue" | "gray";
            otherColor: (arg: "primary" | "secondary") =>
              | {
                  color: string;
                }
              | undefined;
          };
        }>(defineRulesCtx);

        assertType<typeof _cssInput>({
          color: "primary"
        });
      });
    });

    describe.concurrent("DefineRulesPresetInput Type", () => {
      it("Rejects preset owner objects", () => {
        type OwnerIsPresetInput = {
          css: (_args: unknown) => string;
          preset: { colorRed: string };
        } extends DefineRulesPresetInput
          ? true
          : false;

        assertType<OwnerIsPresetInput>(false);
      });
    });

    describe.concurrent("DefineRulesConditions Type", () => {
      it("accepts configured condition aliases in nested and property-level inputs", () => {
        const { defineRulesCtx: _defineRulesCtx, _cssInput } =
          createDefineRulesTypeCase({
            conditions: {
              mobile: {},
              tablet: "@media screen and (min-width: 768px)",
              desktop: {
                "@media": "screen and (min-width: 1024px)"
              },
              interactive: {
                selector: "&:hover",
                "@supports": "(display: grid)"
              }
            },
            properties: {
              color: true,
              display: ["none", "flex"],
              fontSize: true
            },
            shortcuts: {
              inline: {
                display: "flex",
                _tablet: {
                  color: "blue"
                }
              }
            }
          });

        assertType<"_mobile" | "_tablet" | "_desktop" | "_interactive">(
          "" as DefineRulesConditionAliasKey<
            NonNullable<typeof _defineRulesCtx.conditions>
          >
        );
        assertType<typeof _cssInput>({
          _mobile: {
            color: "red",
            _tablet: {
              display: "flex"
            },
            "nav li > &": {
              "@supports": {
                "(display: grid)": {
                  _hover: {
                    fontSize: 12
                  }
                }
              }
            }
          },
          _desktop: {
            display: "flex"
          },
          color: {
            base: "black",
            _tablet: "blue",
            _interactive: {
              _mobile: "green"
            }
          },
          inline: true
        });
      });

      it("rejects unconfigured condition aliases in nested and property-level inputs", () => {
        const { _cssInput } = createDefineRulesTypeCase({
          conditions: {
            mobile: {}
          },
          properties: {
            color: true
          }
        });

        assertType<typeof _cssInput>({
          // @ts-expect-error: _desktop is not configured.
          _desktop: {
            color: "red"
          }
        });
        assertType<typeof _cssInput>({
          color: {
            base: "red",
            _mobile: "blue"
          }
        });
        assertType<typeof _cssInput>({
          color: {
            base: "red",
            _mobile: {
              _mobile: "blue"
            }
          }
        });
      });

      it("rejects arbitrary nested condition config objects", () => {
        createDefineRulesTypeCase({
          conditions: {
            mobile: {
              // @ts-expect-error: condition config objects only support known condition keys.
              nested: {
                "@media": "screen and (min-width: 768px)"
              }
            }
          },
          properties: {
            color: true
          }
        });
      });
    });

    describe.concurrent("DefineRulesShortcuts Type", () => {
      it("Single property shortcut", () => {
        const { defineRulesCtx, _cssInput } = createDefineRulesTypeCase({
          properties: {
            paddingLeft: [0, 4, 8],
            paddingRight: [0, 4, 8]
          },
          shortcuts: {
            pl: "paddingLeft",
            pr: "paddingRight"
          }
        });
        assertType<{
          properties?: {
            paddingLeft: readonly [0, 4, 8];
            paddingRight: readonly [0, 4, 8];
          };
          shortcuts?: {
            pl: "paddingLeft";
            pr: "paddingRight";
          };
        }>(defineRulesCtx);

        assertType<typeof _cssInput>({
          pl: 4,
          pr: 8
        });
        assertType<typeof _cssInput>({
          // @ts-expect-error: invalid value
          pl: 5,
          // @ts-expect-error: invalid value
          pr: 9
        });
      });

      it("Array shortcut referencing properties", () => {
        const { defineRulesCtx, _cssInput } = createDefineRulesTypeCase({
          properties: {
            paddingLeft: [0, 4, 8],
            paddingRight: [0, 4, 8, 12]
          },
          shortcuts: {
            px: ["paddingLeft", "paddingRight"]
          }
        });
        assertType<{
          properties?: {
            paddingLeft: readonly [0, 4, 8];
            paddingRight: readonly [0, 4, 8, 12];
          };
          shortcuts?: {
            px: readonly ["paddingLeft", "paddingRight"];
          };
        }>(defineRulesCtx);

        assertType<typeof _cssInput>({
          px: 4
        });
        assertType<typeof _cssInput>({
          // @ts-expect-error: invalid value
          px: 5
        });
        assertType<typeof _cssInput>({
          // @ts-expect-error: invalid value
          px: 12
        });
      });

      it("Shortcut referencing other shortcuts", () => {
        const { defineRulesCtx, _cssInput } = createDefineRulesTypeCase({
          properties: {
            paddingLeft: [0, 4, 8],
            paddingRight: [0, 4, 8, 12]
          },
          shortcuts: {
            pl: "paddingLeft",
            pr: "paddingRight",
            px: ["pl", "pr"]
          }
        });
        assertType<{
          properties?: {
            paddingLeft: readonly [0, 4, 8];
            paddingRight: readonly [0, 4, 8, 12];
          };
          shortcuts?: {
            pl: "paddingLeft";
            pr: "paddingRight";
            px: readonly ["pl", "pr"];
          };
        }>(defineRulesCtx);

        assertType<typeof _cssInput>({
          px: 4
        });
        assertType<typeof _cssInput>({
          // @ts-expect-error: invalid value
          px: 5
        });
        assertType<typeof _cssInput>({
          // @ts-expect-error: invalid value
          px: 12
        });
      });

      it("Mixed shortcuts with properties and other shortcuts", () => {
        const { defineRulesCtx } = createDefineRulesTypeCase({
          properties: {
            paddingTop: [0, 4, 8],
            paddingBottom: [0, 4, 8],
            paddingLeft: [0, 4, 8],
            paddingRight: [0, 4, 8]
          },
          shortcuts: {
            pt: "paddingTop",
            pb: "paddingBottom",
            pl: "paddingLeft",
            pr: "paddingRight",
            py: ["pt", "pb"],
            px: ["pl", "pr"],
            p: ["py", "px"]
          }
        });
        assertType<{
          properties?: {
            paddingTop: readonly [0, 4, 8];
            paddingBottom: readonly [0, 4, 8];
            paddingLeft: readonly [0, 4, 8];
            paddingRight: readonly [0, 4, 8];
          };
          shortcuts?: {
            pt: "paddingTop";
            pb: "paddingBottom";
            pl: "paddingLeft";
            pr: "paddingRight";
            py: readonly ["pt", "pb"];
            px: readonly ["pl", "pr"];
            p: readonly ["py", "px"];
          };
        }>(defineRulesCtx);
      });

      it("Fixed object shortcut", () => {
        const { defineRulesCtx, _cssInput } = createDefineRulesTypeCase({
          properties: {
            display: ["none", "inline", "block"]
          },
          shortcuts: {
            inline: { display: "inline" }
          }
        });
        assertType<{
          properties?: {
            display: readonly ["none", "inline", "block"];
          };
          shortcuts?: {
            inline: { readonly display: "inline" };
          };
        }>(defineRulesCtx);

        assertType<typeof _cssInput>({
          inline: true
        });
        assertType<typeof _cssInput>(["inline"]);
      });

      it("Function shortcut", () => {
        const { defineRulesCtx, _cssInput } = createDefineRulesTypeCase({
          properties: {
            display: ["none", "inline", "block"],
            paddingLeft: [0, 4, 8],
            paddingRight: [0, 4, 8]
          },
          shortcuts: {
            px: ["paddingLeft", "paddingRight"],
            center(arg: "none" | "inline" | "block") {
              return {
                display: arg,
                px: 4
              } as const;
            }
          }
        });
        assertType<{
          properties?: {
            display: readonly ["none", "inline", "block"];
            paddingLeft: readonly [0, 4, 8];
            paddingRight: readonly [0, 4, 8];
          };
          shortcuts?: {
            px: readonly ["paddingLeft", "paddingRight"];
            center: (arg: "none" | "inline" | "block") =>
              | {
                  display: "none" | "inline" | "block";
                  px: number;
                }
              | undefined;
          };
        }>(defineRulesCtx);

        assertType<typeof _cssInput>({
          center: "inline"
        });
        assertType<typeof _cssInput>({
          // @ts-expect-error: invalid value
          center: "flex"
        });
      });

      it("Function shortcut returns nested style objects", () => {
        const { _cssInput } = createDefineRulesTypeCase({
          properties: {
            display: ["none", "inline", "block"],
            paddingLeft: [0, 4, 8],
            paddingRight: [0, 4, 8]
          },
          shortcuts: {
            px: ["paddingLeft", "paddingRight"],
            responsiveCenter(arg: "none" | "inline" | "block") {
              return {
                "@media": {
                  "screen and (min-width: 768px)": {
                    display: arg,
                    px: 4
                  }
                },
                "&:hover": {
                  display: "block",
                  px: 8
                }
              } as const;
            }
          }
        });

        assertType<typeof _cssInput>({
          responsiveCenter: "inline"
        });
        assertType<typeof _cssInput>({
          // @ts-expect-error: invalid value
          responsiveCenter: "flex"
        });
      });
    });

    describe.concurrent("Invalid Type Cases", () => {
      it("Invalid shortcut reference should error", () => {
        createDefineRulesTypeCase({
          properties: {
            paddingLeft: [0, 4, 8]
          },
          shortcuts: {
            // @ts-expect-error: 'nonExistent' is not a valid property or shortcut
            pl: "nonExistent"
          }
        });
      });

      it("Shortcut cannot reference itself", () => {
        createDefineRulesTypeCase({
          properties: {
            paddingLeft: [0, 4, 8]
          },
          shortcuts: {
            // @ts-expect-error: shortcut cannot reference itself
            pl: "pl"
          }
        });
      });

      it("Array shortcut with invalid reference should error", () => {
        createDefineRulesTypeCase({
          properties: {
            paddingLeft: [0, 4, 8],
            paddingRight: [0, 4, 8]
          },
          shortcuts: {
            // @ts-expect-error: 'invalid' is not a valid property or shortcut
            px: ["paddingLeft", "invalid"]
          }
        });
      });
    });

    describe.concurrent("Complex DefineRules", () => {
      it("Full featured defineRules", () => {
        const alpha = "--alpha";
        const { defineRulesCtx } = createDefineRulesTypeCase({
          properties: {
            // Array values
            display: ["none", "inline", "block", "flex", "grid"],
            paddingLeft: [0, 2, 4, 8, 16, 32, 64],
            paddingRight: [0, 2, 4, 8, 16, 32, 64],
            paddingTop: [0, 2, 4, 8, 16, 32, 64],
            paddingBottom: [0, 2, 4, 8, 16, 32, 64],

            // Object values
            color: {
              "indigo-800": "rgb(55, 48, 163)",
              "red-500": "rgb(239, 68, 68)",
              "blue-500": "rgb(59, 130, 246)"
            },

            // CSSPropertiesWithVars
            background: {
              red: {
                vars: { [alpha]: "1" },
                background: `rgba(255, 0, 0, var(${alpha}))`
              },
              blue: {
                vars: { [alpha]: "1" },
                background: `rgba(0, 0, 255, var(${alpha}))`
              }
            },

            // Custom properties
            backgroundOpacity: {
              full: { vars: { [alpha]: "1" } },
              half: { vars: { [alpha]: "0.5" } },
              quarter: { vars: { [alpha]: "0.25" } }
            },

            // Boolean
            border: false
          },
          shortcuts: {
            // Single property shortcuts
            pl: "paddingLeft",
            pr: "paddingRight",
            pt: "paddingTop",
            pb: "paddingBottom",

            // Multiple property shortcuts
            px: ["pl", "pr"],
            py: ["pt", "pb"],
            p: ["px", "py"],

            // Fixed object shortcut
            inline: { display: "inline" }
          }
        });

        assertType<{
          properties?: {
            display: readonly ["none", "inline", "block", "flex", "grid"];
            paddingLeft: readonly [0, 2, 4, 8, 16, 32, 64];
            paddingRight: readonly [0, 2, 4, 8, 16, 32, 64];
            paddingTop: readonly [0, 2, 4, 8, 16, 32, 64];
            paddingBottom: readonly [0, 2, 4, 8, 16, 32, 64];
            color: {
              "indigo-800": string;
              "red-500": string;
              "blue-500": string;
            };
            background: {
              red: {
                vars: { "--alpha": string };
                background: string;
              };
              blue: {
                vars: { "--alpha": string };
                background: string;
              };
            };
            backgroundOpacity: {
              full: { vars: { "--alpha": string } };
              half: { vars: { "--alpha": string } };
              quarter: { vars: { "--alpha": string } };
            };
            border: false;
          };
          shortcuts?: {
            pl: "paddingLeft";
            pr: "paddingRight";
            pt: "paddingTop";
            pb: "paddingBottom";
            px: readonly ["pl", "pr"];
            py: readonly ["pt", "pb"];
            p: readonly ["px", "py"];
            inline: { readonly display: "inline" };
          };
        }>(defineRulesCtx);
      });
    });
  });
}
