export type OwnDataReceipt = {
  object: object;
  prototype: object | null;
  own: [PropertyKey, PropertyDescriptor][];
};

// The compiler may share this installation’s registry with its native realm.
export const registryPrototypes = Object.freeze([
  Function.prototype,
  Object.prototype
] as const);

export const variantRecipeSerializers = new WeakMap<
  object,
  {
    recipe: object;
    args: unknown;
    receipt: OwnDataReceipt[];
    isStock?: (current: unknown) => boolean;
  }
>();
