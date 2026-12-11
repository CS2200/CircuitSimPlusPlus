import { describe, expect, it, vi } from "vitest";
import { CircuitDocument } from "../model/document";
import { SelectionModel } from "../model/selection";
import { isPinEndpoint } from "../model/csx";
import type { PointerInfo } from "../components/CanvasHost";
import { DocScene } from "./docScene";
import { compLayout, pinPosition } from "./layout";
import { tagWidth } from "./docScene";
import { TAG_TIP } from "./shapes";
import { copySelection, manhattanRoute, ToolMachine, type CanvasMenuState } from "./tools";

const PI = (over: Partial<PointerInfo> = {}): PointerInfo => ({
  button: 0,
  buttons: 0,
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  clientX: 0,
  clientY: 0,
  ...over,
});

function setup() {
  const doc = CircuitDocument.create("t");
  const scene = new DocScene();
  const sel = new SelectionModel();
  const tool = new ToolMachine(
    doc,
    scene,
    sel,
    () => 0,
    () => {},
  );
  const sync = () => scene.sync(doc, 0);
  // AND at [10,10]: in0 (10,11), in1 (10,13), out (15,12)
  const and = doc.addComponent(0, { type: "gate.and", pos: [10, 10] });
  // NOT at [20,10]: in (20,11), out (23,11)
  const not = doc.addComponent(0, { type: "gate.not", pos: [20, 10] });
  sync();
  return { doc, scene, sel, tool, sync, and, not };
}

describe("placing", () => {
  it("places components centered on the click (grid-rounded); Esc cancels", () => {
    const { doc, tool } = setup();
    tool.startPlacing("gate.or");
    tool.hover({ x: 30.4, y: 20.6 });
    // gate.or is 5×3: the body's CENTER lands on the cursor
    expect(tool.overlay().placing?.pos).toEqual({ x: 28, y: 19 });
    tool.down({ x: 30.4, y: 20.6 }, PI());
    expect(doc.circuit(0).components.at(-1)).toMatchObject({ type: "gate.or", pos: [28, 19] });
    // one placement per palette pick - the next click is just a click
    tool.down({ x: 40, y: 30 }, PI());
    expect(doc.circuit(0).components).toHaveLength(3);
    expect(tool.placingType).toBeNull();
  });

  it("sticky placement (shift-pick) keeps placing until cancelled", () => {
    const { doc, tool } = setup();
    tool.startPlacing("gate.or", true);
    tool.down({ x: 30, y: 20 }, PI());
    tool.down({ x: 40, y: 30 }, PI());
    expect(doc.circuit(0).components).toHaveLength(4);
    expect(tool.placingType).toBe("gate.or");
    tool.cancel();
    tool.down({ x: 50, y: 40 }, PI());
    expect(doc.circuit(0).components).toHaveLength(4);
  });

  it("R rotates the ghost before placing", () => {
    const { doc, tool } = setup();
    tool.startPlacing("gate.or");
    tool.rotateSelection();
    tool.down({ x: 30, y: 20 }, PI());
    expect(doc.circuit(0).components.at(-1)?.rot).toBe("S");
  });

  it("arrows point the ghost and the selection at an absolute facing", () => {
    const { doc, tool, and } = setup();
    // Ghost: an arrow sets the facing outright (and is idempotent).
    tool.startPlacing("gate.or");
    tool.faceSelection("N");
    tool.faceSelection("N");
    tool.down({ x: 30, y: 20 }, PI());
    expect(doc.circuit(0).components.at(-1)?.rot).toBe("N");
    tool.cancel();

    // Selection: right → East, left → West, up → North (absolute, not a step).
    tool.down({ x: 12, y: 11 }, PI()); // the AND's body
    tool.up(PI());
    tool.faceSelection("W");
    expect(doc.circuit(0).components.find((c) => c.id === and)?.rot).toBe("W");
    tool.faceSelection("N");
    expect(doc.circuit(0).components.find((c) => c.id === and)?.rot).toBe("N");
    tool.faceSelection("S");
    expect(doc.circuit(0).components.find((c) => c.id === and)?.rot).toBe("S");
    tool.faceSelection("E");
    expect(doc.circuit(0).components.find((c) => c.id === and)?.rot).toBe("E");
    // R still steps the cycle (E→S), and ccw reverses it.
    tool.rotateSelection();
    expect(doc.circuit(0).components.find((c) => c.id === and)?.rot).toBe("S");
    tool.rotateSelection(true);
    expect(doc.circuit(0).components.find((c) => c.id === and)?.rot).toBe("E");
  });
});

describe("auto-connect on place/move", () => {
  it("connects a constant whose output lands on a gate input", () => {
    const { doc, tool, and } = setup();
    // Default constant is 3x2; at [7,10] its `out` is (10,11) = AND.in0.
    const konst = doc.addComponent(0, { type: "wiring.constant", pos: [7, 10] });
    tool.autoConnectPlaced(konst, "test-place");
    const wires = doc.circuit(0).wires;
    expect(wires).toHaveLength(1);
    expect(wires[0].a).toEqual({ comp: konst, pin: "out" });
    expect(wires[0].b).toEqual({ comp: and, pin: "in0" });
    // A second pass is a no-op (the pair already has its wire).
    tool.autoConnectPlaced(konst, "test-place");
    expect(doc.circuit(0).wires).toHaveLength(1);
  });

  it("connects every coincident pin pair when two splitters line up", () => {
    const { doc, tool, sync } = setup();
    const attrs = { busBits: 2, splits: { a: [0], b: [1] } };
    const left = doc.addComponent(0, {
      type: "wiring.splitter",
      pos: [0, 0],
      rot: "E",
      attrs,
    });
    sync(); // the left splitter must exist in the scene for the pin match
    const right = doc.addComponent(0, {
      type: "wiring.splitter",
      pos: [2, 0],
      rot: "W",
      attrs,
    });
    tool.autoConnectPlaced(right, "split-place");
    const wires = doc.circuit(0).wires;
    expect(wires).toHaveLength(2);
    const pairs = wires.map((w) => [w.a, w.b]);
    // West rotation mirrors the taps: left.a meets right.b (and vice versa).
    expect(pairs).toContainEqual([
      { comp: right, pin: "a" },
      { comp: left, pin: "b" },
    ]);
    expect(pairs).toContainEqual([
      { comp: right, pin: "b" },
      { comp: left, pin: "a" },
    ]);
    tool.autoConnectPlaced(right, "split-place");
    expect(doc.circuit(0).wires).toHaveLength(2);
  });

  it("connects a constant moved onto a gate input", () => {
    const { doc, tool, and } = setup();
    const konst = doc.addComponent(0, { type: "wiring.constant", pos: [0, 0] });
    doc.moveComponents(0, new Set([konst]), { x: 7, y: 10 });
    tool.autoConnectPlaced(konst, "test-move");
    const wires = doc.circuit(0).wires;
    expect(wires).toHaveLength(1);
    expect(wires[0].a).toEqual({ comp: konst, pin: "out" });
    expect(wires[0].b).toEqual({ comp: and, pin: "in0" });
  });
});

