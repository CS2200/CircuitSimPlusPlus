import { describe, expect, it } from "vitest";
import type { CsxWire, Rotation } from "../model/csx";
import { CircuitDocument } from "../model/document";
import { compLayout } from "./layout";
import type { WireValue } from "../ipc/types";
import { FALLBACK_THEME } from "../render/theme";
import {
  clockLevelOf,
  comparatorPinLabel,
  danglingPins,
  DocScene,
  ellipsize,
  fitValueLine,
  memPreviewWord,
  pickWireLabelAt,
  pinStateColor,
  readableOn,
  resolvePinMarks,
  safeWidthFix,
  splitterPaths,
  tunnelTagSites,
  valueCardLines,
  valueTextAtWidth,
  widthMismatchMessage,
  wireStateColor,
  wrapCardText,
} from "./docScene";

/**
 * A long subcircuit pin name must not spill across the instance box: it is cut
 * with an ellipsis (same treatment as the value readouts).
 */
describe("ellipsize", () => {
  it("leaves a label that fits untouched", () => {
    expect(ellipsize("EXACTLY8", 8)).toBe("EXACTLY8");
    expect(ellipsize("sel", 8)).toBe("sel");
  });

  it("cuts a long label and marks it with an ellipsis", () => {
    expect(ellipsize("very_long_pin_name", 6)).toBe("very_…");
  });
});

/**
 * A clock must not "light up" when the circuit is merely loaded or edited: an
 * unwired clock is idle (neutral) until its first rising edge, so a reload —
 * which resets the cycle to 0 — cannot paint it high. (Bug report: "the clock
 * lights up on arbitrary circuit modifications".)
 */
describe("clockLevelOf", () => {
  it("prefers the value the engine actually drives", () => {
    expect(clockLevelOf(true, 0)).toBe(true);
    expect(clockLevelOf(false, 7)).toBe(false);
  });

  it("is idle (neutral) before the first rising edge", () => {
    expect(clockLevelOf(undefined, 0)).toBeNull();
    expect(clockLevelOf(undefined, undefined)).toBeNull();
  });

  it("alternates as an unwired clock is ticked", () => {
    expect(clockLevelOf(undefined, 1)).toBe(false);
    expect(clockLevelOf(undefined, 2)).toBe(true);
  });
});

describe("junction collar (coincident connected pins)", () => {
  const junctionsOf = (scene: DocScene): { at: { x: number; y: number }; count: number }[] =>
    (scene as unknown as { pinJunctions: { at: { x: number; y: number }; count: number }[] })
      .pinJunctions;

  it("marks two coincident pins joined by a zero-length wire", () => {
    const doc = CircuitDocument.create();
    const and = doc.addComponent(0, { type: "gate.and", pos: [10, 10] });
    const konst = doc.addComponent(0, { type: "wiring.constant", pos: [7, 10] });
    doc.addWire(0, {
      a: { comp: konst, pin: "out" },
      b: { comp: and, pin: "in0" },
      points: [
        [10, 11],
        [10, 11],
      ],
    });
    const scene = new DocScene();
    scene.sync(doc, 0);
    expect(junctionsOf(scene)).toEqual([{ at: { x: 10, y: 11 }, count: 2 }]);
  });

  it("does not mark pins that merely overlap without a connection", () => {
    const doc = CircuitDocument.create();
    doc.addComponent(0, { type: "gate.and", pos: [10, 10] });
    doc.addComponent(0, { type: "wiring.constant", pos: [7, 10] });
    const scene = new DocScene();
    scene.sync(doc, 0);
    expect(junctionsOf(scene)).toEqual([]);
  });

  it("drops a free-end X once a new wire joins that point", () => {
    const doc = CircuitDocument.create();
    const k = doc.addComponent(0, { type: "wiring.constant", pos: [0, 0] });
    doc.addWire(0, {
      a: { free: [5, 1] },
      b: { free: [7, 1] },
      points: [
        [5, 1],
        [7, 1],
      ],
    });
    doc.addWire(0, {
      a: { comp: k, pin: "out" },
      b: { join: { wire: 0, segment: 0 } },
      points: [
        [3, 1],
        [7, 1],
      ],
    });
    const scene = new DocScene();
    scene.sync(doc, 0);
    const ends = (scene as unknown as { freeEnds: { at: { x: number; y: number } }[] }).freeEnds;
    // The far end is still open; the joined end is no longer a stale X.
    expect(ends.map((e) => `${e.at.x},${e.at.y}`)).toEqual(["5,1"]);
  });
});

