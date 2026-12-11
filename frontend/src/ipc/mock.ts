/**
 * U9 — Mock core: an in-process, deterministic stand-in for csim-core behind
 * the pinned IPC contract (docs/tasks/README.md §3, docs/ipc.md).
 *
 * Exists so U1–U6 can be built and perf-tested without the Rust engine; U5
 * swaps it for the real Tauri adapter behind the same `CoreApi` + `CoreEvents`
 * seams (see index.ts). Enable with `VITE_MOCK_CORE=1`.
 *
 * Demo circuit — a counter (per FRONTEND.md U9):
 *
 *   clock (1) ──▶ register "pc" (2, 32-bit) ──q──▶ adder (3, +1) ──▶ probe "next_pc" (4)
 *                      ▲─────────────d───────────────┘
 *   pc.q also feeds a bank of 24 one-bit gates (ids 10..33) for wire traffic,
 *   and a controlled buffer (6) drives an 8-bit demo bus that floats (Z)
 *   while clk is low. RAM "imem" (5) is 256×32 for mem_read/mem_write.
 *
 * Timing model (contract v1.1): a *tick* is one clock half-period; odd
 * ticks are posedges (clk rises, pc latches), even ticks fall.
 * cycle = tick / 2. Each tick emits two `net_diffs` batches when both
 * state and combinational nets change (state elements settle, then the
 * combinational cloud — like the real engine's clk→Q propagation) and
 * every change carries an `at` timestamp (ns since run start). The initial
 * batch after load/resume has `full: true` and contains all nets; every
 * other batch is changed-only.
 *
 * Poke affordances for UI development:
 *  - poke(MOCK_COMP.pc, "q", value)        force the register's state
 *  - poke(MOCK_COMP.buffer, "force", v)    force the demo bus (x-mask → X demo)
 *  - poke(MOCK_COMP.buffer, "unforce", _)  release the bus
 *  - poke(MOCK_COMP.buffer, "consume", _)  read the bus; halts with
 *     "floating-read" if it is Z (DESIGN.md §4.1 halt-on-consume)
 *
 * Determinism: no wall-clock reads, no RNG — identical command sequences
 * always produce identical event streams (DESIGN.md §4.6).
 */

import { CoreEventEmitter } from "./events";
import { IpcEvents } from "./types";
import type {
  LoadError,
  CompId,
  CoreApi,
  LoadResult,
  NamedComponent,
  NamedKind,
  PinMapEntry,
  SaveResult,
  Watch,
  WireValue,
} from "./types";
import {
  isPinEndpoint,
  pinKey,
  splitPinKey,
  type CsxCircuit,
  type CsxDocument,
} from "../model/csx";
import { simulationRoot } from "../model/document";
import { deriveNets, type NetDerivation } from "../model/nets";
import { MOCK_DEMO_CIRCUIT, MOCK_DEMO_COMPS, MOCK_DEMO_WIRES } from "./mockDemoSpec";

/** Component IDs of the demo circuit. */
export const MOCK_COMP = {
  clock: 1,
  pc: 2,
  adder: 3,
  nextPcProbe: 4,
  imem: 5,
  buffer: 6,
  /** Gate bank: ids 10..33. */
  gateBase: 10,
} as const;

/** Net IDs of the demo circuit. */
export const MOCK_NET = {
  clk: 0,
  pcQ: 1,
  nextPc: 2,
  bus: 3,
  /** Gate bank: nets 10..33. */
  gateBase: 10,
} as const;

export const MOCK_GATE_COUNT = 24;

const IMEM_WORDS = 256;
/** Plausible 74LS-ish observed critical path (ns); feeds `timing_update`. */
const MOCK_T_OBS_NS = 42.5;
/** One mock tick (clock half-period) in delay-model ns (draft table, §4.4). */
const TICK_NS = 50;
/** Register clk→Q (ns, draft 74LS table): the sequential batch's `at` offset. */
const CLK_TO_Q_NS = 20;
/** setInterval clamps at ~4 ms in practice; don't schedule tighter than that. */
const MIN_PERIOD_MS = 4;
/** Safety valve so a fat-fingered run_until can't hang the dev session. */
const MAX_RUN_UNTIL_CYCLES = 10_000_000;

/**
 * Behavior-net layout of the loaded circuit, in the load's own net-id
 * space. Standalone loads use the hardcoded legacy ids (MOCK_NET/MOCK_COMP);
 * the demo document (mockDemoSpec) maps behavior through its derived nets.
 */
interface BehaviorLayout {
  clk: number;
  pcQ: number;
  nextPc: number;
  bus: number;
  gates: number[];
  /** Always-driven constant nets (register enable, adder +1 input). */
  constants: [number, WireValue][];
  pcComp: CompId;
  adderComp: CompId;
  bufferComp: CompId;
}

const STANDALONE_LAYOUT: BehaviorLayout = {
  clk: MOCK_NET.clk,
  pcQ: MOCK_NET.pcQ,
  nextPc: MOCK_NET.nextPc,
  bus: MOCK_NET.bus,
  gates: Array.from({ length: MOCK_GATE_COUNT }, (_, i) => MOCK_NET.gateBase + i),
  constants: [],
  pcComp: MOCK_COMP.pc,
  adderComp: MOCK_COMP.adder,
  bufferComp: MOCK_COMP.buffer,
};

