import { describe, expect, it } from "vitest";
import { CircuitDocument } from "./document";
import { HistoryRecorder, canonicalJson, reconstructState, snapshotDocument } from "./historyFile";
import { decodeHistoryBinary, encodeHistoryBinary } from "./historyBinary";

function makeDoc(): CircuitDocument {
  const doc = CircuitDocument.create("binary-test");
  doc.pinResolver = () => [];
  return doc;
}

function addGate(doc: CircuitDocument, type: string, x: number, y: number): string {
  return doc.addComponent(0, { type, pos: [x, y] });
}

describe("schema-specific history binary", () => {
  it("round-trips a journal with patches, undo/redo, events and keyframes", () => {
    const doc = makeDoc();
    const recorder = new HistoryRecorder(doc.data, {
      at: 0,
      keyframeEvery: 2,
      keyframeGapMs: 1_000,
      keyframeMaxStates: 4,
    });
    const truth: unknown[] = [snapshotDocument(doc.data)];
    const commit = (label: string, at: number): void => {
      const id = recorder.commit(doc.data, label, at);
      if (id !== null) truth[id] = snapshotDocument(doc.data);
    };

    recorder.session("open", 0);
    const a = addGate(doc, "gate.and", 0, 0);
    commit("a", 100);
    const b = addGate(doc, "gate.or", 10, 0);
    commit("b", 200);
    doc.addWire(0, {
      a: { comp: a, pin: "out" },
      b: { comp: b, pin: "in0" },
      points: [
        [5, 2],
        [7, 2],
        [7, 1],
        [10, 1],
      ],
    });
    commit("wire", 300);
    doc.moveComponent(0, b, { x: 2, y: 1 });
    commit("move", 2_000);
    doc.updateComponent(0, a, { name: "renamed", attrs: { bitsize: 4, inputs: 3 } });
    commit("edit", 2_100);
    expect(doc.undo()).toBe(true);
    recorder.undo("edit", 2_200);
    expect(doc.redo()).toBe(true);
    recorder.redo("edit", 2_300);
    recorder.session("close", 2_400);

    const journal = recorder.journal;
    const bytes = encodeHistoryBinary(journal);
    const decoded = decodeHistoryBinary(bytes);

    expect(canonicalJson(decoded)).toBe(canonicalJson(journal));
    for (const state of journal.states) {
      expect(canonicalJson(reconstructState(decoded, state.id))).toBe(
        canonicalJson(truth[state.id]),
      );
    }
  });

  it("round-trips id-like names, labels and leading-zero ids", () => {
    const doc = CircuitDocument.fromJson(
      JSON.stringify({
        format: "circuitsim-plus-plus",
        version: 13,
        name: "c1",
        settings: { clockHz: 1, delayTable: "mips-r2000-2um-v1" },
        circuits: [
          {
            name: "c1",
            components: [
              // A component NAMED like an id, an explicit id with leading
              // zeros, and a tunnel label that also looks like an id.
              { id: "c007", type: "gate.and", pos: [0, 0], name: "c5" },
              {
                id: "c8",
                type: "wiring.tunnel",
                pos: [3, 0],
                attrs: { label: "c12", bitsize: 1 },
              },
            ],
            wires: [],
          },
        ],
      }),
    );
    const recorder = new HistoryRecorder(doc.data);
    recorder.commit(doc.data, "placed", 10);
    const decoded = decodeHistoryBinary(encodeHistoryBinary(recorder.journal));
    expect(canonicalJson(decoded)).toBe(canonicalJson(recorder.journal));
  });

  it("round-trips a no-keyframe journal and preserves arbitrary attrs", () => {
    const doc = makeDoc();
    const recorder = new HistoryRecorder(doc.data);
    doc.addComponent(0, {
      type: "mem.ram",
      pos: [3, 7],
      name: "ram0",
      attrs: {
        bitsize: 8,
        depth: 64,
        contents: "[1234, 5678]",
        flags: [true, false, null, -3, 4.5],
      },
    });
    recorder.commit(doc.data, "memory", 10);
    doc.updateComponent(0, "c1", { attrs: { ...doc.circuit(0).components[0].attrs, depth: 128 } });
    recorder.commit(doc.data, "resize", 20);

    const decoded = decodeHistoryBinary(encodeHistoryBinary(recorder.journal));
    expect(canonicalJson(decoded)).toBe(canonicalJson(recorder.journal));
  });
});