describe("invalid tunnel groups", () => {
  it("keeps the canvas animating for an unlabelled tunnel port", () => {
    const doc = CircuitDocument.create();
    doc.addComponent(0, { type: "wiring.tunnel", pos: [0, 0] });
    const scene = new DocScene();
    scene.sync(doc, 0);
    expect(scene.hasWarning()).toBe(true);
  });

  it("does not warn for a complete, wired group", () => {
    const doc = CircuitDocument.create();
    const a = doc.addComponent(0, { type: "wiring.constant", pos: [0, 0] });
    const b = doc.addComponent(0, { type: "wiring.probe", pos: [10, 0] });
    const t1 = doc.addComponent(0, {
      type: "wiring.tunnel",
      pos: [4, 0],
      attrs: { label: "A" },
    });
    const t2 = doc.addComponent(0, {
      type: "wiring.tunnel",
      pos: [7, 0],
      attrs: { label: "A" },
    });
    doc.addWire(0, {
      a: { comp: a, pin: "out" },
      b: { comp: t1, pin: "local" },
      points: [
        [3, 1],
        [4, 1],
      ],
    });
    doc.addWire(0, {
      a: { comp: t2, pin: "local" },
      b: { comp: b, pin: "in" },
      points: [
        [9, 1],
        [10, 1],
      ],
    });
    const scene = new DocScene();
    scene.sync(doc, 0);
    expect(scene.hasWarning()).toBe(false);
  });
});

describe("splitter rail follows rotation", () => {
  it("draws a vertical rail east and a horizontal rail south, with every pin tapped", () => {
    const attrs = { busBits: 4, splits: { a: [0], b: [1], c: [2] } };
    const east = compLayout({ id: "s", type: "wiring.splitter", pos: [0, 0], rot: "E", attrs });
    const e = splitterPaths(east, "E");
    const e0 = e.rail[0] as { x: number; y: number };
    const e1 = e.rail[1] as { x: number; y: number };
    expect(e0.x).toBe(e1.x);
    expect(e0.y).not.toBe(e1.y);
    for (const p of east.pins) {
      expect(
        e.taps.some(
          (cmd) => cmd.t === "L" && Math.abs(cmd.x - p.x) < 1e-9 && Math.abs(cmd.y - p.y) < 1e-9,
        ),
      ).toBe(true);
    }

    const south = compLayout({ id: "s", type: "wiring.splitter", pos: [0, 0], rot: "S", attrs });
    const s = splitterPaths(south, "S");
    const s0 = s.rail[0] as { x: number; y: number };
    const s1 = s.rail[1] as { x: number; y: number };
    expect(s0.y).toBe(s1.y);
    expect(s0.x).not.toBe(s1.x);
    for (const p of south.pins) {
      expect(
        s.taps.some(
          (cmd) => cmd.t === "L" && Math.abs(cmd.x - p.x) < 1e-9 && Math.abs(cmd.y - p.y) < 1e-9,
        ),
      ).toBe(true);
    }
  });
});