/** A 32-bit unknown: an uninitialized memory word (§9). */
function x32(): WireValue {
  return { v: "00000000", x: "ffffffff", z: "00000000" };
}

/** Every word from `defined` to `depth` — the ones a memory image did not set. */
function undefinedFrom(defined: number, depth: number): Set<number> {
  const out = new Set<number>();
  for (let a = defined; a < depth; a++) out.add(a);
  return out;
}

/** A 1-bit floating value (generic-mode nets are never driven). */
const Z_BIT: WireValue = { v: "0", x: "0", z: "1" };

// ---- value encoding helpers (contract: docs/ipc.md §1) ----

function u32(n: number): WireValue {
  return { v: (n >>> 0).toString(16).padStart(8, "0"), x: "00000000", z: "00000000" };
}

function bit(b: boolean): WireValue {
  return { v: b ? "1" : "0", x: "0", z: "0" };
}

function byte(n: number): WireValue {
  return { v: (n & 0xff).toString(16).padStart(2, "0"), x: "00", z: "00" };
}

/** The 8-bit demo bus undriven. */
const Z_BUS: WireValue = { v: "00", x: "00", z: "ff" };

function sameValue(a: WireValue, b: WireValue): boolean {
  return a.v === b.v && a.x === b.x && a.z === b.z;
}

/** Deterministic 1-bit function of pc for gate-bank net i (traffic for the renderer). */
function gateOutput(i: number, pc: number): boolean {
  const a = (pc >>> (i % 32)) & 1;
  const b = (pc >>> ((i * 7 + 3) % 32)) & 1;
  switch (i % 3) {
    case 0:
      return (a & b) === 1;
    case 1:
      return (a | b) === 1;
    default:
      return (a ^ b) === 1;
  }
}

function valueToU32(val: WireValue): number {
  return Number(BigInt(`0x${val.v || "0"}`)) >>> 0;
}

/** Parse a watch/assertion value literal (`0x…`, `0b…`, or decimal) to a u32. */
function parseLiteral(text: string): number | null {
  const t = text.trim();
  try {
    if (/^0x[0-9a-f]+$/i.test(t)) return Number(BigInt(t)) >>> 0;
    if (/^0b[01]+$/i.test(t)) return Number(BigInt(t)) >>> 0;
    if (/^[0-9]+$/.test(t)) return Number(BigInt(t)) >>> 0;
  } catch {
    return null;
  }
  return null;
}

/**
 * One installed stop condition (contract v1.6) plus the state the engine keeps
 * per watch. Mirrors `delay.rs`'s evaluation: `last` is the previous boundary's
 * value, `stableFor`/`changed` are the counters, and a fired watch is spent.
 */
interface MockWatchState {
  watch: Watch;
  last: number | null;
  stableFor: number;
  changed: number;
}

/** One cycle-boundary state for the mock's step-back ring. */
interface MockCheckpoint {
  cycle: number;
  tick: number;
  pc: number;
  clk: boolean;
  busForced: WireValue | null;
  imem: Uint32Array;
  imemUndef: Set<number>;
  mems: Map<string, Uint32Array>;
  memUndef: Map<string, Set<number>>;
  genericForced: Map<number, WireValue>;
  watches: MockWatchState[];
}

export class MockCore implements CoreApi {
  /** The editor's "stop when a part reads an unknown value" (§4.1), mock-side. */
  private pauseOnUnknown = false;
  readonly events = new CoreEventEmitter();

  private tick = 0;
  private pc = 0;
  private clk = false;
  private busForced: WireValue | null = null;
  private readonly imem = new Uint32Array(IMEM_WORDS); // standalone mode's RAM
  /** Doc-mode memories by name (standalone mode uses `imem` only). */
  private mems = new Map<string, Uint32Array>();
  /** Autoload images applied at load (= engine reset semantics, §5.2). */
  private autoloads = new Map<string, { image: Uint32Array; defined: number }>();
  /**
   * Words with no defined value (docs/format-v2.md §9): reads of these answer X, as the
   * engine does. An image word or a write makes one defined — including an explicit 0.
   */
  private memUndef = new Map<string, Set<number>>();
  private imemUndef = new Set<number>(Array.from({ length: IMEM_WORDS }, (_, i) => i));
  private readonly snapshots = new Map<string, string>();
  /** Last emitted value per net — diffs are computed against this. */
  private nets = new Map<number, WireValue>();
  /** Behavior layout of the current load; null = generic mode (no behavior). */
  private layout: BehaviorLayout | null = STANDALONE_LAYOUT;
  /** Generic mode: every derived net, eternally floating. */
  private allZNets: Map<number, WireValue> | null = null;
  /** Generic document mode: input-pin pokes by (document-order index, pin). */
  private genericPinNets = new Map<string, number>();
  private genericForced = new Map<number, WireValue>();
  /** Name of the loaded top circuit (the `circuit` field of v1.1 messages). */
  private circuitName = "main";
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticksPerInterval = 1;
  private statusEvery = 1;
  private intervalCount = 0;
  private effHz = 0;
  /** Test hook: last document passed to saveCircuit. */
  lastSave: { path: string; document: unknown } | null = null;
  /** Named components of the current load, for watch-name resolution. */
  private named: NamedComponent[] = [];
  /** The caller's stop conditions (contract v1.6), each with its counters. */
  private watches: MockWatchState[] = [];
  /** Recent cycle boundaries (dev/e2e parity with the real engine's step-back). */
  private checkpoints: MockCheckpoint[] = [];

