import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { SquircleMask as LegacyMask } from "@mincho-js/react/squircle";
import { SquircleMask } from "@mincho-js/squircle/react";

const NativeObserver = window.ResizeObserver;
let observers = 0;
let disconnected = 0;
const active = new Set();
class TrackedObserver extends NativeObserver {
  targets = new Set();
  constructor(callback) {
    super(callback);
    observers++;
  }
  observe(target, options) {
    this.targets.add(target);
    active.add(target);
    super.observe(target, options);
  }
  unobserve(target) {
    this.targets.delete(target);
    active.delete(target);
    super.unobserve(target);
  }
  disconnect() {
    disconnected++;
    this.targets.forEach((target) => active.delete(target));
    this.targets.clear();
    super.disconnect();
  }
}
window.ResizeObserver = TrackedObserver;
const supportsShape = CSS.supports(
  "clip-path",
  "shape(from 0 0, line to 100% 0, line to 0 100%, close)"
);
const props = {
  radius: 18,
  smoothing: 0.7,
  style: { width: 200, height: 100 }
};
let legacy;
let standalone;

function snapshot() {
  const styles = [...document.querySelectorAll("style[data-mincho-squircle]")];
  return {
    sameComponent: LegacyMask === SquircleMask,
    supportsShape,
    observers,
    active: active.size,
    disconnected,
    sheets: styles.length,
    rules: styles
      .flatMap((style) => [...(style.sheet?.cssRules ?? [])])
      .filter((rule) => rule.cssText.includes("mincho-squircle-r18-s0_7"))
      .length
  };
}

window.SquircleMixedFixture = {
  mount() {
    legacy = createRoot(document.getElementById("legacy"));
    standalone = createRoot(document.getElementById("standalone"));
    flushSync(() => {
      legacy.render(createElement(LegacyMask, props));
      standalone.render(createElement(SquircleMask, props));
    });
    return snapshot();
  },
  unmountLegacy() {
    legacy.unmount();
    return snapshot();
  },
  unmountStandalone() {
    standalone.unmount();
    return snapshot();
  }
};
