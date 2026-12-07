import { describe, expect, it } from "vitest";

import { buildMockDemoDoc } from "../editor/mockDemoCircuit";
import { MOCK_DEMO_COMPS } from "../ipc/mockDemoSpec";
import type { ObservedPath } from "../ipc/types";
import { pathChain, pathChainText, pathSegmentIds, pathTouches } from "./timing";

function demoPath(): ObservedPath {
  const doc = buildMockDemoDoc();
  return {
    delay_ns: 8,
    segments: [
      {
        circuit: doc.circuit(0).name,
        // Endpoint side first, as the engine reports it: adder drives pc.d,
        // and pc is the launching register at the far end.
        comps: [MOCK_DEMO_COMPS.adder, MOCK_DEMO_COMPS.pc],
        delay_ns: 8,
      },
    ],
  };
}

describe("critical-path presentation", () => {
  it("reverses the engine's endpoint-first runs into driver→endpoint flow", () => {
    const doc = buildMockDemoDoc();
    const ids = pathSegmentIds(doc, 0, demoPath());
    const components = doc.circuit(0).components;
    expect(ids).toEqual([components[MOCK_DEMO_COMPS.pc].id, components[MOCK_DEMO_COMPS.adder].id]);
  });

  it("names an unnamed part by its type so a chain never has a blank chip", () => {
    const doc = buildMockDemoDoc();
    const chain = pathChain(doc, demoPath());
    expect(chain.map((c) => c.name)).toEqual(["pc", "Adder"]);
    expect(pathChainText(doc, demoPath())).toBe("pc → Adder");
  });

  it("filters a path that does not touch the viewed circuit", () => {
    const doc = buildMockDemoDoc();
    expect(pathSegmentIds(doc, 0, demoPath())).not.toBeNull();
    expect(pathSegmentIds(doc, 0, { ...demoPath(), segments: [] })).toBeNull();
    expect(pathTouches(demoPath(), doc.circuit(0).name)).toBe(true);
    expect(pathTouches(demoPath(), "elsewhere")).toBe(false);
  });

  it("reverses both the run order and each run's components across circuits", () => {
    const doc = buildMockDemoDoc();
    const inner = doc.addCircuit("inner");
    doc.addComponent(inner, { type: "mem.register", pos: [0, 0], name: "a" });
    doc.addComponent(inner, { type: "mem.register", pos: [2, 0], name: "b" });
    const path: ObservedPath = {
      delay_ns: 8,
      segments: [
        // Engine order: the root-side run arrives first (endpoint side).
        {
          circuit: doc.circuit(0).name,
          comps: [MOCK_DEMO_COMPS.buffer, MOCK_DEMO_COMPS.pc],
          delay_ns: 8,
        },
        {
          circuit: "inner",
          comps: [1, 0],
          delay_ns: 8,
        },
      ],
    };
    const chain = pathChain(doc, path);
    // Source→sink: inner's launched part first (a then b), then the root run.
    expect(chain.slice(0, 2).map((c) => c.name)).toEqual(["a", "b"]);
    expect(chain.slice(2).every((c) => c.circuit === doc.circuit(0).name)).toBe(true);
  });
});
