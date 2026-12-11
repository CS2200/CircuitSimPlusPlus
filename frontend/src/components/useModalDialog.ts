import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Shared modal behaviour (UI_OVERHAUL §99): move focus into the dialog when it
 * opens, keep Tab inside it, route Escape to its cancel action, and return
 * focus to the trigger when it closes. Every app dialog is conditionally
 * rendered, so the effect keys on `active` and finds the card through `ref`.
 *
 * Callbacks are read through a ref: an inline `onEscape` on every render must
 * not re-run the effect (which would steal focus back on each keystroke).
 */

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

export interface ModalOptions {
  /** False while the dialog is mounted but hidden. Defaults to true. */
  active?: boolean;
  onEscape?: () => void;
  /** Focus this control first instead of the first focusable element. */
  initialFocusRef?: RefObject<HTMLElement | null>;
}

export function useModalDialog(
  containerRef: RefObject<HTMLElement | null>,
  options: ModalOptions = {},
): void {
  const latest = useRef(options);
  useLayoutEffect(() => {
    latest.current = options;
  });
  const active = options.active ?? true;

  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (container === null) return;

    const previous = document.activeElement;
    const focusables = (): HTMLElement[] =>
      [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (el) => el.getClientRects().length > 0,
      );

    const first = latest.current.initialFocusRef?.current ?? focusables()[0] ?? null;
    if (first !== null) first.focus();
    else {
      // No control at all: make the card itself the focus target so Tab does
      // not walk the page behind it.
      container.tabIndex = -1;
      container.focus();
    }

    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        latest.current.onEscape?.();
        return;
      }
      if (e.key !== "Tab") return;
      const list = focusables();
      if (list.length === 0) {
        e.preventDefault();
        container.focus();
        return;
      }
      const firstEl = list[0];
      const lastEl = list[list.length - 1];
      const current = document.activeElement;
      const inside = current instanceof Node && container.contains(current);
      if (e.shiftKey) {
        if (!inside || current === firstEl) {
          e.preventDefault();
          lastEl.focus();
        }
      } else if (!inside || current === lastEl) {
        e.preventDefault();
        firstEl.focus();
      }
    };

    // Bubble, not capture: an inner widget (a Select dropdown, a text field)
    // gets Escape/Tab first and can stop it; the dialog handles what remains.
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [containerRef, active]);
}
