/**
 * Sim controller (FRONTEND.md U5): the glue between a `Core` (mock or real
 * Tauri adapter — same seams), the `SimStore`, and the editor document.
 *
 * Owns: event wiring (net_diffs → DiffPump → store; status/halt/timing →
 * store), command delegation, and document-side resolution (watch values,
 * halt-highlight component) using the CompId = components-array-index
 * convention (format-v2 §5).
 */

import type { Core } from "../ipc";
import type {
  CompId,
  LoadError,
  LoadResult,
  NamedComponent,
  NetId,
  SaveResult,
  Watch,
  WireIdx,
  WireValue,
} from "../ipc/types";
import { IpcEvents } from "../ipc/types";
import type { Unlisten } from "../ipc/events";
import { CircuitDocument, simulationRoot } from "../model/document";
import { canonicalJson } from "../model/historyFile";
import { pathSegmentIds } from "../model/timing";
import { isJoinEndpoint, isPinEndpoint, type CsxCircuit, type CsxEndpoint } from "../model/csx";
import { DiffPump } from "./diffPump";
import { SimStore } from "./simStore";
import { WaveformRecorder } from "./waveform";

/** Watch panel display modes (DESIGN.md §7.1). */
export type ValueMode = "unsigned" | "signed" | "hex" | "bin";

/** Pin carrying a named component's watchable value (mirrors the engine). */
const VALUE_PIN: Record<NamedComponent["kind"], string> = {
  register: "q",
  ram: "dout",
  rom: "out",
  probe: "in",
};

/** Connectivity of one wire endpoint: a pin, the wire a junction joins, or a free stop. */
function endpointKey(e: CsxEndpoint): string {
  if (isPinEndpoint(e)) return `${e.comp}.${e.pin}`;
  if (isJoinEndpoint(e)) return `#${e.join.wire}`;
  // A free end is open; its drawn coordinate is geometry, not connectivity, so
  // it is excluded from the engine fingerprint (cursor-driven redraws must not
  // trigger a reload).
  return "free";
}

/**
 * Engine-relevant fingerprint of a document: each circuit's components
 * (id/type/name/attrs) and each wire's endpoints. Geometry — component
 * positions, `rot`, wire `points`, colours — is presentational: the core
 * derives connectivity purely from component ids and pin names
 * (docs/format-v2.md §5). So dragging a part or bending a wire leaves this
 * fingerprint unchanged, and the engine must NOT be reloaded: a reload reboots
 * the sim (clocked state clears, the cycle counter returns to 0), which made
 * every layout tweak look like the circuit had reset.
 */
function netlistSignature(doc: CircuitDocument): string {
  const parts: string[] = [];
  for (const c of doc.data.circuits) {
    parts.push(`circuit ${c.name}`);
    for (const comp of c.components) {
      parts.push(` ${comp.id} ${comp.type} ${comp.name ?? ""} ${canonicalJson(comp.attrs ?? {})}`);
    }
    for (const w of c.wires) {
      parts.push(` ${endpointKey(w.a)} ${endpointKey(w.b)}`);
    }
  }
  return parts.join("\n");
}

