/**
 * Toast-stack bookkeeping. Toasts are transient confirmations ("Saved …",
 * "Reset …") stacked bottom-right. A burst of actions (Ctrl+S held down) would
 * otherwise add one per press until the column covers the canvas, so the stack
 * keeps only the newest few — a new toast pushes the oldest off the top.
 */

export interface Toast {
  id: number;
  text: string;
  closing?: boolean;
}

/** How many toasts may be visible at once. */
export const MAX_VISIBLE_TOASTS = 5;

/**
 * Append `toast`, dropping the oldest entries when the stack is full. Returns a
 * new array; the input is not mutated.
 */
export function pushToast(
  toasts: readonly Toast[],
  toast: Toast,
  limit: number = MAX_VISIBLE_TOASTS,
): Toast[] {
  const next = [...toasts, toast];
  return next.length > limit ? next.slice(next.length - limit) : next;
}
