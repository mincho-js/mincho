export type OwnDataReceipt = {
  object: object;
  prototype: object | null;
  own: [PropertyKey, PropertyDescriptor][];
};

export const variantRecipeSerializers = new WeakMap<
  object,
  {
    recipe: object;
    args: unknown;
    receipt: OwnDataReceipt[];
    isStock?: (current: unknown) => boolean;
  }
>();