export class SimController {
  readonly store = new SimStore();
  private readonly pump: DiffPump;
  /** Cycle-sampled trace of every net seen this run (UI_OVERHAUL §89). */
  readonly waves = new WaveformRecorder();
  private readonly unlisteners: Unlisten[] = [];
  private doc: CircuitDocument | null = null;
  /**
   * How the live document was loaded: a file path (reload from disk keeps
   * memory autoloads relative to it, §11) or null for an in-memory/untitled
   * document (reload re-encodes the editor's current JSON).
   */
  private loadedPath: string | null = null;
  /**
   * Netlist fingerprint at the last successful load (see `netlistSignature`),
   * or null when nothing is loaded. A geometry-only edit leaves it unchanged,
   * so it does not force a reload.
   */
  private loadedSig: string | null = null;
  /**
   * Netlist fingerprint of the last load that FAILED (null after a success). A
   * failed load leaves nothing loaded, and the live re-sync only ran while
   * something was — so after one failure the banner stayed up even once the
   * problem was fixed (UI_OVERHAUL §99). `needsRetry` reads this.
   */
  private failedSig: string | null = null;
  /**
   * Tail of the load chain — loads are serialized. Two overlapping loads would
   * interleave their initial full-state diff batches and both mutate the
   * store, leaving whichever finished last to win; chaining guarantees the
   * newest load also resets last, so its snapshot is the one that sticks.
   */
  private loading: Promise<boolean> = Promise.resolve(true);
  /**
   * Locally poked values (component id → hex) for parts the user drives inline
   * on the canvas: a register's stored value and an input `wiring.pin`'s driven
   * value. Both readouts come from a net that is delay-gated (updates only when
   * the engine's time advances) and can be absent when the value pin is unwired —
   * so a live poke is shown optimistically here until the next command
   * supersedes it.
   */
  private readonly pokedValues = new Map<string, string>();
  /**
   * In-progress inline value edit (component id + the text typed so far). Each
   * keystroke appends a digit and pokes immediately (no Enter); a command or
   * Escape ends the edit. Used by registers and input pins alike.
   */
  private inlineEditState: { compId: string; text: string } | null = null;
  /** Interactive simulation root (a subcircuit definition), or undefined=main. */
  private root: string | undefined;

  constructor(
    private readonly core: Core,
    /** Frame scheduler for the diff pump (rAF in the app, sync in tests). */
    schedule?: (cb: () => void) => void,
  ) {
    this.pump = new DiffPump(
      (changes, cycle, full) => this.store.applyDiffs(changes, cycle, full),
      schedule,
      // Raw batches feed the trace: pre-merge, so no cycle is ever skipped
      // between paints (waveform.ts).
      (diffs) => this.waves.recordBatch(diffs),
    );
    this.unlisteners.push(
      this.core.events.on(IpcEvents.NetDiffs, (d) => this.pump.push(d)),
      this.core.events.on(IpcEvents.SimStatus, (s) => this.store.onStatus(s)),
      this.core.events.on(IpcEvents.SimHalted, (h) => this.store.onHalted(h)),
      this.core.events.on(IpcEvents.TimingUpdate, (t) => {
        // The engine reports against the netlist it LOADED. If the editor has
        // changed structurally since then, its component indices no longer
        // describe the file; keep the table empty rather than mislabel parts.
        // (Timing events are occasional — a tick that closes a cycle, a run, a
        // pause — so the signature check is not on the play hot path.)
        if (this.doc !== null && this.isStale(this.doc)) this.store.forgetTiming();
        else this.store.onTiming(t);
      }),
    );
  }

  dispose(): void {
    for (const u of this.unlisteners) u();
  }

  /** Load the editor document into the core. Returns true on success. */
  async load(doc: CircuitDocument, root?: string): Promise<boolean> {
    this.root = root;
    return this.loadInto(
      doc,
      () => this.core.api.loadCircuit({ bytes: encode(doc.toJson()), root }),
      null,
    );
  }

  /**
   * Load a document FROM DISK into the core (File → Open in the Tauri
   * shell): the engine reads the file itself, so memory autoloads resolve
   * relative to the circuit's directory (DESIGN.md §5.2). `doc` is the
   * editor's own copy of the same file (parsed by the frontend).
   */
  async loadFromPath(doc: CircuitDocument, path: string, root?: string): Promise<boolean> {
    this.root = root;
    return this.loadInto(doc, () => this.core.api.loadCircuit({ path, root }), path);
  }

  /**
   * Load the EDITOR's current text for a document that lives at `path`
   * (contract v1.5): autoloads resolve next to the file, but the file itself —
   * which autosave may not have rewritten yet — is not read. Every re-sync of a
   * file-backed document goes through here; reading the disk copy instead is
   * what kept a fixed load error on screen in the desktop app (§100).
   */
  loadEditedAt(doc: CircuitDocument, path: string, root?: string): Promise<boolean> {
    this.root = root;
    return this.loadInto(
      doc,
      () => this.core.api.loadCircuit({ path, bytes: encode(doc.toJson()), root }),
      path,
    );
  }