describe("wiring", () => {
  it("routes pin → pin orthogonally with a facing escape + Z jog", () => {
    const { doc, tool, and, not } = setup();
    tool.down({ x: 15, y: 12 }, PI()); // and.out
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI()); // not.in
    tool.up(PI());
    const wires = doc.circuit(0).wires;
    expect(wires).toHaveLength(1);
    expect(wires[0].a).toEqual({ comp: and, pin: "out" });
    expect(wires[0].b).toEqual({ comp: not, pin: "in" });
    // leaves the output east, jogs late, enters the input pin from the west
    expect(wires[0].points).toEqual([
      [15, 12],
      [19, 12],
      [19, 11],
      [20, 11],
    ]);
  });

  /** A bare machine with one wire's worth of components (no AND/NOT). */
  function bareTool() {
    const doc = CircuitDocument.create("t");
    const scene = new DocScene();
    const tool = new ToolMachine(
      doc,
      scene,
      new SelectionModel(),
      () => 0,
      () => {},
    );
    const sync = () => scene.sync(doc, 0);
    const attrsOf = (id: string) => doc.circuit(0).components.find((c) => c.id === id)?.attrs;
    const connect = (from: { x: number; y: number }, to: { x: number; y: number }) => {
      tool.down(from, PI());
      tool.up(PI());
      tool.down(to, PI()); // the wire commits on the second click
      tool.up(PI());
    };
    return { doc, scene, tool, sync, attrsOf, connect };
  }

  it("a probe adopts the width of what it is connected to", () => {
    const { doc, sync, attrsOf, connect } = bareTool();
    const konst = doc.addComponent(0, {
      type: "wiring.constant",
      pos: [10, 10],
      attrs: { value: "1", bitsize: 32 },
    });
    const probe = doc.addComponent(0, { type: "wiring.probe", pos: [20, 10] });
    sync();
    expect(attrsOf(probe)?.bitsize).toBeUndefined(); // default 1 bit, no attr

    // The constant's body is sized to its readout, so its edge-mounted `out` is
    // not at x=13 any more — ask the layout where the pin really is (§56).
    const out = pinPosition(doc.circuit(0).components[0], "out")!;
    connect(out, { x: 20, y: 11 }); // konst.out → probe.in

    expect(doc.circuit(0).wires).toHaveLength(1);
    expect(attrsOf(konst)?.bitsize).toBe(32); // the driver is untouched
    expect(attrsOf(probe)?.bitsize).toBe(32); // the probe matched it
  });

  it("a probe adopts a wire's width when attached by a junction, not just a pin", () => {
    const { doc, sync, attrsOf, connect } = bareTool();
    const konst = doc.addComponent(0, {
      type: "wiring.constant",
      pos: [10, 10],
      attrs: { value: "1", bitsize: 32 },
    });
    const sink = doc.addComponent(0, {
      type: "wiring.probe",
      pos: [20, 10],
      attrs: { bitsize: 32 },
    });
    sync();
    // A 32-bit bus wire, pin → pin.
    connect(
      pinPosition(doc.circuit(0).components[0], "out")!,
      pinPosition(doc.circuit(0).components[1], "in")!,
    );
    void konst;
    void sink;

    // A second probe attaches to that WIRE (a junction), not to a pin.
    const probe = doc.addComponent(0, { type: "wiring.probe", pos: [20, 20] });
    sync();
    const wire0 = doc.circuit(0).wires[0];
    const mid = {
      x: (wire0.points[0][0] + wire0.points[1][0]) / 2,
      y: (wire0.points[0][1] + wire0.points[1][1]) / 2,
    };
    connect(pinPosition(doc.circuit(0).components[2], "in")!, mid);

    expect(doc.circuit(0).wires).toHaveLength(2);
    expect(attrsOf(probe)?.bitsize).toBe(32);
  });

  it("a breakpoint adopts the width of what it watches (§90)", () => {
    const { doc, sync, attrsOf, connect } = bareTool();
    doc.addComponent(0, {
      type: "wiring.constant",
      pos: [10, 10],
      attrs: { value: "1", bitsize: 8 },
    });
    const bp = doc.addComponent(0, {
      type: "debug.breakpoint",
      pos: [20, 10],
      attrs: { value: "0" },
    });
    sync();

    // The constant's `out` pin (sized to its readout, §56) → the breakpoint's
    // `in` (CE's DATA, on the part's bottom edge, §93).
    const bpIn = pinPosition(doc.circuit(0).components[1], "in")!;
    connect(pinPosition(doc.circuit(0).components[0], "out")!, bpIn);

    // Watching a bus while declaring one bit would be the width mismatch the
    // watcher exists to avoid; the condition's own value is untouched.
    expect(attrsOf(bp)?.bitsize).toBe(8);
    expect(attrsOf(bp)?.value).toBe("0");
  });

  it("shift+click a wire reads its value, cycling binary → hex → decimal (§56)", () => {
    const { doc, sync, tool, connect } = bareTool();
    doc.addComponent(0, {
      type: "wiring.constant",
      pos: [10, 10],
      attrs: { value: "1", bitsize: 32 },
    });
    doc.addComponent(0, { type: "wiring.probe", pos: [20, 10] });
    sync();
    const out = pinPosition(doc.circuit(0).components[0], "out")!;
    connect(out, { x: 20, y: 11 });
    // Partway along the wire: clear of both pins, so the card is about the WIRE.
    const mid = { x: out.x + 1.1, y: 11 };
    const inspect = () => {
      tool.down(mid, PI({ shiftKey: true }));
      tool.up(PI({ shiftKey: true }));
      return tool.overlay().wireInfo;
    };
    expect(inspect()).toMatchObject({ wireIdx: 0, mode: "bin" }); // the bits first
    expect(inspect()?.mode).toBe("hex"); // then the compact readings
    expect(inspect()?.mode).toBe("unsigned");
    expect(inspect()?.mode).toBe("bin"); // and around again
  });

  it("shift+click a tunnel's TAG reads the tunnel it hides (§56)", () => {
    const { doc, sync, tool, connect } = bareTool();
    doc.addComponent(0, {
      type: "wiring.constant",
      pos: [10, 10],
      attrs: { value: "1", bitsize: 4 },
    });
    doc.addComponent(0, { type: "wiring.probe", pos: [20, 10], attrs: { bitsize: 4 } });
    sync();
    const out = pinPosition(doc.circuit(0).components[0], "out")!;
    connect(out, { x: 20, y: 11 });
    doc.setWireName(0, 0, "T");
    sync();

    // The tag lies along the wire, just east of the pin the point aims back at
    // (§91) — that body is the handle a HIDDEN route has to answer on.
    const handle = { x: out.x + TAG_TIP + tagWidth("T") / 2, y: out.y };
    tool.down(handle, PI({ shiftKey: true }));
    tool.up(PI({ shiftKey: true }));
    expect(tool.overlay().wireInfo).toMatchObject({ wireIdx: 0, mode: "bin" });
  });

  it("a 1-bit source leaves a probe's default width alone", () => {
    const { doc, sync, attrsOf, connect } = bareTool();
    doc.addComponent(0, { type: "wiring.constant", pos: [10, 10], attrs: { value: "1" } });
    const probe = doc.addComponent(0, { type: "wiring.probe", pos: [20, 10] });
    sync();

    connect(pinPosition(doc.circuit(0).components[0], "out")!, { x: 20, y: 11 });

    // No attr written: the width already matches, so nothing churns.
    expect(attrsOf(probe)?.bitsize).toBeUndefined();
  });

  it("plants bends with clicks, each segment orthogonally routed", () => {
    const { doc, tool } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.move({ x: 17, y: 11 });
    tool.down({ x: 17, y: 8 }, PI()); // waypoint above-right of the out pin
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI()); // finish on not.in
    tool.up(PI());
    expect(doc.circuit(0).wires[0].points).toEqual([
      [15, 12],
      [17, 12],
      [17, 8],
      [19, 8],
      [19, 11],
      [20, 11],
    ]);
  });

  it("dragging pin → pin finishes the wire on release (UI_OVERHAUL §13)", () => {
    const { doc, tool, and, not } = setup();
    tool.down({ x: 15, y: 12 }, PI()); // press on and.out
    tool.move({ x: 17, y: 9 }); // sweep out
    tool.move({ x: 20, y: 11 }); // over not.in
    tool.up(PI(), { x: 20, y: 11 }); // release → the wire commits HERE
    const wires = doc.circuit(0).wires;
    expect(wires).toHaveLength(1);
    expect(wires[0].a).toEqual({ comp: and, pin: "out" });
    expect(wires[0].b).toEqual({ comp: not, pin: "in" });
    expect(wires[0].points).toEqual([
      [15, 12],
      [19, 12],
      [19, 11],
      [20, 11],
    ]);
    expect(tool.isWiring).toBe(false);

    // …and the next click SELECTS the wire instead of re-routing it.
    tool.down({ x: 17.5, y: 12 }, PI());
    tool.up(PI());
    expect(doc.circuit(0).wires).toHaveLength(1);
    expect(tool.isWiring).toBe(false);
  });

  it("a swept release over empty space hangs the wire (free end)", () => {
    const { doc, tool } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.move({ x: 15, y: 6 });
    tool.up(PI(), { x: 15, y: 6 });
    // Nothing to attach to, so the wire is committed with a FREE endpoint — a
    // dangling stop the engine treats as open. No longer stuck in routing mode.
    expect(tool.isWiring).toBe(false);
    const wires = doc.circuit(0).wires;
    expect(wires).toHaveLength(1);
    expect(wires[0].a).toEqual({ comp: "c1", pin: "out" });
    expect(wires[0].b).toEqual({ free: [15, 6] });
  });

  it("a plain click on empty grid starts a wire from that point", () => {
    const { doc, tool, and } = setup();
    // Click (not drag) an empty grid point: a wire grows from there.
    tool.down({ x: 30.4, y: 30.6 }, PI());
    tool.up(PI(), { x: 30.4, y: 30.6 });
    expect(tool.isWiring).toBe(true);
    // Finish on the AND's output; the start remains a free endpoint on-grid.
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI(), { x: 15, y: 12 });
    expect(tool.isWiring).toBe(false);
    const wire = doc.circuit(0).wires[0];
    expect(wire.a).toEqual({ free: [30, 31] });
    expect(wire.b).toEqual({ comp: and, pin: "out" });
  });

  it("clicking empty with a selection deselects instead of starting a wire", () => {
    const { sel, tool } = setup();
    tool.down({ x: 12, y: 11 }, PI()); // select the AND
    tool.up(PI(), { x: 12, y: 11 });
    expect(sel.components.size).toBe(1);
    tool.down({ x: 30, y: 30 }, PI());
    tool.up(PI(), { x: 30, y: 30 });
    expect(sel.isEmpty).toBe(true);
    expect(tool.isWiring).toBe(false);
  });

  it("a swept release on a part's body attaches to its nearest pin", () => {
    const { doc, tool, and, not } = setup();
    tool.down({ x: 15, y: 12 }, PI()); // press on and.out
    tool.move({ x: 20.8, y: 12 }); // onto the NOT's body, nearest in (20,11)
    tool.up(PI(), { x: 20.8, y: 12 });
    const wires = doc.circuit(0).wires;
    expect(wires).toHaveLength(1);
    expect(wires[0].a).toEqual({ comp: and, pin: "out" });
    expect(wires[0].b).toEqual({ comp: not, pin: "in" });
    expect(tool.isWiring).toBe(false);
  });

  it("Enter finishes a click-click wire with a free (hanging) end", () => {
    const { doc, tool } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI()); // start routing from and.out
    tool.move({ x: 15, y: 6 }); // position the hanging end
    tool.finishFree();
    expect(tool.isWiring).toBe(false);
    expect(doc.circuit(0).wires[0].b).toEqual({ free: [15, 6] });
  });

  it("dropping onto a wire creates a junction (dot) onto the right segment", () => {
    const { doc, tool, not } = setup();
    // base wire: and.out → not.in, straight horizontal segment
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    // now wire from not.out dropped onto the middle of wire 0
    tool.down({ x: 23, y: 11 }, PI());
    tool.up(PI());
    tool.down({ x: 17.5, y: 12 }, PI()); // on the segment (15,12)→(20,11)
    tool.up(PI());
    const wires = doc.circuit(0).wires;
    expect(wires).toHaveLength(2);
    expect(wires[1].a).toEqual({ comp: not, pin: "out" });
    expect(wires[1].b).toEqual({ join: { wire: 0, segment: 0 } });
    // the junction coordinate (last point of the child wire) lies ON the parent segment
    const [ax, ay] = wires[0].points[0];
    const [bx, by] = wires[0].points[1];
    const [jx, jy] = wires[1].points.at(-1)!;
    const cross = (bx - ax) * (jy - ay) - (by - ay) * (jx - ax);
    expect(Math.abs(cross)).toBeLessThan(1e-9);
  });

  it("dragging off a wire starts wiring from a junction", () => {
    const { doc, tool, not } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    // press on the wire, drag onto not.out, release there → the branch commits
    // on the pin (a release in empty space would hang a free end instead).
    tool.down({ x: 17, y: 12 }, PI());
    tool.move({ x: 23, y: 11 });
    tool.up(PI(), { x: 23, y: 11 });
    const wires = doc.circuit(0).wires;
    expect(wires).toHaveLength(2);
    expect(wires[1].a).toEqual({ join: { wire: 0, segment: 0 } });
    expect(wires[1].b).toEqual({ comp: not, pin: "out" });
  });

  it("X flips the corner preference while routing", () => {
    const { doc, tool } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.flipRoute(); // flip the Z: turn early instead of late
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    expect(doc.circuit(0).wires[0].points).toEqual([
      [15, 12],
      [16, 12],
      [16, 11],
      [20, 11],
    ]);
  });

  it("dragging a wire bend re-routes the adjacent legs (one undo step)", () => {
    const { doc, tool } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    // wire is now [[15,12],[19,12],[19,11],[20,11]]
    const depth = doc.historyDepth;
    tool.down({ x: 19, y: 12 }, PI()); // grab the first bend
    tool.move({ x: 21, y: 9 }); // drag it up-right
    tool.up(PI());
    expect(doc.circuit(0).wires[0].points).toEqual([
      [15, 12],
      [21, 12],
      [21, 9],
      [19, 9],
      [19, 11],
      [20, 11],
    ]);
    expect(doc.historyDepth).toBe(depth + 1);
    // no component was dragged by the gesture
    expect(doc.circuit(0).components).toHaveLength(2);
  });

  it("dragging a SELECTED wire's segment slides it perpendicular from the middle", () => {
    const { doc, tool, sel, sync } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    // wire is [[15,12],[19,12],[19,11],[20,11]]
    sync();
    // Select the wire first (a sweep on an UNselected wire branches instead).
    tool.down({ x: 17, y: 12 }, PI());
    tool.up(PI());
    expect(sel.hasWire(0)).toBe(true);
    // Now grab the first segment's middle and slide it down. The pin end stays;
    // a bend is inserted so the wire remains orthogonal.
    tool.down({ x: 16.5, y: 12 }, PI());
    tool.move({ x: 16.5, y: 13 });
    tool.up(PI());
    expect(doc.circuit(0).wires[0].points).toEqual([
      [15, 12],
      [15, 13],
      [19, 13],
      [19, 11],
      [20, 11],
    ]);
  });

  it("a single press-drag on a selected wire branches; double-press moves", () => {
    const { doc, tool, sync, not } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    sync();
    // Select the wire.
    tool.down({ x: 17, y: 12 }, PI());
    tool.up(PI());

    const realNow = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(realNow + 1000);
    try {
      // A later single press-drag must branch rather than slide the segment.
      tool.down({ x: 17, y: 12 }, PI());
      tool.move({ x: 23, y: 11 });
      tool.up(PI(), { x: 23, y: 11 });
    } finally {
      spy.mockRestore();
    }
    const wires = doc.circuit(0).wires;
    expect(wires).toHaveLength(2);
    expect(wires[1].a).toEqual({ join: { wire: 0, segment: 0 } });
    expect(wires[1].b).toEqual({ comp: not, pin: "out" });
  });

  it("a dragged bend deselects the wire on release; pressing it re-selects (§55)", () => {
    const { sel, tool, sync } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    sync();
    // press the bend: the wire highlights while you drag it…
    tool.down({ x: 19, y: 12 }, PI());
    expect(sel.hasWire(0)).toBe(true);
    tool.move({ x: 21, y: 9 });
    tool.up(PI());
    // …and is no longer selected once released…
    expect(sel.hasWire(0)).toBe(false);
    sync();
    // …but pressing the handle again highlights it for another drag.
    tool.down({ x: 21, y: 12 }, PI());
    expect(sel.hasWire(0)).toBe(true);
  });

  it("a second click narrows a wire to the segment under the cursor (§65)", () => {
    const { doc, sel, tool, sync } = setup();
    // Draw a wire, then give it a bend we can point at.
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    doc.updateWirePoints(0, 0, [
      [15, 12],
      [18, 12],
      [20, 11],
    ]);
    sync();

    // First click: the whole wire, nothing narrowed.
    tool.down({ x: 16.5, y: 12 }, PI());
    tool.up(PI());
    expect(sel.hasWire(0)).toBe(true);
    expect(sel.segment).toBeNull();

    // Second click on the same piece: just that segment.
    tool.down({ x: 16.5, y: 12 }, PI());
    tool.up(PI());
    expect(sel.segment).toEqual({ wire: 0, seg: 0 });

    // Delete takes the piece: the wire survives, one bend shorter.
    tool.deleteSelection();
    const wires = doc.circuit(0).wires;
    expect(wires).toHaveLength(1);
    expect(wires[0].points).toHaveLength(2);
    expect(sel.segment).toBeNull();
  });

  it("the canvas cursor hints at pins, wires and idle space (UI_OVERHAUL §55)", () => {
    const { tool, sync } = setup();
    // over the AND's in0 pin → wiring
    tool.hover({ x: 10, y: 11 });
    expect(tool.cursor).toBe("crosshair");
    // draw a wire, then hover its body → draggable
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    sync();
    tool.hover({ x: 17, y: 12 });
    expect(tool.cursor).toBe("pointer");
    // empty space → the CSS pan cursor stands
    tool.hover({ x: 40, y: 40 });
    expect(tool.cursor).toBeUndefined();
  });

  it("a bend drag that cannot move does not change the wire", () => {
    const { doc, tool } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    const before = JSON.stringify(doc.circuit(0).wires[0].points);
    tool.down({ x: 19, y: 12 }, PI());
    tool.move({ x: 19, y: 12 }); // snaps onto the next bend → refused
    tool.up(PI());
    expect(JSON.stringify(doc.circuit(0).wires[0].points)).toBe(before);
  });

  it("Esc cancels an in-progress wire", () => {
    const { doc, tool } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 17, y: 8 }, PI()); // bend
    tool.up(PI());
    tool.cancel();
    expect(doc.circuit(0).wires).toHaveLength(0);
    expect(tool.isBusy).toBe(false);
  });
});