  private get cycle(): number {
    return this.tick >> 1;
  }

  // ---- document lifecycle ----

  async loadCircuit(src: {
    path?: string;
    bytes?: Uint8Array;
    root?: string;
  }): Promise<LoadResult> {
    if (src.path === undefined && src.bytes === undefined) {
      throw new Error("mock load_circuit: a path or bytes is required");
    }
    this.stopTimer();
    this.checkpoints = [];
    this.tick = 0;
    this.pc = 0;
    this.clk = false;
    this.busForced = null;
    this.watches = [];
    this.imem.fill(0);
    this.imemUndef = new Set<number>(Array.from({ length: IMEM_WORDS }, (_, i) => i));
    this.mems.clear();
    this.memUndef.clear();
    this.autoloads.clear();
    this.genericPinNets.clear();
    this.genericForced.clear();

    const doc = tryParseCsx(src.bytes);
    // Mirror the engine's one load-blocking rule the editor can produce
    // (`format/validate.rs`): an unnamed `wiring.pin`. Without it the mock loaded
    // what the real engine refuses, and the load-error UI could not be exercised.
    const unnamed: LoadError[] = [];
    for (const c of doc?.circuits ?? []) {
      for (const comp of c.components) {
        if (comp.type === "wiring.pin" && (comp.name ?? "") === "") {
          unnamed.push({
            kind: "other",
            message: `component '${comp.id}': wiring.pin components must be named — they form the subcircuit interface`,
            circuit: c.name,
          });
        }
      }
    }
    if (unnamed.length > 0) return { ok: false, errors: unnamed, net_map: [], named: [] };
    // Bytes were supplied but did not parse: the real core reports a malformed
    // file instead of quietly swapping in the demo circuit.
    if (src.bytes !== undefined && doc === null) {
      return {
        ok: false,
        errors: [
          {
            kind: "other",
            message: "mock load_circuit: bytes are not a .csx document",
            circuit: "",
          },
        ],
        net_map: [],
        named: [],
      };
    }
    const circuit =
      src.root === undefined
        ? doc?.circuits[simulationRoot(doc.circuits)]
        : doc?.circuits.find((c) => c.name === src.root);
    // An explicit root that names no circuit is a load error, not the demo.
    if (doc !== null && circuit === undefined) {
      return {
        ok: false,
        errors: [
          {
            kind: "other",
            message: `mock load_circuit: no circuit named '${src.root ?? ""}'`,
            circuit: src.root ?? "",
          },
        ],
        net_map: [],
        named: [],
      };
    }
    if (doc !== null && circuit !== undefined) {
      // Document-driven mode: nets come from the document's own derivation
      // (same union-find semantics as the engine's netlist builder, B3).
      this.circuitName = circuit.name;
      const derivation = deriveNets(circuit);
      // The mock simulates one sheet (the root), so every entry is root-scoped
      // (contract v1.4: `instance`/`circuit` name where the wires live).
      const net_map = derivation.nets.map((n) => ({
        net: n.id,
        instance: "",
        circuit: circuit.name,
        wires: n.wires,
      }));
      // Mirror the real core's pin_map shape for every derived net. The mock's
      // editor-side derivation only knows nets that have wires, so a truly open
      // pin remains unmapped here; the real engine nets every pin.
      const compIndex = new Map(circuit.components.map((c, i) => [c.id, i]));
      const pin_map: PinMapEntry[] = derivation.nets.flatMap((n) =>
        n.pins.flatMap((key) => {
          const [compId, pin] = splitPinKey(key);
          const index = compIndex.get(compId);
          return index === undefined
            ? []
            : [
                {
                  net: n.id,
                  instance: "",
                  circuit: circuit.name,
                  comp_id: index,
                  pin,
                },
              ];
        }),
      );
      const named = namedComponents(circuit, derivation);
      this.named = named;
      for (const comp of circuit.components) {
        if ((comp.type === "mem.ram" || comp.type === "mem.rom") && comp.name !== undefined) {
          const depth = Math.min(4096, numAttr(comp.attrs, "depth", IMEM_WORDS));
          const parsed = mockMemoryImage(comp.attrs, depth);
          this.mems.set(comp.name, parsed.image);
          this.memUndef.set(comp.name, undefinedFrom(parsed.defined, depth));
          this.autoloads.set(comp.name, parsed);
        }
      }
      if (circuit.name === MOCK_DEMO_CIRCUIT) {
        this.layout = demoLayout(circuit, derivation.wireToNet);
        this.allZNets = null;
      } else {
        // Generic mode: structurally correct load, but no behavior — every
        // net floats forever. Root input pins can still be poked, so a
        // subcircuit definition is testable in the browser harness too.
        this.layout = null;
        this.allZNets = new Map(derivation.nets.map((n) => [n.id, Z_BIT]));
        circuit.components.forEach((comp, index) => {
          if (comp.type !== "wiring.pin" || comp.attrs?.isOutput === true) return;
          const net = derivation.pinToNet.get(pinKey(comp.id, "pin"));
          if (net !== undefined) this.genericPinNets.set(`${index}:pin`, net);
        });
      }
      this.emitFullState(); // initial paint: one batch with every net
      return { ok: true, errors: [], net_map, pin_map, named };
    }

    // Standalone mode (legacy; U9 tests): hardcoded internal demo circuit.
    this.circuitName = "main";
    this.layout = STANDALONE_LAYOUT;
    this.allZNets = null;
    this.named = [
      {
        name: "pc",
        kind: "register",
        comp_id: MOCK_COMP.pc,
        circuit: "main",
        value_net: MOCK_NET.pcQ,
      },
      {
        name: "next_pc",
        kind: "probe",
        comp_id: MOCK_COMP.nextPcProbe,
        circuit: "main",
        value_net: MOCK_NET.nextPc,
      },
      { name: "imem", kind: "ram", comp_id: MOCK_COMP.imem, circuit: "main" },
    ];
    this.emitFullState();

    return {
      ok: true,
      errors: [],
      net_map: [
        { net: MOCK_NET.clk, instance: "", circuit: "main", wires: [0] },
        { net: MOCK_NET.pcQ, instance: "", circuit: "main", wires: [1, 2] }, // fan-out: adder input + gate bank
        { net: MOCK_NET.nextPc, instance: "", circuit: "main", wires: [3] },
        { net: MOCK_NET.bus, instance: "", circuit: "main", wires: [4] },
        ...Array.from({ length: MOCK_GATE_COUNT }, (_, i) => ({
          net: MOCK_NET.gateBase + i,
          instance: "",
          circuit: "main",
          wires: [MOCK_NET.gateBase + i],
        })),
      ],
      named: [
        { name: "pc", kind: "register", comp_id: MOCK_COMP.pc, circuit: this.circuitName },
        {
          name: "next_pc",
          kind: "probe",
          comp_id: MOCK_COMP.nextPcProbe,
          circuit: this.circuitName,
        },
        { name: "imem", kind: "ram", comp_id: MOCK_COMP.imem, circuit: this.circuitName },
      ],
    };
  }

