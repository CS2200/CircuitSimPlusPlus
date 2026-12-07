/**
 * Prototype: a self-contained edit-history journal for a `.csx` document.
 *
 * NOT WIRED INTO THE APP YET. This is the storage-format experiment described in
 * `docs/history-file-prototype.md`: a base document plus compact state-to-state
 * patches, every undo/redo event, and optional keyframes. The editor currently
 * keeps undo commands in memory and autosave snapshots in a separate cache; the
 * goal is to eventually replace both with this one file.
 *
 * The patch is schema-aware rather than generic JSON Patch:
 *  - circuits / components / wires are diffed as arrays, keeping unchanged runs
 *    as counts and storing only changed fields (a drag is usually a `pos` field
 *    for one component plus a `points` field for the wires glued to it);
 *  - components and wires use whole-field replacements for nested values (attrs,
 *    points arrays); that keeps application simple and still compresses well;
 *  - a state stores only a patch against its parent, so an undo is a pointer
 *    move and a redo is a pointer move back — no second copy of the document.
 *
 * The module is deliberately pure/JSON-only (no fs, no Node zlib) so the same
 * code can run in the renderer, a worker or the Rust-backed storage layer.
 */

import type {
  CsxCircuit,
  CsxComponent,
  CsxDocument,
  CsxSettings,
  CsxSignature,
  CsxWire,
} from "./csx";

/** A field patch: `null` means "remove this key", absent means "unchanged". */
export type FieldPatch = Record<string, unknown | null>;

export type ArrayOp<T, P> = ["=", number] | ["~", (P | null)[]] | ["-", number] | ["+", T[]];

export type CircuitPatch = {
  name?: string;
  components?: ArrayOp<CsxComponent, FieldPatch>[];
  wires?: ArrayOp<CsxWire, FieldPatch>[];
};

export type DocumentPatch = {
  name?: string;
  notice?: string | null;
  settings?: CsxSettings;
  signature?: CsxSignature | null;
  circuits?: ArrayOp<CsxCircuit, CircuitPatch>[];
};

export type HistoryEventKind = "commit" | "undo" | "redo" | "open" | "close";

export interface HistoryEvent {
  at: number;
  kind: HistoryEventKind;
  label: string;
  /** The state the document shows after this event. */
  state: number;
}

export interface HistoryState {
  id: number;
  at: number;
  label: string;
  /** State this patch applies to. `null` only for the base state. */
  parent: number | null;
  patch: DocumentPatch | null;
}

export interface HistoryKeyframe {
  state: number;
  document: CsxDocument;
}

export interface HistoryJournal {
  format: "csx-history";
  version: 1;
  base: CsxDocument;
  states: HistoryState[];
  events: HistoryEvent[];
  /** Current state (the file's live document). */
  head: number;
  keyframes?: HistoryKeyframe[];
}

// -----------------------------------------------------------------------------
// Canonical identity / comparison
// -----------------------------------------------------------------------------

const keyCache = new WeakMap<object, string>();

