/** @file popoverPlacementMotion.ts @description Motion for anchored popover side changes. @module ui */
import { motion } from "@quorem/ui/tokens";

/** Smooth side changes while regular positioning tracks the anchor directly. */
export function observePopoverPlacement(content: HTMLElement) {
  const wrapper = content.parentElement;
  if (!wrapper?.hasAttribute("data-radix-popper-content-wrapper")) return;

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let side = content.dataset.side;
  let transform = wrapper.style.transform;
  let animation: Animation | undefined;
  const stopMotion = () => {
    animation?.cancel();
    animation = undefined;
  };

  const observer = new MutationObserver(() => {
    const previousSide = side;
    const previousTransform = transform;
    side = content.dataset.side;
    transform = wrapper.style.transform;
    if (content.dataset.state !== "open" || reducedMotion.matches) {
      stopMotion();
      return;
    }
    // Radix parks the wrapper offscreen with a percentage transform before its first placement.
    if (
      !previousSide ||
      previousSide === side ||
      !previousTransform ||
      previousTransform.includes("%") ||
      !transform ||
      transform.includes("%")
    )
      return;

    const before = new DOMMatrixReadOnly(previousTransform);
    const after = new DOMMatrixReadOnly(transform);
    const [x, y] =
      animation?.playState === "running"
        ? getComputedStyle(wrapper).translate.split(" ").map(Number.parseFloat)
        : [];
    const dx = before.m41 - after.m41 + (x || 0);
    const dy = before.m42 - after.m42 + (y || 0);
    stopMotion();
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;

    // Animate a separate translate so Radix can keep updating the anchor transform.
    animation = wrapper.animate(
      { translate: [`${dx}px ${dy}px`, "0px 0px"] },
      { duration: Number.parseFloat(motion.fast), easing: motion.easing, fill: "backwards" },
    );
  });

  observer.observe(content, { attributeFilter: ["data-side", "data-state"] });
  observer.observe(wrapper, { attributeFilter: ["style"] });
  reducedMotion.addEventListener("change", stopMotion);
  return () => {
    observer.disconnect();
    reducedMotion.removeEventListener("change", stopMotion);
    stopMotion();
  };
}
