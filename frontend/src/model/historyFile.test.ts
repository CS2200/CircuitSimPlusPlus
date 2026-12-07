import { describe, expect, it } from "vitest";
import type { CsxComponent } from "./csx";
import { CircuitDocument } from "./document";
import {
  HistoryRecorder,
  applyDocumentPatch,
  canonicalJson,
  diffDocuments,
  reconstructState,
  serializeJournal,
  snapshotDocument,
} from "./historyFile";

function plain(document: unknown): unknown {
  return JSON.parse(JSON.stringify(document));
}

function makeDoc(): CircuitDocument {
  const doc = CircuitDocument.create("history-test");
  return doc;
}

function addGate(doc: CircuitDocument, type: string, x: number, y: number): string {
  return doc.addComponent(0, { type, pos: [x, y] });
}

describe("document patches", () => {
  it("applies a patch to reconstruct the next document exactly", () => {
    const doc = makeDoc();
    const a = addGate(doc, "gate.and", 0, 0);
    const b = addGate(doc, "gate.or", 10, 0);
    const before = snapshotDocument(doc.data);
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
    doc.moveComponent(0, b, { x: 2, y: 1 });
    const after = snapshotDocument(doc.data);

    const patch = diffDocuments(before, after);
    expect(patch).not.toBeNull();
    expect(canonicalJson(applyDocumentPatch(before, patch))).toBe(canonicalJson(after));
  });

  it("diffs array inserts, deletes and modifications without losing order", () => {
    const doc = makeDoc();
    const ids = [
      addGate(doc, "gate.and", 0, 0),
      addGate(doc, "gate.or", 10, 0),
      addGate(doc, "gate.not", 20, 0),
    ];
    const before = snapshotDocument(doc.data);
    doc.removeComponents(0, new Set([ids[1]]));
    doc.moveComponent(0, ids[2], { x: -3, y: 4 });
    const after = snapshotDocument(doc.data);
    expect(canonicalJson(applyDocumentPatch(before, diffDocuments(before, after)))).toBe(
      canonicalJson(after),
    );
  });

  it("handles a pasted/inserted item before an unchanged suffix", () => {
    const doc = makeDoc();
    const a = addGate(doc, "gate.and", 0, 0);
    const b = addGate(doc, "gate.or", 10, 0);
    const c = addGate(doc, "gate.not", 20, 0);
    const before = snapshotDocument(doc.data);
    const inserted: CsxComponent = { id: "cnew", type: "gate.xor", pos: [5, 5] };
    const after = {
      ...before,
      circuits: [
        {
          ...before.circuits[0],
          components: [
            before.circuits[0].components[0],
            inserted,
            before.circuits[0].components[1],
            before.circuits[0].components[2],
          ],
        },
      ],
    };
    const patch = diffDocuments(before, after);
    expect(canonicalJson(applyDocumentPatch(before, patch))).toBe(canonicalJson(after));
    expect(a).not.toBe(b);
    expect(c).not.toBe(a);
  });

  it("returns null for an unchanged document", () => {
    const doc = makeDoc();
    const a = snapshotDocument(doc.data);
    expect(diffDocuments(a, snapshotDocument(doc.data))).toBeNull();
  });
});

describe("history recorder", () => {
  it("records commits, undo, redo and reconstructs every state", () => {
    const doc = makeDoc();
    const recorder = new HistoryRecorder(doc.data, { at: 1, keyframeEvery: 2 });
    const expected: unknown[] = [plain(doc.data)];

    const a = addGate(doc, "gate.and", 0, 0);
    const b = addGate(doc, "gate.or", 10, 0);
    recorder.commit(doc.data, "place two gates", 2);
    expected.push(plain(doc.data));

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
    recorder.commit(doc.data, "wire", 3);
    expected.push(plain(doc.data));

    doc.moveComponent(0, b, { x: 1, y: 1 });
    recorder.commit(doc.data, "move", 4);
    expected.push(plain(doc.data));

    expect(doc.undo()).toBe(true);
    recorder.undo("move", 5);

    expect(doc.redo()).toBe(true);
    recorder.redo("move", 6);

    expect(doc.undo()).toBe(true);
    recorder.undo("move", 7);
    expect(doc.undo()).toBe(true);
    recorder.undo("wire", 8);

    // A new edit after undo branches; old states stay in the journal.
    doc.updateComponent(0, a, { attrs: { inputs: 3 } });
    recorder.commit(doc.data, "edit gate", 9);
    expected.push(plain(doc.data));

    const journal = recorder.journal;
    expect(journal.events.map((e) => e.kind)).toEqual([
      "commit",
      "commit",
      "commit",
      "undo",
      "redo",
      "undo",
      "undo",
      "commit",
    ]);
    // Every state is still reconstructible, including abandoned redo branches.
    for (const state of journal.states) {
      const rebuilt = reconstructState(journal, state.id);
      expect(canonicalJson(rebuilt)).toBe(
        canonicalJson(
          state.id === journal.states.length - 1 && state.id === journal.head
            ? plain(doc.data)
            : plain(expected[Math.min(state.id, expected.length - 1)]),
        ),
      );
    }
    // The round-trip through a single JSON string preserves the journal.
    expect(canonicalJson(JSON.parse(serializeJournal(journal)))).toBe(canonicalJson(journal));
  });

  it("supports session/time keyframes and records open/close events", () => {
    const doc = makeDoc();
    const recorder = new HistoryRecorder(doc.data, {
      at: 0,
      keyframeGapMs: 1_000,
      keyframeMaxStates: 3,
      keyframeMinStates: 1,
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
    const c = addGate(doc, "gate.not", 20, 0);
    commit("c", 2_000); // a real break: keyframe here
    doc.updateComponent(0, a, { attrs: { inputs: 3 } });
    commit("edit a", 2_100);
    doc.moveComponent(0, b, { x: 1, y: 1 });
    commit("move b", 2_200);
    doc.moveComponent(0, c, { x: -1, y: 1 });
    commit("move c", 2_300); // max-states fallback
    recorder.session("close", 2_400);

    const journal = recorder.journal;
    const keyStates = journal.keyframes?.map((k) => k.state) ?? [];
    expect(keyStates).toContain(3); // time gap
    expect(keyStates).toContain(6); // depth safety
    expect(journal.events.map((e) => e.kind).slice(0, 1)).toEqual(["open"]);
    expect(journal.events.map((e) => e.kind).slice(-1)).toEqual(["close"]);
    for (const state of journal.states) {
      expect(canonicalJson(reconstructState(journal, state.id))).toBe(
        canonicalJson(truth[state.id]),
      );
    }
  });

  it("coalescing is the caller's job: the recorder stores one state per commit", () => {
    const doc = makeDoc();
    const recorder = new HistoryRecorder(doc.data);
    const a = addGate(doc, "gate.and", 0, 0);
    for (let i = 1; i <= 20; i++) {
      doc.moveComponent(0, a, { x: 1, y: 0 });
    }
    recorder.commit(doc.data, "drag", 2);
    expect(recorder.journal.states).toHaveLength(2);
    expect(recorder.journal.events).toHaveLength(1);
  });
});
