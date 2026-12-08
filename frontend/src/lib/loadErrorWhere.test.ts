import { describe, expect, it } from "vitest";
import { loadErrorWhere } from "./loadErrorWhere";
import { CircuitDocument } from "../model/document";
import type { LoadError } from "../ipc/types";

function docWithWire() {
  // `fromJson` is deliberately lenient about references (the engine is the
  // authority), so this can model the broken file a load error describes.
  return CircuitDocument.fromJson(
    JSON.stringify({
      format: "circuitsim-plus-plus",
      version: 13,
      name: "t",
      settings: { clockHz: 1, delayTable: "mips-r2000-2um-v1" },
      circuits: [
        {
          name: "t",
          components: [{ id: "c0", type: "wiring.constant", pos: [0, 0], attrs: { value: "1" } }],
          wires: [
            {
              a: { comp: "c0", pin: "out" },
              b: { comp: "missing", pin: "in" },
              points: [
                [3, 1],
                [6, 1],
              ],
            },
          ],
        },
      ],
    }),
  );
}

describe("loadErrorWhere", () => {
  it("names a component error and its position", () => {
    const doc = docWithWire();
    const err: LoadError = {
      kind: "other",
      message: "component 'c0': bad attr",
      circuit: "t",
      comp_id: 0,
    };
    expect(loadErrorWhere(doc, err)).toBe("component c0 at (0, 0)");
  });

  it("describes both ends of a wire, including a missing one", () => {
    const doc = docWithWire();
    const err: LoadError = {
      kind: "unresolved-pin",
      message: "wire 0 is attached to unknown component 'missing'",
      circuit: "t",
      wire_idx: 0,
    };
    expect(loadErrorWhere(doc, err)).toBe("c0.out at (3, 1) ↔ missing.in at (6, 1)");
  });

  it("returns null when the error names nothing locatable", () => {
    const doc = docWithWire();
    expect(loadErrorWhere(doc, { kind: "other", message: "bad header", circuit: "" })).toBeNull();
  });
});