/** Stable JSON (sorted object keys) used for equality and array-diff anchors. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  const object = value as object;
  const cached = keyCache.get(object);
  if (cached !== undefined) return cached;
  let text: string;
  if (Array.isArray(value)) {
    text = `[${value.map(canonicalJson).join(",")}]`;
  } else {
    const record = value as Record<string, unknown>;
    text = `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  keyCache.set(object, text);
  return text;
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  return canonicalJson(a) === canonicalJson(b);
}

function fieldPatch<T extends object>(
  before: T,
  after: T,
  fields: readonly (keyof T)[],
): FieldPatch | null {
  const patch: FieldPatch = {};
  for (const field of fields) {
    if (!same(before[field], after[field])) {
      patch[field as string] = after[field] === undefined ? null : (after[field] as unknown);
    }
  }
  return Object.keys(patch).length === 0 ? null : patch;
}

function applyFields<T extends object>(before: T, patch: FieldPatch | null | undefined): T {
  if (patch === null || patch === undefined) return before;
  const next = { ...before } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next as T;
}

// -----------------------------------------------------------------------------
// Array diff: `=` unchanged run, `~` modified run, `-` delete, `+` insert.
// -----------------------------------------------------------------------------

function lcsMatches(oldKeys: readonly string[], newKeys: readonly string[]): [number, number][] {
  const n = oldKeys.length;
  const m = newKeys.length;
  // Exact matches are the common case; cap the quadratic work on a big reorder.
  if (n === 0 || m === 0 || n * m > 1_000_000) return [];
  const width = m + 1;
  const table = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        oldKeys[i] === newKeys[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const out: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldKeys[i] === newKeys[j]) {
      out.push([i, j]);
      i++;
      j++;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return out;
}

function diffArray<T, P>(
  before: readonly T[],
  after: readonly T[],
  diffItem: (a: T, b: T) => P | null,
  /** Stable identity for matching changed items (components: id; wires: endpoints). */
  keyOf: (item: T) => string = canonicalJson,
  /** Cheap exact-content test for skipping an unchanged run. */
  equal: (a: T, b: T) => boolean = (a, b) => canonicalJson(a) === canonicalJson(b),
): ArrayOp<T, P>[] | null {
  if (before === after) return null;

  let prefix = 0;
  while (prefix < before.length && prefix < after.length && equal(before[prefix], after[prefix])) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    equal(before[before.length - 1 - suffix], after[after.length - 1 - suffix])
  ) {
    suffix++;
  }

  const oldEnd = before.length - suffix;
  const newEnd = after.length - suffix;
  const ops: ArrayOp<T, P>[] = [];
  if (prefix > 0) ops.push(["=", prefix]);

  const pushEqual = (): void => {
    if (ops.at(-1)?.[0] === "=") {
      (ops.at(-1) as ["=", number])[1]++;
    } else {
      ops.push(["=", 1]);
    }
  };

  const matches = lcsMatches(
    before.slice(prefix, oldEnd).map(keyOf),
    after.slice(prefix, newEnd).map(keyOf),
  );
  let oldCursor = 0;
  let newCursor = 0;
  for (const [oldAt, newAt] of matches) {
    if (oldAt > oldCursor) ops.push(["-", oldAt - oldCursor]);
    if (newAt > newCursor) {
      ops.push(["+", after.slice(prefix + newCursor, prefix + newAt)]);
    }
    const a = before[prefix + oldAt];
    const b = after[prefix + newAt];
    if (equal(a, b)) pushEqual();
    else {
      const patch = diffItem(a, b);
      if (patch === null) pushEqual();
      else ops.push(["~", [patch]]);
    }
    oldCursor = oldAt + 1;
    newCursor = newAt + 1;
  }
  if (oldEnd - prefix > oldCursor) ops.push(["-", oldEnd - prefix - oldCursor]);
  if (newEnd - prefix > newCursor) {
    ops.push(["+", after.slice(prefix + newCursor, newEnd)]);
  }

  // Trailing unchanged items are implicit: apply copies the rest of the old array.
  return ops.some((op) => op[0] !== "=") ? ops : null;
}

function applyArray<T, P>(
  before: readonly T[],
  ops: readonly ArrayOp<T, P>[] | undefined,
  applyItem: (old: T, patch: P | null) => T,
): T[] {
  if (ops === undefined) return before as T[];
  const out: T[] = [];
  let cursor = 0;
  for (const op of ops) {
    switch (op[0]) {
      case "=": {
        for (let i = 0; i < op[1]; i++) out.push(before[cursor++]);
        break;
      }
      case "-": {
        cursor += op[1];
        break;
      }
      case "+": {
        out.push(...op[1]);
        break;
      }
      case "~": {
        for (const patch of op[1]) {
          out.push(applyItem(before[cursor++], patch));
        }
        break;
      }
    }
  }
  while (cursor < before.length) out.push(before[cursor++]);
  return out;
}

// -----------------------------------------------------------------------------
// Schema-aware diffs
// -----------------------------------------------------------------------------

const COMPONENT_FIELDS = ["type", "pos", "rot", "name", "namePos", "attrs"] as const;
const WIRE_FIELDS = ["a", "b", "points", "color", "name", "midpoints", "flip"] as const;

function diffComponent(before: CsxComponent, after: CsxComponent): FieldPatch | null {
  return fieldPatch(before, after, COMPONENT_FIELDS);
}

function diffWire(before: CsxWire, after: CsxWire): FieldPatch | null {
  return fieldPatch(before, after, WIRE_FIELDS);
}

/** Wire identity for array matching: its two endpoints, not its route. */
function wireIdentity(wire: CsxWire): string {
  return canonicalJson([wire.a, wire.b]);
}

function diffCircuit(before: CsxCircuit, after: CsxCircuit): CircuitPatch | null {
  const patch: CircuitPatch = {};
  if (before.name !== after.name) patch.name = after.name;
  const components = diffArray(
    before.components,
    after.components,
    diffComponent,
    (component) => component.id,
  );
  if (components !== null) patch.components = components;
  const wires = diffArray(before.wires, after.wires, diffWire, wireIdentity);
  if (wires !== null) patch.wires = wires;
  return Object.keys(patch).length === 0 ? null : patch;
}

