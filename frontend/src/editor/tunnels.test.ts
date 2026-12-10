import { describe, expect, it } from "vitest";
import { CircuitDocument } from "../model/document";
import { deriveNets } from "../model/nets";
import { isPinEndpoint } from "../model/csx";
import { safeTunnelWidthTarget, tunnelProblems } from "./tunnels";
import { compLayout } from "./layout";
import { pinShown } from "./catalog";
import type { CsxComponent } from "../model/csx";

function netOf(doc: CircuitDocument, comp: string, pin: string): number | undefined {
  return deriveNets(doc.circuit(0)).pinToNet.get(`${comp}:${pin}`);
}

describe("tunnel port geometry", () => {
  it("faces the rotation direction with local on the leading edge and net hidden", () => {
    const east: CsxComponent = { id: "t", type: "wiring.tunnel", pos: [0, 0], rot: "E" };
    const e = compLayout(east).pins;
    expect(e.find((p) => p.name === "local")).toMatchObject({ x: 3, y: 1, facing: "E" });
    expect(e.find((p) => p.name === "net")).toMatchObject({ x: 0, y: 1, facing: "W" });
    expect(pinShown(east, "net")).toBe(false);

    const south: CsxComponent = { ...east, rot: "S" };
    const s = compLayout(south).pins;
    expect(s.find((p) => p.name === "local")).toMatchObject({ x: 1, y: 3, facing: "S" });
    expect(s.find((p) => p.name === "net")).toMatchObject({ x: 1, y: 0, facing: "N" });
  });
});

describe("Turn Tunnel Group Plain", () => {
  it("collapses a pin-attached group into ordinary wires and preserves connectivity", () => {
    const doc = CircuitDocument.create();
    const src = doc.addComponent(0, { type: "wiring.constant", pos: [0, 0] });
    const load = doc.addComponent(0, { type: "wiring.probe", pos: [20, 0] });
    const t1 = doc.addComponent(0, {
      type: "wiring.tunnel",
      pos: [6, 0],
      attrs: { label: "A" },
    });
    const t2 = doc.addComponent(0, {
      type: "wiring.tunnel",
      pos: [14, 0],
      attrs: { label: "A" },
    });
    doc.addWire(0, {
      a: { comp: src, pin: "out" },
      b: { comp: t1, pin: "local" },
      points: [
        [5, 1],
        [6, 1],
      ],
    });
    doc.addWire(0, {
      a: { comp: t2, pin: "local" },
      b: { comp: load, pin: "in" },
      points: [
        [16, 1],
        [20, 1],
      ],
    });
    expect(netOf(doc, src, "out")).toBe(netOf(doc, load, "in"));

    const before = doc.circuit(0).wires.length;
    doc.turnTunnelGroupPlain(0, "A");
    const c = doc.circuit(0);
    expect(c.components.some((x) => x.type === "wiring.tunnel")).toBe(false);
    expect(c.wires.length).toBeLessThan(before);
    expect(netOf(doc, src, "out")).toBe(netOf(doc, load, "in"));
    expect(c.wires.every((w) => w.name === undefined)).toBe(true);

    doc.undo();
    expect(doc.circuit(0).components.filter((x) => x.type === "wiring.tunnel")).toHaveLength(2);
  });

  it("rebuilds a join-attached local lead without leaving join–join wires", () => {
    const doc = CircuitDocument.create();
    const a = doc.addComponent(0, { type: "wiring.constant", pos: [0, 0] });
    const b = doc.addComponent(0, { type: "wiring.probe", pos: [20, 0] });
    const c = doc.addComponent(0, { type: "wiring.constant", pos: [0, 8] });
    // A plain parent net, with the tunnel's local lead tapped onto it.
    doc.addWire(0, {
      a: { comp: a, pin: "out" },
      b: { comp: b, pin: "in" },
      points: [
        [5, 1],
        [20, 1],
      ],
    });
    const t1 = doc.addComponent(0, {
      type: "wiring.tunnel",
      pos: [8, 0],
      attrs: { label: "BUS" },
    });
    const t2 = doc.addComponent(0, {
      type: "wiring.tunnel",
      pos: [14, 8],
      attrs: { label: "BUS" },
    });
    doc.addWire(0, {
      a: { comp: t1, pin: "local" },
      b: { join: { wire: 0, segment: 0 } },
      points: [
        [8, 1],
        [12.5, 1],
      ],
    });
    doc.addWire(0, {
      a: { comp: c, pin: "out" },
      b: { comp: t2, pin: "local" },
      points: [
        [5, 9],
        [14, 9],
      ],
    });
    expect(netOf(doc, a, "out")).toBe(netOf(doc, b, "in"));
    expect(netOf(doc, a, "out")).toBe(netOf(doc, c, "out"));

    const before = doc.circuit(0).wires.length;
    doc.turnTunnelGroupPlain(0, "BUS");
    const plain = doc.circuit(0);
    expect(plain.components.some((x) => x.type === "wiring.tunnel")).toBe(false);
    expect(plain.wires.length).toBeLessThan(before);
    expect(netOf(doc, a, "out")).toBe(netOf(doc, b, "in"));
    expect(netOf(doc, a, "out")).toBe(netOf(doc, c, "out"));
    for (const w of plain.wires) {
      expect(isPinEndpoint(w.a) || isPinEndpoint(w.b) || "free" in w.a || "free" in w.b).toBe(true);
    }
  });
});