describe("manhattanRoute", () => {
  it("returns no corner when already aligned", () => {
    expect(manhattanRoute({ x: 0, y: 0 }, { x: 5, y: 0 })).toEqual([]);
    expect(manhattanRoute({ x: 0, y: 0 }, { x: 0, y: 5 })).toEqual([]);
  });

  it("goes horizontal-first when |dx| ≥ |dy|, vertical-first otherwise", () => {
    expect(manhattanRoute({ x: 0, y: 0 }, { x: 5, y: 2 })).toEqual([{ x: 5, y: 0 }]);
    expect(manhattanRoute({ x: 0, y: 0 }, { x: 2, y: 5 })).toEqual([{ x: 0, y: 5 }]);
  });
});

describe("hover + info + double-click", () => {
  it("idle hover over a wire does nothing", () => {
    const { tool } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    tool.hover({ x: 17, y: 12 }); // over wire 0
    expect(tool.overlay().hoverHit).toBeNull();
    tool.hover({ x: 15, y: 12 }); // over and.out pin
    expect(tool.overlay().hoverHit).toMatchObject({ kind: "pin", pin: "out" });
  });

  it("hovering a tunnel tag targets the wire it names (UI_OVERHAUL §91)", () => {
    const { doc, tool, sync } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    doc.setWireName(0, 0, "BUS_A");
    sync();

    // The tag lies along the wire east of its pin end (15, 12) — that is the handle.
    tool.hover({ x: 16.5, y: 12 });
    expect(tool.overlay().hoverHit).toMatchObject({ kind: "wire", wireIdx: 0, label: true });
    // Clear of the tag (and of the wire): nothing is a target there.
    tool.hover({ x: 17, y: 9 });
    expect(tool.overlay().hoverHit).toBeNull();
  });

  it("shift+click a wire shows its info card; any click dismisses it", () => {
    const { tool } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    tool.down({ x: 17, y: 12 }, PI({ shiftKey: true }));
    expect(tool.overlay().wireInfo).toMatchObject({ wireIdx: 0 });
    tool.down({ x: 40, y: 30 }, PI()); // click empty space
    expect(tool.overlay().wireInfo).toBeNull();
  });

  it("double-click on a component selects it and fires onEditComponent", () => {
    const { sel, tool } = setup();
    let edited: string | null = null;
    tool.onEditComponent = (id) => {
      edited = id;
    };
    tool.doubleClick({ x: 12, y: 11 }); // AND body
    expect(edited).toBe("c1");
    expect(sel.components.has("c1")).toBe(true);
    tool.doubleClick({ x: 50, y: 40 }); // empty
    expect(edited).toBe("c1"); // unchanged
  });
});

