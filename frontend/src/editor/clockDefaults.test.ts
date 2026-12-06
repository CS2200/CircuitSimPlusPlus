import { describe, expect, it } from "vitest";
import { CircuitDocument } from "../model/document";
import { applyClockDefaults, applyPasteDefaults, nextPlaceSeq } from "./clockDefaults";
import { copySelection } from "./tools";
import { isPinEndpoint } from "../model/csx";
import { pinShown } from "./catalog";
import { compLayout, pinPosition } from "./layout";
import { rectIntersects } from "../render/geom";

function doc(): CircuitDocument {
  return CircuitDocument.create();
}

/** Place a part the way the editor does: one undo step for it and its default wiring. */
function place(d: CircuitDocument, type: string, pos: [number, number] = [10, 10]): string {
  const key = `place:${nextPlaceSeq()}`;
  const id = d.addComponent(0, { type, pos }, key);
  applyClockDefaults(d, 0, id, key);
  return id;
}

describe("placing a clocked part wires its clock and reset", () => {
  it("gives a register a CLK source and an RST source, and labels the tunnel groups", () => {
    const d = doc();
    const r = place(d, "mem.register");
    const c = d.circuits[0];
    // The root's CLK **is** the design's own clock and its RST **is** the design's own
    // reset: both are source *parts*, because a root `CLK`/`RST` pin would have nothing
    // driving it (§4.3).
    expect(c.components.filter((x) => x.type === "wiring.clock")).toHaveLength(1);
    expect(c.components.filter((x) => x.type === "wiring.reset")).toHaveLength(1);
    // `addWire` canonicalises the endpoints, so find the wire by the pin it reached.
    const wired = (pin: string) =>
      c.wires.filter((w) =>
        [w.a, w.b].some((e) => isPinEndpoint(e) && e.comp === r && e.pin === pin),
      );
    expect(wired("clk")).toHaveLength(1);
    expect(wired("rst")).toHaveLength(1);
    const tunnels = c.components.filter((x) => x.type === "wiring.tunnel");
    expect(tunnels.filter((x) => x.attrs?.label === "CLK")).toHaveLength(2);
    expect(tunnels.filter((x) => x.attrs?.label === "RST")).toHaveLength(2);
    expect(c.wires.every((w) => w.name === undefined)).toBe(true);
  });

  it("hangs the control-port tags outside the part", () => {
    const d = doc();
    const r = place(d, "mem.register");
    const c = d.circuits[0];
    const reg = c.components.find((x) => x.id === r)!;
    const regRect = compLayout(reg, d.circuits).rect;
    const controlTags = c.components.filter(
      (x) =>
        x.type === "wiring.tunnel" &&
        (x.attrs?.label === "CLK" || x.attrs?.label === "RST") &&
        x.rot === "N",
    );
    expect(controlTags).toHaveLength(2);
    for (const tag of controlTags) {
      const local = pinPosition(tag, "local", d.circuits)!;
      // The tag point sits below the register, aiming back up at its pin.
      expect(local.y).toBeGreaterThanOrEqual(regRect.y + regRect.h);
      // …and directly under the clk/rst pin, not over the body.
      expect(local.x).toBeGreaterThanOrEqual(regRect.x);
      expect(local.x).toBeLessThanOrEqual(regRect.x + regRect.w);
    }
  });

  it("puts the clock and reset in separate free slots, off the part", () => {
    const d = doc();
    const r = place(d, "mem.register");
    const c = d.circuits[0];
    const compById = (id: string) => c.components.find((x) => x.id === id)!;
    const clamp = c.components.find((x) => x.type === "wiring.clock")!;
    const reset = c.components.find((x) => x.type === "wiring.reset")!;
    const regRect = compLayout(compById(r), d.circuits).rect;
    const clockRect = compLayout(compById(clamp.id), d.circuits).rect;
    const resetRect = compLayout(compById(reset.id), d.circuits).rect;
    expect(rectIntersects(clockRect, resetRect)).toBe(false);
    expect(rectIntersects(clockRect, regRect)).toBe(false);
    expect(rectIntersects(resetRect, regRect)).toBe(false);
    // Both sources are distinct components, not aliases of one another.
    expect(clamp.id).not.toBe(reset.id);
  });

  it("keeps the default wire off the register body", () => {
    const d = doc();
    const r = place(d, "mem.register");
    const c = d.circuits[0];
    const reg = c.components.find((x) => x.id === r)!;
    const regRect = compLayout(reg, d.circuits).rect;
    // Every interior sample of every default wire stays outside the register's
    // body: the source is placed on the control-pin side.
    for (const w of c.wires) {
      for (let s = 0; s + 1 < w.points.length; s++) {
        for (let t = 0; t <= 1; t += 0.1) {
          const x = w.points[s][0] + (w.points[s + 1][0] - w.points[s][0]) * t;
          const y = w.points[s][1] + (w.points[s + 1][1] - w.points[s][1]) * t;
          const inside =
            x > regRect.x &&
            x < regRect.x + regRect.w &&
            y > regRect.y &&
            y < regRect.y + regRect.h;
          expect(inside).toBe(false);
        }
      }
    }
  });

  it("reuses one source for every part, and one undo step for a placement", () => {
    const d = doc();
    const a = place(d, "mem.register", [10, 10]);
    const b = place(d, "mem.register", [10, 30]);
    const c = d.circuits[0];
    expect(c.components.filter((x) => x.type === "wiring.clock")).toHaveLength(1);
    expect(c.components.filter((x) => x.type === "wiring.reset")).toHaveLength(1);
    const touches = (e: (typeof c.wires)[number]["a"], id: string) =>
      isPinEndpoint(e) && e.comp === id;
    const touching = (id: string) => c.wires.filter((w) => touches(w.a, id) || touches(w.b, id));
    for (const id of [a, b]) expect(touching(id)).toHaveLength(2);
    // Undo once: the second placement *and* its wiring go away together — and the first
    // placement keeps its wiring (which is why the key must be unique per placement).
    const wires = c.wires.length;
    d.undo();
    expect(d.circuits[0].components.some((x) => x.id === b)).toBe(false);
    expect(d.circuits[0].wires.length).toBeLessThan(wires);
    expect(d.circuits[0].wires.filter((w) => touches(w.a, a) || touches(w.b, a))).toHaveLength(2);
  });

  it("keeps a subcircuit's CLK/RST ports in separate free slots", () => {
    const d = doc();
    const sub = d.addCircuit("sub");
    const key = `place:${nextPlaceSeq()}`;
    const r = d.addComponent(sub, { type: "mem.register", pos: [10, 10] }, key);
    applyClockDefaults(d, sub, r, key);
    const c = d.circuit(sub);
    const ports = c.components.filter((x) => x.type === "wiring.pin");
    expect(ports.map((p) => p.name).sort()).toEqual(["CLK", "RST"]);
    const rects = ports.map((p) => compLayout(p, d.circuits).rect);
    expect(rectIntersects(rects[0], rects[1])).toBe(false);
    const regRect = compLayout(
      c.components.find((x) => x.id === r)!,
      d.circuits,
    ).rect;
    expect(rects.some((x) => rectIntersects(x, regRect))).toBe(false);
  });

  it("accepts CLOCK/RESET in any capitalisation when finding an existing source", () => {
    const d = doc();
    const src = d.addComponent(0, { type: "wiring.pin", pos: [0, 0], name: "Clock" });
    const rst = d.addComponent(0, { type: "wiring.pin", pos: [0, 10], name: "reset" });
    const r = place(d, "mem.register");
    const c = d.circuits[0];
    expect(c.components.some((x) => x.name === "CLK")).toBe(false);
    const to = c.wires
      .flatMap((w) => [w.a, w.b])
      .filter(isPinEndpoint)
      .map((e) => e.comp)
      .filter((id) => id !== r);
    expect(to).toContain(src);
    expect(to).toContain(rst);
  });

  it("leaves an unclocked part alone", () => {
    const d = doc();
    const g = place(d, "gate.and");
    expect(d.circuits[0].wires).toHaveLength(0);
    expect(d.circuits[0].components.some((x) => x.id === g)).toBe(true);
  });
});