  async saveCircuit(path: string, document: unknown): Promise<SaveResult> {
    this.lastSave = { path, document };
    return { ok: true, errors: [] };
  }

  /**
   * A deliberately small stand-in for the real validator: the mock core only
   * needs to let the Problems panel render in the browser/e2e surface. The
   * desktop core is authoritative.
   */
  async validateCircuit(document: unknown): Promise<LoadError[]> {
    const parsed = document as {
      circuits?: {
        name?: string;
        components?: { id?: string; type?: string; name?: string }[];
        wires?: { a?: { comp?: string }; b?: { comp?: string } }[];
      }[];
    };
    const errors: LoadError[] = [];
    for (const circuit of parsed.circuits ?? []) {
      const ids = new Set((circuit.components ?? []).map((c) => c.id ?? ""));
      for (const comp of circuit.components ?? []) {
        if (comp.type === "wiring.pin" && (comp.name ?? "") === "") {
          errors.push({
            kind: "other",
            message: `component '${comp.id ?? "?"}': wiring.pin components must be named`,
            circuit: circuit.name ?? "",
          });
        }
      }
      for (const wire of circuit.wires ?? []) {
        for (const ep of [wire.a, wire.b]) {
          if (ep?.comp !== undefined && ep.comp !== "" && !ids.has(ep.comp)) {
            errors.push({
              kind: "unresolved-pin",
              message: `wire is attached to unknown component '${ep.comp}'`,
              circuit: circuit.name ?? "",
            });
          }
        }
      }
    }
    return errors;
  }

  // ---- simulation control ----

  async play(hz: number): Promise<void> {
    if (hz <= 0) return;
    if (this.timer !== null) clearInterval(this.timer); // re-play = retune speed
    const tickHz = hz * 2; // two ticks per clock cycle
    const periodMs = Math.max(1000 / tickHz, MIN_PERIOD_MS);
    this.ticksPerInterval = Math.max(1, Math.round((tickHz * periodMs) / 1000));
    this.statusEvery = Math.max(1, Math.round(1000 / periodMs));
    this.intervalCount = 0;
    this.effHz = (this.ticksPerInterval * (1000 / periodMs)) / 2;
    this.timer = setInterval(() => {
      for (let i = 0; i < this.ticksPerInterval; i++) {
        if (!this.advanceTick()) break;
      }
      // ~1 Hz status while running, per contract.
      if (++this.intervalCount % this.statusEvery === 0) this.emitStatus();
    }, periodMs);
    this.emitStatus();
  }

  async pause(): Promise<void> {
    this.stopTimer();
    this.emitStatus();
    this.emitTimingUpdate(); // contract: timing_update after sim_run_until / pause
  }

  async stepTick(): Promise<void> {
    // A posedge is the state-latching boundary: report timing just as a run
    // does, so manual stepping fills the Timing table too.
    this.advanceTick(true);
  }

  async stepCycles(n: number): Promise<void> {
    for (let i = 0; i < n * 2; i++) {
      if (!this.advanceTick()) break;
    }
    this.emitTimingUpdate();
  }

  async stepBack(): Promise<void> {
    this.stopTimer();
    while (
      this.checkpoints.length > 0 &&
      this.checkpoints[this.checkpoints.length - 1]!.cycle >= this.cycle
    ) {
      this.checkpoints.pop();
    }
    const cp = this.checkpoints.pop();
    if (cp === undefined) {
      this.emitStatus();
      return;
    }
    this.restoreCheckpoint(cp);
  }

  async setPauseOnUnknown(pause: boolean): Promise<void> {
    this.pauseOnUnknown = pause;
  }

