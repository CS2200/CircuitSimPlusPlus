/**
 * Prototype/JS mirror: schema-specific binary encoding for the history journal.
 *
 * The production container is Rust (`crates/core/src/history_file.rs`); this
 * module is the JavaScript mirror used by profiling and format tests.
 *
 * JSON spends bytes on repeated field names and punctuation. MessagePack/CBOR
 * remove some of that but are still generic. This codec knows the journal
 * schema: fixed field order, bitmasks for optional fields, varints, numeric
 * component ids, and a shared string table.
 */

import {
  CSX_FORMAT,
  CSX_VERSION,
  type CsxCircuit,
  type CsxComponent,
  type CsxDocument,
  type CsxEndpoint,
  type CsxSettings,
  type CsxSignature,
  type CsxWire,
  type Rotation,
} from "./csx";
import type {
  ArrayOp,
  CircuitPatch,
  DocumentPatch,
  FieldPatch,
  HistoryEvent,
  HistoryJournal,
  HistoryState,
} from "./historyFile";

const BINARY_VERSION = 1;

class Writer {
  private buf = new Uint8Array(1 << 16);
  private len = 0;

  private ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.len++] = v & 0xff;
  }

  vu(v: number): void {
    let n = v;
    while (n >= 0x80) {
      this.u8((n & 0x7f) | 0x80);
      n = Math.floor(n / 0x80);
    }
    this.u8(n);
  }

  sv(v: number): void {
    this.vu(v < 0 ? -v * 2 - 1 : v * 2);
  }

  f64(v: number): void {
    this.ensure(8);
    new DataView(this.buf.buffer, this.buf.byteOffset + this.len, 8).setFloat64(0, v, true);
    this.len += 8;
  }

  str(v: string): void {
    const bytes = new TextEncoder().encode(v);
    this.vu(bytes.length);
    this.ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }

  bytes(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

class Reader {
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {}

  u8(): number {
    return this.buf[this.pos++];
  }

  vu(): number {
    let shift = 0;
    let result = 0;
    while (true) {
      const b = this.u8();
      result += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return result;
      shift += 7;
    }
  }

  sv(): number {
    const n = this.vu();
    return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
  }

  f64(): number {
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).getFloat64(0, true);
    this.pos += 8;
    return v;
  }

  str(): string {
    const n = this.vu();
    const text = new TextDecoder().decode(this.buf.subarray(this.pos, this.pos + n));
    this.pos += n;
    return text;
  }
}

type StringTable = Map<string, number>;

const ROTATION_TAG: Record<Rotation, number> = { N: 0, E: 1, S: 2, W: 3 };
const ROTATIONS: Rotation[] = ["N", "E", "S", "W"];

function isComponentId(value: string): boolean {
  return /^c\d+$/.test(value);
}

function collectStrings(value: unknown, counts: Map<string, number>): void {
  if (typeof value === "string") {
    // Every string may be used as a name/label somewhere (a component may be
    // named "c5", a circuit "c1", a tunnel label "c12"). Numeric ids are encoded
    // separately by `writeId`, so including them in the table is harmless.
    counts.set(value, (counts.get(value) ?? 0) + 1);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, counts);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      collectStrings(item, counts);
    }
  }
}

function buildTable(journal: HistoryJournal): StringTable {
  const counts = new Map<string, number>();
  collectStrings(journal, counts);
  const strings = [...counts.keys()].sort((a, b) => {
    const byCount = (counts.get(b) ?? 0) - (counts.get(a) ?? 0);
    return byCount !== 0 ? byCount : a.localeCompare(b);
  });
  return new Map(strings.map((s, i) => [s, i]));
}

function writeTable(w: Writer, table: StringTable): void {
  const strings = new Array<string>(table.size);
  for (const [s, i] of table) strings[i] = s;
  w.vu(strings.length);
  for (const s of strings) w.str(s);
}

