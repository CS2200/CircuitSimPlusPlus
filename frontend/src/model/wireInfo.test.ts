import { describe, expect, it } from "vitest";
import type { CsxCircuit, CsxComponent } from "./csx";
import type { WirePin } from "./wireInfo";
import { wireInfo } from "./wireInfo";

/** Pins by type, enough for the width/driver lookup. */
function pinsOf(comp: CsxComponent): WirePin[] {
  if (comp.type === "wiring.constant") {
    const bitsize = Number(comp.attrs?.bitsize ?? 1);
    return [{ name: "out", kind: "out", bitsize }];
  }
  if (comp.type === "wiring.probe") {
    const bitsize = Number(comp.attrs?.bitsize ?? 1);
    return [{ name: "in", kind: "in", bitsize }];
  }
  return [];
}

function circuit(): CsxCircuit {
  return {
    name: "main",
    components: [
      // A hand-authored id containing ':' must still resolve through the net's
      // `comp:pin` key.
      { id: "clock:main", type: "wiring.constant", pos: [0, 0], attrs: { bitsize: 4 } },
      { id: "p", type: "wiring.probe", pos: [10, 0], attrs: { bitsize: 4 } },
    ],
    wires: [
      {
        a: { comp: "clock:main", pin: "out" },
        b: { comp: "p", pin: "in" },
        points: [
          [5, 1],
          [10, 1],
        ],
      },
    ],
  };
}

describe("wireInfo", () => {
  it("finds the driving pin and declared widths across the net", () => {
    expect(wireInfo(circuit(), 0, pinsOf)).toEqual({
      bitsize: 4,
      driver: { compId: "clock:main", pin: "out" },
      widths: [4],
    });
  });

  it("falls back to 1 for a wire with no resolvable driver", () => {
    const c = circuit();
    c.components = [];
    expect(wireInfo(c, 0, pinsOf)).toEqual({ bitsize: 1, driver: null, widths: [] });
  });

  it("returns a safe default for a missing wire", () => {
    expect(wireInfo(circuit(), 99, pinsOf)).toEqual({ bitsize: 1, driver: null, widths: [] });
  });
});