describe("selection + drag", () => {
  it("click selects a component; Shift toggles", () => {
    const { sel, tool } = setup();
    tool.down({ x: 12, y: 11 }, PI()); // AND body
    tool.up(PI());
    expect(sel.components.has("c1")).toBe(true);
    tool.down({ x: 21, y: 11 }, PI({ shiftKey: true })); // NOT body, additive
    tool.up(PI({ shiftKey: true }));
    expect(sel.components.has("c2")).toBe(true);
    expect(sel.components.size).toBe(2);
  });

  it("dragging a component moves it (grid-snapped) as ONE undo step", () => {
    const { doc, tool } = setup();
    const before = doc.circuit(0).components[0].pos;
    const depth = doc.historyDepth;
    tool.down({ x: 12, y: 11 }, PI());
    tool.move({ x: 12.6, y: 11 }); // crosses threshold
    tool.move({ x: 14.6, y: 11 });
    tool.move({ x: 15.4, y: 13 });
    tool.up(PI());
    expect(doc.circuit(0).components[0].pos).toEqual([before[0] + 3, before[1] + 2]);
    expect(doc.historyDepth).toBe(depth + 1);
    doc.undo();
    expect(doc.circuit(0).components[0].pos).toEqual(before);
  });

  it("drag moves the part immediately but settles its wires only on release", () => {
    const { doc, tool, sync, and, not } = setup();
    doc.addWire(0, {
      a: { comp: and, pin: "out" },
      b: { comp: not, pin: "in" },
      points: [
        [15, 12],
        [15, 11],
        [20, 11],
      ],
    });
    sync();
    const before = doc.circuit(0).wires[0].points.map((p) => [...p]);

    tool.down({ x: 12, y: 11 }, PI()); // select the AND
    tool.up(PI());
    tool.down({ x: 12, y: 11 }, PI());
    tool.move({ x: 15.5, y: 11 }); // crosses the drag threshold
    tool.move({ x: 15.5, y: 11 }); // snaps +3 x and moves the part

    // The part follows the pointer, but its copper does not re-route yet — a
    // splitter/mux with a large fan-out should not reconnect mid-drag.
    expect(doc.circuit(0).components.find((c) => c.id === and)?.pos).toEqual([14, 10]);
    expect(doc.circuit(0).wires[0].points).toEqual(before);

    tool.up(PI());
    expect(doc.circuit(0).components.find((c) => c.id === and)?.pos).toEqual([14, 10]);
    expect(doc.circuit(0).wires[0].points[0]).toEqual([19, 12]);
    expect(doc.circuit(0).wires[0].points).not.toEqual(before);

    doc.undo();
    expect(doc.circuit(0).components.find((c) => c.id === and)?.pos).toEqual([10, 10]);
    expect(doc.circuit(0).wires[0].points).toEqual(before);
  });

  it("box select grabs components and wires in the rect", () => {
    const { sel, tool } = setup();
    tool.down({ x: 8, y: 9 }, PI());
    tool.move({ x: 25, y: 14 });
    tool.up(PI());
    expect(sel.components.size).toBe(2);
    // no wires yet — both comps selected but nothing wired
    expect(sel.wires.size).toBe(0);
  });

  it("Ctrl+box select adds to the existing selection (Shift now pans)", () => {
    const { sel, tool } = setup();
    tool.down({ x: 12, y: 11 }, PI()); // select the AND
    tool.up(PI());
    expect(sel.components.size).toBe(1);
    tool.down({ x: 8, y: 9 }, PI({ ctrlKey: true }));
    tool.move({ x: 25, y: 14 });
    tool.up(PI({ ctrlKey: true }));
    expect(sel.components.size).toBe(2); // AND kept + NOT added
  });

  it("the floating rotate button above the selection rotates it", () => {
    const { doc, scene, tool } = setup();
    tool.down({ x: 12, y: 11 }, PI()); // select the AND (body 10,10 → 15,13)
    tool.up(PI());
    expect(scene.rotateButtonFor([])).toBeNull();
    // Button center = (midX, top − 1.15) = (12.5, 8.85), radius 0.62.
    tool.down({ x: 12.5, y: 8.85 }, PI());
    tool.up(PI());
    expect(doc.circuit(0).components[0].rot).toBe("S");
    // The click did not clear the selection.
    expect(doc.circuit(0).components).toHaveLength(2);
  });
});