function readTable(r: Reader): string[] {
  const n = r.vu();
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(r.str());
  return out;
}

function writeRequiredString(w: Writer, s: string, table: StringTable): void {
  const ref = table.get(s);
  if (ref === undefined) throw new Error(`string not in table: ${s.slice(0, 40)}`);
  w.vu(ref);
}

function readRequiredString(r: Reader, table: readonly string[]): string {
  return table[r.vu()];
}

function writeId(w: Writer, id: string, table: StringTable): void {
  const digits = isComponentId(id) ? id.slice(1) : null;
  const numeric = digits === null ? Number.NaN : Number(digits);
  // Only `cN` with a canonical (leading-zero-free) spelling uses the numeric
  // form; `c007` is preserved exactly as a table string.
  if (digits !== null && String(numeric) === digits && Number.isSafeInteger(numeric)) {
    w.u8(0);
    w.vu(numeric);
  } else {
    // An id too large for a safe integer (or one that is not `cN`) is kept as a
    // table string rather than silently rounded.
    w.u8(1);
    writeRequiredString(w, id, table);
  }
}

function readId(r: Reader, table: readonly string[]): string {
  if (r.u8() === 0) return `c${r.vu()}`;
  return readRequiredString(r, table);
}

function writeValue(w: Writer, value: unknown, table: StringTable): void {
  if (value === undefined) {
    w.u8(8);
  } else if (value === null) {
    w.u8(0);
  } else if (value === false) {
    w.u8(1);
  } else if (value === true) {
    w.u8(2);
  } else if (typeof value === "number") {
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      w.u8(3);
      w.sv(value);
    } else {
      w.u8(4);
      w.f64(value);
    }
  } else if (typeof value === "string") {
    w.u8(5);
    writeRequiredString(w, value, table);
  } else if (Array.isArray(value)) {
    w.u8(6);
    w.vu(value.length);
    for (const item of value) writeValue(w, item, table);
  } else if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    w.u8(7);
    w.vu(entries.length);
    for (const [key, item] of entries) {
      writeRequiredString(w, key, table);
      writeValue(w, item, table);
    }
  } else {
    w.u8(8);
  }
}

function readValue(r: Reader, table: readonly string[]): unknown {
  switch (r.u8()) {
    case 0:
      return null;
    case 1:
      return false;
    case 2:
      return true;
    case 3:
      return r.sv();
    case 4:
      return r.f64();
    case 5:
      return readRequiredString(r, table);
    case 6: {
      const n = r.vu();
      const out: unknown[] = [];
      for (let i = 0; i < n; i++) out.push(readValue(r, table));
      return out;
    }
    case 7: {
      const n = r.vu();
      const out: Record<string, unknown> = {};
      for (let i = 0; i < n; i++) {
        const key = readRequiredString(r, table);
        out[key] = readValue(r, table);
      }
      return out;
    }
    default:
      return undefined;
  }
}

function writeEndpoint(w: Writer, endpoint: CsxEndpoint, table: StringTable): void {
  if ("comp" in endpoint) {
    w.u8(0);
    writeId(w, endpoint.comp, table);
    writeRequiredString(w, endpoint.pin, table);
  } else if ("join" in endpoint) {
    w.u8(1);
    w.vu(endpoint.join.wire);
    w.vu(endpoint.join.segment);
  } else {
    w.u8(2);
    writeCoord(w, endpoint.free[0]);
    writeCoord(w, endpoint.free[1]);
  }
}

function readEndpoint(r: Reader, table: readonly string[]): CsxEndpoint {
  switch (r.u8()) {
    case 0:
      return { comp: readId(r, table), pin: readRequiredString(r, table) };
    case 1:
      return { join: { wire: r.vu(), segment: r.vu() } };
    default:
      return { free: [readCoord(r), readCoord(r)] };
  }
}