describe("comparator pin labels follow rotation", () => {
  const labelsAt = (rot: Rotation) => {
    const layout = compLayout({
      id: "c",
      type: "arith.comparator",
      pos: [10, 20],
      rot,
      attrs: { bitsize: 4 },
    });
    return layout.pins
      .filter((p) => ["a", "b", "lt", "eq", "gt"].includes(p.name))
      .map((pin) => ({ pin, label: comparatorPinLabel(layout.rect, pin), rect: layout.rect }));
  };

  it("keeps each label inside the body beside its pin, in every facing", () => {
    for (const rot of ["E", "S", "W", "N"] as const) {
      const labels = labelsAt(rot);
      expect(labels).toHaveLength(5);
      for (const { pin, label, rect } of labels) {
        expect(label.x).toBeGreaterThanOrEqual(rect.x);
        expect(label.x).toBeLessThanOrEqual(rect.x + rect.w);
        expect(label.y).toBeGreaterThanOrEqual(rect.y);
        expect(label.y).toBeLessThanOrEqual(rect.y + rect.h);
        expect(label.align).toBe(
          pin.facing === "E" ? "right" : pin.facing === "W" ? "left" : "center",
        );
      }
      // Every label lands on a distinct spot: N/S used to stack all three
      // relation glyphs on the right edge at the same y.
      expect(new Set(labels.map(({ label }) => `${label.x},${label.y}`)).size).toBe(5);
    }
  });

  it("puts east/west labels on the pin's row and north/south labels over its column", () => {
    for (const rot of ["E", "W"] as const) {
      for (const { pin, label } of labelsAt(rot)) expect(label.y).toBe(pin.y);
    }
    for (const rot of ["N", "S"] as const) {
      for (const { pin, label } of labelsAt(rot)) expect(label.x).toBe(pin.x);
    }
  });
});

describe("pin marker state colour", () => {
  const val = (v: string, x = "", z = ""): WireValue => ({ v, x, z });

  it("leaves an un-driven pin to its family colour", () => {
    expect(pinStateColor(undefined, 1, FALLBACK_THEME)).toBeNull();
  });

  it("uses the wire's state colours for a single-bit pin", () => {
    expect(pinStateColor(val("0"), 1, FALLBACK_THEME)).toBe(wireStateColor(FALLBACK_THEME, "low"));
    expect(pinStateColor(val("1"), 1, FALLBACK_THEME)).toBe(wireStateColor(FALLBACK_THEME, "high"));
    expect(pinStateColor(val("", "1"), 1, FALLBACK_THEME)).toBe(FALLBACK_THEME.wire.x);
    expect(pinStateColor(val("", "", "1"), 1, FALLBACK_THEME)).toBe(FALLBACK_THEME.wire.z);
  });

  it("keeps a known bus on the shared bus hue but still shows X/Z", () => {
    expect(pinStateColor(val("5"), 4, FALLBACK_THEME)).toBe(FALLBACK_THEME.bus[0]);
    expect(pinStateColor(val("", "1"), 4, FALLBACK_THEME)).toBe(FALLBACK_THEME.wire.x);
    expect(pinStateColor(val("", "", "1"), 4, FALLBACK_THEME)).toBe(FALLBACK_THEME.wire.z);
  });
});

describe("coincident pin marker colours", () => {
  const fallback = (kind: "in" | "out" | "inout"): string =>
    kind === "out" ? "out" : kind === "in" ? "in" : "other";

  it("lets a default marker inherit a live state at the same point", () => {
    // An unconnected output disc sits on a driven input square; the disc is
    // drawn last, so without sharing it would hide the green square.
    const marks = resolvePinMarks(
      [
        { at: { x: 0, y: 1 }, kind: "in", state: FALLBACK_THEME.wire.high },
        { at: { x: 0, y: 1 }, kind: "out", state: null },
      ],
      fallback,
    );
    expect(marks.map((m) => m.color)).toEqual([FALLBACK_THEME.wire.high, FALLBACK_THEME.wire.high]);
  });

  it("lets a floating Z marker inherit a definite state at the same point", () => {
    // Real engine values arrive for every pin: the unconnected side is Z, not
    // `null`. It must not cover the driven marker with blue.
    const marks = resolvePinMarks(
      [
        { at: { x: 0, y: 1 }, kind: "in", state: FALLBACK_THEME.wire.high },
        { at: { x: 0, y: 1 }, kind: "out", state: FALLBACK_THEME.wire.z, floating: true },
      ],
      fallback,
    );
    expect(marks.map((m) => m.color)).toEqual([FALLBACK_THEME.wire.high, FALLBACK_THEME.wire.high]);
  });

  it("keeps each live pin's own state and does not colour isolated defaults", () => {
    const marks = resolvePinMarks(
      [
        { at: { x: 0, y: 1 }, kind: "in", state: FALLBACK_THEME.wire.high },
        { at: { x: 0, y: 1 }, kind: "out", state: FALLBACK_THEME.wire.x },
        { at: { x: 5, y: 5 }, kind: "in", state: null },
      ],
      fallback,
    );
    expect(marks[0]?.color).toBe(FALLBACK_THEME.wire.high);
    expect(marks[1]?.color).toBe(FALLBACK_THEME.wire.x);
    expect(marks[2]?.color).toBe("in");
  });
});

