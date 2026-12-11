import { describe, expect, it } from "vitest";
import { compPins } from "./catalog";
import { compLayout } from "./layout";
import { CircuitDocument } from "../model/document";
import type { CsxComponent } from "../model/csx";

/**
 * Pins are the connection points, so every pin offset must sit on a **whole
 * grid unit**. Component origins are integers, and tunnels (and every other
 * part) can only be placed on those origins; a half/fractional pin can never be
 * reached exactly. This guards the symbol library against drifting off the grid.
 */

const TYPES = [
  "arith.adder",
  "arith.bit-extender",
  "arith.comparator",
  "arith.divider",
  "arith.multiplier",
  "arith.negator",
  "arith.shifter",
  "arith.subtractor",
  "debug.breakpoint",
  "gate.and",
  "gate.buffer",
  "gate.nand",
  "gate.nor",
  "gate.not",
  "gate.or",
  "gate.xnor",
  "gate.xor",
  "io.button",
  "io.hexdisplay",
  "io.led",
  "mem.ram",
  "mem.register",
  "mem.rom",
  "misc.text",
  "plexers.decoder",
  "plexers.demux",
  "plexers.mux",
  "plexers.priority-decoder",
  "wiring.clock",
  "wiring.constant",
  "wiring.controlled-buffer",
  "wiring.ground",
  "wiring.pin",
  "wiring.power",
  "wiring.probe",
  "wiring.reset",
  "wiring.resistor",
  "wiring.splitter",
  "wiring.transistor",
];

const ATTRS: Record<string, unknown>[] = [
  {},
  { inputs: 2 },
  { inputs: 3 },
  { inputs: 4 },
  { inputs: 5 },
  { inputBits: 2 },
  { inputBits: 3 },
  { inputBits: 4 },
  { inputBits: 8 },
  { bitsize: 8 },
  { bitsize: 16 },
  { bitsize: 32 },
  { bitsize: 32, radix: "bin" },
  { bitsize: 32, radix: "dec" },
  { splits: 2 },
  { splits: 3 },
  { splits: 4 },
  { splits: 5 },
  { selectBits: 1 },
  { selectBits: 2 },
  { selectBits: 3 },
];

const onGrid = (v: number): boolean => Number.isInteger(v);

describe("pin geometry — connection lattice", () => {
  it("every part's pins land on whole grid units", () => {
    const bad: string[] = [];
    for (const type of TYPES) {
      for (const attrs of ATTRS) {
        let pins;
        try {
          pins = compPins({ type, attrs }, []);
        } catch {
          continue; // attrs not valid for this type — skip that combination
        }
        for (const p of pins) {
          if (!onGrid(p.dx) || !onGrid(p.dy)) {
            bad.push(`${type} ${JSON.stringify(attrs)} ${p.name} = (${p.dx}, ${p.dy})`);
          }
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("every part's pins stay on whole grid units in every rotation", () => {
    const bad: string[] = [];
    for (const type of TYPES) {
      for (const attrs of ATTRS) {
        let pins;
        try {
          pins = compPins({ type, attrs }, []);
        } catch {
          continue; // attrs not valid for this type — skip that combination
        }
        if (pins.length === 0) continue;
        for (const rot of ["E", "S", "W", "N"] as const) {
          const comp: CsxComponent = {
            id: "c",
            type,
            pos: [0, 0],
            rot,
            ...(Object.keys(attrs).length > 0 && { attrs }),
          };
          for (const p of compLayout(comp).pins) {
            if (!onGrid(p.x) || !onGrid(p.y)) {
              bad.push(`${type} ${JSON.stringify(attrs)} ${rot} ${p.name} = (${p.x}, ${p.y})`);
            }
          }
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("subcircuit instance pins land on whole grid units", () => {
    const bad: string[] = [];
    for (const n of [1, 2, 3, 4, 5]) {
      const doc = CircuitDocument.create("a");
      const sub = doc.addCircuit("sub");
      for (let i = 0; i < n; i++) {
        doc.addComponent(sub, { type: "wiring.pin", pos: [0, 0], name: `i${i}` });
        doc.addComponent(sub, {
          type: "wiring.pin",
          pos: [0, 0],
          name: `o${i}`,
          attrs: { isOutput: true },
        });
      }
      const inst = doc.addComponent(0, {
        type: "subcircuit",
        pos: [0, 0],
        attrs: { circuit: "sub" },
      });
      const comp = doc.circuit(0).components.find((c) => c.id === inst)!;
      for (const p of compPins(comp, doc.circuits)) {
        if (!onGrid(p.dx) || !onGrid(p.dy)) {
          bad.push(`subcircuit(${n} ports) ${p.name} = (${p.dx}, ${p.dy})`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});