  /**
   * Install the caller's stop conditions (contract v1.6). A name that is not a
   * watch-addressable component is a caller error: the mock keeps its previous
   * watches and reports an `error` halt, exactly as the engine does.
   */
  async setWatch(watch: Watch[]): Promise<void> {
    const bad = watch.find((w) => !this.named.some((n) => n.name === w.name));
    if (bad !== undefined) {
      this.events.emit(IpcEvents.SimHalted, {
        cycle: this.cycle,
        reason: "error",
        details: `unknown watch name '${bad.name}'`,
      });
      this.emitStatus();
      return;
    }
    this.watches = watch.map((w) => ({ watch: w, last: null, stableFor: 0, changed: 0 }));
  }

  async runUntil(cycle: number): Promise<void> {
    if (cycle - this.cycle > MAX_RUN_UNTIL_CYCLES) {
      throw new Error(`mock run_until: target cycle ${cycle} exceeds safety cap`);
    }
    while (this.cycle < cycle && this.advanceTick());
    this.emitTimingUpdate();
  }

  // ---- inspection & interaction ----

  async poke(compId: CompId, pin: string, value: WireValue): Promise<void> {
    const layout = this.layout;
    if (layout === null) {
      const net = this.genericPinNets.get(`${compId}:${pin}`);
      if (net !== undefined) {
        this.genericForced.set(net, value);
        this.emitNetDiffs();
        return;
      }
      throw new Error("mock poke: this circuit has no pinnable behavior (generic load)");
    }
    if (compId === layout.pcComp && pin === "q") {
      this.pc = valueToU32(value);
      this.emitNetDiffs();
      return;
    }
    if (compId === layout.bufferComp && pin === "force") {
      this.busForced = value;
      this.emitNetDiffs();
      return;
    }
    if (compId === layout.bufferComp && pin === "unforce") {
      this.busForced = null;
      this.emitNetDiffs();
      return;
    }
    if (compId === layout.bufferComp && pin === "consume") {
      if (!this.clk && this.busForced === null) {
        // Contract v1.4: a floating read is `X`, not a fault — the value is unknown and the
        // design carries on. The editor's "stop when a part reads an unknown value"
        // preference is what turns it into a pause, naming the part and pin.
        if (!this.pauseOnUnknown) return;
        this.stopTimer();
        this.events.emit(IpcEvents.SimHalted, {
          cycle: this.cycle,
          reason: "floating-read",
          details: `comp ${layout.bufferComp} pin "consume": bus is floating (Z)`,
        });
        this.emitStatus();
      }
      return;
    }
    throw new Error(`mock poke: no pinnable "${pin}" on comp ${compId}`);
  }

  async memRead(name: string, addr: number, len: number): Promise<WireValue[]> {
    const mem = this.namedMem(name);
    const undef = this.undefFor(name);
    return Array.from({ length: len }, (_, i) => {
      const a = addr + i;
      if (a < 0 || a >= mem.length) {
        throw new Error(`mock mem_read: ${name} address ${a} out of range`);
      }
      return undef?.has(a) === true ? x32() : u32(mem[a]);
    });
  }

  async memWrite(name: string, addr: number, values: WireValue[]): Promise<void> {
    const mem = this.namedMem(name);
    values.forEach((val, i) => {
      const a = addr + i;
      if (a < 0 || a >= mem.length) {
        throw new Error(`mock mem_write: ${name} address ${a} out of range`);
      }
      mem[a] = valueToU32(val);
      this.undefFor(name)?.delete(a); // written: defined now, even if it is a 0
    });
  }

  /** The undefined-word set for a memory, mirroring `namedMem`'s resolution. */
  private undefFor(name: string): Set<number> | undefined {
    if (this.mems.has(name)) return this.memUndef.get(name);
    return name === "imem" ? this.imemUndef : undefined;
  }

  private namedMem(name: string): Uint32Array {
    const mem = this.mems.get(name);
    if (mem !== undefined) return mem;
    if (this.mems.size === 0 && name === "imem") return this.imem; // standalone mode
    throw new Error(`mock: no memory named "${name}"`);
  }

  // ---- snapshots (in-memory; the real engine writes files) ----

  async snapshot(path: string): Promise<void> {
    this.snapshots.set(
      path,
      JSON.stringify({
        tick: this.tick,
        pc: this.pc,
        clk: this.clk,
        imem: Array.from(this.imem),
      }),
    );
  }

  async resume(path: string): Promise<void> {
    const raw = this.snapshots.get(path);
    if (raw === undefined) throw new Error(`mock resume: no snapshot at "${path}"`);
    const s = JSON.parse(raw) as { tick: number; pc: number; clk: boolean; imem: number[] };
    this.stopTimer();
    this.tick = s.tick;
    this.pc = s.pc;
    this.clk = s.clk;
    this.imem.set(s.imem);
    this.imemUndef.clear(); // a snapshot's words are values, not unknowns
    this.checkpoints = [];
    this.pushCheckpoint();
    this.emitFullState(); // repaint the restored state
    this.emitStatus();
  }