describe("danglingPins", () => {
  const gate = [
    { name: "in0", kind: "in" as const },
    { name: "in1", kind: "in" as const },
    { name: "out", kind: "out" as const },
  ];

  it("flags the unconnected inputs of a part that is otherwise wired up", () => {
    // Output wired, no inputs: the classic "forgot to connect it".
    expect(danglingPins(gate, (p) => p === "out").map((p) => p.name)).toEqual(["in0", "in1"]);
    // One input wired: only the open one is flagged.
    expect(danglingPins(gate, (p) => p === "in0").map((p) => p.name)).toEqual(["in1"]);
  });

  it("stays quiet for an untouched part and for a fully wired one", () => {
    expect(danglingPins(gate, () => false)).toEqual([]);
    expect(danglingPins(gate, () => true)).toEqual([]);
  });

  it("never flags outputs or inouts", () => {
    // A decoder's unused outputs are not mistakes.
    const dec = [
      { name: "in", kind: "in" as const },
      { name: "out0", kind: "out" as const },
      { name: "out1", kind: "out" as const },
    ];
    expect(danglingPins(dec, (p) => p === "in")).toEqual([]);
    // A splitter's taps are plumbing, not inputs the user owes.
    const split = [
      { name: "bus", kind: "inout" as const },
      { name: "b0", kind: "inout" as const },
    ];
    expect(danglingPins(split, (p) => p === "bus")).toEqual([]);
    const ram = [
      { name: "addr", kind: "in" as const },
      { name: "din", kind: "in" as const },
      { name: "dout", kind: "out" as const },
    ];
    expect(danglingPins(ram, (p) => p === "addr").map((p) => p.name)).toEqual(["din"]);
  });
});