  /** Load the current document with a chosen interactive root. */
  loadSheet(doc: CircuitDocument, root: string | undefined, path: string | null): Promise<boolean> {
    if (this.root === root && this.store.loaded) return Promise.resolve(true);
    return path !== null ? this.loadEditedAt(doc, path, root) : this.load(doc, root);
  }

  /** Which circuit the loaded engine treats as root. */
  currentRoot(): string | undefined {
    return this.root;
  }

  /**
   * Queue a load behind any in-flight one (see `loading`) and run it. Commands
   * and the live re-sync can both fire loads, so they must not overlap.
   */
  private loadInto(
    doc: CircuitDocument,
    invokeLoad: () => Promise<LoadResult>,
    path: string | null,
  ): Promise<boolean> {
    const previous = this.loading;
    const next = (async () => {
      await previous.catch(() => false);
      return this.performLoad(doc, invokeLoad, path);
    })();
    this.loading = next.catch(() => false);
    return next;
  }

  private async performLoad(
    doc: CircuitDocument,
    invokeLoad: () => Promise<LoadResult>,
    path: string | null,
  ): Promise<boolean> {
    const sameDocument = this.doc === doc;
    // Capture the signature BEFORE the await: the engine is loading this exact
    // snapshot. Computing it afterwards from the live document hid any edit
    // made while the load was in flight, so the edit never re-synced.
    const loadSig = netlistSignature(doc);
    // A same-document load is a root switch (main ↔ a subcircuit sheet), so its
    // last DTA report stays useful. But a same-document load after a NETLIST
    // edit describes the old design: keep the report would lend its component
    // indices to parts that no longer exist (or now mean something else).
    const keepLastTiming = sameDocument && !this.isStale(doc);
    this.doc = doc;
    this.loadedPath = path;
    this.loadedSig = null;
    this.clearPoked();
    this.pump.clear();
    // A load starts a NEW session: the engine restarts at cycle 0, so the old
    // trace describes a different run.  Keeping it would put the new cycles
    // after the old ones and make x non-monotonic — which draws a trace whose
    // signals overlap (UI_OVERHAUL §89).
    this.waves.clear();
    // Reset BEFORE the call: cores emit the initial full-state batch during
    // loadCircuit, and those diffs must land on a clean store (onLoaded
    // below must not wipe them).
    this.store.reset(keepLastTiming);
    let result: LoadResult;
    try {
      result = await invokeLoad();
    } catch (err) {
      this.store.onLoadFailed([{ kind: "other", message: String(err), circuit: doc.name }]);
      this.failedSig = loadSig;
      return false;
    }
    if (!result.ok) {
      this.store.onLoadFailed(result.errors);
      this.failedSig = loadSig;
      return false;
    }
    this.failedSig = null;
    // One wire → net map per instance path (contract v1.4). The root (`""`)
    // is the flat map the rest of the UI keys on; the nested maps let a
    // subcircuit sheet opened as a specific instance resolve its own values.
    const wireToNetByInstance = new Map<string, Map<WireIdx, NetId>>();
    for (const entry of result.net_map) {
      let m = wireToNetByInstance.get(entry.instance);
      if (m === undefined) {
        m = new Map<WireIdx, NetId>();
        wireToNetByInstance.set(entry.instance, m);
      }
      for (const w of entry.wires) m.set(w, entry.net);
    }
    const pinToNetByInstance = new Map<string, Map<string, NetId>>();
    for (const entry of result.pin_map ?? []) {
      let m = pinToNetByInstance.get(entry.instance);
      if (m === undefined) {
        m = new Map<string, NetId>();
        pinToNetByInstance.set(entry.instance, m);
      }
      m.set(`${entry.comp_id}:${entry.pin}`, entry.net);
    }
    this.store.onLoaded(
      wireToNetByInstance,
      result.named,
      pinToNetByInstance,
      result.warnings ?? [],
    );
    this.loadedSig = loadSig;
    return true;
  }