describe("canvas warning hover (4.2)", () => {
  function mismatchTool() {
    const doc = CircuitDocument.create("t");
    const scene = new DocScene();
    const tool = new ToolMachine(
      doc,
      scene,
      new SelectionModel(),
      () => 0,
      () => {},
    );
    const not = doc.addComponent(0, { type: "gate.not", pos: [0, 0], attrs: { bitsize: 1 } });
    const reg = doc.addComponent(0, { type: "mem.register", pos: [8, 0], attrs: { bitsize: 8 } });
    doc.addWire(0, {
      a: { comp: not, pin: "out" },
      b: { comp: reg, pin: "d" },
      points: [
        [3, 1],
        [8, 1],
      ],
    });
    scene.sync(doc, 0);
    return { tool };
  }

  it("reports the mismatch under the pointer and clears it off the wire", () => {
    const { tool } = mismatchTool();
    tool.hover({ x: 5.5, y: 1 });
    expect(tool.overlay().warning).toMatchObject({ kind: "width-mismatch", wireIdx: 0 });
    tool.hover({ x: 5.5, y: 20 });
    expect(tool.overlay().warning).toBeNull();
  });
});

describe("delete / copy / paste / rotate", () => {
  it("delete removes selection with junction cascade, one undo step", () => {
    const { doc, sel, tool } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    tool.down({ x: 23, y: 11 }, PI()); // wire from not.out onto wire 0
    tool.up(PI());
    tool.down({ x: 17, y: 12 }, PI());
    tool.up(PI());
    expect(doc.circuit(0).wires).toHaveLength(2);
    tool.selectAll();
    expect(sel.wires.size).toBe(2);
    const depth = doc.historyDepth;
    tool.deleteSelection();
    expect(doc.circuit(0).components).toHaveLength(0);
    expect(doc.circuit(0).wires).toHaveLength(0);
    expect(doc.historyDepth).toBe(depth + 1);
    doc.undo();
    expect(doc.circuit(0).components).toHaveLength(2);
    expect(doc.circuit(0).wires).toHaveLength(2);
    expect(doc.circuit(0).wires[1].b).toEqual({ join: { wire: 0, segment: 0 } });
  });

  it("deleting a part leaves its wire floating at the old pin", () => {
    const { doc, tool, and, not } = setup();
    doc.addWire(0, {
      a: { comp: and, pin: "out" },
      b: { comp: not, pin: "in" },
      points: [
        [15, 12],
        [20, 11],
      ],
    });
    tool.down({ x: 22, y: 11 }, PI()); // select the NOT body
    tool.up(PI());
    tool.deleteSelection();
    const wire = doc.circuit(0).wires[0];
    expect(wire.a).toEqual({ comp: and, pin: "out" });
    expect(wire.b).toEqual({ free: [20, 11] });
    expect(doc.circuit(0).components.some((c) => c.id === not)).toBe(false);
  });

  it("copy/paste duplicates with new ids, offset, and remapped endpoints", () => {
    const { doc, sel, tool } = setup();
    tool.down({ x: 15, y: 12 }, PI());
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI());
    tool.up(PI());
    tool.selectAll();
    tool.copy();
    // A paste is a ghost until dropped. Point it one grid unit right/below the
    // copied group's centre (the group spans x 10..23, y 10..13).
    tool.move({ x: 17, y: 12 });
    tool.paste();
    // The ghost shows exactly where the parts will land; capture that spot and
    // assert the drop keeps it.
    const ghostPos = tool.overlay().pasting?.components[0].pos;
    tool.finishPaste();
    const circuit = doc.circuit(0);
    expect(circuit.components).toHaveLength(4);
    // The copied wire is always carried; a coincident pasted pin may also grow
    // a reconnect lead (that is the new drop behaviour).
    expect(circuit.wires.length).toBeGreaterThanOrEqual(2);
    const pasted = circuit.components.slice(2);
    expect(pasted[0].pos).toEqual(ghostPos); // drops under the pointer ghost
    expect(pasted[0].pos).not.toEqual([10, 10]); // and is offset from the copy
    expect(sel.components.has(pasted[0].id)).toBe(true);
    // pasted wire references the pasted components, not the originals
    expect(circuit.wires[1].a).toEqual({ comp: pasted[0].id, pin: "out" });
    expect(circuit.wires[1].b).toEqual({ comp: pasted[1].id, pin: "in" });
    doc.undo();
    expect(doc.circuit(0).components).toHaveLength(2);
  });

  it("a dropped paste reconnects coincident pins like a placed part", () => {
    const { doc, tool, and } = setup();
    // Select the NOT, copy it, and drop the copy so its input lands exactly on
    // the AND output (15,12). The dropped copy must grow the connection; the
    // paste itself carries no wire between these two parts.
    tool.down({ x: 21, y: 11 }, PI());
    tool.up(PI());
    tool.copy();
    tool.move({ x: 16, y: 12 });
    tool.paste();
    tool.finishPaste();
    const circuit = doc.circuit(0);
    expect(circuit.components).toHaveLength(3);
    const pastedNot = circuit.components[2];
    expect(pastedNot.pos).toEqual([15, 11]);
    const connected = circuit.wires.some((w) => {
      const a = isPinEndpoint(w.a) ? `${w.a.comp}:${w.a.pin}` : "";
      const b = isPinEndpoint(w.b) ? `${w.b.comp}:${w.b.pin}` : "";
      return (
        (a === `${pastedNot.id}:in` && b === `${and}:out`) ||
        (b === `${pastedNot.id}:in` && a === `${and}:out`)
      );
    });
    expect(connected).toBe(true);
  });

  it("copy of a junction chain remaps join targets", () => {
    const doc = CircuitDocument.create();
    const a = doc.addComponent(0, { type: "gate.and", pos: [0, 0] });
    const b = doc.addComponent(0, { type: "gate.not", pos: [6, 0] });
    const c = doc.addComponent(0, { type: "gate.or", pos: [12, 0] });
    doc.addWire(0, {
      a: { comp: a, pin: "out" },
      b: { comp: b, pin: "in" },
      points: [
        [5, 1],
        [6, 1],
      ],
    });
    doc.addWire(0, {
      a: { comp: b, pin: "out" },
      b: { join: { wire: 0, segment: 0 } },
      points: [
        [9, 1],
        [5.5, 1],
      ],
    });
    doc.addWire(0, {
      a: { comp: c, pin: "in0" },
      b: { join: { wire: 1, segment: 0 } },
      points: [
        [12, 1],
        [9, 1],
      ],
    });
    const clip = copySelection(doc.circuit(0), new Set([a, b, c]));
    expect(clip.wires).toHaveLength(3);
    expect(clip.wires[1].b).toEqual({ join: { wire: 0, segment: 0 } });
    expect(clip.wires[2].b).toEqual({ join: { wire: 1, segment: 0 } });
  });

  it("copy drops wires that leave the selection (no dangling endpoints)", () => {
    const doc = CircuitDocument.create();
    const a = doc.addComponent(0, { type: "gate.and", pos: [0, 0] });
    const b = doc.addComponent(0, { type: "gate.not", pos: [6, 0] });
    doc.addWire(0, {
      a: { comp: a, pin: "out" },
      b: { comp: b, pin: "in" },
      points: [
        [5, 1],
        [6, 1],
      ],
    });
    // only one side selected → wire is not copied
    const clip = copySelection(doc.circuit(0), new Set([a]));
    expect(clip.components).toHaveLength(1);
    expect(clip.wires).toHaveLength(0);
  });

  it("copy carries a tunnel port and paste keeps its group label", () => {
    const doc = CircuitDocument.create();
    const a = doc.addComponent(0, { type: "gate.and", pos: [0, 0] });
    const t = doc.addComponent(0, {
      type: "wiring.tunnel",
      pos: [6, 0],
      attrs: { label: "bus_a" },
    });
    doc.addWire(0, {
      a: { comp: a, pin: "out" },
      b: { comp: t, pin: "local" },
      points: [
        [5, 1],
        [6, 1],
      ],
    });

    const clip = copySelection(doc.circuit(0), new Set([a, t]), undefined, new Set([0]));
    expect(clip.wires).toHaveLength(1);
    expect(clip.wires[0].name).toBeUndefined();

    const pasted = doc.paste(
      0,
      clip.components,
      clip.wires,
      { x: 3, y: 4 },
      undefined,
      clip.externalJoins,
      true,
    );
    expect(pasted).toHaveLength(2);
    const pastedTunnel = doc
      .circuit(0)
      .components.find((x) => pasted.includes(x.id) && x.type === "wiring.tunnel");
    expect(pastedTunnel?.attrs?.label).toBe("BUS_A");
    const wire = doc
      .circuit(0)
      .wires.find(
        (w) => isPinEndpoint(w.b) && w.b.comp === pastedTunnel?.id && w.b.pin === "local",
      );
    expect(wire?.name).toBeUndefined();
    expect(wire?.a).toMatchObject({ pin: "out" });
    expect(wire?.b).toMatchObject({ comp: pastedTunnel?.id, pin: "local" });
    expect(wire?.points).toEqual([
      [8, 5],
      [9, 5],
    ]);
  });

  it("copies a register's control wires but not its data wires", () => {
    const doc = CircuitDocument.create();
    const reg = doc.addComponent(0, { type: "mem.register", pos: [10, 10] });
    const clk = doc.addComponent(0, { type: "wiring.clock", pos: [0, 0] });
    const rst = doc.addComponent(0, { type: "wiring.reset", pos: [0, 4] });
    const en = doc.addComponent(0, { type: "wiring.constant", pos: [0, 8] });
    const d = doc.addComponent(0, { type: "wiring.constant", pos: [0, 12] });
    const wire = (comp: string, pin: string, source: string, sourcePin: string): void => {
      doc.addWire(0, {
        a: { comp, pin },
        b: { comp: source, pin: sourcePin },
        points: [
          [0, 0],
          [1, 1],
        ],
      });
    };
    wire(reg, "clk", clk, "out");
    wire(reg, "rst", rst, "out");
    wire(reg, "en", en, "out");
    wire(reg, "d", d, "out");

    // Only the register is selected; its control wires come automatically.
    const clip = copySelection(doc.circuit(0), new Set([reg]));
    expect(clip.wires).toHaveLength(3);
    expect(clip.wires.map((w) => (isPinEndpoint(w.a) ? w.a.pin : ""))).not.toContain("d");

    const pasted = doc.paste(
      0,
      clip.components,
      clip.wires,
      { x: 2, y: 2 },
      undefined,
      clip.externalJoins,
      true,
    );
    const pins = doc
      .circuit(0)
      .wires.flatMap((w) => [w.a, w.b])
      .filter((e) => isPinEndpoint(e) && e.comp === pasted[0])
      .map((e) => (isPinEndpoint(e) ? e.pin : ""));
    expect(pins.sort()).toEqual(["clk", "en", "rst"]);
    // The far ends are the original sources, not copies of them.
    const ends = doc
      .circuit(0)
      .wires.flatMap((w) => [w.a, w.b])
      .filter(isPinEndpoint)
      .map((e) => e.comp);
    expect(ends).toEqual(expect.arrayContaining([clk, rst, en]));
    expect(doc.circuit(0).components.some((c) => c.id === d)).toBe(true);
    expect(doc.circuit(0).components.filter((c) => c.type === "wiring.constant")).toHaveLength(2);
  });

  it("reroutes a pasted control wire to the existing source", () => {
    const doc = CircuitDocument.create();
    const reg = doc.addComponent(0, { type: "mem.register", pos: [10, 10] });
    const clk = doc.addComponent(0, { type: "wiring.clock", pos: [0, 0] });
    doc.addWire(0, {
      a: { comp: reg, pin: "clk" },
      b: { comp: clk, pin: "out" },
      points: [
        [12, 14],
        [1, 0],
      ],
    });
    let routed = 0;
    doc.rerouteWire = () => {
      routed++;
      return [
        [12, 14],
        [1, 0],
      ];
    };

    const clip = copySelection(doc.circuit(0), new Set([reg]));
    doc.paste(0, clip.components, clip.wires, { x: 2, y: 2 }, undefined, clip.externalJoins, true);
    expect(routed).toBe(1);
    expect(doc.circuit(0).wires.at(-1)?.points).toEqual([
      [12, 14],
      [1, 0],
    ]);
  });

  it("copies a RAM's clk/rst/we wires but not its address or data wires", () => {
    const doc = CircuitDocument.create();
    const ram = doc.addComponent(0, {
      type: "mem.ram",
      pos: [10, 10],
      attrs: { depth: 4, bitsize: 8 },
    });
    const src = doc.addComponent(0, { type: "wiring.constant", pos: [0, 0] });
    for (const pin of ["clk", "rst", "we", "addr", "din", "dout"]) {
      doc.addWire(0, {
        a: { comp: ram, pin },
        b: { comp: src, pin: "out" },
        points: [
          [0, 0],
          [1, 1],
        ],
      });
    }

    const clip = copySelection(doc.circuit(0), new Set([ram]));
    const pins = clip.wires.map((w) => (isPinEndpoint(w.a) ? w.a.pin : ""));
    expect(pins.sort()).toEqual(["clk", "rst", "we"]);
  });

  it("keeps a copied control wire's junction on the original clock rail", () => {
    const doc = CircuitDocument.create();
    const reg = doc.addComponent(0, { type: "mem.register", pos: [10, 10] });
    const clk = doc.addComponent(0, { type: "wiring.clock", pos: [0, 0] });
    const sink = doc.addComponent(0, { type: "gate.and", pos: [20, 0] });
    doc.addWire(0, {
      a: { comp: clk, pin: "out" },
      b: { comp: sink, pin: "in0" },
      points: [
        [1, 0],
        [20, 0],
      ],
    });
    doc.addWire(0, {
      a: { comp: reg, pin: "clk" },
      b: { join: { wire: 0, segment: 0 } },
      points: [
        [10, 14],
        [5, 0],
      ],
    });

    const clip = copySelection(doc.circuit(0), new Set([reg]));
    expect(clip.wires).toHaveLength(1);
    expect(clip.externalJoins.get(0)).toEqual({ b: 0 });

    doc.paste(0, clip.components, clip.wires, { x: 1, y: 1 }, undefined, clip.externalJoins, true);
    const pasted = doc.circuit(0).wires.at(-1);
    expect(pasted?.a).toMatchObject({ pin: "clk" });
    expect(pasted?.b).toEqual({ join: { wire: 0, segment: 0 } });
  });

  it("pastes a whole subcircuit with its port names", () => {
    const doc = CircuitDocument.create();
    const src = doc.addCircuit("buffer_a");
    const dst = doc.addCircuit("buffer_b");
    const input = doc.addComponent(src, { type: "wiring.pin", pos: [0, 0], name: "data" });
    const output = doc.addComponent(src, {
      type: "wiring.pin",
      pos: [10, 0],
      name: "result",
      attrs: { isOutput: true },
    });
    const gate = doc.addComponent(src, { type: "gate.not", pos: [5, 0] });
    doc.addWire(src, {
      a: { comp: input, pin: "pin" },
      b: { comp: gate, pin: "in" },
      points: [
        [0, 0],
        [5, 0],
      ],
    });
    doc.addWire(src, {
      a: { comp: gate, pin: "out" },
      b: { comp: output, pin: "pin" },
      points: [
        [8, 0],
        [10, 0],
      ],
    });

    const clip = copySelection(doc.circuit(src), new Set([input, output, gate]));
    doc.paste(dst, clip.components, clip.wires, { x: 0, y: 0 }, undefined, clip.externalJoins);
    const dest = doc.circuit(dst);
    expect(
      dest.components
        .filter((c) => c.type === "wiring.pin")
        .map((c) => c.name)
        .sort(),
    ).toEqual(["data", "result"]);
    expect(dest.wires.map((w) => w.name)).toEqual([undefined, undefined]);
  });

  it("renames only colliding port names when pasting", () => {
    const doc = CircuitDocument.create();
    const src = doc.addCircuit("source");
    const dst = doc.addCircuit("dest");
    const input = doc.addComponent(src, { type: "wiring.pin", pos: [0, 0], name: "data" });
    doc.addComponent(dst, { type: "wiring.pin", pos: [0, 0], name: "data" });

    const clip = copySelection(doc.circuit(src), new Set([input]));
    doc.paste(dst, clip.components, clip.wires, { x: 0, y: 0 }, undefined, clip.externalJoins);
    const names = doc
      .circuit(dst)
      .components.filter((c) => c.type === "wiring.pin")
      .map((c) => c.name)
      .sort();
    expect(names).toEqual(["data", "data2"]);
  });

  it("the copy/paste commands keep a selected tunnel with its part", () => {
    const { doc, sel, tool, and } = setup();
    const tunnel = doc.addComponent(0, {
      type: "wiring.tunnel",
      pos: [15, 10],
      attrs: { label: "bus_a" },
    });
    doc.addWire(0, {
      a: { comp: and, pin: "out" },
      b: { comp: tunnel, pin: "local" },
      points: [
        [15, 12],
        [15, 11],
      ],
    });
    sel.set([and, tunnel], [1]);
    tool.copy();
    tool.paste();

    const pastedTunnel = doc
      .circuit(0)
      .components.filter((x) => x.type === "wiring.tunnel")
      .at(-1);
    expect(pastedTunnel?.attrs?.label).toBe("BUS_A");
    const wire = doc
      .circuit(0)
      .wires.find(
        (w) => isPinEndpoint(w.b) && w.b.comp === pastedTunnel?.id && w.b.pin === "local",
      );
    expect(wire?.name).toBeUndefined();
    expect(wire?.a).toMatchObject({ pin: "out" });
    expect(wire?.b).toMatchObject({ comp: pastedTunnel?.id, pin: "local" });
  });

  it("rotate cycles selected components", () => {
    const { doc, tool } = setup();
    tool.down({ x: 12, y: 11 }, PI());
    tool.up(PI());
    tool.rotateSelection();
    expect(doc.circuit(0).components[0].rot).toBe("S");
    tool.rotateSelection();
    expect(doc.circuit(0).components[0].rot).toBe("W");
    doc.undo();
    expect(doc.circuit(0).components[0].rot).toBe("S");
  });

  it("rotating a multi-part selection turns the block, positions included", () => {
    const { doc, sel, tool, and, not } = setup();
    doc.addWire(0, {
      a: { comp: and, pin: "out" },
      b: { comp: not, pin: "in" },
      points: [
        [15, 12],
        [17, 12],
        [17, 11],
        [20, 11],
      ],
    });
    // The app injects pin geometry; group rotation re-seats internal wire ends
    // against it after the block turn. Mirror that here.
    doc.pinGeometry = (comp, pin, circuits) => {
      const p = compLayout(comp, circuits).pins.find((x) => x.name === pin);
      return p === undefined ? null : { pos: [p.x, p.y], facing: p.facing };
    };
    sel.set(new Set([and, not]), []);
    tool.rotateSelection();
    const c = doc.circuit(0);
    const turned = (id: string) => c.components.find((x) => x.id === id);
    // Screen y is down: a clockwise block turn moves the left-hand AND UP.
    expect(turned(and)).toMatchObject({ rot: "S", pos: [15, 5] });
    expect(turned(not)).toMatchObject({ rot: "S", pos: [17, 15] });
    // The internal wire turned with the block and still lands on both pins.
    const wire = c.wires[0];
    const a = pinPosition(turned(and)!, "out");
    const b = pinPosition(turned(not)!, "in");
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(wire.points[0]).toEqual([a!.x, a!.y]);
    expect(wire.points.at(-1)).toEqual([b!.x, b!.y]);
  });
});