describe("canvas diagnostics", () => {
  it("turns a width mismatch into one named warning with a badge anchor", () => {
    const d = CircuitDocument.create();
    const not = d.addComponent(0, { type: "gate.not", pos: [0, 0], attrs: { bitsize: 1 } });
    const reg = d.addComponent(0, { type: "mem.register", pos: [8, 0], attrs: { bitsize: 8 } });
    d.addWire(0, {
      a: { comp: not, pin: "out" },
      b: { comp: reg, pin: "d" },
      points: [
        [3, 1],
        [8, 1],
      ],
    });
    const scene = new DocScene();
    scene.sync(d, 0);
    const warnings = scene.warningsOnSheet().filter((w) => w.kind === "width-mismatch");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ kind: "width-mismatch", widths: [1, 8], wireIdx: 0 });
    expect(warnings[0].message).toContain("1-bit and 8-bit");
    expect(warnings[0].message).toContain("resize");
    expect(warnings[0].at).toEqual({ x: 5.5, y: 1 });
    expect(warnings[0].pins?.map((p) => `${p.pin}:${p.bits}`)).toEqual(["out:1", "d:8"]);
    expect(scene.hasWarning()).toBe(true);
  });

  it("puts a tunnel width warning on the offending port, not the whole group", () => {
    const d = CircuitDocument.create();
    d.addComponent(0, {
      type: "wiring.tunnel",
      pos: [0, 0],
      attrs: { label: "X", bitsize: 8 },
    });
    d.addComponent(0, {
      type: "wiring.tunnel",
      pos: [8, 0],
      attrs: { label: "X", bitsize: 8 },
    });
    const bad = d.addComponent(0, {
      type: "wiring.tunnel",
      pos: [16, 0],
      attrs: { label: "X", bitsize: 1 },
    });
    const scene = new DocScene();
    scene.sync(d, 0);
    const warnings = scene
      .warningsOnSheet()
      .filter((w) => w.kind === "width-mismatch" && w.tunnel === true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ compId: bad, widths: [1, 8] });
    expect(warnings[0].message).toContain("expects 8-bit");
    // Hovering the offending port finds the same warning.
    const comp = d.circuit(0).components.find((c) => c.id === bad)!;
    const local = compLayout(comp, d.circuits).pins.find((p) => p.name === "local")!;
    expect(scene.warningAt({ x: local.x, y: local.y })).toBe(warnings[0]);
  });

  it("keeps one width warning per net, not one per wire in the net", () => {
    const d = CircuitDocument.create();
    const not = d.addComponent(0, { type: "gate.not", pos: [0, 0], attrs: { bitsize: 1 } });
    const reg = d.addComponent(0, { type: "mem.register", pos: [12, 0], attrs: { bitsize: 8 } });
    const mid = d.addComponent(0, { type: "wiring.probe", pos: [8, 5], attrs: { bitsize: 8 } });
    d.addWire(0, {
      a: { comp: not, pin: "out" },
      b: { comp: reg, pin: "d" },
      points: [
        [3, 1],
        [5, 1],
      ],
    });
    // A second wire on the SAME net, joined onto the first.
    d.addWire(0, {
      a: { join: { wire: 0, segment: 0 } },
      b: { comp: mid, pin: "in" },
      points: [
        [4, 1],
        [4, 5],
        [8, 5],
      ],
    });
    const scene = new DocScene();
    scene.sync(d, 0);
    expect(scene.warningsOnSheet().filter((w) => w.kind === "width-mismatch")).toHaveLength(1);
  });

  it("reports a dangling input by part and pin name", () => {
    const d = CircuitDocument.create();
    const and = d.addComponent(0, { type: "gate.and", pos: [0, 0] });
    const not = d.addComponent(0, { type: "gate.not", pos: [8, 0] });
    d.addWire(0, {
      a: { comp: and, pin: "out" },
      b: { comp: not, pin: "in" },
      points: [
        [5, 1],
        [8, 1],
      ],
    });
    const scene = new DocScene();
    scene.sync(d, 0);
    const warnings = scene.warningsOnSheet().filter((w) => w.kind === "dangling-pin");
    expect(warnings.map((w) => w.pin)).toEqual(["in0", "in1"]);
    expect(warnings[0].message).toContain("Unconnected input 'in0'");
    expect(warnings[0].partName).toBe("AND Gate");
    expect(scene.hasWarning()).toBe(true);
  });

  it("formats any number of widths as a sentence", () => {
    expect(widthMismatchMessage([1, 8])).toContain("1-bit and 8-bit");
    expect(widthMismatchMessage([1, 2, 8])).toContain("1-bit, 2-bit and 8-bit");
  });

  it("finds the diagnostic under the pointer (4.2)", () => {
    const d = CircuitDocument.create();
    const not = d.addComponent(0, { type: "gate.not", pos: [0, 0], attrs: { bitsize: 1 } });
    const reg = d.addComponent(0, { type: "mem.register", pos: [8, 0], attrs: { bitsize: 8 } });
    d.addWire(0, {
      a: { comp: not, pin: "out" },
      b: { comp: reg, pin: "d" },
      points: [
        [3, 1],
        [8, 1],
      ],
    });
    const scene = new DocScene();
    scene.sync(d, 0);
    // On the wire: the mismatch explains itself.
    expect(scene.warningAt({ x: 5.5, y: 1 })).toMatchObject({
      kind: "width-mismatch",
      wireIdx: 0,
    });
    // On a dangling pin: the pin wins over the nearby wire.
    const regPin = scene.warningAt({ x: 10, y: 4 });
    expect(regPin?.kind).toBe("dangling-pin");
    // Ordinary copper / empty space: nothing.
    expect(scene.warningAt({ x: 5.5, y: 9 })).toBeNull();
  });

  it("leaves a hanging wire end alone unless a tunnel needs it", () => {
    const d = CircuitDocument.create();
    const k = d.addComponent(0, { type: "wiring.constant", pos: [0, 0] });
    d.addWire(0, {
      a: { comp: k, pin: "out" },
      b: { free: [7, 1] },
      points: [
        [3, 1],
        [7, 1],
      ],
    });
    const scene = new DocScene();
    scene.sync(d, 0);
    // An open end is a legal state (an intentional floating wire); the X marks
    // it, but it is not a diagnostic and does not animate the canvas.
    expect(scene.warningAt({ x: 7, y: 1 })).toBeNull();
    expect(scene.hasWarning()).toBe(false);
  });

  it("wraps a long diagnostic sentence for the hover card", () => {
    const lines = wrapCardText("Width mismatch: this net joins 1-bit and 8-bit pins.");
    expect(lines.join(" ")).toBe("Width mismatch: this net joins 1-bit and 8-bit pins.");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((l) => l.length <= 44)).toBe(true);
    // A single overlong token is hard-cut rather than allowed to overflow.
    expect(wrapCardText("x".repeat(50), 10)).toEqual([
      "x".repeat(10),
      "x".repeat(10),
      "x".repeat(10),
      "x".repeat(10),
      "x".repeat(10),
    ]);
  });

  it("offers a safe width fix only when one driver's width is unambiguous", () => {
    const base = {
      kind: "width-mismatch" as const,
      message: "mismatch",
      at: { x: 0, y: 0 },
    };
    // One 8-bit output driver, one 1-bit sink: use the driver's width.
    expect(
      safeWidthFix({
        ...base,
        pins: [
          { compId: "reg", pin: "q", bits: 8, kind: "out" },
          { compId: "probe", pin: "in", bits: 1, kind: "in" },
        ],
      }),
    ).toEqual({
      width: 8,
      pins: [{ compId: "probe", pin: "in", bits: 1, kind: "in" }],
    });

    // Two output drivers disagree: never guess which side is intended.
    expect(
      safeWidthFix({
        ...base,
        pins: [
          { compId: "a", pin: "q", bits: 8, kind: "out" },
          { compId: "b", pin: "out", bits: 4, kind: "out" },
        ],
      }),
    ).toBeNull();

    // No driver, but a strict majority names the width.
    expect(
      safeWidthFix({
        ...base,
        pins: [
          { compId: "a", pin: "in", bits: 8, kind: "in" },
          { compId: "b", pin: "in", bits: 8, kind: "in" },
          { compId: "c", pin: "in", bits: 1, kind: "in" },
        ],
      })?.width,
    ).toBe(8);

    // A splitter/tunnel pin is a shape, not a resizeable data pin.
    expect(
      safeWidthFix({
        ...base,
        pins: [
          { compId: "reg", pin: "q", bits: 8, kind: "out" },
          { compId: "split", pin: "bus", bits: 4, kind: "inout" },
        ],
      }),
    ).toBeNull();
  });
});

