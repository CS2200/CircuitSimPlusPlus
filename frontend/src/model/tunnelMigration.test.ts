import { describe, expect, it } from "vitest";
import { CircuitDocument } from "./document";
import { CSX_FORMAT, CSX_VERSION, isPinEndpoint } from "./csx";

function v12(name: string, wires: unknown[], components: unknown[] = []): string {
  return JSON.stringify({
    format: CSX_FORMAT,
    version: 12,
    name,
    settings: { clockHz: 1, delayTable: "mips-r2000-2um-v1" },
    circuits: [
      {
        name: "main",
        components: [
          { id: "c0", type: "wiring.constant", pos: [0, 0], attrs: { value: "1" } },
          { id: "c1", type: "wiring.probe", pos: [8, 0] },
          ...components,
        ],
        wires,
      },
    ],
  });
}

describe("v12 → v13 named-wire migration", () => {
  it("turns a named wire into two labelled tunnel ports and generated links", () => {
    const doc = CircuitDocument.fromJson(
      v12("one", [
        {
          a: { comp: "c0", pin: "out" },
          b: { comp: "c1", pin: "in" },
          points: [
            [3, 1],
            [6, 1],
          ],
          name: "bus",
        },
      ]),
    );
    const c = doc.circuit(0);
    expect(doc.data.version).toBe(CSX_VERSION);
    expect(c.components.filter((x) => x.type === "wiring.tunnel")).toHaveLength(2);
    expect(
      c.components.filter((x) => x.type === "wiring.tunnel").map((x) => x.attrs?.label),
    ).toEqual(["BUS", "BUS"]);
    expect(c.wires.every((w) => w.name === undefined)).toBe(true);
    expect(
      c.wires.filter(
        (w) => isPinEndpoint(w.a) && w.a.pin === "net" && isPinEndpoint(w.b) && w.b.pin === "net",
      ),
    ).toHaveLength(1);
  });

  it("remaps a forward join through an earlier named-wire removal", () => {
    const doc = CircuitDocument.fromJson(
      v12(
        "forward",
        [
          {
            a: { comp: "c0", pin: "out" },
            b: { comp: "c1", pin: "in" },
            points: [
              [3, 1],
              [6, 1],
            ],
            name: "CLK",
          },
          {
            a: { comp: "c2", pin: "out" },
            b: { join: { wire: 2, segment: 0 } },
            points: [
              [3, 5],
              [4.5, 5],
            ],
          },
          {
            a: { comp: "c4", pin: "out" },
            b: { comp: "c5", pin: "in" },
            points: [
              [3, 9],
              [6, 9],
            ],
          },
        ],
        [
          { id: "c2", type: "wiring.constant", pos: [0, 4], attrs: { value: "1" } },
          { id: "c3", type: "wiring.probe", pos: [8, 4] },
          { id: "c4", type: "wiring.constant", pos: [0, 8], attrs: { value: "1" } },
          { id: "c5", type: "wiring.probe", pos: [8, 8] },
        ],
      ),
    );
    const c = doc.circuit(0);
    // The named wire is removed; the two plain wires keep their old order, so
    // the branch's forward join must now point at the SECOND kept wire (1),
    // not at the stale old index.
    expect(c.wires[0]?.b).toEqual({ join: { wire: 1, segment: 0 } });
    expect(c.wires[1]?.a).toEqual({ comp: "c4", pin: "out" });
  });

  it("suffix-splits isolated old nets that shared a name", () => {
    const doc = CircuitDocument.fromJson(
      v12(
        "dup",
        [
          {
            a: { comp: "c0", pin: "out" },
            b: { comp: "c1", pin: "in" },
            points: [
              [3, 1],
              [6, 1],
            ],
            name: "WIRE",
          },
          {
            a: { comp: "c2", pin: "out" },
            b: { comp: "c3", pin: "in" },
            points: [
              [3, 5],
              [6, 5],
            ],
            name: "wire",
          },
        ],
        [
          { id: "c2", type: "wiring.constant", pos: [0, 4], attrs: { value: "1" } },
          { id: "c3", type: "wiring.probe", pos: [8, 4] },
        ],
      ),
    );
    const labels = doc
      .circuit(0)
      .components.filter((x) => x.type === "wiring.tunnel")
      .map((x) => x.attrs?.label);
    expect(labels.filter((l) => l === "WIRE")).toHaveLength(2);
    expect(labels.filter((l) => l === "WIRE0")).toHaveLength(2);
  });

  it("leaves a free-ended group as plain copper", () => {
    const doc = CircuitDocument.fromJson(
      v12("free", [
        {
          a: { comp: "c0", pin: "out" },
          b: { free: [6, 1] },
          points: [
            [3, 1],
            [6, 1],
          ],
          name: "DANGLING",
        },
      ]),
    );
    const c = doc.circuit(0);
    expect(c.components.some((x) => x.type === "wiring.tunnel")).toBe(false);
    expect(c.wires).toHaveLength(1);
    expect(c.wires[0].name).toBeUndefined();
  });
});