describe("context menu (§75)", () => {
  it("right-clicking a part selects it and reports the component menu", () => {
    const { tool, sel } = setup();
    const seen: CanvasMenuState[] = [];
    tool.onCanvasMenu = (m) => seen.push(m);
    tool.down({ x: 12, y: 11 }, PI({ button: 2, clientX: 40, clientY: 55 }));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      x: 40,
      y: 55,
      on: "component",
      compType: "gate.and",
      components: 1,
      wires: 0,
      segment: false,
      clipboard: false,
    });
    expect(sel.components.size).toBe(1); // the part became the selection
    expect(sel.segment).toBeNull();
  });

  it("right-clicking bare canvas keeps the selection and reports the clipboard", () => {
    const { tool, sel } = setup();
    const seen: CanvasMenuState[] = [];
    tool.onCanvasMenu = (m) => seen.push(m);
    tool.down({ x: 12, y: 11 }, PI());
    tool.up(PI());
    tool.copy(); // the clipboard now holds the AND
    tool.down({ x: 60, y: 40 }, PI({ button: 2 }));
    expect(seen.at(-1)).toMatchObject({ on: "canvas", components: 1, clipboard: true });
    expect(sel.components.size).toBe(1); // a click off the part keeps it selected
  });

  it("right-clicking inside a multi-selection keeps all of it", () => {
    const { doc, sel, tool } = setup();
    sel.set(
      doc.circuit(0).components.map((c) => c.id),
      [],
    );
    const seen: CanvasMenuState[] = [];
    tool.onCanvasMenu = (m) => seen.push(m);
    tool.down({ x: 12, y: 11 }, PI({ button: 2 })); // the AND, already selected
    expect(seen.at(-1)).toMatchObject({ on: "component", components: 2 });
    expect(sel.components.size).toBe(2);
  });

  it("a right-click that cancels a gesture opens no menu", () => {
    const { tool } = setup();
    let calls = 0;
    tool.onCanvasMenu = () => calls++;
    tool.startPlacing("gate.or");
    tool.down({ x: 30, y: 20 }, PI({ button: 2 }));
    expect(calls).toBe(0);
    expect(tool.placingType).toBeNull();
  });

  it("right-clicking a wire offers the wire menu", () => {
    const { doc, scene, sel, tool } = setup();
    tool.down({ x: 15, y: 12 }, PI()); // and.out
    tool.up(PI());
    tool.down({ x: 20, y: 11 }, PI()); // not.in
    tool.up(PI());
    const wire = doc.circuit(0).wires[0];
    // Anywhere ON the route but clear of the bodies: let the scene's own picker
    // find such a point, since the route's shape is the router's business.
    const probe = wire.points
      .slice(0, -1)
      .map(([x, y], i) => ({
        x: (x + wire.points[i + 1][0]) / 2,
        y: (y + wire.points[i + 1][1]) / 2,
      }))
      .find((p) => scene.pickComponent(p) === null && scene.pickWire(p) !== null);
    if (probe === undefined) throw new Error("no clear point on the route to probe");
    const seen: CanvasMenuState[] = [];
    tool.onCanvasMenu = (m) => seen.push(m);
    tool.down(probe, PI({ button: 2 }));
    expect(seen.at(-1)).toMatchObject({ on: "wire", components: 0, wires: 1, segment: false });
    expect([...sel.wires]).toEqual([0]); // the wire became the selection
  });
});