/** Give the model the editor's real pin geometry (position + outward facing). */
function wireGeometry(doc: CircuitDocument): void {
  doc.pinGeometry = (comp, pin) => {
    const p = compLayout(comp).pins.find((x) => x.name === pin);
    return p === undefined ? null : { pos: [p.x, p.y], facing: p.facing };
  };
}

describe("Convert to Tunnels", () => {
  it("replaces a two-pin wire with a named group and keeps the connection", () => {
    const doc = CircuitDocument.create();
    const src = doc.addComponent(0, { type: "wiring.constant", pos: [0, 0] });
    const load = doc.addComponent(0, { type: "wiring.probe", pos: [20, 0] });
    doc.addWire(0, {
      a: { comp: src, pin: "out" },
      b: { comp: load, pin: "in" },
      points: [
        [5, 1],
        [20, 1],
      ],
    });
    wireGeometry(doc);

    const ids = doc.convertWireToTunnel(0, 0, "bus", 1);
    expect(ids).toHaveLength(2);
    const c = doc.circuit(0);
    const ports = c.components.filter((x) => x.type === "wiring.tunnel");
    expect(ports.map((p) => p.attrs?.label)).toEqual(["BUS", "BUS"]);
    expect(ports.map((p) => p.attrs?.bitsize)).toEqual([1, 1]);
    expect(netOf(doc, src, "out")).toBe(netOf(doc, load, "in"));
    // Each port has a local lead, and the group's net side links the two ports.
    for (const port of ports) {
      expect(
        c.wires.some(
          (w) =>
            (isPinEndpoint(w.a) && w.a.comp === port.id && w.a.pin === "local") ||
            (isPinEndpoint(w.b) && w.b.comp === port.id && w.b.pin === "local"),
        ),
      ).toBe(true);
    }
    expect(
      c.wires.some(
        (w) => isPinEndpoint(w.a) && w.a.pin === "net" && isPinEndpoint(w.b) && w.b.pin === "net",
      ),
    ).toBe(true);

    doc.undo();
    expect(doc.circuit(0).components.some((x) => x.type === "wiring.tunnel")).toBe(false);
    expect(doc.circuit(0).wires).toHaveLength(1);
  });

  it("gives every pin on a branched net its own port", () => {
    const doc = CircuitDocument.create();
    const a = doc.addComponent(0, { type: "wiring.constant", pos: [0, 0] });
    const b = doc.addComponent(0, { type: "wiring.probe", pos: [20, 0] });
    const c = doc.addComponent(0, { type: "wiring.constant", pos: [0, 10] });
    doc.addWire(0, {
      a: { comp: a, pin: "out" },
      b: { comp: b, pin: "in" },
      points: [
        [5, 1],
        [20, 1],
      ],
    });
    doc.addWire(0, {
      a: { comp: c, pin: "out" },
      b: { join: { wire: 0, segment: 0 } },
      points: [
        [5, 11],
        [12, 1],
      ],
    });
    wireGeometry(doc);
    expect(netOf(doc, a, "out")).toBe(netOf(doc, c, "out"));

    expect(doc.convertWireToTunnel(0, 0, "BUS", 1)).toHaveLength(3);
    expect(doc.circuit(0).components.filter((x) => x.type === "wiring.tunnel")).toHaveLength(3);
    expect(netOf(doc, a, "out")).toBe(netOf(doc, b, "in"));
    expect(netOf(doc, a, "out")).toBe(netOf(doc, c, "out"));
  });

  it("turns a dangling end into a port too", () => {
    const doc = CircuitDocument.create();
    const src = doc.addComponent(0, { type: "wiring.constant", pos: [0, 0] });
    doc.addWire(0, {
      a: { comp: src, pin: "out" },
      b: { free: [10, 1] },
      points: [
        [5, 1],
        [10, 1],
      ],
    });
    wireGeometry(doc);

    expect(doc.convertWireToTunnel(0, 0, "SPUR", 1)).toHaveLength(2);
    const c = doc.circuit(0);
    expect(c.components.filter((x) => x.type === "wiring.tunnel")).toHaveLength(2);
    expect(c.wires.some((w) => isPinEndpoint(w.a) === false && "free" in w.a)).toBe(false);
    expect(c.wires.some((w) => isPinEndpoint(w.b) === false && "free" in w.b)).toBe(true);
  });

  it("refuses an empty, duplicate, or already-tunnelled net", () => {
    const doc = CircuitDocument.create();
    const src = doc.addComponent(0, { type: "wiring.constant", pos: [0, 0] });
    const load = doc.addComponent(0, { type: "wiring.probe", pos: [20, 0] });
    doc.addWire(0, {
      a: { comp: src, pin: "out" },
      b: { comp: load, pin: "in" },
      points: [
        [5, 1],
        [20, 1],
      ],
    });
    wireGeometry(doc);
    expect(doc.convertWireToTunnel(0, 0, "   ", 1)).toEqual([]);
    expect(doc.circuit(0).components.some((x) => x.type === "wiring.tunnel")).toBe(false);

    doc.addComponent(0, { type: "wiring.tunnel", pos: [0, 20], attrs: { label: "BUS" } });
    expect(doc.convertWireToTunnel(0, 0, "bus", 1)).toEqual([]);
    expect(doc.circuit(0).wires).toHaveLength(1);

    // A wire already attached to a tunnel's local side is not a plain net.
    const port = doc.circuit(0).components.find((x) => x.type === "wiring.tunnel")!;
    doc.addWire(0, {
      a: { comp: load, pin: "in" },
      b: { comp: port.id, pin: "local" },
      points: [
        [20, 1],
        [3, 21],
      ],
    });
    expect(doc.convertWireToTunnel(0, 1, "OTHER", 1)).toEqual([]);
  });
});