  /**
   * True when the engine's loaded snapshot no longer matches the editor's
   * netlist — something the core cares about (a part, a wire, an attribute)
   * changed since the last load. Geometry-only edits (a part dragged, a wire
   * bent) leave the netlist identical and are NOT stale, so they do not reboot
   * the simulation. `false` while nothing is loaded.
   */
  isStale(doc: CircuitDocument): boolean {
    return this.loadedSig !== null && this.loadedSig !== netlistSignature(doc);
  }

  /**
   * The last load failed and the editor's netlist has changed since: worth
   * trying again on its own, so fixing the problem (naming the pin, say) clears
   * the error without a command (UI_OVERHAUL §99).
   */
  needsRetry(doc: CircuitDocument): boolean {
    return (
      !this.store.loaded && this.failedSig !== null && this.failedSig !== netlistSignature(doc)
    );
  }

  /**
   * Bring the engine up to date with `doc`, reloading only when needed: a
   * no-op while the loaded document is current, a fresh load when nothing is
   * loaded or the editor changed since the last load. A document that came
   * from disk reloads from its path (memory autoloads stay relative to it,
   * §11); an in-memory/untitled one re-encodes its current JSON.
   *
   * Commands go through here rather than checking `store.loaded` alone: the
   * mount-time pre-load marks an empty document as loaded, so `loaded` would
   * otherwise stay true while edits pile up in the editor un-simulated.
   */
  async resync(doc: CircuitDocument): Promise<boolean> {
    if (this.store.loaded && !this.isStale(doc)) return true;
    // The editor is the truth: a file-backed document re-syncs from its CURRENT
    // text, at its path (§100) — never from the possibly stale file.
    return this.loadedPath !== null
      ? this.loadEditedAt(doc, this.loadedPath, this.root)
      : this.load(doc, this.root);
  }

  /**
   * Save through the core's canonical serializer (File → Save). The real
   * backend writes via the live session, so one is created (by loading the
   * current document) when the user saves before ever running the sim.
   */
  async save(
    doc: CircuitDocument,
    path: string,
    autosave = false,
    label?: string,
  ): Promise<SaveResult> {
    if (!this.store.loaded) {
      // Try to establish engine context (and the autoload base directory), but
      // DO NOT let a validation failure block the write. The shell saves
      // without a session, and the core drops the offending elements and
      // reports them as warnings — losing a student's draft is worse.
      await this.loadEditedAt(doc, path, this.root);
    }
    // The document now lives at `path`: remember it, so a later re-sync of a
    // file-backed document (the live edit re-sync, the waveform's load)
    // resolves memory autoloads next to the file (§11) instead of against the
    // process CWD. Without this, Save As left `loadedPath` null and every
    // re-sync after the save loaded the bytes with no base directory.
    this.loadedPath = path;
    return this.core.api.saveCircuit(path, doc.data, autosave, label);
  }

  /** Validate the live document without loading or disturbing the engine. */
  validate(doc: CircuitDocument): Promise<LoadError[]> {
    return this.core.api.validateCircuit(doc.data);
  }

  unload(): void {
    this.pump.clear();
    this.waves.clear();
    this.clearPoked();
    this.store.reset();
    this.doc = null;
    this.loadedPath = null;
    this.loadedSig = null;
    this.root = undefined;
  }

  /**
   * Engine reset (DESIGN.md §5.2): fresh power-on state; autoload images
   * re-apply. The engine answers with a `full: true` batch that repaints
   * the store, so clear first like a load.
   */
  async reset(): Promise<void> {
    this.pump.clear();
    // A trace is one run: the engine restarts at cycle 0, so keeping the old
    // samples would put cycles out of order (and mean nothing).
    this.waves.clear();
    this.clearPoked();
    this.store.resetRunState();
    await this.core.api.reset();
    // The full batch already repaints the nets; this second notification is
    // for MEMORY previews, which can only read the restored autoload image
    // after the command has finished. Without it an Inspector opened during
    // the reset raced the reload and showed the old (or blank) contents.
    this.store.touch();
  }

