/**
 * Deterministic "confused student" action generator for the history-file
 * prototype. It drives the real `CircuitDocument` APIs (not synthetic JSON) so
 * the patches are exactly what the editor would produce: place, move, rotate,
 * rewire, edit attrs, delete, copy/paste, undo/redo.
 *
 * The generator records ONE state per undo step. A drag is several document
 * calls with the same coalesce key followed by one `recorder.commit`, matching
 * how the editor merges commands.
 */

import { compLayout, pinPosition } from "../editor/layout";
import { compPins } from "../editor/catalog";
import { rerouteWire } from "../editor/reroute";
import type { CsxCircuit, CsxComponent, CsxDocument } from "./csx";
import { CircuitDocument } from "./document";
import { HistoryRecorder, snapshotDocument } from "./historyFile";

/** Small deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeDocument(name: string): CircuitDocument {
  const doc = CircuitDocument.create(name);
  doc.pinResolver = (comp) => compPins(comp, doc.circuits).map((pin) => pin.name);
  doc.pinGeometry = (comp, pin, circuits) => {
    const layout = compLayout(comp, circuits ?? doc.circuits);
    const found = layout.pins.find((p) => p.name === pin);
    return found === undefined ? null : { pos: [found.x, found.y], facing: found.facing };
  };
  doc.rerouteWire = rerouteWire;
  return doc;
}

export interface ScenarioOptions {
  steps: number;
  seed: number;
  /** Stop growing past these counts; edits/deletes take over instead. */
  maxComponents?: number;
  maxWires?: number;
  minComponents?: number;
  keyframeEvery?: number;
  /** Start from an existing document (default: empty). */
  initial?: CsxDocument;
}

export interface ScenarioResult {
  name: string;
  document: CircuitDocument;
  journal: HistoryRecorder["journal"];
  /** State id → the exact document state that was current when the state was created. */
  truth: CsxDocument[];
  steps: number;
  actions: Record<string, number>;
  commits: number;
  undos: number;
  redos: number;
  elapsedMs: number;
  diffMs: number;
  finalBytes: number;
}

interface PinChoice {
  comp: CsxComponent;
  pin: ReturnType<typeof compPins>[number];
}

function pick<T>(items: readonly T[], random: () => number): T | undefined {
  if (items.length === 0) return undefined;
  return items[Math.floor(random() * items.length)];
}

function orthogonal(
  a: { x: number; y: number },
  b: { x: number; y: number },
  bend: boolean,
): [number, number][] {
  if (!bend || a.x === b.x || a.y === b.y) {
    return [
      [a.x, a.y],
      [b.x, b.y],
    ];
  }
  return [
    [a.x, a.y],
    [b.x, a.y],
    [b.x, b.y],
  ];
}

const GATE_TYPES = [
  "gate.and",
  "gate.or",
  "gate.xor",
  "gate.not",
  "gate.nand",
  "gate.nor",
  "gate.xnor",
  "gate.buffer",
];

const OTHER_TYPES = [
  "wiring.pin",
  "wiring.constant",
  "wiring.probe",
  "wiring.power",
  "wiring.ground",
  "wiring.tunnel",
  "wiring.resistor",
  "wiring.controlled-buffer",
  "plexers.mux",
  "plexers.demux",
  "plexers.decoder",
  "arith.adder",
  "arith.subtractor",
  "arith.multiplier",
  "arith.negator",
  "mem.register",
  "mem.ram",
  "mem.rom",
  "io.button",
  "io.led",
  "io.hexdisplay",
  "misc.text",
  "debug.breakpoint",
];