function applyComponent(before: CsxComponent, patch: FieldPatch | null): CsxComponent {
  return applyFields(before, patch);
}

function applyWire(before: CsxWire, patch: FieldPatch | null): CsxWire {
  return applyFields(before, patch);
}

function applyCircuit(before: CsxCircuit, patch: CircuitPatch | null): CsxCircuit {
  if (patch === null) return before;
  let next = before;
  if (patch.name !== undefined) next = { ...next, name: patch.name };
  if (patch.components !== undefined) {
    next = {
      ...next,
      components: applyArray(next.components, patch.components, applyComponent),
    };
  }
  if (patch.wires !== undefined) {
    next = { ...next, wires: applyArray(next.wires, patch.wires, applyWire) };
  }
  return next;
}

export function diffDocuments(before: CsxDocument, after: CsxDocument): DocumentPatch | null {
  const patch: DocumentPatch = {};
  if (before.name !== after.name) patch.name = after.name;
  if (!same(before.notice, after.notice)) {
    patch.notice = after.notice === undefined ? null : after.notice;
  }
  if (!same(before.settings, after.settings)) patch.settings = { ...after.settings };
  if (!same(before.signature, after.signature)) {
    patch.signature = after.signature === undefined ? null : after.signature;
  }
  const circuits = diffArray(
    before.circuits,
    after.circuits,
    diffCircuit,
    (circuit) => circuit.name,
    // A circuit is the whole tree; diffing it is cheaper than canonicalizing the
    // full document just to discover it changed.
    () => false,
  );
  if (circuits !== null) patch.circuits = circuits;
  return Object.keys(patch).length === 0 ? null : patch;
}

export function applyDocumentPatch(
  before: CsxDocument,
  patch: DocumentPatch | null | undefined,
): CsxDocument {
  if (patch === null || patch === undefined) return before;
  let next = before;
  if (patch.name !== undefined) next = { ...next, name: patch.name };
  if (patch.notice !== undefined) {
    if (patch.notice === null) {
      const copy = { ...next };
      delete copy.notice;
      next = copy;
    } else {
      next = { ...next, notice: patch.notice };
    }
  }
  if (patch.settings !== undefined) next = { ...next, settings: patch.settings };
  if (patch.signature !== undefined) {
    if (patch.signature === null) {
      const copy = { ...next };
      delete copy.signature;
      next = copy;
    } else {
      next = { ...next, signature: patch.signature };
    }
  }
  if (patch.circuits !== undefined) {
    next = {
      ...next,
      circuits: applyArray(next.circuits, patch.circuits, applyCircuit),
    };
  }
  return next;
}

// -----------------------------------------------------------------------------
// Journal construction
// -----------------------------------------------------------------------------

/** A metadata-only copy of the document; circuit entries are immutable and shared. */
export function snapshotDocument(document: CsxDocument): CsxDocument {
  return { ...document, settings: { ...document.settings } };
}

export interface RecorderOptions {
  at?: number;
  /** Store a full snapshot every N undo steps along the current branch (0 = never). */
  keyframeEvery?: number;
  /** Also keyframe when work resumes after at least this long a gap (ms; 0 = off). */
  keyframeGapMs?: number;
  /** Never let the chain go more than this many undo steps without a keyframe. */
  keyframeMaxStates?: number;
  /** Minimum undo steps between time-gap keyframes (so a burst of opens is not a burst of snapshots). */
  keyframeMinStates?: number;
}

/**
 * Record a sequence of undo steps into a journal. Call `commit` once per undo
 * step (a whole pointer drag, not every mouse move), and `undo`/`redo` after
 * moving the document. The recorder keeps one document reference per state so
 * the next commit can diff without cloning the whole tree.
 */
export class HistoryRecorder {
  readonly journal: HistoryJournal;
  private readonly stateDocuments: (CsxDocument | undefined)[];
  private path: number[] = [0];
  private readonly redoStack: number[] = [];
  private readonly depths: number[] = [0];
  private readonly keyframeEvery: number;
  private readonly keyframeGapMs: number;
  private readonly keyframeMaxStates: number;
  private readonly keyframeMinStates: number;
  private lastKeyframeAt: number;
  private lastKeyframeDepth = 0;