  /** Fresh power-on state; every autoload image re-applies (§5.2 / G6). */
  async reset(): Promise<void> {
    this.stopTimer();
    this.checkpoints = [];
    this.tick = 0;
    this.pc = 0;
    this.clk = false;
    this.busForced = null;
    this.watches = [];
    this.imem.fill(0);
    this.imemUndef = new Set<number>(Array.from({ length: IMEM_WORDS }, (_, i) => i));
    for (const [name, seeded] of this.autoloads) {
      this.mems.set(name, new Uint32Array(seeded.image));
      this.memUndef.set(name, undefinedFrom(seeded.defined, seeded.image.length));
    }
    this.pushCheckpoint();
    this.emitFullState(); // reset repaints: fresh full batch
    this.emitStatus();
  }

  // ---- internals ----

  private stopTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
      this.effHz = 0;
    }
  }

  private currentNets(): Map<number, WireValue> {
    if (this.allZNets !== null) {
      const nets = new Map(this.allZNets);
      for (const [net, value] of this.genericForced) nets.set(net, value);
      return nets;
    }
    const layout = this.layout ?? STANDALONE_LAYOUT;
    const nets = new Map<number, WireValue>();
    nets.set(layout.clk, bit(this.clk));
    nets.set(layout.pcQ, u32(this.pc));
    nets.set(layout.nextPc, u32((this.pc + 1) >>> 0));
    nets.set(layout.bus, this.busForced ?? (this.clk ? byte(this.pc) : Z_BUS));
    for (let i = 0; i < MOCK_GATE_COUNT; i++) {
      nets.set(layout.gates[i], bit(gateOutput(i, this.pc)));
    }
    for (const [net, val] of layout.constants) nets.set(net, val);
    return nets;
  }

  /** Emit every net's value in one batch (initial paint / snapshot restore). */
  private emitFullState(): void {
    this.nets = this.currentNets();
    const changes = [...this.nets].map(([net, val]) => ({ net, val, ...this.stamp(0) }));
    this.events.emit(IpcEvents.NetDiffs, { cycle: this.cycle, full: true, changes });
  }

  /**
   * `at` timestamp for a change settling `settleNs` into the current tick
   * (contract v1.1).
   */
  private stamp(settleNs: number): { at: number } {
    return { at: this.tick * TICK_NS + settleNs };
  }

  /** Emit `net_diffs` for every net whose value changed since the last emission. */
  private emitNetDiffs(): void {
    const next = this.currentNets();
    const layout = this.layout ?? STANDALONE_LAYOUT;
    const sequential: { net: number; val: WireValue; at?: number }[] = [];
    const combinational: { net: number; val: WireValue; at?: number }[] = [];
    for (const [net, val] of next) {
      const prev = this.nets.get(net);
      if (prev !== undefined && sameValue(prev, val)) continue;
      // Sequential nets settle at clk→Q; the combinational cloud at t_obs.
      const target = net === layout.clk || net === layout.pcQ ? sequential : combinational;
      target.push({ net, val, ...this.stamp(target === sequential ? CLK_TO_Q_NS : MOCK_T_OBS_NS) });
    }
    this.nets = next;
    const cycle = this.cycle;
    if (sequential.length > 0 && combinational.length > 0) {
      this.events.emit(IpcEvents.NetDiffs, { cycle, full: false, changes: sequential });
      this.events.emit(IpcEvents.NetDiffs, { cycle, full: false, changes: combinational });
    } else if (sequential.length + combinational.length > 0) {
      this.events.emit(IpcEvents.NetDiffs, {
        cycle,
        full: false,
        changes: [...sequential, ...combinational],
      });
    }
  }

  /** Mirror the real session's bounded cycle-boundary checkpoint ring. */
  private pushCheckpoint(): void {
    const cycle = this.cycle;
    while (
      this.checkpoints.length > 0 &&
      this.checkpoints[this.checkpoints.length - 1]!.cycle >= cycle
    ) {
      this.checkpoints.pop();
    }
    this.checkpoints.push({
      cycle,
      tick: this.tick,
      pc: this.pc,
      clk: this.clk,
      busForced: this.busForced === null ? null : { ...this.busForced },
      imem: new Uint32Array(this.imem),
      imemUndef: new Set(this.imemUndef),
      mems: new Map([...this.mems].map(([k, v]) => [k, new Uint32Array(v)])),
      memUndef: new Map([...this.memUndef].map(([k, v]) => [k, new Set(v)])),
      genericForced: new Map([...this.genericForced].map(([k, v]) => [k, { ...v }])),
      watches: structuredClone(this.watches),
    });
    if (this.checkpoints.length > 32) this.checkpoints.shift();
  }

  private restoreCheckpoint(cp: MockCheckpoint): void {
    this.tick = cp.tick;
    this.pc = cp.pc;
    this.clk = cp.clk;
    this.busForced = cp.busForced === null ? null : { ...cp.busForced };
    this.imem.set(cp.imem);
    this.imemUndef = new Set(cp.imemUndef);
    this.mems = new Map([...cp.mems].map(([k, v]) => [k, new Uint32Array(v)]));
    this.memUndef = new Map([...cp.memUndef].map(([k, v]) => [k, new Set(v)]));
    this.genericForced = new Map([...cp.genericForced].map(([k, v]) => [k, { ...v }]));
    this.watches = structuredClone(cp.watches);
    this.emitFullState();
    this.emitStatus();
    this.emitTimingUpdate();
  }

  private advanceTick(reportTiming = false): boolean {
    if (this.checkpoints.length === 0) this.pushCheckpoint();
    this.tick++;
    if (this.tick % 2 === 1) {
      // posedge: clk rises, pc latches the adder's output (pc + 1)
      this.clk = true;
      this.pc = (this.pc + 1) >>> 0;
    } else {
      this.clk = false;
    }
    this.emitNetDiffs();
    // A cycle boundary is the posedge: the caller's stop conditions are checked
    // there (contract v1.6), where the engine evaluates them. False = a watch fired.
    if (this.tick % 2 === 1) {
      if (reportTiming) this.emitTimingUpdate();
      if (this.checkWatches()) return false;
    } else {
      this.pushCheckpoint();
    }
    return true;
  }

  /** Evaluate the caller's watches at this boundary; true when one fired. */
  private checkWatches(): boolean {
    if (this.watches.length === 0) return false;
    const nets = this.currentNets();
    const keep: MockWatchState[] = [];
    let fired: { name: string; when: string; cycle: number; value: number } | null = null;
    for (const st of this.watches) {
      const cur = this.resolveWatchValue(st.watch.name, nets);
      if (cur === null) {
        keep.push(st); // unknown value this boundary: no observation
        continue;
      }
      const held = this.watchHeld(st, cur);
      if (held) {
        if (fired === null) {
          fired = { name: st.watch.name, when: st.watch.when, cycle: this.cycle, value: cur };
        }
        continue; // spent: a fired watch is dropped, like the engine
      }
      st.last = cur;
      keep.push(st);
    }
    this.watches = keep;
    if (fired === null) return false;
    this.stopTimer();
    this.events.emit(IpcEvents.SimHalted, {
      cycle: fired.cycle,
      reason: "stop",
      details: `watch '${fired.name}' ${fired.when} held at cycle ${fired.cycle} (value 0x${fired.value.toString(16)})`,
    });
    this.emitStatus();
    return true;
  }

  /** `delay.rs`'s per-watch predicate: does this watch hold at value `cur`? */
  private watchHeld(st: MockWatchState, cur: number): boolean {
    const w = st.watch;
    switch (w.when) {
      case "stable":
        if (st.last !== null && st.last === cur) st.stableFor += 1;
        else st.stableFor = 0;
        return w.cycles > 0 && st.stableFor >= w.cycles;
      case "changes":
        if (st.last !== null && st.last !== cur) st.changed += 1;
        return w.count > 0 && st.changed >= w.count;
      case "reaches": {
        const want = parseLiteral(w.value);
        return st.last !== null && st.last !== cur && want !== null && want === cur;
      }
      case "is": {
        const want = parseLiteral(w.value);
        return want !== null && want === cur;
      }
    }
  }

  /** A watched name's current value, or null when unknown/absent (skip boundary). */
  private resolveWatchValue(name: string, nets: Map<number, WireValue>): number | null {
    const n = this.named.find((x) => x.name === name);
    if (n === undefined || n.value_net === undefined) return null;
    const val = nets.get(n.value_net);
    if (val === undefined) return null;
    if (
      (val.x !== "" && BigInt(`0x${val.x}`) !== 0n) ||
      (val.z !== "" && BigInt(`0x${val.z}`) !== 0n)
    ) {
      return null; // an unknown (X/Z) value at this boundary is not observed
    }
    return Number(BigInt(`0x${val.v || "0"}`)) >>> 0;
  }

  private emitStatus(): void {
    this.events.emit(IpcEvents.SimStatus, {
      running: this.timer !== null,
      cycle: this.cycle,
      eff_hz: this.effHz,
    });
  }

  private emitTimingUpdate(): void {
    const layout = this.layout;
    this.events.emit(IpcEvents.TimingUpdate, {
      t_obs: MOCK_T_OBS_NS,
      est_time: this.cycle * MOCK_T_OBS_NS,
      paths:
        layout === null
          ? []
          : [
              {
                delay_ns: MOCK_T_OBS_NS,
                segments: [
                  {
                    circuit: this.circuitName,
                    comps: [layout.pcComp, layout.adderComp, layout.pcComp],
                    delay_ns: MOCK_T_OBS_NS,
                  },
                ],
              },
              // Shorter paths make the dock's table demonstrably a *list*; the
              // mock's only other real parts are the instruction memory and
              // buffer, so these are deliberately simple chains.
              {
                delay_ns: MOCK_T_OBS_NS / 2,
                segments: [
                  {
                    circuit: this.circuitName,
                    comps: [layout.pcComp, layout.bufferComp],
                    delay_ns: MOCK_T_OBS_NS / 2,
                  },
                ],
              },
              {
                delay_ns: MOCK_T_OBS_NS / 4,
                segments: [
                  {
                    circuit: this.circuitName,
                    comps: [layout.bufferComp, layout.pcComp],
                    delay_ns: MOCK_T_OBS_NS / 4,
                  },
                ],
              },
            ],
    });
  }
}