function componentSeed(
  type: string,
  random: () => number,
  subcircuit: string | null,
): { attrs?: Record<string, unknown>; name?: string; rot?: CsxComponent["rot"] } {
  if (type.startsWith("gate.")) {
    return {
      attrs: { bitsize: 1 + Math.floor(random() * 8), inputs: 2 + Math.floor(random() * 3) },
    };
  }
  if (type === "wiring.pin") {
    return {
      ...(random() < 0.5 ? { attrs: { isOutput: true }, rot: "W" as const } : {}),
      ...(random() < 0.35 ? { name: `p${Math.floor(random() * 8)}` } : {}),
    };
  }
  if (type === "wiring.constant") {
    return {
      attrs: { bitsize: 1 + Math.floor(random() * 8), value: String(Math.floor(random() * 64)) },
    };
  }
  if (type === "wiring.probe") {
    return {
      attrs: { bitsize: 1 + Math.floor(random() * 8) },
      ...(random() < 0.7 ? { name: `probe${Math.floor(random() * 20)}` } : {}),
    };
  }
  if (type === "wiring.tunnel") {
    return {
      attrs: {
        label: random() < 0.2 ? "" : `T${Math.floor(random() * 5)}`,
        bitsize: 1 + Math.floor(random() * 8),
      },
    };
  }
  if (type.startsWith("mem.")) {
    return {
      attrs: { bitsize: 8, depth: 32 },
      ...(random() < 0.5 ? { name: `m${Math.floor(random() * 8)}` } : {}),
    };
  }
  if (type.startsWith("plexers.")) {
    return {
      attrs: { bitsize: 1 + Math.floor(random() * 8), selectBits: 1 + Math.floor(random() * 3) },
    };
  }
  if (type.startsWith("arith.")) {
    return { attrs: { bitsize: 1 + Math.floor(random() * 16) } };
  }
  if (type === "misc.text") return { attrs: { text: "note" } };
  if (type === "subcircuit" && subcircuit !== null) return { attrs: { circuit: subcircuit } };
  return {};
}

/**
 * Run one deterministic scenario. `recorder.commit` is called once per undo
 * step; undo/redo call the real document and then the recorder, so the event
 * log refl ects the student's actual back-and-forth.
 */
