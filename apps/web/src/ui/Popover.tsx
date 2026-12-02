/** Shared anchored overlays retain Radix focus/dismissal behavior and one motion policy. */
import * as RadixPopover from "@radix-ui/react-popover";
import { useCallback, type ComponentProps } from "react";
import "./popover.css";
import { focusOverlayOnOpen } from "./overlayFocus";
import { observePopoverPlacement } from "./popoverPlacementMotion";

export { Root, Trigger, Portal, Anchor, Arrow, Close } from "@radix-ui/react-popover";

export function Content({
  className = "",
  sideOffset = 8,
  collisionPadding = 12,
  onOpenAutoFocus,
  ref,
  ...props
}: ComponentProps<typeof RadixPopover.Content>) {
  const attachContent = useCallback(
    (content: HTMLDivElement | null) => {
      if (!content) return;
      const stopMotion = observePopoverPlacement(content);
      const cleanupRef = typeof ref === "function" ? ref(content) : undefined;
      if (ref && typeof ref !== "function") ref.current = content;
      return () => {
        stopMotion?.();
        if (typeof cleanupRef === "function") cleanupRef();
        else if (typeof ref === "function") ref(null);
        else if (ref) ref.current = null;
      };
    },
    [ref],
  );

  return (
    <RadixPopover.Content
      {...props}
      ref={attachContent}
      onOpenAutoFocus={(event) => {
        onOpenAutoFocus?.(event);
        focusOverlayOnOpen(event);
      }}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      className={`ui-popover ${className}`}
    />
  );
}