describe("valueTextAtWidth", () => {
  const hex = (h: string) => ({ v: h, x: "", z: "" });

  it("pads hex to the pin's width, so 4 bits is 1 char and 8 bits is 2", () => {
    expect(valueTextAtWidth(hex("5"), "hex", 4)).toBe("0x5");
    expect(valueTextAtWidth(hex("5"), "hex", 8)).toBe("0x05");
    expect(valueTextAtWidth(hex(""), "hex", 8)).toBe("0x00");
    expect(valueTextAtWidth(hex("5"), "hex", 32)).toBe("0x00000005");
  });

  it("pads binary to the bit count and leaves decimal alone", () => {
    expect(valueTextAtWidth(hex("5"), "bin", 8)).toBe("0b00000101");
    // A decimal number has no fixed digit count.
    expect(valueTextAtWidth(hex("ff"), "unsigned", 8)).toBe("255");
  });

  it("keeps a single-bit readout bare and X/Z symbolic", () => {
    expect(valueTextAtWidth(hex("1"), "unsigned", 1)).toBe("1");
    expect(valueTextAtWidth({ v: "", x: "1", z: "" }, "hex", 8)).toBe("X");
    expect(valueTextAtWidth({ v: "", x: "", z: "1" }, "hex", 8)).toBe("Z");
  });

  it("signs by the declared width, not the padded hex digit count", () => {
    // 0x1f is -1 in 5 bits (and 31 in 8); 0x1 is -1 in 1 bit.
    expect(valueTextAtWidth(hex("1f"), "signed", 5)).toBe("-1");
    expect(valueTextAtWidth(hex("1f"), "signed", 8)).toBe("31");
    expect(valueTextAtWidth(hex("1"), "signed", 1)).toBe("-1");
    expect(valueTextAtWidth(hex("800"), "signed", 12)).toBe("-2048");
  });
});