describe("tunnel group maintenance", () => {
  it("colours the whole group from one control without rerouting it", () => {
    const doc = CircuitDocument.create();
    const src = doc.addComponent(0, { type: "wiring.constant", pos: [0, 0] });
    const load = doc.addComponent(0, { type: "wiring.probe", pos: [20, 0] });
    const t1 = doc.addComponent(0, {
      type: "wiring.tunnel",
      pos: [6, 0],
      attrs: { label: "BUS" },
    });
    const t2 = doc.addComponent(0, {
      type: "wiring.tunnel",
      pos: [14, 0],
      attrs: { label: "BUS" },
    });
    doc.addWire(0, {
      a: { comp: src, pin: "out" },
      b: { comp: t1, pin: "local" },
      points: [
        [5, 1],
        [6, 1],
      ],
    });
    doc.addWire(0, {
      a: { comp: t2, pin: "local" },
      b: { comp: load, pin: "in" },
      points: [
        [14, 1],
        [20, 1],
      ],
    });
    const before = doc.circuit(0).wires.map((w) => JSON.stringify(w.points));

    doc.setTunnelGroupColor(0, "bus", "#4dd0e1");
    const c = doc.circuit(0);
    expect(
      c.components
        .filter((x) => x.type === "wiring.tunnel")
        .every((x) => x.attrs?.color === "#4dd0e1"),
    ).toBe(true);
    expect(c.wires.every((w) => w.color === "#4dd0e1")).toBe(true);
    // Colour is presentation only: the group is not regenerated/renumbered.
    expect(c.wires.map((w) => JSON.stringify(w.points))).toEqual(before);

    doc.setTunnelGroupColor(0, "BUS", null);
    expect(
      doc
        .circuit(0)
        .components.every((x) => x.type !== "wiring.tunnel" || x.attrs?.color === undefined),
    ).toBe(true);
    expect(doc.circuit(0).wires.every((w) => w.color === undefined)).toBe(true);

    doc.undo();
    expect(doc.circuit(0).wires.every((w) => w.color === "#4dd0e1")).toBe(true);
  });

  it("renames every port in a group and relinks it, one undo step", () => {
    const doc = CircuitDocument.create();
    const ids = ["A", "A", "A"].map((label, i) =>
      doc.addComponent(0, {
        type: "wiring.tunnel",
        pos: [i * 6, 0],
        attrs: { label },
      }),
    );
    doc.renameTunnelGroup(0, "A", "bus");
    const labels = doc
      .circuit(0)
      .components.filter((x) => x.type === "wiring.tunnel")
      .map((x) => x.attrs?.label);
    expect(labels).toEqual(["BUS", "BUS", "BUS"]);
    expect(ids.every((id) => doc.circuit(0).components.some((x) => x.id === id))).toBe(true);
    doc.undo();
    expect(
      doc
        .circuit(0)
        .components.filter((x) => x.type === "wiring.tunnel")
        .map((x) => x.attrs?.label),
    ).toEqual(["A", "A", "A"]);
  });

  it("regenerates a two-port direct link when one port is deleted", () => {
    const doc = CircuitDocument.create();
    const ids = ["A", "A", "A"].map((label, i) =>
      doc.addComponent(0, {
        type: "wiring.tunnel",
        pos: [i * 6, 0],
        attrs: { label },
      }),
    );
    doc.deleteSelection(0, new Set([ids[2]]), new Set());
    const links = doc
      .circuit(0)
      .wires.filter(
        (w) => isPinEndpoint(w.a) && w.a.pin === "net" && isPinEndpoint(w.b) && w.b.pin === "net",
      );
    expect(links).toHaveLength(1);
    expect(links[0].b).toEqual({ comp: ids[1], pin: "net" });
  });

  it("moves a port without leaving a degenerate generated link", () => {
    const doc = CircuitDocument.create();
    const a = doc.addComponent(0, {
      type: "wiring.tunnel",
      pos: [0, 0],
      attrs: { label: "A" },
    });
    doc.addComponent(0, { type: "wiring.tunnel", pos: [8, 0], attrs: { label: "A" } });
    doc.moveComponents(0, new Set([a]), { x: 2, y: 2 });
    const link = doc
      .circuit(0)
      .wires.find(
        (w) => isPinEndpoint(w.a) && w.a.pin === "net" && isPinEndpoint(w.b) && w.b.pin === "net",
      );
    expect(link).toBeDefined();
    for (let i = 0; i + 1 < (link?.points.length ?? 0); i++) {
      expect(link!.points[i]).not.toEqual(link!.points[i + 1]);
    }
  });
});