function writeComponent(w: Writer, comp: CsxComponent, table: StringTable): void {
  writeId(w, comp.id, table);
  writeRequiredString(w, comp.type, table);
  w.sv(comp.pos[0]);
  w.sv(comp.pos[1]);
  let mask = 0;
  if (comp.rot !== undefined) mask |= 1;
  if (comp.name !== undefined) mask |= 2;
  if (comp.namePos !== undefined) mask |= 4;
  if (comp.attrs !== undefined) mask |= 8;
  w.u8(mask);
  if (comp.rot !== undefined) w.u8(ROTATION_TAG[comp.rot]);
  if (comp.name !== undefined) writeRequiredString(w, comp.name, table);
  if (comp.namePos !== undefined) w.u8(ROTATION_TAG[comp.namePos]);
  if (comp.attrs !== undefined) writeValue(w, comp.attrs, table);
}

function readComponent(r: Reader, table: readonly string[]): CsxComponent {
  const id = readId(r, table);
  const type = readRequiredString(r, table);
  const pos: [number, number] = [r.sv(), r.sv()];
  const mask = r.u8();
  const comp: CsxComponent = { id, type, pos };
  if (mask & 1) comp.rot = ROTATIONS[r.u8()];
  if (mask & 2) comp.name = readRequiredString(r, table);
  if (mask & 4) comp.namePos = ROTATIONS[r.u8()];
  if (mask & 8) comp.attrs = readValue(r, table) as Record<string, unknown>;
  return comp;
}

function writeCoord(w: Writer, value: number): void {
  if (Number.isInteger(value) && Number.isSafeInteger(value)) {
    w.u8(0);
    w.sv(value);
  } else {
    w.u8(1);
    w.f64(value);
  }
}

function readCoord(r: Reader): number {
  return r.u8() === 0 ? r.sv() : r.f64();
}

function writePoints(w: Writer, points: readonly [number, number][]): void {
  w.vu(points.length);
  for (const [x, y] of points) {
    writeCoord(w, x);
    writeCoord(w, y);
  }
}

function readPoints(r: Reader): [number, number][] {
  const n = r.vu();
  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) out.push([readCoord(r), readCoord(r)]);
  return out;
}

function writeWire(w: Writer, wire: CsxWire, table: StringTable): void {
  writeEndpoint(w, wire.a, table);
  writeEndpoint(w, wire.b, table);
  writePoints(w, wire.points);
  // v13 retired `wire.name`; bit 2 is read for legacy frames but never written.
  let mask = 0;
  if (wire.midpoints !== undefined) mask |= 4;
  if (wire.flip === true) mask |= 8;
  w.u8(mask);
  if (wire.midpoints !== undefined) writePoints(w, wire.midpoints);
  if (wire.flip === true) w.u8(1);
}

function readWire(r: Reader, table: readonly string[]): CsxWire {
  const a = readEndpoint(r, table);
  const b = readEndpoint(r, table);
  const points = readPoints(r);
  const mask = r.u8();
  const wire: CsxWire = { a, b, points };
  // Bit 1 was the retired wire colour (docs/format-history.md §7.1). Consume
  // its string so older history files still decode; the value is discarded.
  if (mask & 1) readRequiredString(r, table);
  if (mask & 2) wire.name = readRequiredString(r, table);
  if (mask & 4) wire.midpoints = readPoints(r);
  if (mask & 8) wire.flip = true;
  return wire;
}

function writeCircuit(w: Writer, circuit: CsxCircuit, table: StringTable): void {
  writeRequiredString(w, circuit.name, table);
  w.vu(circuit.components.length);
  for (const comp of circuit.components) writeComponent(w, comp, table);
  w.vu(circuit.wires.length);
  for (const wire of circuit.wires) writeWire(w, wire, table);
}

function readCircuit(r: Reader, table: readonly string[]): CsxCircuit {
  const name = readRequiredString(r, table);
  const nComp = r.vu();
  const components: CsxComponent[] = [];
  for (let i = 0; i < nComp; i++) components.push(readComponent(r, table));
  const nWire = r.vu();
  const wires: CsxWire[] = [];
  for (let i = 0; i < nWire; i++) wires.push(readWire(r, table));
  return { name, components, wires };
}