// ---- document-driven loading helpers ----

/** Parse bytes as a `.csx` document; null when not one (standalone mode). */
function tryParseCsx(bytes: Uint8Array | undefined): CsxDocument | null {
  if (bytes === undefined) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(bytes)) as CsxDocument;
    if (data.format !== "circuitsim-plus-plus" || !Array.isArray(data.circuits)) return null;
    return data;
  } catch {
    return null;
  }
}

/** Map behavior nets through the demo document's own net derivation. */
function demoLayout(
  circuit: CsxDocument["circuits"][number],
  wireToNet: ReadonlyMap<number, number>,
): BehaviorLayout {
  const net = (wire: number): number => {
    const n = wireToNet.get(wire);
    if (n === undefined) throw new Error(`mock demo: wire ${wire} not in derivation`);
    return n;
  };
  /** Net of the wire touching `pin` of the component at `compIdx`. */
  const netOfPin = (compIdx: number, pin: string): number => {
    const comp = circuit.components[compIdx];
    if (comp === undefined) throw new Error(`mock demo: no comp at index ${compIdx}`);
    const w = circuit.wires.findIndex(
      (wire) =>
        (isPinEndpoint(wire.a) && wire.a.comp === comp.id && wire.a.pin === pin) ||
        (isPinEndpoint(wire.b) && wire.b.comp === comp.id && wire.b.pin === pin),
    );
    if (w < 0) throw new Error(`mock demo: pin ${comp.id}:${pin} is unwired`);
    return net(w);
  };
  const W = MOCK_DEMO_WIRES;
  return {
    clk: net(W.clk),
    pcQ: net(W.pcQ),
    nextPc: net(W.nextPc),
    bus: net(W.bus),
    gates: Array.from({ length: MOCK_GATE_COUNT }, (_, i) => net(W.gateOut + i)),
    constants: [
      [netOfPin(MOCK_DEMO_COMPS.pc, "en"), bit(true)],
      [netOfPin(MOCK_DEMO_COMPS.adder, "b"), u32(1)],
    ],
    pcComp: MOCK_DEMO_COMPS.pc,
    adderComp: MOCK_DEMO_COMPS.adder,
    bufferComp: MOCK_DEMO_COMPS.buffer,
  };
}