describe("v13 tunnel group generation", () => {
  function withPorts(labels: string[]): { doc: CircuitDocument; ids: string[] } {
    const doc = CircuitDocument.create();
    const ids = labels.map((label, i) =>
      doc.addComponent(0, {
        type: "wiring.tunnel",
        pos: [4 + i * 4, 4],
        attrs: { label },
      }),
    );
    return { doc, ids };
  }

  it("two same-label ports get one direct net link", () => {
    const { doc, ids } = withPorts(["a", "a"]);
    const c = doc.circuit(0);
    const netWires = c.wires.filter(
      (w) => isPinEndpoint(w.a) && w.a.pin === "net" && isPinEndpoint(w.b) && w.b.pin === "net",
    );
    expect(netWires).toHaveLength(1);
    expect(netWires[0].a).toEqual({ comp: ids[0], pin: "net" });
    expect(netWires[0].b).toEqual({ comp: ids[1], pin: "net" });
  });

  it("a third port joins a pin-anchored hub, never a join–join", () => {
    const { doc, ids } = withPorts(["a", "a", "a"]);
    const c = doc.circuit(0);
    const backbone = c.wires.find(
      (w) => isPinEndpoint(w.a) && w.a.pin === "net" && isPinEndpoint(w.b) && w.b.pin === "net",
    );
    expect(backbone?.a).toEqual({ comp: ids[0], pin: "net" });
    expect(backbone?.b).toEqual({ comp: ids[1], pin: "net" });
    const connector = c.wires.find(
      (w) => isPinEndpoint(w.a) && w.a.comp === ids[2] && w.a.pin === "net",
    );
    expect(connector?.b).toMatchObject({ join: expect.any(Object) });
    const wires = c.wires.filter((w) => w.name === undefined);
    expect(
      wires.some(
        (w) =>
          "join" in w.a &&
          "join" in w.b &&
          w.a.join.wire === w.b.join.wire &&
          w.a.join.segment === w.b.join.segment,
      ),
    ).toBe(false);
  });

  it("renaming a port relinks the old and new groups", () => {
    const { doc, ids } = withPorts(["a", "a", "b", "b"]);
    doc.updateComponent(0, ids[2], { attrs: { label: "a" } }, "rename");
    const labels = doc
      .circuit(0)
      .components.filter((x) => x.type === "wiring.tunnel")
      .map((x) => x.attrs?.label);
    expect(labels.filter((l) => l === "A")).toHaveLength(3);
    expect(labels.filter((l) => l === "B")).toHaveLength(1);
    const netWires = doc
      .circuit(0)
      .wires.filter(
        (w) => isPinEndpoint(w.a) && w.a.pin === "net" && isPinEndpoint(w.b) && w.b.pin === "net",
      );
    expect(netWires).toHaveLength(1);
  });
});