  // ---- commands (delegate; errors propagate to the caller's UI) ----

  play(hz: number): Promise<void> {
    this.clearPoked();
    return this.core.api.play(hz);
  }

  pause(): Promise<void> {
    return this.core.api.pause();
  }

  stepTick(): Promise<void> {
    this.clearPoked();
    return this.core.api.stepTick();
  }

  stepCycle(): Promise<void> {
    this.clearPoked();
    return this.core.api.stepCycles(1);
  }

  /** Rewind one full cycle to the previous checkpoint (when available). */
  stepBack(): Promise<void> {
    this.clearPoked();
    return this.core.api.stepBack();
  }

  runUntil(cycle: number): Promise<void> {
    this.clearPoked();
    return this.core.api.runUntil(cycle);
  }

  /**
   * Install the caller's stop conditions (contract v1.6). Set just before a
   * "run until…" so the run stops when one holds (`reason: "stop"`); an empty
   * array clears them.
   */
  setWatch(watch: Watch[]): Promise<void> {
    return this.core.api.setWatch(watch);
  }

  poke(compId: CompId, pin: string, value: WireValue): Promise<void> {
    return this.core.api.poke(compId, pin, value);
  }

  /** Record a poked value so the canvas shows it immediately. */
  rememberPoked(compId: string, hex: string): void {
    this.pokedValues.set(compId, hex);
  }

  /** The optimistic value poked into a part, if any (see `pokedValues`). */
  poked(compId: string): string | undefined {
    return this.pokedValues.get(compId);
  }

  /** Begin/continue an inline value edit (App drives the keystrokes). */
  setInlineEdit(compId: string, text: string): void {
    this.inlineEditState = { compId, text };
  }

  /** End the inline value edit (Escape/Enter or a command). */
  clearInlineEdit(): void {
    this.inlineEditState = null;
  }

  /** The in-progress inline value edit, if any. */
  inlineEdit(): { compId: string; text: string } | null {
    return this.inlineEditState;
  }

  /** Any command supersedes an optimistic poke (the readout comes from nets). */
  private clearPoked(): void {
    if (this.pokedValues.size > 0) this.pokedValues.clear();
    this.inlineEditState = null;
  }

  memRead(name: string, addr: number, len: number): Promise<WireValue[]> {
    return this.core.api.memRead(name, addr, len);
  }

  memWrite(name: string, addr: number, values: WireValue[]): Promise<void> {
    // mem_write has no event; touch so inspectors/watch refresh.
    return this.core.api.memWrite(name, addr, values).then(() => this.store.touch());
  }

  // ---- document-side resolution ----

  /** The circuit the engine is treating as its interactive root. */
  private rootCircuit(): CsxCircuit {
    const doc = this.doc;
    if (doc === null) throw new Error("no document");
    // Undefined `root` follows the engine rule: `main`, else the first circuit.
    const name = this.root ?? doc.circuit(simulationRoot(doc.circuits)).name;
    const index = doc.circuitIdxByName(name);
    return doc.circuit(index < 0 ? simulationRoot(doc.circuits) : index);
  }

  /**
   * Current value of a watch-addressable component, if its net is known.
   *
   * `value_net` (contract v1.2) is authoritative: the engine nets every pin, so
   * it covers an unwired value pin and a component inside a subcircuit. Older
   * cores — and the mock, which derives its nets from wires — fall back to
   * resolving the value pin's wire, which only reaches the root sheet.
   */
  watchValue(named: NamedComponent): WireValue | undefined {
    if (named.value_net !== undefined) return this.store.netValues.get(named.value_net);
    if (this.doc === null || this.store.wireToNet === null) return undefined;
    const root = this.rootCircuit();
    // net_map is root-circuit-only (contract v1.1): subcircuit internals
    // have no wire→net mapping to resolve against.
    if (named.circuit !== root.name) return undefined;
    const comp = root.components[named.comp_id];
    if (comp === undefined) return undefined;
    const pin = VALUE_PIN[named.kind];
    const wireIdx = root.wires.findIndex(
      (w) =>
        (isPinEndpoint(w.a) && w.a.comp === comp.id && w.a.pin === pin) ||
        (isPinEndpoint(w.b) && w.b.comp === comp.id && w.b.pin === pin),
    );
    if (wireIdx < 0) return undefined;
    const net = this.store.wireToNet.get(wireIdx);
    return net === undefined ? undefined : this.store.netValues.get(net);
  }