describe("readableOn", () => {
  it("keeps a colour that contrasts with the sheet", () => {
    expect(readableOn("#ffffff", "#101010", "#e8e8ee")).toBe("#ffffff"); // white on dark
    expect(readableOn("#101010", "#f4f4f8", "#e8e8ee")).toBe("#101010"); // black on light
  });

  it("falls back when the colour would vanish into the sheet", () => {
    // The reported case: a white note opened in a light theme.
    expect(readableOn("#ffffff", "#f4f4f8", "#1a1a22")).toBe("#1a1a22");
    expect(readableOn("#fafafa", "#ffffff", "#000000")).toBe("#000000");
    // …and the mirror: black text on a near-black sheet.
    expect(readableOn("#000000", "#101010", "#ffffff")).toBe("#ffffff");
  });
});

describe("memPreviewWord", () => {
  it("reads the word the DOCUMENT's image holds at that address", () => {
    // rle-hex-v1: bare words in address order, `n-vv` = n repeats of vv.
    const contents = "0a 0b 2-ff";
    expect(memPreviewWord(contents, 0, 8)).toBe(0x0a);
    expect(memPreviewWord(contents, 1, 8)).toBe(0x0b);
    expect(memPreviewWord(contents, 2, 8)).toBe(0xff);
    expect(memPreviewWord(contents, 3, 8)).toBe(0xff);
  });

  it("is null when there is no image, no address, or the address is past the end", () => {
    // A file `autoload` is engine-only: the editor holds no image for it.
    expect(memPreviewWord(undefined, 0, 8)).toBeNull();
    expect(memPreviewWord("0a", null, 8)).toBeNull();
    expect(memPreviewWord("0a", 4, 8)).toBeNull();
    // A malformed image is the Inspector's problem, not the canvas's.
    expect(memPreviewWord("zz", 0, 8)).toBeNull();
  });

  it("masks the word to the memory's data width", () => {
    expect(memPreviewWord("1ff", 0, 4)).toBe(0x0f);
  });
});

/**
 * Value readouts must stay inside their part (UI_OVERHAUL §56): a short value is
 * shown whole and readable, a wide one (a 32-bit binary, say) is shortened with
 * an ellipsis — hovering then reveals the whole thing.
 */
describe("fitValueLine", () => {
  it("keeps a short value whole and readable", () => {
    const r = fitValueLine("0x0", 3, 2);
    expect(r.full).toBe(true);
    expect(r.text).toBe("0x0");
    expect(r.size).toBeGreaterThanOrEqual(0.6);
  });

  it("shortens a long binary readout so it fits the body", () => {
    const bits = `0b${"1".repeat(32)}`;
    const r = fitValueLine(bits, 3, 2);
    expect(r.full).toBe(false);
    expect(r.text.endsWith("…")).toBe(true);
    expect(r.text.length).toBeLessThan(bits.length);
    // The shortened line really fits: chars × size × 0.62 ≤ usable width.
    expect(r.text.length * r.size * 0.62).toBeLessThanOrEqual(3 * 0.86 + 1e-9);
  });
});