const NAMED_KINDS: Record<string, NamedKind> = {
  "mem.register": "register",
  "wiring.probe": "probe",
  "mem.ram": "ram",
  "mem.rom": "rom",
};

function numAttr(attrs: Record<string, unknown> | undefined, key: string, dflt: number): number {
  const v = attrs?.[key];
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : dflt;
}

/**
 * Mock autoload convention: the real engine reads a FILE relative to the
 * circuit (DESIGN.md §11); the mock can't touch the filesystem, so a path
 * of the form `hex:0a ff 3-00` embeds the image inline (rle-hex-v1: hex
 * words and count-value runs). Any other path yields an empty image.
 */
function mockAutoloadImage(
  autoload: unknown,
  depth: number,
): { image: Uint32Array; defined: number } {
  if (typeof autoload !== "string" || !autoload.startsWith("hex:")) {
    return { image: new Uint32Array(depth), defined: 0 };
  }
  return mockRleHexImage(autoload.slice(4), depth);
}

/**
 * Mock memory image for one component: the engine validates the embedded
 * `attrs.contents` image (docs/format-v2.md §7) and applies `.hex` autoload
 * files at load; the mock has no filesystem, so it honors `contents` first
 * (what the Inspector writes) and falls back to the dev-only `hex:` autoload
 * convention above.
 */
function mockMemoryImage(
  attrs: Readonly<Record<string, unknown>> | undefined,
  depth: number,
): { image: Uint32Array; defined: number } {
  const embedded = attrs?.contents;
  if (typeof embedded === "string") return mockRleHexImage(embedded, depth);
  return mockAutoloadImage(attrs?.autoload, depth);
}

/** rle-hex-v1 words/runs into a zero-padded image (format-v2 §7), plus how many
 *  words it actually defined — the rest are unknown (§9). */
function mockRleHexImage(text: string, depth: number): { image: Uint32Array; defined: number } {
  const image = new Uint32Array(depth);
  let addr = 0;
  for (const tok of text.trim().split(/\s+/)) {
    const run = /^(\d+)-([0-9a-fA-F]+)$/.exec(tok);
    if (run !== null) {
      const n = Number(run[1]);
      const v = Number(BigInt(`0x${run[2]}`));
      for (let i = 0; i < n && addr < depth; i++) image[addr++] = v;
    } else if (/^[0-9a-fA-F]+$/.test(tok)) {
      if (addr < depth) image[addr++] = Number(BigInt(`0x${tok}`));
    }
  }
  return { image, defined: Math.min(addr, depth) };
}

/** Watch-addressable components (named, of the four contract kinds). */
function namedComponents(circuit: CsxCircuit, derivation: NetDerivation): NamedComponent[] {
  const VALUE_PIN: Record<NamedKind, string> = {
    register: "q",
    ram: "dout",
    rom: "out",
    probe: "in",
  };
  const named: NamedComponent[] = [];
  circuit.components.forEach((comp, index) => {
    const kind = NAMED_KINDS[comp.type];
    if (comp.name === undefined || kind === undefined) return;
    // The mock derives nets from WIRES only, so a value pin that nothing is
    // wired to has no net here (the real engine nets every pin) — the field is
    // simply omitted and the UI falls back.
    const value_net = derivation.pinToNet.get(pinKey(comp.id, VALUE_PIN[kind]));
    named.push({
      name: comp.name,
      kind,
      comp_id: index,
      circuit: circuit.name,
      ...(value_net !== undefined && { value_net }),
    });
  });
  return named;
}

/** Fresh mock instance (one per app session; tests create their own). */
export function createMockCore(): { api: MockCore; events: CoreEventEmitter } {
  const core = new MockCore();
  return { api: core, events: core.events };
}

/** The shared app-session instance used by `getCore()` in index.ts. */
export const mockCore = createMockCore();
