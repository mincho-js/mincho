import { afterEach, expect, it, vi } from "vitest";
import type { RefCallback } from "react";

afterEach(() => {
  vi.doUnmock("react");
  vi.resetModules();
});

it.each(["18.3.1", "19.3.1"])(
  "honors ref cleanup using React %s host semantics",
  async (version) => {
    vi.resetModules();
    vi.doMock("react", () => ({ version }));
    const { mergeRefs } = await import("./refs.js");
    const node = {};
    const release = vi.fn();
    const callback = vi.fn((value: object | null) =>
      value === null ? undefined : release
    );
    const objectRef: { current: object | null } = { current: null };
    expect(mergeRefs(undefined, objectRef)).toBe(objectRef);
    const merged = mergeRefs(callback, objectRef) as RefCallback<object>;
    const cleanup = merged(node);
    expect(objectRef.current).toBe(node);
    if (version.startsWith("19")) {
      expect(typeof cleanup).toBe("function");
      if (typeof cleanup !== "function") throw new Error("Missing cleanup");
      cleanup();
    } else {
      expect(cleanup).toBeUndefined();
      expect(merged(null)).toBeUndefined();
    }
    expect(objectRef.current).toBeNull();
    expect(release).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledExactlyOnceWith(node);

    release.mockClear();
    callback.mockClear();
    const single = mergeRefs(callback, undefined) as RefCallback<object>;
    const singleCleanup = single(node);
    if (version.startsWith("19")) {
      expect(single).toBe(callback);
      if (typeof singleCleanup !== "function")
        throw new Error("Missing cleanup");
      singleCleanup();
    } else {
      expect(singleCleanup).toBeUndefined();
      expect(single(null)).toBeUndefined();
    }
    expect(release).toHaveBeenCalledTimes(1);
  }
);

it("detaches a legacy callback and object ref on replacement", async () => {
  vi.resetModules();
  vi.doMock("react", () => ({ version: "18.3.1" }));
  const { mergeRefs } = await import("./refs.js");
  const callback = vi.fn<(value: object | null) => void>();
  const objectRef: { current: object | null } = { current: null };
  const merged = mergeRefs(callback, objectRef) as RefCallback<object>;
  const first = {};
  const second = {};
  expect(merged(first)).toBeUndefined();
  expect(merged(second)).toBeUndefined();
  expect(objectRef.current).toBe(second);
  expect(merged(null)).toBeUndefined();
  expect(objectRef.current).toBeNull();
  expect(callback.mock.calls).toEqual([[first], [null], [second], [null]]);
});