describe("show/hide clock and reset are gone", () => {
  it("draws the pins whatever the (legacy) attrs say", () => {
    expect(pinShown({ type: "mem.register", attrs: {} }, "clk")).toBe(true);
    expect(pinShown({ type: "mem.register", attrs: {} }, "rst")).toBe(true);
    expect(pinShown({ type: "mem.ram", attrs: { showClk: false, showRst: false } }, "clk")).toBe(
      true,
    );
  });
});

/** Paste a clipboard and reconnect its default control wiring, as the tool does. */
function pasteAndReconnect(d: CircuitDocument, clip: ReturnType<typeof copySelection>): string[] {
  const key = `paste:${nextPlaceSeq()}`;
  const pasted = d.paste(
    0,
    clip.components,
    clip.wires,
    { x: 1, y: 1 },
    key,
    clip.externalJoins,
    true,
  );
  for (const dflt of clip.defaults) {
    applyPasteDefaults(d, 0, pasted[dflt.compIndex], key, [dflt.pin]);
  }
  return pasted;
}

describe("copying a register keeps its default clock and reset", () => {
  it("reconnects the pasted register to the existing source, without duplicating it", () => {
    const d = doc();
    const r = place(d, "mem.register");
    const c = d.circuit(0);
    const clock = c.components.find((x) => x.type === "wiring.clock")!;
    const reset = c.components.find((x) => x.type === "wiring.reset")!;

    const clip = copySelection(c, new Set([r]), d.circuits);
    expect(clip.defaults).toEqual(
      expect.arrayContaining([
        { compIndex: 0, pin: "clk" },
        { compIndex: 0, pin: "rst" },
      ]),
    );

    const pasted = pasteAndReconnect(d, clip);
    const c2 = d.circuit(0);
    // The destination reuses its existing source: no second clock/reset.
    expect(c2.components.filter((x) => x.type === "wiring.clock")).toHaveLength(1);
    expect(c2.components.filter((x) => x.type === "wiring.reset")).toHaveLength(1);
    const wired = (id: string, pin: string) =>
      c2.wires.some((w) =>
        [w.a, w.b].some((e) => isPinEndpoint(e) && e.comp === id && e.pin === pin),
      );
    expect(wired(pasted[0], "clk")).toBe(true);
    expect(wired(pasted[0], "rst")).toBe(true);
    expect(wired(clock.id, "out")).toBe(true);
    expect(wired(reset.id, "out")).toBe(true);
  });

  it("keeps a custom-logic clock connected to its original source", () => {
    const d = doc();
    const r = d.addComponent(0, { type: "mem.register", pos: [10, 10] });
    const src = d.addComponent(0, { type: "wiring.pin", pos: [0, 0], name: "MYCLK" });
    d.addWire(0, {
      a: { comp: r, pin: "clk" },
      b: { comp: src, pin: "pin" },
      points: [
        [10, 13],
        [0, 0],
      ],
    });

    const clip = copySelection(d.circuit(0), new Set([r]), d.circuits);
    expect(clip.defaults).toEqual([]);

    const pasted = pasteAndReconnect(d, clip);
    const c2 = d.circuit(0);
    const wired = (id: string, pin: string) =>
      c2.wires.some((w) =>
        [w.a, w.b].some((e) => isPinEndpoint(e) && e.comp === id && e.pin === pin),
      );
    expect(wired(pasted[0], "clk")).toBe(true);
    expect(wired(pasted[0], "rst")).toBe(false);
    const clk = c2.wires.find((w) =>
      [w.a, w.b].some((e) => isPinEndpoint(e) && e.comp === pasted[0] && e.pin === "clk"),
    );
    expect(clk !== undefined).toBe(true);
    expect([clk!.a, clk!.b]).toEqual(
      expect.arrayContaining([
        { comp: pasted[0], pin: "clk" },
        { comp: src, pin: "pin" },
      ]),
    );
  });

  it("keeps the paste and its reconnection in one undo step", () => {
    const d = doc();
    const r = place(d, "mem.register");
    const depth = d.historyDepth;
    const clip = copySelection(d.circuit(0), new Set([r]), d.circuits);
    const pasted = pasteAndReconnect(d, clip);
    expect(d.historyDepth).toBe(depth + 1);
    d.undo();
    expect(d.circuit(0).components.some((x) => x.id === pasted[0])).toBe(false);
    expect(
      d
        .circuit(0)
        .wires.some((w) => [w.a, w.b].some((e) => isPinEndpoint(e) && e.comp === pasted[0])),
    ).toBe(false);
  });
});