describe("tunnelProblems", () => {
  it("flags an empty label and an unpaired group", () => {
    const doc = CircuitDocument.create();
    const empty = doc.addComponent(0, { type: "wiring.tunnel", pos: [0, 0] });
    const empty2 = doc.addComponent(0, { type: "wiring.tunnel", pos: [2, 0] });
    const one = doc.addComponent(0, {
      type: "wiring.tunnel",
      pos: [4, 0],
      attrs: { label: "ONE" },
    });
    const problems = tunnelProblems(doc.circuit(0));
    expect(problems.some((p) => p.compIds.includes(empty))).toBe(true);
    expect(problems.some((p) => p.compIds.includes(empty2))).toBe(true);
    expect(problems.some((p) => p.compIds.includes(one) && p.message.includes("unpaired"))).toBe(
      true,
    );
  });

  it("flags a disconnected group and mixed widths", () => {
    const doc = CircuitDocument.fromJson(
      JSON.stringify({
        format: "circuitsim-plus-plus",
        version: 13,
        name: "bad-tunnels",
        settings: { clockHz: 1, delayTable: "mips-r2000-2um-v1" },
        circuits: [
          {
            name: "main",
            components: [
              {
                id: "t1",
                type: "wiring.tunnel",
                pos: [0, 0],
                attrs: { label: "X", bitsize: 1 },
              },
              {
                id: "t2",
                type: "wiring.tunnel",
                pos: [8, 0],
                attrs: { label: "X", bitsize: 8 },
              },
            ],
            wires: [],
          },
        ],
      }),
    );
    const problems = tunnelProblems(doc.circuit(0));
    const width = problems.find((p) => p.label === "X" && p.expected !== undefined);
    expect(width).toBeDefined();
    // With one 1-bit and one 8-bit port the first (t1) is the tie-break
    // reference, so the 8-bit t2 is the offending port.
    expect(width).toMatchObject({ expected: 1, offending: ["t2"] });
    expect(width!.compIds).toEqual(["t1", "t2"]);
    expect(problems.some((p) => p.label === "X" && p.message.includes("net side"))).toBe(true);
  });

  it("flags a port whose local lead reaches a different declared width", () => {
    // Mirrors the LC-5200 WB_REGWRITE case: every tunnel says 1-bit, but two
    // of them are wired to 4-bit comparator inputs. The group's own attributes
    // are consistent, so only the CONNECTION reveals the mismatch.
    const doc = CircuitDocument.fromJson(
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
              { id: "t3", type: "wiring.tunnel", pos: [8, 12], attrs: { label: "X", bitsize: 1 } },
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
              {
                a: { comp: "t3", pin: "local" },
                b: { comp: "one", pin: "out" },
                points: [
                  [9, 13],
                  [3, 13],
                ],
              },
            ],
          },
        ],
      }),
    );
    const width = tunnelProblems(doc.circuit(0), doc.circuits).find(
      (p) => p.label === "X" && p.expected !== undefined,
    );
    expect(width).toMatchObject({ expected: 1, offending: ["t2"] });
    expect(width!.widths?.find((w) => w.compId === "t2")).toMatchObject({
      bits: 1,
      localBits: 4,
      connectedTo: "wide.out",
    });
    expect(width!.message).toContain("t2 connects to wide.out (4-bit)");
  });

  it("follows a join chain from the local lead to the pin that disagrees", () => {
    const doc = CircuitDocument.fromJson(
      JSON.stringify({
        format: "circuitsim-plus-plus",
        version: 13,
        name: "join-width",
        settings: { clockHz: 1, delayTable: "mips-r2000-2um-v1" },
        circuits: [
          {
            name: "main",
            components: [
              { id: "one", type: "wiring.constant", pos: [0, 0], attrs: { bitsize: 1 } },
              { id: "wide", type: "wiring.constant", pos: [0, 8], attrs: { bitsize: 4 } },
              { id: "t1", type: "wiring.tunnel", pos: [8, 0], attrs: { label: "X", bitsize: 1 } },
              { id: "t2", type: "wiring.tunnel", pos: [8, 6], attrs: { label: "X", bitsize: 1 } },
            ],
            wires: [
              {
                a: { comp: "t2", pin: "local" },
                b: { comp: "one", pin: "out" },
                points: [
                  [9, 7],
                  [3, 1],
                ],
              },
              // t1's lead ends free; a branch joins it and reaches the 4-bit pin.
              {
                a: { comp: "t1", pin: "local" },
                b: { free: [9, 13] },
                points: [
                  [9, 1],
                  [9, 13],
                ],
              },
              {
                a: { comp: "wide", pin: "out" },
                b: { join: { wire: 1, segment: 0 } },
                points: [
                  [3, 9],
                  [9, 9],
                ],
              },
            ],
          },
        ],
      }),
    );
    const width = tunnelProblems(doc.circuit(0), doc.circuits).find(
      (p) => p.label === "X" && p.expected !== undefined,
    );
    expect(width).toMatchObject({ expected: 1, offending: ["t1"] });
    expect(width!.widths?.find((w) => w.compId === "t1")?.localPins).toContainEqual({
      compId: "wide",
      pin: "out",
      bits: 4,
    });
  });

  it("offers a safe bulk width only when every local lead agrees", () => {
    const doc = CircuitDocument.fromJson(
      JSON.stringify({
        format: "circuitsim-plus-plus",
        version: 13,
        name: "safe-width",
        settings: { clockHz: 1, delayTable: "mips-r2000-2um-v1" },
        circuits: [
          {
            name: "main",
            components: [
              { id: "wide1", type: "wiring.constant", pos: [0, 0], attrs: { bitsize: 4 } },
              { id: "wide2", type: "wiring.constant", pos: [0, 6], attrs: { bitsize: 4 } },
              { id: "t1", type: "wiring.tunnel", pos: [8, 0], attrs: { label: "X", bitsize: 1 } },
              { id: "t2", type: "wiring.tunnel", pos: [8, 6], attrs: { label: "X", bitsize: 1 } },
            ],
            wires: [
              {
                a: { comp: "t1", pin: "local" },
                b: { comp: "wide1", pin: "out" },
                points: [
                  [9, 1],
                  [3, 1],
                ],
              },
              {
                a: { comp: "t2", pin: "local" },
                b: { comp: "wide2", pin: "out" },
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
    const width = tunnelProblems(doc.circuit(0), doc.circuits).find(
      (p) => p.label === "X" && p.expected !== undefined,
    );
    expect(width?.offending).toEqual(["t1", "t2"]);
    expect(safeTunnelWidthTarget(width!)).toBe(4);
  });

  it("flags only the port that disagrees with the group's majority width", () => {
    const doc = CircuitDocument.fromJson(
      JSON.stringify({
        format: "circuitsim-plus-plus",
        version: 13,
        name: "three-widths",
        settings: { clockHz: 1, delayTable: "mips-r2000-2um-v1" },
        circuits: [
          {
            name: "main",
            components: [
              { id: "t1", type: "wiring.tunnel", pos: [0, 0], attrs: { label: "X", bitsize: 8 } },
              { id: "t2", type: "wiring.tunnel", pos: [4, 0], attrs: { label: "X", bitsize: 8 } },
              { id: "t3", type: "wiring.tunnel", pos: [8, 0], attrs: { label: "X", bitsize: 1 } },
            ],
            wires: [],
          },
        ],
      }),
    );
    const width = tunnelProblems(doc.circuit(0)).find(
      (p) => p.label === "X" && p.expected !== undefined,
    );
    expect(width).toMatchObject({ expected: 8, offending: ["t3"] });
    expect(width!.compIds).toEqual(["t1", "t2", "t3"]);
  });

  it("flags a generated net that touches ordinary copper", () => {
    const doc = CircuitDocument.fromJson(
      JSON.stringify({
        format: "circuitsim-plus-plus",
        version: 13,
        name: "bad-net",
        settings: { clockHz: 1, delayTable: "mips-r2000-2um-v1" },
        circuits: [
          {
            name: "main",
            components: [
              { id: "c", type: "wiring.constant", pos: [0, 0] },
              {
                id: "t",
                type: "wiring.tunnel",
                pos: [5, 0],
                attrs: { label: "BUS" },
              },
            ],
            wires: [
              {
                a: { comp: "c", pin: "out" },
                b: { comp: "t", pin: "net" },
                points: [
                  [3, 1],
                  [5, 1],
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(
      tunnelProblems(doc.circuit(0)).some((p) => p.message.includes("touches ordinary pin")),
    ).toBe(true);
  });
});