function writeDocument(w: Writer, doc: CsxDocument, table: StringTable): void {
  writeRequiredString(w, doc.name, table);
  let mask = 0;
  if (doc.notice !== undefined) mask |= 1;
  if (doc.signature !== undefined) mask |= 2;
  w.u8(mask);
  if (doc.notice !== undefined) writeRequiredString(w, doc.notice, table);
  if (doc.signature !== undefined) writeValue(w, doc.signature, table);
  writeValue(w, doc.settings, table);
  w.vu(doc.circuits.length);
  for (const circuit of doc.circuits) writeCircuit(w, circuit, table);
}

function readDocument(r: Reader, table: readonly string[]): CsxDocument {
  const name = readRequiredString(r, table);
  const mask = r.u8();
  const doc: CsxDocument = {
    format: CSX_FORMAT,
    version: CSX_VERSION,
    name,
    settings: { clockHz: 1, delayTable: "mips-r2000-2um-v1" },
    circuits: [],
  };
  if (mask & 1) doc.notice = readRequiredString(r, table);
  if (mask & 2) doc.signature = readValue(r, table) as CsxSignature;
  doc.settings = readValue(r, table) as CsxSettings;
  const n = r.vu();
  for (let i = 0; i < n; i++) doc.circuits.push(readCircuit(r, table));
  return doc;
}

function writeComponentPatch(w: Writer, patch: FieldPatch, table: StringTable): void {
  const fields = ["type", "pos", "rot", "name", "namePos", "attrs"] as const;
  let mask = 0;
  fields.forEach((field, i) => {
    if (field in patch) mask |= 1 << i;
  });
  w.vu(mask);
  for (const field of fields) {
    if (field in patch) writeValue(w, patch[field], table);
  }
}

function readComponentPatch(r: Reader, table: readonly string[]): FieldPatch {
  const fields = ["type", "pos", "rot", "name", "namePos", "attrs"] as const;
  const mask = r.vu();
  const patch: FieldPatch = {};
  fields.forEach((field, i) => {
    if (mask & (1 << i)) patch[field] = readValue(r, table);
  });
  return patch;
}

// `color` stays in the slot list only so older history files keep their bit
// positions (docs/format-history.md §7.1); it is never written and its value is
// discarded on read.
const WIRE_PATCH_FIELDS = ["a", "b", "points", "color", "name", "midpoints", "flip"] as const;

function writeWirePatch(w: Writer, patch: FieldPatch, table: StringTable): void {
  let mask = 0;
  WIRE_PATCH_FIELDS.forEach((field, i) => {
    if (field !== "color" && field in patch) mask |= 1 << i;
  });
  w.vu(mask);
  for (const field of WIRE_PATCH_FIELDS) {
    if (field !== "color" && field in patch) writeValue(w, patch[field], table);
  }
}

function readWirePatch(r: Reader, table: readonly string[]): FieldPatch {
  const mask = r.vu();
  const patch: FieldPatch = {};
  WIRE_PATCH_FIELDS.forEach((field, i) => {
    if ((mask & (1 << i)) === 0) return;
    const value = readValue(r, table);
    if (field !== "color") patch[field] = value;
  });
  return patch;
}

function writeArrayOps<T, P>(
  w: Writer,
  ops: ArrayOp<T, P>[],
  table: StringTable,
  writeItem: (w: Writer, item: T, table: StringTable) => void,
  writePatch: (w: Writer, patch: P, table: StringTable) => void,
): void {
  w.vu(ops.length);
  for (const op of ops) {
    w.u8("=-+~".indexOf(op[0]));
    if (op[0] === "=" || op[0] === "-") {
      w.vu(op[1]);
    } else if (op[0] === "~") {
      w.vu(op[1].length);
      for (const patch of op[1]) {
        if (patch === null) w.u8(0);
        else {
          w.u8(1);
          writePatch(w, patch, table);
        }
      }
    } else {
      w.vu(op[1].length);
      for (const item of op[1]) writeItem(w, item, table);
    }
  }
}