describe("momentary buttons", () => {
  it("holds the general button and the design's reset while pressed (§4.3)", () => {
    const { doc, tool, sync } = setup();
    const btn = doc.addComponent(0, { type: "io.button", pos: [30, 10] });
    const rst = doc.addComponent(0, { type: "wiring.reset", pos: [40, 10] });
    sync();
    const presses: Array<[string, boolean]> = [];
    tool.onButton = (id, down) => presses.push([id, down]);

    // Both are 3×2 momentary parts: a press in the body asserts, releasing deasserts. The
    // reset is a *square* button, but it is momentary exactly like the round one — which is
    // what makes a graded run see it deasserted.
    for (const [id, at] of [
      [btn, { x: 31.5, y: 11 }],
      [rst, { x: 41.5, y: 11 }],
    ] as const) {
      presses.length = 0;
      tool.down(at, PI());
      expect(presses).toEqual([[id, true]]);
      tool.up(PI());
      expect(presses).toEqual([
        [id, true],
        [id, false],
      ]);
    }
  });

  it("drags the momentary reset body instead of only pulsing it", () => {
    const { doc, tool, sync } = setup();
    const rst = doc.addComponent(0, { type: "wiring.reset", pos: [40, 10] });
    sync();
    const presses: Array<[string, boolean]> = [];
    tool.onButton = (id, down) => presses.push([id, down]);

    tool.down({ x: 41.5, y: 11 }, PI());
    tool.move({ x: 45.5, y: 14 });
    tool.up(PI());
    expect(doc.circuit(0).components.find((c) => c.id === rst)?.pos).toEqual([44, 13]);
    expect(presses).toEqual([
      [rst, true],
      [rst, false],
    ]);
  });
});

