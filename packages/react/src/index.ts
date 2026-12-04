import type {
  ComplexPropDefinitions,
  PatternOptions,
  PropTarget,
  VariantGroups,
  VariantObjectSelection,
  PropDefinitionOutput,
  ResolveComplex,
  CSSRule
} from "@mincho-js/css";
import type {
  ComponentProps,
  ComponentType,
  ElementType,
  ForwardRefExoticComponent,
  FunctionComponent,
  JSX,
  ReactNode,
  RefAttributes
} from "react";

import { tags, type SupportedElements } from "./tags.js";

export { createElement } from "./jsxCssPropRuntimeGuard.js";
export { $$styled } from "./runtime.js";
export { defineRules } from "./defineRules.js";
export type { CssPropJSX, WithCssProp } from "./jsx-namespace.js";

/**
 * Selects the CSS function used by the scoped JSX namespace.
 * Augment this interface with `css: typeof css` and configure the same module
 * with `jsxCssProp: { importSource }` in the Mincho build plugin.
 *
 * Expose the chosen single-argument signature for overloaded helpers, for
 * example `css: (rule: Rule) => string`. TypeScript infers from the last
 * signature when an overload set is supplied directly.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Applications augment this interface to select their style definition.
export interface CssPropConfig {}

// == Main =====================================================================
function styledImpl<
  Props,
  Component extends ForwardRefExoticComponent<Props>,
  RulesVariants extends VariantGroups | undefined = undefined,
  RulesProps extends ComplexPropDefinitions<PropTarget> | undefined = undefined
>(
  component: Component,
  options: PatternOptions<RulesVariants, RulesProps>
): StyledComponent<Props, Component, RulesVariants, RulesProps>;

function styledImpl<
  Props,
  Component extends ComponentType<Props>,
  RulesVariants extends VariantGroups | undefined = undefined,
  RulesProps extends ComplexPropDefinitions<PropTarget> | undefined = undefined
>(
  component: Component,
  options: PatternOptions<RulesVariants, RulesProps>
): StyledComponent<Props, Component, RulesVariants, RulesProps>;

function styledImpl<
  Props extends object,
  Component extends ElementType,
  RulesVariants extends VariantGroups | undefined = undefined,
  RulesProps extends ComplexPropDefinitions<PropTarget> | undefined = undefined
>(
  component: ComponentWithAs<Props, Component>,
  options: PatternOptions<RulesVariants, RulesProps>
): StyledComponent<Props, Component, RulesVariants, RulesProps>;

function styledImpl<
  Component extends SupportedElements,
  RulesVariants extends VariantGroups | undefined = undefined,
  RulesProps extends ComplexPropDefinitions<PropTarget> | undefined = undefined
>(
  component: Component,
  options: PatternOptions<RulesVariants, RulesProps>
): StyledComponent<
  IntrinsicProps<Component>,
  Component,
  RulesVariants,
  RulesProps
>;

function styledImpl<
  Component extends
    | ForwardRefExoticComponent<unknown>
    | ComponentType<unknown>
    | SupportedElements
    | ComponentWithAs<object, ElementType>,
  RulesVariants extends VariantGroups | undefined = undefined,
  RulesProps extends ComplexPropDefinitions<PropTarget> | undefined = undefined
>(
  _component: Component,
  _options: PatternOptions<RulesVariants, RulesProps>
): StyledComponent<
  InferStyledComponentProps<Component>,
  InferStyledComponentElement<Component>,
  RulesVariants,
  RulesProps
> {
  throw new Error(
    "This function shouldn't be there in your final code. If you're seeing this, there is probably some issue with your build config."
  );
}

type TaggedStyled = {
  [Tag in SupportedElements]: <
    RulesVariants extends VariantGroups | undefined = undefined,
    RulesProps extends ComplexPropDefinitions<PropTarget> | undefined =
      undefined
  >(
    options: PatternOptions<RulesVariants, RulesProps>
  ) => StyledComponent<IntrinsicProps<Tag>, Tag, RulesVariants, RulesProps>;
};

/** NOTE: Make simple type for avoid too complex error
 * error TS2590: Expression produces a union type that is too complex to represent.
 */
const taggedStyled: Record<string, unknown> = {};
tags.forEach((tag) => {
  taggedStyled[tag] = (options: CSSRule) => styledImpl(tag, options);
});

export const styled = Object.assign(styledImpl, taggedStyled as TaggedStyled);

type IntrinsicProps<TComponent> = TComponent extends SupportedElements
  ? JSX.IntrinsicElements[TComponent]
  : never;

type InferStyledComponentProps<Component> = Component extends SupportedElements
  ? IntrinsicProps<Component>
  : Component extends ComponentType<infer ComponentTypeProps>
    ? ComponentTypeProps
    : Component extends ForwardRefExoticComponent<infer ForwardRefProps>
      ? ForwardRefProps
      : Component extends ComponentWithAs<infer WithAsProps, ElementType>
        ? WithAsProps
        : never;

type InferStyledComponentElement<Component> =
  Component extends SupportedElements
    ? Component
    : Component extends ElementType
      ? Component
      : Component extends ComponentWithAs<infer _WithAsProps, infer AsComponent>
        ? AsComponent
        : never;

// == Helpers ==================================================================
export type StyledComponent<
  TProps = Record<string, unknown>,
  Component extends ElementType = ElementType,
  Variants extends VariantGroups | undefined = undefined,
  Props extends ComplexPropDefinitions<PropTarget> | undefined = undefined
> = ComponentWithAs<
  TProps & RefAttributes<unknown> & PatternOptionsToProps<Variants, Props>,
  Component
>;

export type PatternOptionsToProps<
  Variants extends VariantGroups | undefined = undefined,
  Props extends ComplexPropDefinitions<PropTarget> | undefined = undefined
> = ResolveComplex<
  NonNever<VariantObjectSelection<Exclude<Variants, undefined>>> &
    NonNever<PropDefinitionOutput<Exclude<Props, undefined>>>
>;
type NonNever<T> = [T] extends [never] ? unknown : T;

export type DefaultPropsType = Record<never, never>;
export interface WithAsProp<AsComponent extends ElementType> {
  as?: AsComponent;
}

export type ComponentPropWithAs<
  Component extends ElementType,
  AsComponent extends ElementType,
  Props extends object
> = Omit<ComponentProps<Component>, keyof Props> &
  Omit<ComponentProps<AsComponent>, keyof Props> &
  WithAsProp<AsComponent> &
  Props;

export interface ComponentWithAs<
  Props extends object = DefaultPropsType,
  Component extends ElementType = ElementType
> {
  <AsComponent extends ElementType = Component>(
    props: ComponentPropWithAs<Component, AsComponent, Props>
  ): Extract<ReactNode, ReturnType<FunctionComponent>>;

  /**
   * Ignored by React.
   * @deprecated Only kept in types for backwards compatibility. Will be removed in a future major release.
   */
  propTypes?: unknown;
  /**
   * Used in debugging messages. You might want to set it
   * explicitly if you want to display a different name for
   * debugging purposes.
   *
   * @see {@link https://legacy.reactjs.org/docs/react-component.html#displayname Legacy React Docs}
   */
  displayName?: string;
  readonly $$typeof: symbol;
}