export function runScenario(name: string, options: ScenarioOptions): ScenarioResult {
  const random = rng(options.seed);
  const doc =
    options.initial === undefined
      ? makeDocument(name)
      : (() => {
          const d = makeDocument(name);
          d.replaceCircuits(options.initial.circuits);
          d.rename(options.initial.name);
          return d;
        })();
  const recorder = new HistoryRecorder(doc.data, {
    at: 0,
    keyframeEvery: options.keyframeEvery ?? 0,
  });
  const truth: CsxDocument[] = [snapshotDocument(doc.data)];
  const actions: Record<string, number> = {};
  const maxComponents = options.maxComponents ?? 300;
  const maxWires = options.maxWires ?? 800;
  const minComponents = options.minComponents ?? 8;
  let now = 0;
  let commits = 0;
  let undos = 0;
  let redos = 0;
  let diffMs = 0;
  let subcircuit: string | null = null;

  const started = performance.now();

  const note = (key: string): void => {
    actions[key] = (actions[key] ?? 0) + 1;
  };

  const commit = (label: string): void => {
    now += 1 + Math.floor(random() * 2500);
    if (random() < 0.004) now += 5 * 60 * 1000;
    const before = performance.now();
    const id = recorder.commit(doc.data, label, now);
    diffMs += performance.now() - before;
    if (id !== null) {
      truth[id] = snapshotDocument(doc.data);
      commits++;
    }
  };

  const circuit = (): CsxCircuit => doc.circuit(0);

  const place = (): void => {
    const c = circuit();
    if (c.components.length >= maxComponents) {
      if (c.components.length > minComponents && random() < 0.7) deleteComponent();
      else editAttrs();
      return;
    }
    if (subcircuit === null && random() < 0.02) {
      const subName = "sub1";
      try {
        doc.addCircuit(subName);
        subcircuit = subName;
        note("add subcircuit definition");
      } catch {
        /* already exists */
      }
    }
    const type = random() < 0.45 ? pick(GATE_TYPES, random)! : typeFromOther(random, subcircuit);
    const seed = componentSeed(type, random, subcircuit);
    try {
      doc.addComponent(0, {
        type,
        pos: [Math.round(-10 + random() * 70), Math.round(-10 + random() * 55)],
        ...seed,
      });
      commit(`place ${type}`);
      note("place");
    } catch {
      note("place-failed");
    }
  };

  const typeFromOther = (randomFn: () => number, sub: string | null): string => {
    if (sub !== null && randomFn() < 0.08) return "subcircuit";
    return pick(OTHER_TYPES, randomFn)!;
  };

  const deleteComponent = (): void => {
    const c = circuit();
    if (c.components.length <= minComponents) return;
    const comp = pick(c.components, random);
    if (comp === undefined) return;
    try {
      doc.removeComponents(0, new Set([comp.id]));
      commit(`delete ${comp.id}`);
      note("delete component");
    } catch {
      note("delete-failed");
    }
  };

  const deleteWire = (): void => {
    const c = circuit();
    if (c.wires.length === 0) return;
    const i = Math.floor(random() * c.wires.length);
    try {
      doc.removeWires(0, new Set([i]));
      commit("delete wire");
      note("delete wire");
    } catch {
      note("delete-wire-failed");
    }
  };

  const move = (): void => {
    const c = circuit();
    if (c.components.length === 0) return;
    const ids: string[] = [];
    const n = 1 + Math.floor(random() * Math.min(3, c.components.length));
    while (ids.length < n) {
      const comp = pick(c.components, random);
      if (comp !== undefined && !ids.includes(comp.id)) ids.push(comp.id);
    }
    const set = new Set(ids);
    for (let i = 0; i < 1 + Math.floor(random() * 5); i++) {
      const dx = Math.round((random() - 0.5) * 4);
      const dy = Math.round((random() - 0.5) * 4);
      try {
        doc.moveComponents(0, set, { x: dx, y: dy });
      } catch {
        break;
      }
    }
    commit(`move ${ids.length}`);
    note("move");
  };

  const rotate = (): void => {
    const c = circuit();
    if (c.components.length === 0) return;
    const ids: string[] = [];
    const n = 1 + Math.floor(random() * Math.min(2, c.components.length));
    while (ids.length < n) {
      const comp = pick(c.components, random);
      if (comp !== undefined && !ids.includes(comp.id)) ids.push(comp.id);
    }
    try {
      doc.rotateComponents(0, new Set(ids), random() < 0.5);
      commit("rotate");
      note("rotate");
    } catch {
      note("rotate-failed");
    }
  };

  const wire = (): void => {
    const c = circuit();
    if (c.wires.length >= maxWires || c.components.length < 2) {
      if (c.wires.length > 0 && random() < 0.5) deleteWire();
      else editAttrs();
      return;
    }
    const pins: PinChoice[] = c.components.flatMap((comp) =>
      compPins(comp, doc.circuits).map((pin) => ({ comp, pin })),
    );
    const outputs = pins.filter((p) => p.pin.kind === "out");
    const inputs = pins.filter((p) => p.pin.kind === "in");
    const a = pick(outputs.length > 0 ? outputs : pins, random);
    const b = pick(inputs.length > 0 ? inputs : pins, random);
    if (a === undefined || b === undefined) return;
    const pa = pinPosition(a.comp, a.pin.name, doc.circuits);
    const pb = pinPosition(b.comp, b.pin.name, doc.circuits);
    if (pa === null || pb === null) return;
    try {
      doc.addWire(0, {
        a: { comp: a.comp.id, pin: a.pin.name },
        b: { comp: b.comp.id, pin: b.pin.name },
        points: orthogonal(pa, pb, random() < 0.5),
      });
      commit("add wire");
      note("wire");
    } catch {
      note("wire-failed");
    }
  };

  const editAttrs = (): void => {
    const c = circuit();
    const comp = pick(c.components, random);
    if (comp === undefined) return;
    const patch: Parameters<CircuitDocument["updateComponent"]>[2] = {};
    if (random() < 0.45) {
      patch.attrs = {
        ...(comp.attrs ?? {}),
        bitsize: 1 + Math.floor(random() * 16),
        ...(comp.type.startsWith("gate.") ? { inputs: 2 + Math.floor(random() * 3) } : {}),
        ...(comp.type === "mem.ram" || comp.type === "mem.rom"
          ? { contents: `[${Math.floor(random() * 1000)}]` }
          : {}),
      };
    } else if (random() < 0.7) {
      patch.name = `n${Math.floor(random() * 30)}`;
    } else {
      patch.rot = (["N", "E", "S", "W"] as const)[Math.floor(random() * 4)];
    }
    try {
      doc.updateComponent(0, comp.id, patch);
      commit(`edit ${comp.id}`);
      note("edit attrs");
    } catch {
      note("edit-failed");
    }
  };

  const wireRoute = (): void => {
    const c = circuit();
    const i = Math.floor(random() * Math.max(1, c.wires.length));
    const w = c.wires[i];
    if (w === undefined || w.points.length < 2) return;
    const points = w.points.map((p) => [p[0], p[1]] as [number, number]);
    const at = 1 + Math.floor(random() * (points.length - 2));
    points[at] = [
      points[at][0] + Math.round((random() - 0.5) * 3),
      points[at][1] + Math.round((random() - 0.5) * 3),
    ];
    try {
      doc.updateWirePoints(0, i, points, "move bend", `bend:${i}`);
      commit("move wire bend");
      note("wire route");
    } catch {
      note("wire-route-failed");
    }
  };

  const paste = (): void => {
    const c = circuit();
    if (c.components.length === 0 || c.components.length >= maxComponents) return;
    const count = Math.min(c.components.length, 1 + Math.floor(random() * 4));
    const source = c.components.slice(0, count);
    try {
      doc.paste(0, source, [], { x: 8, y: 8 });
      commit(`paste ${count}`);
      note("paste");
    } catch {
      note("paste-failed");
    }
  };

  const undo = (): void => {
    if (!doc.canUndo) return;
    const label = doc.peekUndoLabel() ?? "undo";
    if (doc.undo()) {
      now += 1 + Math.floor(random() * 1200);
      if (recorder.undo(label, now)) {
        undos++;
        note("undo");
      }
    }
  };

  const redo = (): void => {
    if (!doc.canRedo) return;
    const label = doc.peekRedoLabel() ?? "redo";
    if (doc.redo()) {
      now += 1 + Math.floor(random() * 1200);
      if (recorder.redo(label, now)) {
        redos++;
        note("redo");
      }
    }
  };

  for (let step = 0; step < options.steps; step++) {
    const roll = random();
    // A confused student spends a surprising amount of time undoing: ~22%.
    if (roll < 0.1) undo();
    else if (roll < 0.16) redo();
    else if (roll < 0.34) move();
    else if (roll < 0.46) place();
    else if (roll < 0.66) wire();
    else if (roll < 0.74) editAttrs();
    else if (roll < 0.8) deleteComponent();
    else if (roll < 0.84) deleteWire();
    else if (roll < 0.9) rotate();
    else if (roll < 0.96) wireRoute();
    else if (roll < 0.98) paste();
    else if (subcircuit !== null) {
      // Add an instance of the subcircuit already defined.
      try {
        doc.addComponent(0, {
          type: "subcircuit",
          pos: [Math.round(random() * 60), Math.round(random() * 40)],
          attrs: { circuit: subcircuit },
        });
        commit("place subcircuit");
        note("subcircuit instance");
      } catch {
        note("subcircuit-failed");
      }
    }
  }

  const elapsedMs = performance.now() - started;
  return {
    name,
    document: doc,
    journal: recorder.journal,
    truth,
    steps: options.steps,
    actions,
    commits,
    undos,
    redos,
    elapsedMs,
    diffMs,
    finalBytes: new TextEncoder().encode(JSON.stringify(doc.data)).length,
  };
}
