import { describe, expect, it } from "vitest";
import { runtimeProblems } from "./runtimeProblems";

describe("runtimeProblems", () => {
  it("names a fatal halt with its cycle and component", () => {
    const out = runtimeProblems({
      halted: { cycle: 7, reason: "error", details: 'comp 3 pin "in": clock lost' },
      haltCompId: 3,
      cycle: 7,
      contendedNets: [],
      netToWires: null,
      rootName: "main",
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ circuit: "main", comp_id: 3 });
    expect(out[0].message).toContain("Halted at cycle 7");
    expect(out[0].message).toContain("clock lost");
  });

  it("points a short at a wire on the contended net", () => {
    const out = runtimeProblems({
      halted: null,
      haltCompId: null,
      cycle: 4,
      contendedNets: [2, 5],
      netToWires: new Map([
        [2, [9]],
        [5, []],
      ]),
      rootName: "main",
    });
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ wire_idx: 9 });
    expect(out[1].wire_idx).toBeUndefined();
    expect(out[0].message).toContain("net 2");
  });

  it("does not report a pause as an error", () => {
    for (const reason of ["breakpoint", "floating-read", "stop"] as const) {
      expect(
        runtimeProblems({
          halted: { cycle: 1, reason, details: "paused" },
          haltCompId: 0,
          cycle: 1,
          contendedNets: [],
          netToWires: null,
          rootName: "main",
        }),
      ).toEqual([]);
    }
  });
});
