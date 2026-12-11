import { describe, expect, it } from "vitest";
import type { LoadError } from "../ipc/types";
import { dedupeProblems, problemKey } from "./problems";

const err = (over: Partial<LoadError> = {}): LoadError => ({
  kind: "other",
  message: "bad",
  circuit: "main",
  ...over,
});

describe("problemKey / dedupeProblems", () => {
  it("keeps one row when live state and a check describe the same fault", () => {
    const live = err({ comp_id: 3 });
    const check = err({ comp_id: 3 });
    expect(dedupeProblems([live, check])).toEqual([live]);
  });

  it("keeps faults apart when their location or message differs", () => {
    const a = err({ comp_id: 3 });
    const b = err({ comp_id: 4 });
    const c = err({ comp_id: 3, message: "worse" });
    expect(dedupeProblems([a, b, c])).toHaveLength(3);
    expect(problemKey(a)).not.toBe(problemKey(b));
  });

  it("preserves first-seen order", () => {
    const a = err({ message: "a" });
    const b = err({ message: "b" });
    expect(dedupeProblems([b, a, b]).map((e) => e.message)).toEqual(["b", "a"]);
  });
});