function readArrayOps<T, P>(
  r: Reader,
  table: readonly string[],
  readItem: (r: Reader, table: readonly string[]) => T,
  readPatch: (r: Reader, table: readonly string[]) => P,
): ArrayOp<T, P>[] {
  const count = r.vu();
  const ops: ArrayOp<T, P>[] = [];
  for (let i = 0; i < count; i++) {
    switch (r.u8()) {
      case 0:
        ops.push(["=", r.vu()]);
        break;
      case 1:
        ops.push(["-", r.vu()]);
        break;
      case 2: {
        const n = r.vu();
        const items: T[] = [];
        for (let j = 0; j < n; j++) items.push(readItem(r, table));
        ops.push(["+", items]);
        break;
      }
      default: {
        const n = r.vu();
        const patches: (P | null)[] = [];
        for (let j = 0; j < n; j++) patches.push(r.u8() === 0 ? null : readPatch(r, table));
        ops.push(["~", patches]);
      }
    }
  }
  return ops;
}

function writeCircuitPatch(w: Writer, patch: CircuitPatch, table: StringTable): void {
  let mask = 0;
  if (patch.name !== undefined) mask |= 1;
  if (patch.components !== undefined) mask |= 2;
  if (patch.wires !== undefined) mask |= 4;
  w.u8(mask);
  if (patch.name !== undefined) writeRequiredString(w, patch.name, table);
  if (patch.components !== undefined) {
    writeArrayOps(w, patch.components, table, writeComponent, writeComponentPatch);
  }
  if (patch.wires !== undefined) {
    writeArrayOps(w, patch.wires, table, writeWire, writeWirePatch);
  }
}

function readCircuitPatch(r: Reader, table: readonly string[]): CircuitPatch {
  const mask = r.u8();
  const patch: CircuitPatch = {};
  if (mask & 1) patch.name = readRequiredString(r, table);
  if (mask & 2) patch.components = readArrayOps(r, table, readComponent, readComponentPatch);
  if (mask & 4) patch.wires = readArrayOps(r, table, readWire, readWirePatch);
  return patch;
}

function writeDocumentPatch(w: Writer, patch: DocumentPatch, table: StringTable): void {
  let mask = 0;
  if (patch.name !== undefined) mask |= 1;
  if (patch.notice !== undefined) mask |= 2;
  if (patch.settings !== undefined) mask |= 4;
  if (patch.signature !== undefined) mask |= 8;
  if (patch.circuits !== undefined) mask |= 16;
  w.u8(mask);
  if (patch.name !== undefined) writeRequiredString(w, patch.name, table);
  if (patch.notice !== undefined) writeValue(w, patch.notice, table);
  if (patch.settings !== undefined) writeValue(w, patch.settings, table);
  if (patch.signature !== undefined) writeValue(w, patch.signature, table);
  if (patch.circuits !== undefined) {
    writeArrayOps(w, patch.circuits, table, writeCircuit, writeCircuitPatch);
  }
}

function readDocumentPatch(r: Reader, table: readonly string[]): DocumentPatch {
  const mask = r.u8();
  const patch: DocumentPatch = {};
  if (mask & 1) patch.name = readRequiredString(r, table);
  if (mask & 2) patch.notice = readValue(r, table) as string | null;
  if (mask & 4) patch.settings = readValue(r, table) as CsxSettings;
  if (mask & 8) patch.signature = readValue(r, table) as CsxSignature | null;
  if (mask & 16) patch.circuits = readArrayOps(r, table, readCircuit, readCircuitPatch);
  return patch;
}

