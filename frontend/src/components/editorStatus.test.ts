import { describe, expect, it } from "vitest";
import { editorStatusEqual, type EditorStatus } from "./EditorCanvas";

const base = (over: Partial<EditorStatus> = {}): EditorStatus => ({
  cursor: { x: 1, y: 2 },
  selection: 0,
  selectedComponents: [],
  selectedWires: [],
  revision: 3,
  dirty: false,
  placing: null,
  placingKey: null,
  pasting: null,
  wiring: false,
  warnings: [],
  busy: false,
  canUndo: true,
  canRedo: false,
  undoLabel: "place",
  redoLabel: null,
  ...over,
});

describe("editorStatusEqual", () => {
  it("treats sub-tenth cursor motion as the same status", () => {
    expect(editorStatusEqual(base(), base({ cursor: { x: 1.04, y: 2.04 } }))).toBe(true);
    expect(editorStatusEqual(base(), base({ cursor: { x: 1.2, y: 2 } }))).toBe(false);
  });

  it("compares selections and warnings by content", () => {
    expect(
      editorStatusEqual(
        base({ selectedComponents: ["c1", "c2"] }),
        base({ selectedComponents: ["c1", "c2"] }),
      ),
    ).toBe(true);
    expect(
      editorStatusEqual(base({ selectedComponents: ["c1"] }), base({ selectedComponents: ["c2"] })),
    ).toBe(false);
    const warning = {
      kind: "width-mismatch" as const,
      message: "m",
      at: { x: 0, y: 0 },
      widths: [1, 2],
    };
    expect(editorStatusEqual(base({ warnings: [warning] }), base({ warnings: [warning] }))).toBe(
      true,
    );
    expect(
      editorStatusEqual(
        base({ warnings: [warning] }),
        base({ warnings: [{ ...warning, message: "other" }] }),
      ),
    ).toBe(false);
  });

  it("notices document and transport changes", () => {
    expect(editorStatusEqual(base({ revision: 3 }), base({ revision: 4 }))).toBe(false);
    expect(editorStatusEqual(base({ placing: null }), base({ placing: "gate.and" }))).toBe(false);
    expect(editorStatusEqual(base({ canUndo: true }), base({ canUndo: false }))).toBe(false);
  });
});