  /** Component to highlight for the current halt, if identifiable. */
  haltHighlight(): CompId | null {
    const halted = this.store.halted;
    if (halted === null || this.doc === null) return null;
    // Convention (contract v1.1, docs/ipc.md §5): details starts with
    // `comp <CompId> pin "<pin>":` for component-attributable halts; the id
    // is root-sheet document-order (subcircuit culprits report their
    // enclosing instance).
    const byId = /comp (\d+)/.exec(halted.details);
    if (byId !== null) {
      const idx = Number(byId[1]);
      if (this.rootCircuit().components[idx] !== undefined) return idx;
    }
    const byName = this.store.named.find((n) => halted.details.includes(n.name));
    return byName !== undefined ? byName.comp_id : null;
  }

  /**
   * Observed settle time of the longest critical path (ns) — the *measured*
   * number beside a part's design cost (UI_OVERHAUL §74). Null when the path is
   * not on the viewed sheet, the same contract v1.1 filter `topPathIds` applies.
   */
  topPathDelay(sheetName?: string): number | null {
    const timing = this.store.timing;
    if (timing === null || this.doc === null) return null;
    const top = timing.paths[0];
    if (top === undefined) return null;
    const name = sheetName ?? this.rootCircuit().name;
    return top.segments.some((s) => s.circuit === name && s.comps.length > 0) ? top.delay_ns : null;
  }

  /**
   * The longest observed critical path as document comp ids, for the viewed
   * sheet only (contract v1.1 filter). A path that crosses circuits contributes
   * the run(s) that live on this sheet.
   */
  topPathIds(sheetName?: string): string[] | null {
    const timing = this.store.timing;
    if (timing === null || this.doc === null) return null;
    const top = timing.paths[0];
    if (top === undefined) return null;
    const name = sheetName ?? this.rootCircuit().name;
    const idx = this.doc.circuitIdxByName(name);
    if (idx < 0) return null; // stale sheet name (e.g. mid-open)
    return pathSegmentIds(this.doc, idx, top);
  }
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Format a 4-state value for the watch panel. X anywhere dominates (per-bit
 * rendering is a U6 refinement); all-Z shows as Z.
 */
/**
 * Format a 4-state value for a readout. X anywhere dominates (per-bit
 * rendering is a U6 refinement); all-Z shows as Z. `bits` is the pin's
 * declared width when the caller knows it: signed conversion must use that, not
 * the hex digit count, because a 1-, 5-, or 12-bit value pads to whole nibbles
 * and would otherwise read as the wrong sign/magnitude.
 */
export function formatValue(val: WireValue | undefined, mode: ValueMode, bits?: number): string {
  if (val === undefined) return "—";
  if (val.x !== "" && BigInt(`0x${val.x}`) !== 0n) return "X";
  if (val.z !== "" && BigInt(`0x${val.z}`) !== 0n) {
    const v = val.v === "" ? 0n : BigInt(`0x${val.v}`);
    if (v === 0n) return "Z";
  }
  const v = val.v === "" ? 0n : BigInt(`0x${val.v}`);
  const width = BigInt(Math.min(32, Math.max(1, bits ?? val.v.length * 4)));
  switch (mode) {
    case "hex":
      return `0x${val.v === "" ? "0" : val.v}`;
    case "bin":
      return `0b${v.toString(2)}`;
    case "unsigned":
      return v.toString(10);
    case "signed": {
      const top = 1n << (width - 1n);
      const signed = (v & top) !== 0n ? v - (1n << width) : v;
      return signed.toString(10);
    }
  }
}
