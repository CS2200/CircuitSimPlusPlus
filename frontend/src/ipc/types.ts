/**
 * IPC contract types — the single source of truth the frontend compiles
 * against. Mirrors `docs/tasks/README.md` §3, `docs/ipc.md` (current through
 * v1.9), and `crates/core/src/api.rs` field-for-field. Do not deviate.
 */

/** Opaque net identifier, assigned by the engine at load (internal only). */
export type NetId = number;
/**
 * Opaque component identifier (stable within a loaded document).
 *
 * Contract v1.1: a CompId on the wire is the **document-order index into
 * the referenced circuit's `components` array** — never a post-flatten
 * engine index. Messages that can reference non-root circuits carry an
 * explicit `circuit` field (`TimingPath`,
 * `NamedComponent`); `LoadError.comp_id` is document-order within
 * `LoadError.circuit`. `LoadResult.net_map` carries an explicit `circuit`
 * and `instance` (v1.4), so the same circuit-relative wire index in two
 * instances resolves to different nets.
 */
export type CompId = number;
/** Index of a wire within its circuit's `wires` array. */
export type WireIdx = number;

/**
 * 4-state logic value as three hex masks (DESIGN.md §4.1):
 * bit set in `v` = 1; bit set in `x` = X (contention); bit set in `z` = Z
 * (floating). `x` and `z` are never both set for a bit. MSB-first.
 */
export interface WireValue {
  v: string;
  x: string;
  z: string;
}

export type LoadErrorKind =
  | "parse"
  | "io"
  | "unresolved-pin"
  | "unresolved-join"
  | "bitsize-mismatch"
  | "duplicate-name"
  | "duplicate-id"
  | "hierarchy-cycle"
  | "other";

/** Load collects ALL errors; the engine never panics (DESIGN.md §5.2). */
export interface LoadError {
  kind: LoadErrorKind;
  message: string;
  circuit: string;
  comp_id?: CompId;
  wire_idx?: WireIdx;
}

/**
 * Derived net → member wires, for net-extent highlighting and value
 * resolution. One entry per *(instance, circuit, net)* (contract v1.4):
 * `wires` index into `circuit`'s own `wires` array, and `instance` is the
 * instance path (`""` at the root; `"c0"`, `"c0/c3"` when nested). Keying on
 * the pair is what makes a subcircuit sheet opened *as a specific instance*
 * resolve to that instance's nets instead of a definition's.
 */
export interface NetMapEntry {
  net: NetId;
  instance: string;
  circuit: string;
  wires: WireIdx[];
}

/** One pin's net in a specific circuit instance (open pins included). */
export interface PinMapEntry {
  net: NetId;
  instance: string;
  circuit: string;
  comp_id: CompId;
  pin: string;
}

export type NamedKind = "ram" | "rom" | "register" | "probe";

/** A component with a unique validated `name` (autograder/watch addressable). */
export interface NamedComponent {
  name: string;
  kind: NamedKind;
  comp_id: CompId;
  /** Circuit the component lives in (v1.1); `comp_id` is document-order within it. */
  circuit: string;
  /**
   * Engine net carrying this component's watchable value — register `q`,
   * RAM `dout`, ROM `out`, probe `in` (contract v1.2). The engine nets every
   * pin, so this is present even when that pin is unwired, which is what lets a
   * readout work with the output left open. Absent from a core that derives
   * nets from wires only (the mock), or an older engine.
   */
  value_net?: NetId;
}

export interface LoadResult {
  ok: boolean;
  errors: LoadError[];
  /** Non-fatal load notices (migration fallback, digest mismatch). */
  warnings?: LoadError[];
  net_map: NetMapEntry[];
  /** Every pin's net, open pins included (contract v1.8). */
  pin_map?: PinMapEntry[];
  named: NamedComponent[];
}

export interface SaveResult {
  ok: boolean;
  errors: LoadError[];
  /**
   * The exact canonical document written, on a successful save. When the save
   * repaired or dropped elements, the editor adopts this so the canvas and the
   * file on disk agree.
   */
  document?: unknown;
}

export interface NetChange {
  net: NetId;
  val: WireValue;
  /**
   * Event timestamp (v1.1): ns since run start. Powers the U7 propagation
   * pulses; presentation only, never the evaluation path.
   */
  at?: number;
  /**
   * Present and `true` when this net's `X` is a genuine **short circuit** — two
   * enabled drivers disagreeing — rather than an `X` that flowed in (contract
   * v1.2; omitted when false). Powers the short-circuit warning.
   */
  contended?: boolean;
}

/**
 * Diffs only, never full state (DESIGN.md §7.2) — with ONE exception
 * (v1.1): the initial batch after load/resume carries `full: true` and
 * contains ALL nets, so the UI can paint without a special-case command.
 * Every other batch is changed-nets-only with `full: false`.
 * ≤ 1 batch per animation frame consumed; intermediates may be dropped.
 */
export interface NetDiffs {
  cycle: number;
  full: boolean;
  changes: NetChange[];
}

export interface SimStatus {
  running: boolean;
  cycle: number;
  eff_hz: number;
}