describe("input bubbles (negate, §102)", () => {
  it("a click on a gate input's bubble toggles that input", () => {
    const { doc, tool, and, sync } = setup();
    const negateOf = (): unknown =>
      doc.circuit(0).components.find((c) => c.id === and)?.attrs?.negate;
    // The bubble zone sits in the expansion block, just outside the body and
    // BUBBLE_R (0.38) from the pin at (10, 11); a click there toggles, not wires.
    tool.down({ x: 10.38, y: 11 }, PI());
    tool.up(PI());
    expect(negateOf()).toEqual([0]);
    sync();
    // A second click on the same bubble removes it (and clears the attr).
    tool.down({ x: 10.38, y: 11 }, PI());
    tool.up(PI());
    expect(negateOf()).toBeUndefined();
  });

  it("a click on the PIN still starts a wire, not a toggle", () => {
    const { doc, tool, and } = setup();
    tool.down({ x: 10, y: 11 }, PI()); // exactly on in0
    expect(doc.circuit(0).components.find((c) => c.id === and)?.attrs?.negate).toBeUndefined();
    expect(tool.isWiring).toBe(true);
  });

  it("the body widens to hold a bubble and the bubble stays at the edge", () => {
    const { doc, scene, tool, and, sync } = setup();
    tool.down({ x: 10.38, y: 13 }, PI()); // in1
    tool.up(PI());
    expect(doc.circuit(0).components.find((c) => c.id === and)?.attrs?.negate).toEqual([1]);
    sync();
    // A bubbled input widens the body 4→5 (catalog), but the left edge — and so
    // the bubble the user clicks — does not move.
    expect(scene.rectOf(and)?.w).toBe(5);
    expect(scene.inputBubbleZones(and)[1].pos).toEqual({ x: 10.38, y: 13 });
  });
});