function writeState(w: Writer, state: HistoryState, prevAt: number, table: StringTable): number {
  w.sv(state.at - prevAt);
  writeRequiredString(w, state.label, table);
  if (state.parent === null) w.u8(0);
  else {
    w.u8(1);
    w.vu(state.parent);
  }
  if (state.patch === null) w.u8(0);
  else {
    w.u8(1);
    writeDocumentPatch(w, state.patch, table);
  }
  return state.at;
}

function readState(r: Reader, id: number, prevAt: number, table: readonly string[]): HistoryState {
  const at = prevAt + r.sv();
  const label = readRequiredString(r, table);
  const parent = r.u8() === 0 ? null : r.vu();
  const patch = r.u8() === 0 ? null : readDocumentPatch(r, table);
  return { id, at, label, parent, patch };
}

const EVENT_TAG = new Map<string, number>([
  ["commit", 0],
  ["undo", 1],
  ["redo", 2],
  ["open", 3],
  ["close", 4],
]);
const EVENT_KINDS = ["commit", "undo", "redo", "open", "close"] as const;

function writeEvent(w: Writer, event: HistoryEvent, prevAt: number, table: StringTable): number {
  w.sv(event.at - prevAt);
  const tag = EVENT_TAG.get(event.kind);
  if (tag === undefined) throw new Error(`unknown event kind ${event.kind}`);
  w.u8(tag);
  writeRequiredString(w, event.label, table);
  w.vu(event.state);
  return event.at;
}

function readEvent(r: Reader, prevAt: number, table: readonly string[]): HistoryEvent {
  const at = prevAt + r.sv();
  const kind = EVENT_KINDS[r.u8()];
  const label = readRequiredString(r, table);
  const state = r.vu();
  return { at, kind, label, state };
}

export function encodeHistoryBinary(journal: HistoryJournal): Uint8Array {
  const table = buildTable(journal);
  const w = new Writer();
  w.u8(BINARY_VERSION);
  writeTable(w, table);
  writeDocument(w, journal.base, table);
  w.vu(journal.states.length);
  let at = 0;
  for (const state of journal.states) {
    at = writeState(w, state, at, table);
  }
  w.vu(journal.events.length);
  let eventAt = 0;
  for (const event of journal.events) {
    eventAt = writeEvent(w, event, eventAt, table);
  }
  w.vu(journal.head);
  if (journal.keyframes === undefined) {
    w.u8(0);
  } else {
    w.u8(1);
    w.vu(journal.keyframes.length);
    for (const keyframe of journal.keyframes) {
      w.vu(keyframe.state);
      writeDocument(w, keyframe.document, table);
    }
  }
  return w.bytes();
}

export function decodeHistoryBinary(bytes: Uint8Array): HistoryJournal {
  const r = new Reader(bytes);
  const version = r.u8();
  if (version !== BINARY_VERSION) throw new Error(`unsupported history binary version ${version}`);
  const table = readTable(r);
  const base = readDocument(r, table);
  const states: HistoryState[] = [];
  const stateCount = r.vu();
  let at = 0;
  for (let i = 0; i < stateCount; i++) {
    const state = readState(r, i, at, table);
    at = state.at;
    states.push(state);
  }
  const events: HistoryEvent[] = [];
  const eventCount = r.vu();
  let eventAt = 0;
  for (let i = 0; i < eventCount; i++) {
    const event = readEvent(r, eventAt, table);
    eventAt = event.at;
    events.push(event);
  }
  const head = r.vu();
  let keyframes: HistoryJournal["keyframes"];
  if (r.u8() !== 0) {
    keyframes = [];
    const n = r.vu();
    for (let i = 0; i < n; i++) {
      keyframes.push({ state: r.vu(), document: readDocument(r, table) });
    }
  }
  return {
    format: "csx-history",
    version: 1,
    base,
    states,
    events,
    head,
    ...(keyframes !== undefined && { keyframes }),
  };
}