export type HaltReason =
  "breakpoint" | "floating-read" | "contention" | "oscillation" | "cycle-limit" | "stop" | "error";

/**
 * A caller-defined stop condition (contract v1.6): run until one holds instead
 * of for a fixed cycle count. `name` is a watch-addressable register/probe (the
 * same registry `probe('…')` reads); the engine validates the name and the value
 * literal at `setWatch` time. `stable`/`changes` are the two halves of CS 2200's
 * CPU rule (PC unchanged for N boundaries / PC changed N times).
 */
export type Watch =
  | { when: "stable"; name: string; cycles: number }
  | { when: "reaches"; name: string; value: string }
  | { when: "is"; name: string; value: string }
  | { when: "changes"; name: string; count: number };

export interface SimHalted {
  cycle: number;
  reason: HaltReason;
  /**
   * Names the component/pin for UI highlighting. Convention (v1.1): for
   * component-attributable halts (floating-read, contention, oscillation),
   * `details` starts with `comp <CompId> pin "<pin>": <message>`; CompId
   * is the root-sheet document-order id — when the culprit is inside a
   * subcircuit, the engine reports the enclosing subcircuit INSTANCE's
   * root-sheet id (v1 UI highlights the root sheet only). Free-form text
   * remains legal for non-component halts (cycle-limit, error).
   */
  details: string;
}

/** One per-circuit RUN of an observed critical path (DTA, DESIGN.md §4.4). */
export interface TimingPath {
  /** Circuit the run's components live in; `comps` are document-order within it. */
  circuit: string;
  comps: CompId[];
  delay_ns: number;
}

/**
 * One whole observed critical path (contract v1.8): its settle time and the
 * ordered per-circuit runs that make it up. A path wholly within one circuit
 * has a single segment.
 */
export interface ObservedPath {
  delay_ns: number;
  segments: TimingPath[];
}

/** DTA timing results (DESIGN.md §4.4). */
export interface TimingUpdate {
  t_obs: number;
  est_time: number;
  /** Observed paths, longest settle first. */
  paths: ObservedPath[];
}

/** Tauri event names (Rust → frontend). */
export const IpcEvents = {
  NetDiffs: "net_diffs",
  SimStatus: "sim_status",
  SimHalted: "sim_halted",
  TimingUpdate: "timing_update",
} as const;

/**
 * The session API the frontend codes against. Implemented by:
 *  - `src/ipc/mock.ts`      (task U9 — TypeScript demo core, parallel dev)
 *  - `src/ipc/tauri.ts`     (task U5 — Tauri command adapter over csim-core)
 */
export interface CoreApi {
  /**
   * `path` alone reads the file; `bytes` alone is a document with no home
   * (autoloads resolve against the CWD); **both** (v1.5) are the editor's
   * current text for the document that lives at `path` — autoloads resolve next
   * to it, and the file itself is not read.
   */
  loadCircuit(src: {
    path?: string;
    bytes?: Uint8Array;
    /** Interactive root override: a subcircuit name to simulate standalone. */
    root?: string;
  }): Promise<LoadResult>;
  saveCircuit(
    path: string,
    document: unknown,
    autosave?: boolean,
    label?: string,
  ): Promise<SaveResult>;
  /**
   * Validate an in-memory document without loading it into the engine. Returns
   * every problem (including netlist-level ones) for the editor's Problems
   * panel; the running simulation is untouched.
   */
  validateCircuit(document: unknown): Promise<LoadError[]>;

  play(hz: number): Promise<void>;
  pause(): Promise<void>;
  /**
   * Advance one tick (v1.1 semantics): one clock half-period
   * (posedge/negedge).
   */
  stepTick(): Promise<void>;
  stepCycles(n: number): Promise<void>;
  /** Rewind one full cycle to the previous checkpoint (no-op at cycle 0). */
  stepBack(): Promise<void>;
  /**
   * Pause on the first read of a value the model had to call unknown (§4.1). Off: the run
   * carries on and the `X` shows up wherever it is used. It is a *pause* — the next
   * `play`/`step` continues (frontend/src/editor/../prefs.ts `csx.pauseOnUnknown`).
   */
  setPauseOnUnknown(pause: boolean): Promise<void>;
  /**
   * Install the caller's stop conditions (contract v1.6). `stepTick`/`stepCycles`/
   * `runUntil`/`play` then stop early when one holds and report `reason: "stop"`
   * — a *stop*, not a fault, so like a breakpoint the next call carries on. An
   * empty array clears them. A bad name/literal is reported as an `error` halt.
   */
  setWatch(watch: Watch[]): Promise<void>;
  runUntil(cycle: number): Promise<void>;

  /**
   * Reset to fresh power-on state and re-apply every memory's autoload
   * image (DESIGN.md §5.2 / G6). Emits a fresh `full: true` batch.
   */
  reset(): Promise<void>;

  poke(compId: CompId, pin: string, value: WireValue): Promise<void>;
  memRead(name: string, addr: number, len: number): Promise<WireValue[]>;
  memWrite(name: string, addr: number, values: WireValue[]): Promise<void>;

  snapshot(path: string): Promise<void>;
  resume(path: string): Promise<void>;
}
