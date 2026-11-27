import { describe, expect, it } from "vitest";
import { MAX_VISIBLE_TOASTS, pushToast, type Toast } from "./toasts";

/**
 * A burst of saves must not grow the toast column without bound: the stack
 * caps at MAX_VISIBLE_TOASTS and each new toast drops the oldest (top).
 */
describe("pushToast", () => {
  const toast = (id: number): Toast => ({ id, text: `toast ${id}` });

  it("appends while the stack is below the limit", () => {
    const stack = pushToast(pushToast([], toast(1)), toast(2));
    expect(stack.map((t) => t.id)).toEqual([1, 2]);
  });

  it("keeps only the newest MAX_VISIBLE_TOASTS toasts", () => {
    let stack: Toast[] = [];
    for (let id = 1; id <= MAX_VISIBLE_TOASTS + 3; id += 1) stack = pushToast(stack, toast(id));

    expect(stack).toHaveLength(MAX_VISIBLE_TOASTS);
    expect(stack.map((t) => t.id)).toEqual([4, 5, 6, 7, 8]);
  });

  it("does not mutate the given stack", () => {
    const stack = [toast(1)];
    pushToast(stack, toast(2), 1);
    expect(stack.map((t) => t.id)).toEqual([1]);
  });
});