  constructor(document: CsxDocument, options: RecorderOptions = {}) {
    this.keyframeEvery = Math.max(0, Math.trunc(options.keyframeEvery ?? 0));
    this.keyframeGapMs = Math.max(0, Math.trunc(options.keyframeGapMs ?? 0));
    this.keyframeMaxStates = Math.max(0, Math.trunc(options.keyframeMaxStates ?? 0));
    this.keyframeMinStates = Math.max(0, Math.trunc(options.keyframeMinStates ?? 0));
    this.lastKeyframeAt = options.at ?? 0;
    const base = snapshotDocument(document);
    const wantsKeyframes =
      this.keyframeEvery > 0 || this.keyframeGapMs > 0 || this.keyframeMaxStates > 0;
    this.journal = {
      format: "csx-history",
      version: 1,
      base,
      states: [{ id: 0, at: options.at ?? 0, label: "initial", parent: null, patch: null }],
      events: [],
      head: 0,
      ...(wantsKeyframes ? { keyframes: [] } : {}),
    };
    this.stateDocuments = [base];
  }

  private get current(): CsxDocument {
    const document = this.stateDocuments[this.journal.head];
    if (document === undefined) throw new Error(`missing document for state ${this.journal.head}`);
    return document;
  }

  /** Record the current document as a new state if it differs from its parent. */
  commit(document: CsxDocument, label: string, at: number): number | null {
    const parent = this.journal.head;
    const before = this.current;
    const after = snapshotDocument(document);
    const patch = diffDocuments(before, after);
    if (patch === null) return null;

    const id = this.journal.states.length;
    this.journal.states.push({ id, at, label, parent, patch });
    this.stateDocuments[id] = after;
    const depth = this.depths[parent] + 1;
    this.depths[id] = depth;
    const byDepth = this.keyframeEvery > 0 && depth % this.keyframeEvery === 0;
    const byGap =
      this.keyframeGapMs > 0 &&
      at - this.lastKeyframeAt >= this.keyframeGapMs &&
      depth - this.lastKeyframeDepth >= this.keyframeMinStates;
    const byMax =
      this.keyframeMaxStates > 0 && depth - this.lastKeyframeDepth >= this.keyframeMaxStates;
    if ((byDepth || byGap || byMax) && this.journal.keyframes !== undefined) {
      this.journal.keyframes.push({ state: id, document: after });
      this.lastKeyframeAt = at;
      this.lastKeyframeDepth = depth;
    }
    this.journal.head = id;
    this.journal.events.push({ at, kind: "commit", label, state: id });
    this.path.push(id);
    this.redoStack.length = 0;
    return id;
  }

  /** Record an undo. The document must already have been undone. */
  undo(label: string, at: number): boolean {
    if (this.path.length <= 1) return false;
    const leaving = this.path.pop()!;
    this.redoStack.push(leaving);
    this.journal.head = this.path[this.path.length - 1];
    this.journal.events.push({ at, kind: "undo", label, state: this.journal.head });
    return true;
  }

  /** Record an app/session open or close; the state is the current head. */
  session(kind: "open" | "close", at: number): void {
    this.journal.events.push({ at, kind, label: kind, state: this.journal.head });
  }

  /** Record a redo. The document must already have been redone. */
  redo(label: string, at: number): boolean {
    const target = this.redoStack.pop();
    if (target === undefined) return false;
    this.path.push(target);
    this.journal.head = target;
    this.journal.events.push({ at, kind: "redo", label, state: target });
    return true;
  }

  /** Number of steps that can be redone (matches the editor's stack). */
  get redoDepth(): number {
    return this.redoStack.length;
  }
}

// -----------------------------------------------------------------------------
// Reconstruct
// -----------------------------------------------------------------------------

export function reconstructState(journal: HistoryJournal, id: number): CsxDocument {
  const states = journal.states;
  if (id < 0 || id >= states.length) throw new RangeError(`no history state ${id}`);
  const keyframes = new Map((journal.keyframes ?? []).map((k) => [k.state, k.document]));
  const chain: number[] = [];
  let cursor: number | null = id;
  while (cursor !== null && !keyframes.has(cursor)) {
    chain.push(cursor);
    cursor = states[cursor].parent;
  }
  let document = keyframes.get(cursor ?? 0) ?? journal.base;
  for (const stateId of chain.reverse()) {
    document = applyDocumentPatch(document, states[stateId].patch);
  }
  return document;
}

/** Serialize to a single JSON payload; the caller compresses this in one file. */
export function serializeJournal(journal: HistoryJournal): string {
  return JSON.stringify(journal);
}