describe("tunnel labels (UI_OVERHAUL §87)", () => {
  const wire = (over: Partial<CsxWire>): CsxWire => ({
    a: { comp: "c1", pin: "out" },
    b: { comp: "c2", pin: "in" },
    points: [
      [0, 0],
      [4, 0],
    ],
    ...over,
  });

  it("plants a tag at each PIN endpoint only, and none at a junction", () => {
    // The wire runs east out of `a` and west into `b`, so each tag points back down
    // the wire at its own pin: west at `a`, east at `b`, both lying along the wire
    // (UI_OVERHAUL §91).
    expect(tunnelTagSites(wire({ name: "T" }))).toEqual([
      { at: { x: 0, y: 0 }, dir: "W" },
      { at: { x: 4, y: 0 }, dir: "E" },
    ]);
    // A join end is a junction, not a place a tunnel was drawn.
    expect(tunnelTagSites(wire({ name: "T", b: { join: { wire: 0, segment: 1 } } }))).toEqual([
      { at: { x: 0, y: 0 }, dir: "W" },
    ]);
    // Unnamed: no tag at all, and a wire with no points yet has nowhere to put one.
    expect(tunnelTagSites(wire({}))).toEqual([]);
    expect(tunnelTagSites(wire({ name: "T", points: [] }))).toEqual([]);
  });

  it("reorients with the wire: a vertical tunnel's tags point up and down", () => {
    // This wire runs north out of `a` (at the bottom) and south into `b` (at the top).
    const vertical = wire({
      name: "T",
      points: [
        [0, 4],
        [0, 0],
      ],
    });
    expect(tunnelTagSites(vertical).map((s) => s.dir)).toEqual(["S", "N"]);
  });

  it("orients by the pin's facing when the caller knows it", () => {
    // A pin facing east: the body hangs east of it in every case, whatever the wire
    // does — which is what keeps a converted spoke (whose copper may run inward,
    // through the part) from putting its tag on top of the part.
    const facing = (): "E" => "E";
    expect(tunnelTagSites(wire({ name: "T" }), facing).map((s) => s.dir)).toEqual(["W", "W"]);
    // The same pin, with the wire drawn inward instead: still west, still outside.
    const inward = wire({
      name: "T",
      points: [
        [0, 0],
        [-4, 0],
      ],
    });
    expect(tunnelTagSites(inward, facing).map((s) => s.dir)).toEqual(["W", "W"]);
    // Without a facing, the wire decides (the hand-drawn case).
    expect(tunnelTagSites(inward).map((s) => s.dir)).toEqual(["E", "W"]);
  });

  it("hits the tag, not the route, so a hidden tunnel stays clickable", () => {
    const wires = [wire({ name: "T" })];
    // The body of the tag at `a` lies east along the wire (its point is on the pin),
    // and the one at `b` lies west along it.
    expect(pickWireLabelAt(wires, { x: 1.0, y: 0.1 })).toMatchObject({
      wireIdx: 0,
      label: true,
    });
    expect(pickWireLabelAt(wires, { x: 3.0, y: 0 })?.wireIdx).toBe(0);
    // Clear of both tags and of the route below them: nothing.
    expect(pickWireLabelAt(wires, { x: 2, y: 2 })).toBeNull();
    // A plain wire has no tag to hit.
    expect(pickWireLabelAt([wire({})], { x: 1.0, y: 0.1 })).toBeNull();
  });

  it("sizes the box from the measured name when it can measure", () => {
    // One tag only (the far end is a junction), so the two boxes cannot cover the
    // middle between them.
    const wires = [wire({ name: "T", b: { join: { wire: 0, segment: 1 } } })];
    // A caller with real metrics (the scene uses `Renderer.measureText`) hands the
    // box its width: a wide name is then clickable as far out as it is drawn.
    const wide = (): number => 4;
    expect(pickWireLabelAt(wires, { x: 2.6, y: 0 }, undefined, { tagWidthOf: wide })?.wireIdx).toBe(
      0,
    );
    // Without metrics the estimate rules, and the same point is outside the tag.
    expect(pickWireLabelAt(wires, { x: 2.6, y: 0 })).toBeNull();
  });
});

/**
 * The shift+click value card (UI_OVERHAUL §56) reads a net at the NET's own
 * width: 32 bits of zero are 32 zeros, not `0x0`, and a wide binary readout
 * wraps so the bit count stays countable.
 */
describe("valueCardLines", () => {
  const zero: WireValue = { v: "0", x: "", z: "" };

  it("pads to the net's width, in the base the card is cycling", () => {
    expect(valueCardLines(zero, "bin", 32)).toEqual(["0b0000000000000000", "  0000000000000000"]);
    expect(valueCardLines(zero, "hex", 32)).toEqual(["0x00000000"]);
    expect(valueCardLines(zero, "unsigned", 32)).toEqual(["0"]);
    // A value that already fills its width stays on one line.
    expect(valueCardLines(zero, "bin", 4)).toEqual(["0b0000"]);
  });

  it("leaves what has no width alone", () => {
    // Unknown: nothing to zero-pad.
    expect(valueCardLines({ v: "0", x: "1", z: "" }, "bin", 32)).toEqual(["X"]);
    // A net whose pins disagree about width is not padded to either.
    expect(valueCardLines(zero, "hex", null)).toEqual(["0x0"]);
    expect(valueCardLines(undefined, "bin", 32)).toEqual(["no sim loaded"]);
  });
});
