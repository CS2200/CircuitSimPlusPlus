import { describe, expect, it } from "vitest";
import { CircuitDocument } from "../model/document";
import type { LoadError } from "../ipc/types";
import { explainedByTunnelWidth, mergeTunnelLoadErrors } from "./tunnelDiagnostics";

function docWithTunnelWidthMismatch() {
  return CircuitDocument.fromJson(
    JSON.stringify({
      format: "circuitsim-plus-plus",
      version: 13,
      name: "local-width",
      settings: { clockHz: 1, delayTable: "mips-r2000-2um-v1" },
      circuits: [
        {
          name: "main",
          components: [
            { id: "one", type: "wiring.constant", pos: [0, 0], attrs: { bitsize: 1 } },
            { id: "wide", type: "wiring.constant", pos: [0, 6], attrs: { bitsize: 4 } },
            { id: "t1", type: "wiring.tunnel", pos: [8, 0], attrs: { label: "X", bitsize: 1 } },
            { id: "t2", type: "wiring.tunnel", pos: [8, 6], attrs: { label: "X", bitsize: 1 } },
          ],
          wires: [
            {
              a: { comp: "t1", pin: "local" },
              b: { comp: "one", pin: "out" },
              points: [
                [9, 1],
                [3, 1],
              ],
            },
            {
              a: { comp: "t2", pin: "local" },
              b: { comp: "wide", pin: "out" },
              points: [
                [9, 7],
                [3, 7],
              ],
            },
          ],
        },
      ],
    }),
  );
}

describe("tunnel diagnostics", () => {
  it("replaces the core's first-pin bitsize error with the offending tunnel port", () => {
    const doc = docWithTunnelWidthMismatch();
    const core: LoadError = {
      kind: "bitsize-mismatch",
      message: "net connects pins of different widths: main: t1 (1 bits), main: wide.out (4 bits)",
      circuit: "main",
      comp_id: 2,
    };
    expect(explainedByTunnelWidth(core, doc)).toBe(true);
    const merged = mergeTunnelLoadErrors([core], doc);
    expect(merged[0].message).toContain("t2 connects to wide.out (4-bit)");
    expect(merged.some((e) => e.message.includes("t1 (1 bits)"))).toBe(false);
    // Fix lands on the offending port (t2 is component index 3).
    expect(merged[0].comp_id).toBe(3);
  });

  it("keeps an unrelated core bitsize error", () => {
    const doc = docWithTunnelWidthMismatch();
    const other: LoadError = {
      kind: "bitsize-mismatch",
      message: "net connects pins of different widths: main: c9.q (8 bits), main: c10.in (4 bits)",
      circuit: "main",
      comp_id: 0,
    };
    expect(explainedByTunnelWidth(other, doc)).toBe(false);
    expect(mergeTunnelLoadErrors([other], doc)).toContainEqual(other);
  });
});
