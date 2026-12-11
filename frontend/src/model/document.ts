import {
  CSX_FORMAT,
  CSX_VERSION,
  DEFAULT_DELAY_TABLE,
  DEFAULT_NOTICE,
  isFreeEndpoint,
  isJoinEndpoint,
  isPinEndpoint,
  wireSegmentCount,
  type CsxCircuit,
  type CsxComponent,
  type CsxDocument,
  type CsxEndpoint,
  type CsxWire,
  type Rotation,
} from "./csx";
import { UndoHistory, type Command, type HistoryEvent } from "./history";
import { canonicalJson } from "./historyFile";
import { migrateNamedWiresToTunnels } from "./tunnelMigration";
import {
  normalizeTunnelLabel,
  regenerateAllTunnelGroups,
  regenerateTunnelGroup,
  tunnelLabel,
  turnTunnelGroupPlain as plainTunnelGroup,
  wireNetToTunnel,
  type PinPos,
} from "../editor/tunnels";

/**
 * The editor's circuit document (FRONTEND.md U2) — a mutable, undoable
 * holder of a `.csx` document.
 *
 * Invariants maintained by every op:
 *  - wire endpoints resolve: pins name existing components; joins name an
 *    existing wire and a valid segment; free ends carry an open coordinate
 *    (DESIGN.md §5.2). Join–join bridges are valid;
 *  - deleting wires cascades to junction dependents, and survivors' join
 *    indices are renumbered (wire identity = array index);
 *  - component ids are unique per circuit;
 *  - entries are NEVER mutated in place — ops replace array entries, so
 *    history snapshots (shared by reference) stay valid. This is what
 *    makes undo both cheap and correct.
 */

/** Ops that produce a new document state are applied as snapshot commands. */
class SnapshotCmd implements Command {
  constructor(
    readonly label: string,
    readonly coalesceKey: string | undefined,
    private readonly before: CsxCircuit[],
    private after: CsxCircuit[], // mutable: drag coalescing advances it
  ) {}

  apply(doc: CircuitDocument): void {
    doc.replaceCircuits(this.after);
  }

  revert(doc: CircuitDocument): void {
    doc.replaceCircuits(this.before);
  }

  mergeWith(next: Command): void {
    this.after = (next as SnapshotCmd).after;
  }
}

/**
 * Which circuit the engine simulates, mirroring `csim_core::netlist::root_circuit`:
 * the circuit named `main` when present, else the first. The root is the
 * simulation's top level, so it can never be instantiated as a subcircuit — the
 * palette, the Inspector's target picker and the validator all exclude it.
 */
export function simulationRoot(circuits: readonly { name: string }[]): number {
  if (circuits.length === 0) return -1;
  const named = circuits.findIndex((c) => c.name === "main");
  return named >= 0 ? named : 0;
}

export interface ComponentInit {
  type: string;
  pos: [number, number];
  rot?: CsxComponent["rot"];
  name?: string;
  attrs?: Record<string, unknown>;
}

export interface WireInit {
  a: CsxEndpoint;
  b: CsxEndpoint;
  points: [number, number][];
  /** v12-only named-wire label; v13 migrates it to a `wiring.tunnel` port. */
  name?: string;
  /** User-chosen midpoints (format v10); see [`CsxWire.midpoints`]. */
  midpoints?: [number, number][];
  /** Corner-flip preference (format v11); see [`CsxWire.flip`]. */
  flip?: boolean;
}

export class CircuitDocument {
  private readonly history = new UndoHistory();
  private _dirty = false;
  private _revision = 0;
  /** The loader salvaged an invalid self-joining wire; save to persist it. */
  repairedOnLoad = false;

  private constructor(public data: CsxDocument) {
    this.history.onEvent = (e) => this.onHistoryEvent?.(e);
  }

  /** Coarse edit-event stream — the post-MVP provenance journal hook (DESIGN.md §10). */
  onHistoryEvent?: (e: HistoryEvent) => void;

  /**
   * Editor-injected pin knowledge: given a component, return its current
   * pin names. The model treats pin names as opaque (Backend owns
   * semantics); the editor layer sets this so `updateComponent` can prune
   * wires whose pins disappear after a type/attr change.
   */
  pinResolver?: (comp: CsxComponent) => string[];

  /**
   * Editor-injected pin geometry: world position + outward facing of a
   * named pin (editor/layout.compLayout). Set by the editor so rotation
   * can re-anchor glued wire ends and re-stub them along the new facing.
   * Without it, rotation leaves wire geometry untouched.
   */
  pinGeometry?: (
    comp: CsxComponent,
    pin: string,
    /** Layout to resolve against; defaults to the document's current circuits. */
    circuits?: readonly CsxCircuit[],
  ) => { pos: [number, number]; facing: Rotation } | null;

  /**
   * Editor-injected whole-wire re-router: regenerate a wire's polyline from its
   * endpoints (editor/reroute.ts). Rotation uses it so bends do not accumulate;
   * a null result falls back to the geometry-repair pass. Without it, rotation
   * only repairs the existing route.
   */
  rerouteWire?: (
    wire: CsxWire,
    circuit: CsxCircuit,
    circuits: readonly CsxCircuit[],
  ) => [number, number][] | null;

  static create(name = "untitled"): CircuitDocument {
    return new CircuitDocument({
      format: CSX_FORMAT,
      version: CSX_VERSION,
      name,
      notice: DEFAULT_NOTICE,
      settings: { clockHz: 1, delayTable: DEFAULT_DELAY_TABLE },
      circuits: [{ name: "main", components: [], wires: [] }],
    });
  }

  /** Wrap existing data WITHOUT validating structure (backend validation is authoritative). */
  static fromData(data: CsxDocument): CircuitDocument {
    return new CircuitDocument(data);
  }

  static fromJson(text: string): CircuitDocument {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("malformed .csx: expected a JSON object");
    }
    const data = parsed as CsxDocument;
    if (data.format !== CSX_FORMAT) {
      throw new Error(`not a CircuitSim++ file (format=${JSON.stringify(data.format)})`);
    }
    if (!Array.isArray(data.circuits)) {
      throw new Error("malformed .csx: circuits is not an array");
    }
    for (const circuit of data.circuits) {
      if (
        circuit === null ||
        typeof circuit !== "object" ||
        !Array.isArray(circuit.components) ||
        !Array.isArray(circuit.wires)
      ) {
        throw new Error("malformed .csx: a circuit's components/wires is not an array");
      }
    }
    migrate(data);
    if (data.version !== CSX_VERSION) {
      throw new Error(`unsupported .csx version ${JSON.stringify(data.version)}`);
    }
    migratePinTerminals(data);
    const repaired = repairSelfJoins(data);
    const document = new CircuitDocument(data);
    document.repairedOnLoad = repaired;
    return document;
  }

  /** Test/debug serialization; saving goes through the backend's canonical serializer. */
  toJson(): string {
    return JSON.stringify(this.data, null, 2);
  }

  /**
   * Adopt the exact document a successful save wrote. The save path repairs or
   * drops invalid elements, so the in-memory document can differ from the file;
   * replacing the data here keeps the canvas and the file in step. Undo history
   * is cleared because its snapshots describe the pre-repair document (the file
   * was just written, so the safe state is the one on disk). Returns true when
   * the circuits actually changed.
   */
  adoptSavedData(next: CsxDocument): boolean {
    // Compare structurally: the backend's canonical serializer may order keys
    // differently from the in-memory objects even when the circuits are equal.
    if (canonicalJson(this.data.circuits) === canonicalJson(next.circuits)) {
      // Same design (a clean save only re-stamped the notice/signature): keep
      // undo history and the live selection untouched.
      this.data = next;
      return false;
    }
    this.data = next;
    this.history.clear();
    this._revision++;
    this._dirty = false;
    return true;
  }

  get name(): string {
    return this.data.name;
  }

  /**
   * Rename the document (the `.csx` `name` field). The FILE's name comes from
   * its path; this keeps the two in step when naming a new document or saving
   * under a new name (§38). Marks the document dirty — the JSON changed.
   */
  rename(name: string): void {
    const clean = name.trim();
    if (clean === "" || clean === this.data.name) return;
    this.data.name = clean;
    this._dirty = true;
    this._revision++;
  }

  get revision(): number {
    return this._revision;
  }

  get dirty(): boolean {
    return this._dirty;
  }

  /** Called after a successful save. */
  markClean(): void {
    this._dirty = false;
  }

  /**
   * Called after a successful save of `revision` (the revision that was
   * serialized). If an edit landed while the write was in flight, the bytes on
   * disk do NOT include it, so the document must stay dirty; returns whether
   * the save still describes the live document.
   */
  markCleanIfUnchanged(revision: number): boolean {
    if (this._revision !== revision) return false;
    this._dirty = false;
    return true;
  }

  /**
   * Mark the document unsaved without a structural change — used when an
   * imported/restored document must be protected by autosave and the
   * unsaved-changes prompt (e.g. restoring a crash-recovery copy).
   */
  markDirty(): void {
    this._dirty = true;
    this._revision++;
  }

  /** Drop undo/redo stacks (e.g. after loading a document from disk). */
  clearHistory(): void {
    this.history.clear();
  }

  get canUndo(): boolean {
    return this.history.canUndo;
  }

  get canRedo(): boolean {
    return this.history.canRedo;
  }

  get historyDepth(): number {
    return this.history.depth;
  }

  peekUndoLabel(): string | null {
    return this.history.peekUndoLabel();
  }

  peekRedoLabel(): string | null {
    return this.history.peekRedoLabel();
  }

  undo(): boolean {
    const ok = this.history.undo(this);
    if (ok) this.touch();
    return ok;
  }

  redo(): boolean {
    const ok = this.history.redo(this);
    if (ok) this.touch();
    return ok;
  }

  // ---- circuit access ----

  get circuits(): readonly CsxCircuit[] {
    return this.data.circuits;
  }

  circuit(idx: number): CsxCircuit {
    const c = this.data.circuits[idx];
    if (c === undefined) {
      throw new RangeError(`no circuit at index ${idx} (have ${this.data.circuits.length})`);
    }
    return c;
  }

  circuitIdxByName(name: string): number {
    return this.data.circuits.findIndex((c) => c.name === name);
  }

  // ---- ops (each is one undoable command) ----

  addCircuit(name: string): number {
    this.assertCircuitNameFree(name);
    this.exec(`add circuit "${name}"`, undefined, [
      ...this.data.circuits,
      { name, components: [], wires: [] },
    ]);
    return this.data.circuits.length - 1;
  }

  /**
   * Rename a circuit (its sheet). This is a **definition** rename: every
   * `subcircuit` instance addresses its target by name (`attrs.circuit`), so the
   * instances across the whole document are retargeted in the same undo step.
   * Without this, renaming a sheet left every instance pointing at the old name
   * and the file failed to load ("subcircuit references unknown circuit ...").
   */
  renameCircuit(idx: number, name: string): void {
    const c = this.circuit(idx);
    if (c.name === name) return;
    this.assertCircuitNameFree(name);
    const from = c.name;
    const circuits = this.data.circuits.map((circ, i) => {
      if (i === idx) return { ...circ, name };
      if (
        !circ.components.some((comp) => comp.type === "subcircuit" && comp.attrs?.circuit === from)
      ) {
        return circ;
      }
      const components = circ.components.map((comp) =>
        comp.type === "subcircuit" && comp.attrs?.circuit === from
          ? { ...comp, attrs: { ...(comp.attrs ?? {}), circuit: name } }
          : comp,
      );
      return { ...circ, components };
    });
    this.exec(`rename circuit to "${name}"`, undefined, circuits);
  }

  /**
   * Delete a circuit (a sheet). Guarded: the last circuit cannot be removed,
   * and a circuit still instantiated by a `subcircuit` component elsewhere is
   * refused — the reference would dangle (the engine would report it at
   * load). Undoable like every other op.
   */
  removeCircuit(idx: number): void {
    const c = this.circuit(idx);
    if (this.data.circuits.length <= 1) {
      throw new Error("a document needs at least one circuit");
    }
    const referenced = this.data.circuits.some((other) =>
      other.components.some((comp) => comp.type === "subcircuit" && comp.attrs?.circuit === c.name),
    );
    if (referenced) {
      throw new Error(`"${c.name}" is still instantiated — delete its instances first`);
    }
    this.exec(
      `delete circuit "${c.name}"`,
      undefined,
      this.data.circuits.filter((_, i) => i !== idx),
    );
  }

  /** Place a component; returns its allocated id. */
  addComponent(circuitIdx: number, init: ComponentInit, coalesceKey?: string): string {
    const c = this.circuit(circuitIdx);
    const id = allocComponentId(c);
    // A `wiring.pin` MUST be named (it is the subcircuit interface, and an unnamed
    // one fails the whole load), so a new pin arrives named — `in0`, `out0`, … —
    // instead of arriving broken and asking to be fixed (UI_OVERHAUL §99).
    if (init.type === "wiring.pin" && (init.name === undefined || init.name === "")) {
      init = { ...init, name: freePinName(c, init.attrs?.isOutput === true) };
    }
    if (init.type === "wiring.tunnel") {
      const attrs = { ...(init.attrs ?? {}) };
      const label = normalizeTunnelLabel(attrs.label);
      if (label === "") delete attrs.label;
      else attrs.label = label;
      init = { ...init, attrs };
    }
    const comp: CsxComponent = {
      id,
      type: init.type,
      pos: init.pos,
      ...(init.rot !== undefined && { rot: init.rot }),
      ...(init.name !== undefined && { name: init.name }),
      ...(init.attrs !== undefined && { attrs: init.attrs }),
    };
    let next: CsxCircuit = { ...c, components: [...c.components, comp] };
    const tunnel = tunnelLabel(comp);
    if (tunnel !== "") {
      next = regenerateTunnelGroup(next, tunnel, this.tunnelPinGeometry());
    }
    this.exec(`place ${init.type}`, coalesceKey, this.replaceCircuit(circuitIdx, next));
    return id;
  }

  /**
   * Drag a component by `delta`: its pos moves and the ENDPOINT-ADJACENT
   * points of wires glued to its pins translate with it (wires stay
   * attached — endpoints reference pins by id, and the polyline's first/
   * last point tracks the pin). Consecutive moves of the same component
   * coalesce into one undo step (one drag = one undo).
   */
  moveComponent(circuitIdx: number, id: string, delta: { x: number; y: number }): void {
    this.moveComponents(circuitIdx, new Set([id]), delta);
  }

  /**
   * Drag a SET of components as ONE undoable command (multi-select drag).
   * Consecutive moves of the same set coalesce (one drag = one undo).
   *
   * A live drag moves only the PARTS (`moveWires: false`); the wires follow
   * once, when the gesture is released (`moveParts: false, moveWires: true`).
   * That keeps a drag from re-routing/reconnecting the whole fan-out on every
   * intermediate grid step — the wires settle only when the part has actually
   * finished moving. Callers that aren't a live gesture (paste, rotation, a
   * direct model move) use the defaults and move both together.
   */
  moveComponents(
    circuitIdx: number,
    ids: ReadonlySet<string>,
    delta: { x: number; y: number },
    options: { moveParts?: boolean; moveWires?: boolean } = {},
  ): void {
    const moveParts = options.moveParts ?? true;
    const moveWires = options.moveWires ?? true;
    if (ids.size === 0 || (!moveParts && !moveWires)) return;
    if (moveParts && moveWires && delta.x === 0 && delta.y === 0) return;
    const c = this.circuit(circuitIdx);
    for (const id of ids) {
      if (!c.components.some((x) => x.id === id)) {
        throw new Error(`no component "${id}" in circuit "${c.name}"`);
      }
    }
    const components = moveParts
      ? c.components.map((x) =>
          ids.has(x.id)
            ? { ...x, pos: [x.pos[0] + delta.x, x.pos[1] + delta.y] as [number, number] }
            : x,
        )
      : c.components;
    const movedWires: number[] = [];
    const wiresMoved = !moveWires
      ? c.wires
      : c.wires.map((w, i) => {
          const glueA = isPinEndpoint(w.a) && ids.has(w.a.comp);
          const glueB = isPinEndpoint(w.b) && ids.has(w.b.comp);
          if (!glueA && !glueB) return w;
          movedWires.push(i);
          // Both ends are PINS of dragged parts: the wire is the same shape somewhere
          // else, so it translates WHOLE — interior bends included. Moving only the
          // endpoints turned a Z-route into a skew (UI_OVERHAUL §81).
          if (glueA && glueB) {
            return filterMidpoints({
              ...w,
              points: w.points.map((p) => [p[0] + delta.x, p[1] + delta.y] as [number, number]),
              ...(w.midpoints !== undefined && {
                midpoints: w.midpoints.map(
                  (m) => [m[0] + delta.x, m[1] + delta.y] as [number, number],
                ),
              }),
            });
          }
          // Otherwise a JOINED end travels with the drag exactly as a pin end does: a
          // junction belongs to the cluster, so it must not stay behind. The
          // re-seating pass below then puts it back exactly on its parent's segment —
          // a no-op when the parent came along, a slide along the parent when it did
          // not. (A wire always has at least one pin end, so at most one end is a
          // join.)
          const joinA = isJoinEndpoint(w.a);
          const joinB = isJoinEndpoint(w.b);
          // The end segment's axis BEFORE the move: after translating the endpoint,
          // that segment may turn diagonal — repairEnd() slides the adjacent bend so
          // the wire keeps leaving the pin orthogonally ("routes stretch", never skew).
          const axisA =
            glueA && w.points.length >= 2 ? segmentAxis(w.points[0], w.points[1]) : null;
          const axisB =
            glueB && w.points.length >= 2
              ? segmentAxis(w.points[w.points.length - 1], w.points[w.points.length - 2])
              : null;
          let points = w.points.map((p, i) => {
            const moving =
              (i === 0 && (glueA || joinA)) || (i === w.points.length - 1 && (glueB || joinB));
            return moving ? ([p[0] + delta.x, p[1] + delta.y] as [number, number]) : p;
          });
          if (glueA && !glueB) points = repairEnd(points, "a", axisA);
          if (glueB && !glueA) points = repairEnd(points, "b", axisB);
          return { ...w, points };
        });
    let wires = wiresMoved;
    if (moveWires) {
      // Moved parents stretch their junction children's targets with them.
      wires = reprojectJunctionDependents(wires);
      // A partial move can slide an interior bend; drop any midpoint no longer on
      // the resulting path (whole-wire translations keep theirs, offset above).
      wires = wires.map(filterMidpoints);
    }
    // Moving a tunnel port moves its generated link anchor; rebuild only the
    // groups whose ports actually moved — on the final wire pass, never on the
    // intermediate part-only steps.
    let next: CsxCircuit = { ...c, components, wires };
    if (moveWires) {
      const labels = new Set<string>();
      for (const id of ids) {
        const comp = components.find((x) => x.id === id);
        const label = comp === undefined ? "" : tunnelLabel(comp);
        if (label !== "") labels.add(label);
      }
      const geom = this.tunnelPinGeometry();
      for (const label of labels) next = regenerateTunnelGroup(next, label, geom);
    }
    const key = `move:${circuitIdx}:${[...ids].sort().join(",")}`;
    const label = ids.size === 1 ? `move ${[...ids][0]}` : `move ${ids.size} components`;
    this.exec(label, key, this.replaceCircuit(circuitIdx, next));
  }

  /** Cycle rotation for a set of components as one command (ccw = reverse). */
  rotateComponents(circuitIdx: number, ids: ReadonlySet<string>, ccw = false): void {
    if (ids.size === 0) return;
    this.applyRotation(circuitIdx, ids, ccw ? prevRot : nextRot, "rotate");
  }

  /**
   * Rotate a multi-part selection as a GROUP: every selected body turns about
   * the group pivot and moves with it, and wires wholly inside the selection
   * turn too. That is what makes "rotate the block" behave like turning the
   * paper, instead of spinning each symbol in place and re-routing around it.
   *
   * `sizes` is the editor's unrotated body size per component (needed to place
   * the rotated rect around the turned centre). Parts outside the selection,
   * and wires with only one selected end, are re-anchored/re-routed exactly as
   * a single-part rotation does.
   */
  rotateGroup(
    circuitIdx: number,
    ids: ReadonlySet<string>,
    pivot: { x: number; y: number },
    sizes: ReadonlyMap<string, { w: number; h: number }>,
    ccw = false,
  ): void {
    if (ids.size === 0) return;
    const c = this.circuit(circuitIdx);
    const map = ccw ? prevRot : nextRot;
    // Screen coordinates are y-down: E→S is a VISUAL clockwise turn, so a
    // left-of-pivot point moves UP. Derive both branches from the same matrix
    // as layout.ts's S/N cases rather than by intuition.
    const turn = (p: { x: number; y: number }): { x: number; y: number } =>
      ccw
        ? { x: pivot.x + (p.y - pivot.y), y: pivot.y - (p.x - pivot.x) }
        : { x: pivot.x - (p.y - pivot.y), y: pivot.y + (p.x - pivot.x) };
    const isTurned = (rot: CsxComponent["rot"]): boolean => rot === "N" || rot === "S";
    const components = c.components.map((comp) => {
      if (!ids.has(comp.id)) return comp;
      const newRot = map(comp.rot);
      const size = sizes.get(comp.id);
      if (size === undefined) return { ...comp, rot: newRot };
      const oldTurned = isTurned(comp.rot ?? "E");
      const oldW = oldTurned ? size.h : size.w;
      const oldH = oldTurned ? size.w : size.h;
      const center = turn({ x: comp.pos[0] + oldW / 2, y: comp.pos[1] + oldH / 2 });
      const newTurned = isTurned(newRot);
      const newW = newTurned ? size.h : size.w;
      const newH = newTurned ? size.w : size.h;
      return {
        ...comp,
        rot: newRot,
        pos: [Math.round(center.x - newW / 2), Math.round(center.y - newH / 2)] as [number, number],
      };
    });
    const byId = new Map(components.map((x) => [x.id, x]));
    const updated: CsxCircuit = { ...c, components };
    const updatedCircuits = this.data.circuits.map((cc, i) => (i === circuitIdx ? updated : cc));
    const internal = new Set<number>();
    let wires = c.wires.map((w, i) => {
      // A wire between two selected pins turns with the block; its own
      // polyline and planted bends rotate rigidly.
      const bothSelected =
        isPinEndpoint(w.a) && isPinEndpoint(w.b) && ids.has(w.a.comp) && ids.has(w.b.comp);
      if (!bothSelected) return w;
      internal.add(i);
      const points = w.points.map((p) => {
        const q = turn({ x: p[0], y: p[1] });
        return [q.x, q.y] as [number, number];
      });
      const midpoints = w.midpoints?.map((p) => {
        const q = turn({ x: p[0], y: p[1] });
        return [q.x, q.y] as [number, number];
      });
      return { ...w, points, ...(midpoints !== undefined && { midpoints }) };
    });
    if (internal.size > 0) {
      // Body rects round back onto the grid after the turn, so a rigidly
      // rotated endpoint can be a fraction away from the pin it names. Re-seat
      // those endpoints against the FINAL pin geometry, keeping the polyline.
      if (this.pinGeometry !== undefined) {
        const geom = this.pinGeometry;
        const resolve = (comp: CsxComponent, pin: string) => geom(comp, pin, updatedCircuits);
        wires = wires.map((w, i) => (internal.has(i) ? followWire(w, ids, byId, resolve) : w));
      }
      wires = repairJunctionGeometry(wires);
    }
    // Reroute against the ROTATED parent wires, not the pre-turn circuit: a
    // branch joining a parent inside the block would otherwise be routed toward
    // the old hub/parent geometry.
    const rotatedCircuit: CsxCircuit = { ...updated, wires };
    const rotatedCircuits = this.data.circuits.map((cc, i) =>
      i === circuitIdx ? rotatedCircuit : cc,
    );
    wires = this.followWithReroute(wires, ids, byId, rotatedCircuit, rotatedCircuits, internal);
    let next: CsxCircuit = { ...c, components, wires };
    // A rotated tunnel port moves its group's generated hub too; rebuilding the
    // affected groups keeps the backbone/joins valid, exactly as a move does.
    next = regenerateAllTunnelGroups(next, this.tunnelPinGeometry());
    const repaired = repairJunctionGeometry(next.wires);
    if (repaired !== next.wires) next = { ...next, wires: repaired };
    const label = `rotate ${ids.size} components`;
    this.exec(label, undefined, this.replaceCircuit(circuitIdx, next));
  }

  /**
   * Point a set of components at an ABSOLUTE facing (arrow keys, §22): the
   * arrow that matches the direction makes the part face that way, whatever it
   * faced before. No-op when they already face that way.
   */
  setRotation(circuitIdx: number, ids: ReadonlySet<string>, rot: CsxComponent["rot"]): void {
    if (ids.size === 0) return;
    const c = this.circuit(circuitIdx);
    const already = [...ids].every(
      (id) => (c.components.find((x) => x.id === id)?.rot ?? "E") === rot,
    );
    if (already) return;
    this.applyRotation(circuitIdx, ids, () => rot, `face ${rot ?? "E"}`);
  }

  /** Shared rotation op: remap each selected part's rotation, fix its wires. */
  private applyRotation(
    circuitIdx: number,
    ids: ReadonlySet<string>,
    map: (rot: CsxComponent["rot"]) => CsxComponent["rot"],
    verb: string,
  ): void {
    const c = this.circuit(circuitIdx);
    const components = c.components.map((x) => (ids.has(x.id) ? rotatedComponent(x, map) : x));
    // Pins rotate about the body center: wires glued to a rotated component
    // must follow. Prefer a WHOLE-WIRE re-route (regenerate from the new pin
    // geometry) so bends do not accumulate; fall back to the repair pass when no
    // re-router is injected or an endpoint can't be resolved.
    const byId = new Map(components.map((x) => [x.id, x]));
    const updated: CsxCircuit = { ...c, components };
    const updatedCircuits = this.data.circuits.map((cc, i) => (i === circuitIdx ? updated : cc));
    const wires = this.followWithReroute(c.wires, ids, byId, updated, updatedCircuits);
    const label = ids.size === 1 ? `${verb} ${[...ids][0]}` : `${verb} ${ids.size} components`;
    // Rotation is visual only: a pin's `isOutput` is unchanged, so a subcircuit
    // instance's port side does not move. Direction changes go through the
    // Inspector's "Output" toggle, which calls `updateComponent` and re-anchors
    // the parent sheets there.
    this.exec(label, undefined, this.replaceCircuit(circuitIdx, { ...c, components, wires }));
  }

  /**
   * Re-attach every wire end glued to a pin of `ids`, against `byId`'s CURRENT
   * layout, then re-seat the junction children of any wire that actually moved.
   * Wraps the editor's `pinGeometry`; without it geometry stays untouched.
   *
   * Callers: rotation (pins swing about the body centre) and `updateComponent`
   * (an attrs edit can RESIZE a part — a constant's body grows to fit a wide
   * value, taking its edge-mounted `out` pin with it) and load (§56's healing
   * of a file whose wire ends were written against older symbol sizes).
   */
  private followGeometry(
    wires: CsxWire[],
    ids: ReadonlySet<string>,
    byId: ReadonlyMap<string, CsxComponent>,
    circuits?: readonly CsxCircuit[],
  ): CsxWire[] {
    const geom = this.pinGeometry;
    if (geom === undefined) return wires;
    // A definition edit re-anchors parent instances against the NEW circuits;
    // the injected geometry otherwise resolves against the (still-old) document.
    const resolve = (comp: CsxComponent, pin: string) => geom(comp, pin, circuits);
    const moved: number[] = [];
    let next = wires.map((w, i) => {
      const followed = followWire(w, ids, byId, resolve);
      if (!samePoints(followed.points, w.points)) moved.push(i);
      return followed;
    });
    next = reprojectJunctionDependents(next);
    return next;
  }

  /**
   * Like [`followGeometry`], but for a wire glued to a rotated part it first
   * tries the injected whole-wire re-router (`rerouteWire`) — regenerating the
   * route from the new pin geometry so bends do not pile up over repeated
   * rotations. Any wire the re-router can't handle (or when none is injected)
   * falls back to the repair pass.
   */
  private followWithReroute(
    wires: CsxWire[],
    ids: ReadonlySet<string>,
    byId: ReadonlyMap<string, CsxComponent>,
    circuit: CsxCircuit,
    circuits: readonly CsxCircuit[],
    /** Wires already transformed rigidly (a group rotation); leave them alone. */
    skip: ReadonlySet<number> = new Set(),
  ): CsxWire[] {
    const geom = this.pinGeometry;
    const reroute = this.rerouteWire;
    if (geom === undefined) return wires;
    const resolve = (comp: CsxComponent, pin: string) => geom(comp, pin, circuits);
    const moved: number[] = [];
    let next = wires.map((w, i) => {
      if (skip.has(i)) return w;
      const glued =
        (isPinEndpoint(w.a) && ids.has(w.a.comp)) || (isPinEndpoint(w.b) && ids.has(w.b.comp));
      if (glued && reroute !== undefined) {
        const routed = reroute(w, circuit, circuits);
        if (routed !== null && routed.length >= 2) {
          if (!samePoints(routed, w.points)) moved.push(i);
          return { ...w, points: routed.map((p) => [p[0], p[1]] as [number, number]) };
        }
      }
      const followed = followWire(w, ids, byId, resolve);
      if (!samePoints(followed.points, w.points)) moved.push(i);
      return followed;
    });
    next = reprojectJunctionDependents(next);
    return next;
  }

  /**
   * Load-time healing for wire geometry: wires are drawn on the whole grid, so
   * free endpoints and interior bends written by an older build (which allowed
   * half steps) are rounded onto it. Pin endpoints are left to
   * [`normalizePinEnds`], which knows their exact lattice positions.
   */
  normalizeWireGrid(): void {
    const roundPoint = (p: [number, number]): [number, number] => [
      Math.round(p[0]),
      Math.round(p[1]),
    ];
    let changed = false;
    const circuits = this.data.circuits.map((c) => {
      let circuitChanged = false;
      const wires = c.wires.map((w) => {
        const last = w.points.length - 1;
        let wireChanged = false;
        const points = w.points.map((p, i) => {
          const atPin = (i === 0 && isPinEndpoint(w.a)) || (i === last && isPinEndpoint(w.b));
          if (atPin) return p;
          const q = roundPoint(p);
          if (q[0] !== p[0] || q[1] !== p[1]) wireChanged = true;
          return q;
        });
        let midpoints = w.midpoints;
        if (midpoints !== undefined) {
          const rounded = midpoints.map(roundPoint);
          if (rounded.some((p, i) => p[0] !== midpoints![i][0] || p[1] !== midpoints![i][1])) {
            wireChanged = true;
            midpoints = rounded;
          }
        }
        // Free endpoints carry their own coordinate; keep them in step with the
        // drawn polyline too (otherwise a stale half-step endpoint survives a
        // save/load even though the points were already rounded).
        let a = w.a;
        let b = w.b;
        if (isFreeEndpoint(a) && points.length > 0) {
          const p = points[0];
          if (p[0] !== a.free[0] || p[1] !== a.free[1]) {
            a = { free: [p[0], p[1]] };
            wireChanged = true;
          }
        }
        if (isFreeEndpoint(b) && points.length > 0) {
          const p = points[points.length - 1];
          if (p[0] !== b.free[0] || p[1] !== b.free[1]) {
            b = { free: [p[0], p[1]] };
            wireChanged = true;
          }
        }
        if (wireChanged) {
          circuitChanged = true;
          return { ...w, a, b, points, ...(midpoints !== undefined && { midpoints }) };
        }
        // Points and midpoints may already be integral but a free endpoint stale.
        if (a !== w.a || b !== w.b) {
          circuitChanged = true;
          return { ...w, a, b };
        }
        return w;
      });
      if (!circuitChanged) return c;
      changed = true;
      return { ...c, wires };
    });
    if (changed) this.replaceCircuits(circuits);
  }

  /**
   * Load-time healing for segment picking: a junction that meets a parent in
   * the middle of a drawn segment gets that meeting point as a real vertex.
   * Then selecting a piece of the parent stops at the branch, instead of
   * spanning across it. Geometry only — no wire is split, no net changes.
   */
  normalizeJunctionVertices(): void {
    let changed = false;
    const circuits = this.data.circuits.map((c) => {
      const wires = insertJunctionVertices(c.wires);
      if (wires === c.wires) return c;
      changed = true;
      return { ...c, wires };
    });
    if (changed) this.replaceCircuits(circuits);
  }

  /**
   * Resolve every pin end in every circuit against the CURRENT layout, and save
   * nothing: no undo entry, no dirty flag. A wire end that names a pin IS at
   * that pin (the model's own promise); a file can name a pin whose body has
   * since been sized differently — a hand-authored one, a converted one, or one
   * this app wrote before a symbol grew (§56). Nothing moves unless a point was
   * actually stale, so this is the identity on a file already in step.
   *
   * The editor calls it once per load, which is why it writes through
   * `replaceCircuits` rather than `exec`: the loaded document has no history yet
   * and must not read as unsaved.
   */
  normalizePinEnds(): void {
    if (this.pinGeometry === undefined) return;
    let changed = false;
    const circuits = this.data.circuits.map((c) => {
      const byId = new Map(c.components.map((x) => [x.id, x]));
      const wires = this.followGeometry(c.wires, new Set(byId.keys()), byId);
      if (!changed && !sameWireList(wires, c.wires)) changed = true;
      return wires === c.wires ? c : { ...c, wires };
    });
    if (changed) this.replaceCircuits(circuits);
  }

  /** Delete a selection (components + their wires + selected wires) as ONE command. */
  deleteSelection(
    circuitIdx: number,
    compIds: ReadonlySet<string>,
    wireIdxs: ReadonlySet<number>,
  ): void {
    if (compIds.size === 0 && wireIdxs.size === 0) return;
    const c = this.circuit(circuitIdx);
    const components = c.components.filter((x) => !compIds.has(x.id));
    // A part's departure must not kill its copper: the wire survives with a free
    // (floating) endpoint where the pin was. Only wires the user explicitly
    // selected are removed, and their junction dependents still cascade.
    const detached = detachDeletedPins(c.wires, compIds);
    const wires = repairJunctionGeometry(removeWiresCascade(detached, new Set(wireIdxs)));
    let next: CsxCircuit = { ...c, components, wires };
    next = regenerateAllTunnelGroups(next, this.tunnelPinGeometry());
    const repaired = repairJunctionGeometry(next.wires);
    if (repaired !== next.wires) next = { ...next, wires: repaired };
    const n = compIds.size + wireIdxs.size;
    let circuits = this.replaceCircuit(circuitIdx, next);
    // Deleting a PORT removes it from this circuit's interface, so parent wires
    // that reached it through an instance must be dropped too — otherwise they
    // dangle (the engine rejects a wire onto a port that no longer exists).
    for (const comp of c.components) {
      const portName = comp.name ?? "";
      if (!compIds.has(comp.id) || comp.type !== "wiring.pin" || portName === "") continue;
      circuits = this.retargetInstancePorts(circuits, c.name, portName, "");
    }
    this.exec(`delete ${n} item${n === 1 ? "" : "s"}`, undefined, circuits);
  }

  /**
   * Paste a clipboard (components + wires) with an offset: fresh ids are
   * allocated, pin references remapped, geometry translated. Returns the
   * new component ids (for selecting the paste). Junction targets must be
   * remapped by copySelection; an endpoint on an unselected component becomes
   * a free end (an explicitly selected tunnel keeps its wire and label).
   */
  paste(
    circuitIdx: number,
    components: CsxComponent[],
    wires: CsxWire[],
    offset: { x: number; y: number },
    coalesceKey?: string,
    /**
     * Join endpoints on wires outside the clipboard, keyed by clipboard-wire
     * index and side. Their wire indices are original circuit indices, so paste
     * must not shift them by the destination's wire count.
     */
    externalJoins?: ReadonlyMap<number, { a?: number; b?: number }>,
    /** Keep pin/junction references to components/wires outside the paste. */
    keepOutsideReferences = false,
  ): string[] {
    const c = this.circuit(circuitIdx);
    const idMap = new Map<string, string>();
    const newComps: CsxComponent[] = [];
    // Component names must stay unique in a circuit (validateStructure; the
    // backend's IDs depend on it). A clone carries the original name, so a
    // copied named component would collide — re-allocate only when it does.
    // Interface pins used to be renamed unconditionally; that made a copied
    // subcircuit lose its port names even when the destination had no clash.
    const takenNames = new Set(c.components.map((x) => (x.name ?? "").toLowerCase()));
    let scratch = { ...c, components: [...c.components] };
    for (const comp of components) {
      const id = allocComponentId(scratch);
      let name = comp.name;
      if (name !== undefined && name !== "") {
        if (takenNames.has(name.toLowerCase())) {
          name = uniqueName(name, takenNames);
        }
        takenNames.add(name.toLowerCase());
      } else if (comp.type === "wiring.pin") {
        name = freePinName(scratch, comp.attrs?.isOutput === true);
        takenNames.add(name.toLowerCase());
      }
      const placed: CsxComponent =
        name !== undefined && name !== "" ? { ...comp, id, name } : { ...comp, id };
      scratch = { ...scratch, components: [...scratch.components, placed] };
      idMap.set(comp.id, id);
      newComps.push(placed);
    }
    const moved: CsxComponent[] = newComps.map((x) => ({
      ...x,
      pos: [x.pos[0] + offset.x, x.pos[1] + offset.y] as [number, number],
    }));
    let newWires: CsxWire[] = [];
    const needsRoute: number[] = [];
    // Junction targets were remapped by copySelection to CLIPBOARD-LOCAL wire
    // indices; the pasted wires land after the existing ones, so shift them by
    // the base index. Without this a copied branch junctions onto whatever wire
    // happens to sit at the old index in the destination circuit.
    const wireBase = c.wires.length;
    /** An outside pin survives only if its component (and pin) still exists. */
    const outsidePinMissing = (e: CsxEndpoint): boolean => {
      if (!isPinEndpoint(e) || idMap.has(e.comp)) return false;
      const comp = c.components.find((x) => x.id === e.comp);
      if (comp === undefined) return true;
      return this.pinResolver !== undefined && !this.pinResolver(comp).includes(e.pin);
    };
    for (let i = 0; i < wires.length; i++) {
      const w = wires[i];
      if (w === undefined) continue;
      const external = externalJoins?.get(i);
      const outsideA =
        keepOutsideReferences &&
        ((isPinEndpoint(w.a) && !idMap.has(w.a.comp)) || external?.a !== undefined);
      const outsideB =
        keepOutsideReferences &&
        ((isPinEndpoint(w.b) && !idMap.has(w.b.comp)) || external?.b !== undefined);
      // A copy can outlive the components/wires it referenced outside its
      // selection (copy → delete → paste, or cut shifting wire indices). Drop
      // that wire rather than pasting a dangling reference or, worse, joining
      // whichever wire happens to have inherited the old index.
      if (outsidePinMissing(w.a) || outsidePinMissing(w.b)) continue;
      const externalOk = (side: "a" | "b"): boolean => {
        const idx = external?.[side];
        if (idx === undefined) return true;
        const target = c.wires[idx];
        if (target === undefined || target.points.length < 2) return false;
        const endpoint = side === "a" ? w.a : w.b;
        if (!isJoinEndpoint(endpoint)) return false;
        return endpoint.join.segment >= 0 && endpoint.join.segment + 1 < target.points.length;
      };
      if (!externalOk("a") || !externalOk("b")) continue;
      const a = remapPasteEndpoint(w.a, idMap, wireBase, "a", external, keepOutsideReferences);
      const b = remapPasteEndpoint(w.b, idMap, wireBase, "b", external, keepOutsideReferences);
      if (a === null || b === null) continue; // endpoint outside the paste → drop
      const reroute = outsideA || outsideB;
      const lastPoint = w.points.length - 1;
      newWires.push({
        a: translateEndpoint(a, offset),
        b: translateEndpoint(b, offset),
        // An outside junction stays on the original parent wire, so its point
        // must not move; the router uses that point as the joined station.
        points: w.points.map((p, idx) => {
          const externalSide =
            idx === 0 ? external?.a : idx === lastPoint ? external?.b : undefined;
          return externalSide === undefined
            ? ([p[0] + offset.x, p[1] + offset.y] as [number, number])
            : ([p[0], p[1]] as [number, number]);
        }),
        // A wire that now spans to an existing endpoint is routed below; its
        // old waypoints belong to the source location and would mislead it.
        ...(!reroute &&
          w.midpoints !== undefined && {
            midpoints: w.midpoints.map(
              (m) => [m[0] + offset.x, m[1] + offset.y] as [number, number],
            ),
          }),
        ...(w.flip === true && { flip: true }),
      });
      if (reroute) needsRoute.push(newWires.length - 1);
    }
    // A wire whose endpoint stayed in the source location needs a fresh route
    // from the new pin to that endpoint. The editor injects this router; pure
    // model callers (tests) simply keep the translated provisional geometry.
    if (needsRoute.length > 0 && this.rerouteWire !== undefined) {
      const nextCircuit: CsxCircuit = {
        ...c,
        components: [...c.components, ...moved],
        wires: [...c.wires, ...newWires],
      };
      const circuits = this.data.circuits.map((x, idx) => (idx === circuitIdx ? nextCircuit : x));
      for (const idx of needsRoute) {
        const wire = newWires[idx];
        if (wire === undefined) continue;
        const routed = this.rerouteWire(wire, nextCircuit, circuits);
        if (routed !== null && routed.length >= 2) {
          newWires[idx] = {
            ...wire,
            points: routed.map((p) => [p[0], p[1]] as [number, number]),
            midpoints: undefined,
          };
        }
      }
    }
    // A re-route can come back from the router in the opposite orientation
    // (the provisional points were translated, and an outside pin stayed put).
    // Put the pin endpoints back on their actual pin coordinates and repair the
    // adjacent bends; otherwise the pasted wire may start at the *other* end's
    // pin and save an endpoint mismatch.
    if (this.pinGeometry !== undefined && newWires.length > 0) {
      const allComponents = [...c.components, ...moved];
      const circuitsAfter = this.data.circuits.map((x, idx) =>
        idx === circuitIdx ? { ...c, components: allComponents } : x,
      );
      const pointEq = (a: [number, number], b: [number, number]): boolean =>
        Math.abs(a[0] - b[0]) < REPAIR_EPS && Math.abs(a[1] - b[1]) < REPAIR_EPS;
      const pinAt = (ep: CsxEndpoint): [number, number] | null => {
        if (!isPinEndpoint(ep)) return null;
        const comp = allComponents.find((x) => x.id === ep.comp);
        if (comp === undefined) return null;
        const at = this.pinGeometry!(comp, ep.pin, circuitsAfter);
        return at === null ? null : at.pos;
      };
      for (let wi = 0; wi < newWires.length; wi++) {
        const wire = newWires[wi];
        let pts = wire.points.map((p) => [p[0], p[1]] as [number, number]);
        const aPos = pinAt(wire.a);
        const bPos = pinAt(wire.b);
        const last = pts.length - 1;
        const firstIsA = aPos === null ? true : pointEq(pts[0], aPos);
        const lastIsB = bPos === null ? true : pointEq(pts[last], bPos);
        const firstIsB = bPos !== null && pointEq(pts[0], bPos);
        const lastIsA = aPos !== null && pointEq(pts[last], aPos);
        if ((!firstIsA || !lastIsB) && (firstIsB || lastIsA)) pts.reverse();
        const axisA = segmentAxis(pts[0], pts[1]);
        const axisB = segmentAxis(pts[pts.length - 1], pts[pts.length - 2]);
        let changed = false;
        if (aPos !== null && !pointEq(pts[0], aPos)) {
          pts[0] = aPos;
          pts = repairEnd(pts, "a", axisA);
          changed = true;
        }
        if (bPos !== null && !pointEq(pts[pts.length - 1], bPos)) {
          pts[pts.length - 1] = bPos;
          pts = repairEnd(pts, "b", axisB);
          changed = true;
        }
        if (changed) newWires[wi] = { ...wire, points: pts };
      }
    }
    // A re-routed parent (especially a control wire reaching an outside pin)
    // can leave every copied branch that joins it at a stale point. Re-seat
    // those children against the actual destination wires; the full array is
    // needed because internal joins point past the destination's wire base.
    if (needsRoute.length > 0) {
      let combined: CsxWire[] = [...c.wires, ...newWires];
      combined = reprojectJunctionDependents(combined);
      newWires = combined.slice(c.wires.length);
    }
    this.exec(
      `paste ${components.length} components`,
      coalesceKey,
      this.replaceCircuit(
        circuitIdx,
        regenerateAllTunnelGroups(
          {
            ...c,
            components: [...c.components, ...moved],
            wires: [...c.wires, ...newWires],
          },
          this.tunnelPinGeometry(),
        ),
      ),
    );
    return moved.map((x) => x.id);
  }

  /**
   * Rename every port in one tunnel group, relinking the old and new groups in
   * one undo step. An empty new label ungroups every port.
   */
  renameTunnelGroup(
    circuitIdx: number,
    oldRaw: string,
    newRaw: string,
    coalesceKey?: string,
  ): void {
    const oldLabel = normalizeTunnelLabel(oldRaw);
    const newLabel = normalizeTunnelLabel(newRaw);
    if (oldLabel === "" || oldLabel === newLabel) return;
    const c = this.circuit(circuitIdx);
    const components = c.components.map((comp) => {
      if (tunnelLabel(comp) !== oldLabel) return comp;
      const attrs = { ...(comp.attrs ?? {}) };
      if (newLabel === "") delete attrs.label;
      else attrs.label = newLabel;
      return { ...comp, attrs };
    });
    let next: CsxCircuit = { ...c, components };
    const geom = this.tunnelPinGeometry();
    next = regenerateTunnelGroup(next, oldLabel, geom);
    if (newLabel !== "") next = regenerateTunnelGroup(next, newLabel, geom);
    this.exec("rename tunnel group", coalesceKey, this.replaceCircuit(circuitIdx, next));
  }

  /**
   * Set every port in one tunnel group to the same width and regenerate its
   * generated net side, as one undo step. A tunnel group is one electrical
   * width; editing any port should not be able to split it.
   */
  setTunnelGroupBitsize(
    circuitIdx: number,
    rawLabel: string,
    bits: number,
    coalesceKey?: string,
  ): boolean {
    const label = normalizeTunnelLabel(rawLabel);
    const width = Math.max(1, Math.round(bits));
    if (label === "" || !Number.isFinite(bits)) return false;
    const c = this.circuit(circuitIdx);
    let changed = false;
    const components = c.components.map((comp) => {
      if (tunnelLabel(comp) !== label) return comp;
      if (comp.attrs?.bitsize === width) return comp;
      changed = true;
      return { ...comp, attrs: { ...(comp.attrs ?? {}), bitsize: width } };
    });
    if (!changed) return false;
    const next = regenerateTunnelGroup({ ...c, components }, label, this.tunnelPinGeometry());
    this.exec(
      `resize tunnel group ${label}`,
      coalesceKey ?? `tunnel-width:${circuitIdx}:${label}`,
      this.replaceCircuit(circuitIdx, next),
    );
    return true;
  }

  /**
   * **Turn Tunnel Group Plain**: remove every port in one group and rebuild its
   * affected copper as ordinary wires. One undo step.
   */
  turnTunnelGroupPlain(circuitIdx: number, rawLabel: string, coalesceKey?: string): void {
    const label = normalizeTunnelLabel(rawLabel);
    if (label === "") return;
    const c = this.circuit(circuitIdx);
    const next = plainTunnelGroup(c, label, this.tunnelPinGeometry());
    if (next === c) return;
    this.exec("turn tunnel group plain", coalesceKey, this.replaceCircuit(circuitIdx, next));
  }

  /**
   * **Convert to Tunnels**: replace the selected wire's electrical net with a
   * named tunnel group — one port per pin/free connection. One undo step.
   *
   * Returns the new port ids (so the caller can select them), or an empty array
   * when the net cannot be converted (no net, an existing tunnel, fewer than
   * two terminals, or a label already in use).
   */
  convertWireToTunnel(
    circuitIdx: number,
    wireIdx: number,
    rawLabel: string,
    bits: number,
    coalesceKey?: string,
  ): string[] {
    const c = this.circuit(circuitIdx);
    const result = wireNetToTunnel(c, wireIdx, rawLabel, bits, this.tunnelPinGeometry());
    if (result === null) return [];
    this.exec(
      "convert wire to tunnels",
      coalesceKey,
      this.replaceCircuit(circuitIdx, result.circuit),
    );
    return result.portIds;
  }

  /**
   * Edit a component's type/rotation/name/attrs as one undoable command.
   * If the edit removes pins (e.g. fewer gate inputs, type swap), wires
   * referencing the vanished pins are removed too (with junction cascade)
   * — requires `pinResolver` to be set (editor layer); without it, wires
   * are left untouched.
   *
   * `coalesceKey` (optional): consecutive edits carrying the same key merge
   * into one undo step — the right-dock Inspector uses per-field keys so a
   * typing burst or a stepper spree undoes as one edit (UI_OVERHAUL §3.3).
   */
  updateComponent(
    circuitIdx: number,
    id: string,
    patch: {
      type?: string;
      rot?: CsxComponent["rot"];
      name?: string;
      /** `null` clears the override (the part follows the app default again). */
      namePos?: CsxComponent["namePos"] | null;
      attrs?: Record<string, unknown>;
    },
    coalesceKey?: string,
  ): void {
    const c = this.circuit(circuitIdx);
    const comp = c.components.find((x) => x.id === id);
    if (comp === undefined) throw new Error(`no component "${id}" in circuit "${c.name}"`);
    const updated: CsxComponent = {
      ...comp,
      ...(patch.type !== undefined && { type: patch.type }),
      ...(patch.rot !== undefined && { rot: patch.rot }),
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.namePos !== undefined && patch.namePos !== null && { namePos: patch.namePos }),
      ...(patch.attrs !== undefined && { attrs: patch.attrs }),
    };
    if (patch.namePos === null) delete updated.namePos;
    if (updated.type === "wiring.tunnel") {
      const attrs = { ...(updated.attrs ?? {}) };
      const label = normalizeTunnelLabel(attrs.label);
      if (label === "") delete attrs.label;
      else attrs.label = label;
      updated.attrs = attrs;
    }
    let components = c.components.map((x) => (x.id === id ? updated : x));
    let wires = c.wires;
    if (this.pinResolver !== undefined) {
      const pins = new Set(this.pinResolver(updated));
      const dangling = new Set<number>();
      wires.forEach((w, i) => {
        for (const e of [w.a, w.b]) {
          if (isPinEndpoint(e) && e.comp === id && !pins.has(e.pin)) {
            dangling.add(i);
            break;
          }
        }
      });
      if (dangling.size > 0) wires = removeWiresCascade(wires, dangling);
    }
    // An attrs edit can RESIZE the part, and a pin that sits on an edge rides
    // that edge (a constant's `out`): the wires glued to it follow (UI_OVERHAUL
    // §56), in this same undo step.
    wires = this.followGeometry(wires, new Set([id]), new Map([[id, updated]]));
    // A tunnel label/colour/width edit changes its group's generated net side.
    // Regenerate the old and new group in this same undo step.
    if (comp.type === "wiring.tunnel" || updated.type === "wiring.tunnel") {
      const labels = new Set([tunnelLabel(comp), tunnelLabel(updated)]);
      let tunnelNext: CsxCircuit = { ...c, components, wires };
      const geom = this.tunnelPinGeometry();
      for (const label of labels) {
        if (label !== "") tunnelNext = regenerateTunnelGroup(tunnelNext, label, geom);
      }
      components = tunnelNext.components;
      wires = tunnelNext.wires;
    }
    let next = this.replaceCircuit(circuitIdx, { ...c, components, wires });
    // Renaming a `wiring.pin` renames a PORT on every instance of this circuit;
    // a parent sheet's wires reach that port by name, so they follow in the same
    // undo step (naming it empty drops them) — otherwise they dangle and the file
    // fails to load ("component ... has no pin ...").
    const oldPin = comp.type === "wiring.pin" ? (comp.name ?? "") : "";
    const newPin = patch.name ?? oldPin;
    if (comp.type === "wiring.pin" && oldPin !== "" && oldPin !== newPin) {
      next = this.retargetInstancePorts(next, c.name, oldPin, newPin);
    }
    // A port's geometry can move without its name changing — flipping an input
    // to an output springs the pin to the opposite edge — so re-anchor every
    // instance's parent wires against the new interface too.
    if (comp.type === "wiring.pin") next = this.refreshInstances(next, c.name);
    this.exec(`edit ${id}`, coalesceKey, next);
  }

  /**
   * Carry a definition's port rename (`oldPin` → `newPin`) into every sheet that
   * places an instance of `target`: a wire endpoint on such an instance that names
   * the old port is rewritten. An empty `newPin` means the port is gone, so those
   * wires are removed (junction dependents cascade), mirroring the same-circuit
   * dangling-pin cleanup in `updateComponent`.
   */
  private retargetInstancePorts(
    circuits: CsxCircuit[],
    target: string,
    oldPin: string,
    newPin: string,
  ): CsxCircuit[] {
    return circuits.map((circ) => {
      const instances = new Set(
        circ.components
          .filter((x) => x.type === "subcircuit" && x.attrs?.circuit === target)
          .map((x) => x.id),
      );
      if (instances.size === 0) return circ;
      const reaches = (e: CsxEndpoint): boolean =>
        isPinEndpoint(e) && instances.has(e.comp) && e.pin === oldPin;
      if (newPin === "") {
        const drop = new Set<number>();
        circ.wires.forEach((w, i) => {
          if (reaches(w.a) || reaches(w.b)) drop.add(i);
        });
        return drop.size === 0 ? circ : { ...circ, wires: removeWiresCascade(circ.wires, drop) };
      }
      let touched = false;
      const wires = circ.wires.map((w) => {
        const a = reaches(w.a) && isPinEndpoint(w.a) ? { ...w.a, pin: newPin } : w.a;
        const b = reaches(w.b) && isPinEndpoint(w.b) ? { ...w.b, pin: newPin } : w.b;
        if (a === w.a && b === w.b) return w;
        touched = true;
        return { ...w, a, b };
      });
      return touched ? { ...circ, wires } : circ;
    });
  }

  /**
   * Re-anchor wires in every sheet that places an instance of `target`, against
   * the instance's CURRENT interface geometry. A definition edit can move a port
   * (flipping a port's direction springs it to the opposite edge), and a wire
   * glued to the instance's port pin must follow — exactly as a same-sheet
   * component's pins do via [`followGeometry`].
   */
  private refreshInstances(circuits: CsxCircuit[], target: string): CsxCircuit[] {
    return circuits.map((circ) => {
      const insts = circ.components.filter(
        (x) => x.type === "subcircuit" && x.attrs?.circuit === target,
      );
      if (insts.length === 0) return circ;
      const byId = new Map(insts.map((x) => [x.id, x]));
      const wires = this.followGeometry(circ.wires, new Set(byId.keys()), byId, circuits);
      return sameWireList(wires, circ.wires) ? circ : { ...circ, wires };
    });
  }

  /**
   * Delete components, leaving their wires behind as floating copper: each pin
   * endpoint becomes a free end at the same point. Explicitly selected wires
   * (the other delete path) still disappear with their junction dependents.
   */
  removeComponents(circuitIdx: number, ids: ReadonlySet<string>): void {
    const c = this.circuit(circuitIdx);
    if (ids.size === 0) return;
    const components = c.components.filter((x) => !ids.has(x.id));
    if (components.length === c.components.length) return; // nothing to delete
    const wires = repairJunctionGeometry(detachDeletedPins(c.wires, ids));
    const label = ids.size === 1 ? `delete ${[...ids][0]}` : `delete ${ids.size} components`;
    this.exec(label, undefined, this.replaceCircuit(circuitIdx, { ...c, components, wires }));
  }

  /** Add a wire; returns its index. Throws on any invariant violation. */
  addWire(circuitIdx: number, w: WireInit, coalesceKey?: string): number {
    const c = this.circuit(circuitIdx);
    // No stored wire may contain a zero-length segment; callers can hand us a
    // route whose final leg retraced its anchor.
    const clean: WireInit = { ...w, points: dedupePoints(w.points) };
    validateWire(c, clean, c.wires.length);
    // A branch landing mid-segment becomes a vertex on its parent immediately,
    // so a later second-click selection can take the piece on either side.
    const withNew = [...c.wires, clean] as CsxWire[];
    const nextWires = insertJunctionVertices(withNew);
    const newIdx = c.wires.length;
    const placed = nextWires[newIdx];
    if (placed !== undefined) {
      const points = dedupePoints(placed.points);
      if (points.length !== placed.points.length) {
        nextWires[newIdx] = { ...placed, points };
      }
    }
    this.exec(
      "add wire",
      coalesceKey,
      this.replaceCircuit(circuitIdx, {
        ...c,
        wires: nextWires,
      }),
    );
    return c.wires.length;
  }

  /**
   * Re-seat every junction endpoint onto its parent segment when an operation
   * moved a parent but not all of its dependents (a tunnel lead re-target, a
   * translated control wire, etc.). No-op when every join is already seated, so
   * a normal drag does not add an undo entry.
   */
  repairJunctions(circuitIdx: number, coalesceKey?: string): void {
    const c = this.circuit(circuitIdx);
    const wires = repairJunctionGeometry(c.wires);
    if (wires === c.wires) return;
    this.exec("repair junctions", coalesceKey, this.replaceCircuit(circuitIdx, { ...c, wires }));
  }

  /**
   * Move ONE end of an existing wire to a different pin/wire/free point. This
   * is the "reconnect a dropped port" operation: a tunnel already carrying a
   * local lead keeps its route's other end, which now adopts the newly dropped
   * target. The caller supplies the new polyline so the editor's router can
   * decide the shape; junction dependents follow the moved segment.
   */
  retargetWireEnd(
    circuitIdx: number,
    wireIdx: number,
    end: "a" | "b",
    next: CsxEndpoint,
    points: readonly [number, number][],
    coalesceKey?: string,
  ): void {
    const c = this.circuit(circuitIdx);
    const w = c.wires[wireIdx];
    if (w === undefined) throw new RangeError(`no wire at index ${wireIdx}`);
    if (points.length < 2) throw new Error("a wire needs at least 2 points");
    const target: CsxWire = {
      ...w,
      [end]: next,
      points: dedupePoints(points).map((p) => [p[0], p[1]] as [number, number]),
    };
    // A hand-drawn route belongs to the old endpoint; the new one gets a clean
    // route and no stale midpoints.
    delete target.midpoints;
    validateWire(c, target, wireIdx);
    let wires = c.wires.map((x, i) => (i === wireIdx ? target : x));
    wires = reprojectJunctionDependents(wires);
    this.exec("connect wire", coalesceKey, this.replaceCircuit(circuitIdx, { ...c, wires }));
  }

  /**
   * Replace a wire's polyline (bend/segment drags; consecutive edits of the
   * same wire coalesce into one undo step). Junction dependents follow:
   * their terminal points are re-projected onto the (clamped) target
   * segment and their end segments repaired — see
   * [`reprojectJunctionDependents`].
   */
  updateWirePoints(
    circuitIdx: number,
    wireIdx: number,
    points: [number, number][],
    label = "edit wire route",
    // `null` = its own undo step (the default key merges drag sequences).
    coalesceKey: string | null = `points:${circuitIdx}:${wireIdx}`,
    /** Replacement midpoints (a caller that moved a user bend); else kept+filtered. */
    midpoints?: readonly [number, number][],
  ): void {
    const c = this.circuit(circuitIdx);
    const w = c.wires[wireIdx];
    if (w === undefined) throw new RangeError(`no wire at index ${wireIdx}`);
    if (points.length < 2) throw new Error("a wire needs at least 2 points");
    const cleanPoints = dedupePoints(points);
    let wires = c.wires.map((x, i) => {
      if (i !== wireIdx) return x;
      const next: CsxWire = {
        ...x,
        points: cleanPoints.map((p) => [p[0], p[1]] as [number, number]),
      };
      // A direct point edit keeps only the midpoints still present as vertices;
      // a caller that MOVED a bend passes the translated set explicitly.
      const source = midpoints ?? x.midpoints;
      if (source !== undefined) {
        const last = next.points.length - 1;
        const kept = source.filter((m) =>
          next.points.some((p, i) => i > 0 && i < last && nearPoint(p, m)),
        );
        if (kept.length > 0) next.midpoints = kept.map((m) => [m[0], m[1]]);
        else delete next.midpoints;
      }
      return next;
    });
    wires = reprojectJunctionDependents(wires);
    this.exec(
      label,
      coalesceKey ?? undefined,
      this.replaceCircuit(circuitIdx, {
        ...c,
        wires,
      }),
    );
  }

  /**
   * Drop the user-chosen MIDPOINTS (format v10) of one wire (or several) and,
   * when a re-router is injected, regenerate a clean route — "tidy these wires"
   * for a user who no longer wants their hand-planted bends. One undo step for
   * the whole selection; a no-op when nothing being cleared has midpoints.
   */
  clearWireMidpoints(circuitIdx: number, wireIdxs: number | readonly number[]): void {
    const c = this.circuit(circuitIdx);
    const idxs = (typeof wireIdxs === "number" ? [wireIdxs] : wireIdxs).filter(
      (i) => c.wires[i]?.midpoints !== undefined,
    );
    if (idxs.length === 0) return; // nothing to clear
    const clearOne = (w: CsxWire): CsxWire => {
      const cleared: CsxWire = { ...w };
      delete cleared.midpoints;
      const rerouted = this.rerouteWire?.(cleared, c, this.data.circuits);
      return rerouted !== null && rerouted !== undefined && rerouted.length >= 2
        ? { ...cleared, points: rerouted.map((p) => [p[0], p[1]] as [number, number]) }
        : cleared;
    };
    const set = new Set(idxs);
    let wires = c.wires.map((x, i) => (set.has(i) ? clearOne(x) : x));
    wires = reprojectJunctionDependents(wires);
    this.exec("clear wire midpoints", undefined, this.replaceCircuit(circuitIdx, { ...c, wires }));
  }

  /**
   * Delete one drawn SEGMENT of a wire (UI_OVERHAUL §65, the two-click
   * narrowing): the leg goes and the wire takes a shortcut past the bend it
   * turned at. A wire *is* a connection — its endpoints are pin attachment
   * points — so they are never touched; only bends (interior points) can
   * disappear. A wire drawn without bends is nothing *but* that leg, so
   * deleting its segment deletes the wire (with the usual junction cascade).
   * Junction dependents follow via [`updateWirePoints`]'s re-projection.
   */
  removeSegment(circuitIdx: number, wireIdx: number, segment: number): void {
    const c = this.circuit(circuitIdx);
    const w = c.wires[wireIdx];
    if (w === undefined) return;
    const last = w.points.length - 1;
    if (last <= 1) {
      // Straight (or undrawn): there is no bend to drop.
      this.removeWires(circuitIdx, new Set([wireIdx]));
      return;
    }
    const realBend = (i: number): boolean => {
      if (i <= 0 || i >= last) return false;
      const a = w.points[i - 1];
      const b = w.points[i];
      const c = w.points[i + 1];
      return Math.abs((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])) > 1e-9;
    };
    const bends = w.points.map((_, i) => i).filter(realBend);
    if (bends.length === 0) {
      // Every interior point is a structural junction vertex on a straight
      // route, so there is no user bend to drop: deleting the selected piece
      // removes the wire (and cascades its branches) as before.
      this.removeWires(circuitIdx, new Set([wireIdx]));
      return;
    }
    const seg = Math.max(0, Math.min(segment, last - 1));
    // Drop the bend this segment turns at: its far end, unless that is the
    // wire's endpoint — then its near end is the interior one. Structural
    // (collinear) junction vertices are never chosen as the bend.
    const drop =
      seg + 1 <= last - 1 && realBend(seg + 1)
        ? seg + 1
        : realBend(seg)
          ? seg
          : bends.reduce(
              (best, i) => (Math.abs(i - seg) < Math.abs(best - seg) ? i : best),
              bends[0],
            );
    const points = w.points
      .filter((_, i) => i !== drop)
      .map((p) => [p[0], p[1]] as [number, number]);
    // No coalescing: a delete is a discrete step, not a drag sequence.
    this.updateWirePoints(circuitIdx, wireIdx, points, "remove wire segment", null);
  }

  /**
   * Set (or clear, with `null`/`""`) a wire's NAME — the label that makes it a tunnel
   * (UI_OVERHAUL §86). Cleared wires drop the key entirely so canonical files stay
   * clean. Consecutive edits of one wire coalesce into a single undo step.
   */
  setWireName(circuitIdx: number, wireIdx: number, name: string | null): void {
    const c = this.circuit(circuitIdx);
    const w = c.wires[wireIdx];
    if (w === undefined) throw new RangeError(`no wire at index ${wireIdx}`);
    if ((w.name ?? null) === name) return;
    const wires = c.wires.map((x, i) => {
      if (i !== wireIdx) return x;
      const next: CsxWire = { ...x };
      if (name === null) delete next.name;
      else next.name = name;
      return next;
    });
    this.exec(
      name === null ? "clear wire name" : "name wire",
      `wirename:${circuitIdx}:${wireIdx}`,
      this.replaceCircuit(circuitIdx, { ...c, wires }),
    );
  }

  /** Delete wires; junction dependents cascade (DESIGN.md §5.2 "delete branch"). */
  removeWires(circuitIdx: number, indices: ReadonlySet<number>): void {
    const c = this.circuit(circuitIdx);
    if (indices.size === 0) return;
    const wires = removeWiresCascade(c.wires, indices);
    const label = indices.size === 1 ? "delete wire" : `delete ${indices.size} wires`;
    this.exec(label, undefined, this.replaceCircuit(circuitIdx, { ...c, wires }));
  }

  // ---- soft structural validation (editor-side; the backend's validator is authoritative) ----

  validateStructure(): string[] {
    const errors: string[] = [];
    for (const c of this.data.circuits) {
      const ids = new Set<string>();
      for (const comp of c.components) {
        if (ids.has(comp.id)) errors.push(`${c.name}: duplicate component id "${comp.id}"`);
        ids.add(comp.id);
      }
      const names = new Set<string>();
      for (const comp of c.components) {
        if (comp.name !== undefined && comp.name !== "") {
          if (names.has(comp.name)) errors.push(`${c.name}: duplicate name "${comp.name}"`);
          names.add(comp.name);
        }
      }
      c.wires.forEach((w, i) => {
        for (const e of [w.a, w.b]) {
          if (isFreeEndpoint(e)) continue; // an open end has no reference to check
          if (isPinEndpoint(e)) {
            if (!c.components.some((x) => x.id === e.comp)) {
              errors.push(`${c.name}: wire ${i} references missing component "${e.comp}"`);
            }
          } else if (e.join.wire < 0 || e.join.wire >= c.wires.length) {
            errors.push(`${c.name}: wire ${i} junctions onto missing wire ${e.join.wire}`);
          } else if (
            e.join.segment < 0 ||
            e.join.segment >= wireSegmentCount(c.wires[e.join.wire].points)
          ) {
            errors.push(
              `${c.name}: wire ${i} junctions onto invalid segment of wire ${e.join.wire}`,
            );
          }
        }
        // A join–join wire is a legitimate bridge: both parent wire nodes exist
        // in the net model, so the bridge simply unions them.
      });
    }
    return errors;
  }

  // ---- internals (history commands use these; not for general consumers) ----

  /** @internal */
  replaceCircuits(next: CsxCircuit[]): void {
    this.data.circuits = next;
  }

  private replaceCircuit(idx: number, next: CsxCircuit): CsxCircuit[] {
    return this.data.circuits.map((c, i) => (i === idx ? next : c));
  }

  /** The editor's pin-geometry callback, shaped for tunnel generation. */
  private tunnelPinGeometry(): PinPos | undefined {
    const geom = this.pinGeometry;
    if (geom === undefined) return undefined;
    return (comp, pin) => {
      const at = geom(comp, pin, this.data.circuits);
      return at === null ? null : { pos: at.pos, facing: at.facing };
    };
  }

  private exec(label: string, coalesceKey: string | undefined, next: CsxCircuit[]): void {
    this.history.execute(this, new SnapshotCmd(label, coalesceKey, this.data.circuits, next));
    this.touch();
  }

  private touch(): void {
    this._dirty = true;
    this._revision++;
  }

  private assertCircuitNameFree(name: string): void {
    if (this.data.circuits.some((c) => c.name === name)) {
      throw new Error(`a circuit named "${name}" already exists`);
    }
  }
}

// ---- pure structural helpers (exported for tests) ----

/**
 * Load-time version migrations, mirroring the backend's `format::migrate`
 * (`crates/core/src/format/mod.rs`) **step for step**. Each step upgrades a
 * document one version and the steps run in order, so a file several versions
 * behind is walked forward — a v2 file also predates v3, v5, v6 and v7, so
 * v2 → v3 → v5 → v6 → v7 is the real path. v4 is skipped on purpose: it was the
 * version that removed the `rst` pin, and v5 has it back (§93), so nothing has
 * to be dropped and a v3/v4 file only gains the pin-visibility flags.
 *
 * This chain MUST stay in lockstep with the Rust one: the editor holds its own
 * copy of the document while the engine loads and migrates the same file, so a
 * missed step makes the two disagree (and a version the chain does not walk
 * forward throws below as "unsupported version", which is the opener crash this
 * used to be).
 */
function migrate(data: CsxDocument): void {
  // Wire/tunnel colours are retired: old files still load, and the editor
  // never carries the field into a save.
  retireWireColors(data);
  let version = data.version as number;
  if (version === 2) {
    dropDelayModel(data);
    version = 3;
  }
  if (version >= 3 && version < 5) {
    revealWiredControlPins(data);
    version = 5;
  }
  if (version === 5) {
    materialiseUnwiredResets(data);
    version = 6;
  }
  if (version === 6) {
    // v7 adds the free (dangling) wire endpoint. Purely additive: a v6 file has
    // no free ends, so only the version stamp changes.
    version = 7;
  }
  if (version === 7) {
    // v8 adds the reader `notice` and the content `signature`. Rust stamps both
    // on save; here we set the notice so the in-editor document carries it too.
    if (typeof data.notice !== "string" || data.notice === "") data.notice = DEFAULT_NOTICE;
    version = 8;
  }
  if (version === 8) {
    // v9 retires the 74LS delay tables: point any retired name at the MIPS table
    // so an old design is charged under the one graded table (mirrors Rust).
    const table = (data.settings as { delayTable?: unknown } | undefined)?.delayTable;
    if (typeof table === "string" && table.startsWith("cs2200-74ls")) {
      data.settings.delayTable = DEFAULT_DELAY_TABLE;
    }
    version = 9;
  }
  if (version === 9) {
    // v10 adds per-wire user MIDPOINTS (provenance for re-routing). Purely
    // additive — an older wire simply has none — so only the stamp changes.
    version = 10;
  }
  if (version === 10) {
    // v11 adds a wire's optional `flip` corner preference. Purely additive — an
    // older wire keeps the default — so only the stamp changes.
    version = 11;
  }
  if (version === 11) {
    // v12 makes a splitter's bus width explicit (`busBits`). The old reader
    // derived it from the mapping (max mapped bit + 1); stamp that so the width
    // is unchanged while gaining the ability to widen it.
    stampSplitterBusBits(data);
    version = 12;
  }
  if (version === 12) {
    // v13 retires wire names and makes tunnels first-class two-pin ports.
    migrateTunnels(data);
    version = 13;
  }
  if (version !== (data.version as number)) {
    data.version = version as typeof CSX_VERSION;
  }
}

/**
 * v12 → v13: retire wire names and make tunnels first-class two-pin ports.
 * The full graph conversion lives in `tunnelMigration.ts`; this wrapper keeps
 * the migration chain in one place.
 */
function migrateTunnels(data: CsxDocument): void {
  migrateNamedWiresToTunnels(data);
}

/** Drop the retired cosmetic colour fields before the editor uses the document. */
function retireWireColors(data: CsxDocument): void {
  for (const circuit of data.circuits ?? []) {
    for (const wire of circuit.wires ?? []) {
      delete (wire as { color?: string }).color;
    }
    for (const comp of circuit.components ?? []) {
      if (comp.type !== "wiring.tunnel" || comp.attrs === undefined) continue;
      delete comp.attrs.color;
    }
  }
}

/**
 * v11 → v12: give every splitter an explicit `busBits`, backfilled with the
 * value the old inference produced (max mapped bit + 1). Mirrors Rust's
 * `format::stamp_splitter_bus_bits`.
 */
function stampSplitterBusBits(data: CsxDocument): void {
  for (const circuit of data.circuits ?? []) {
    for (const comp of circuit.components ?? []) {
      if (comp.type !== "wiring.splitter") continue;
      const attrs = (comp.attrs ??= {});
      if (typeof attrs.busBits === "number") continue;
      let max = -1;
      const splits = attrs.splits;
      if (splits !== null && typeof splits === "object" && !Array.isArray(splits)) {
        for (const bits of Object.values(splits as Record<string, unknown>)) {
          if (!Array.isArray(bits)) continue;
          for (const bit of bits) {
            if (typeof bit === "number" && Number.isInteger(bit) && bit > max) max = bit;
          }
        }
      }
      attrs.busBits = Math.max(1, max + 1);
    }
  }
}

/**
 * v2 → v3: `settings.delayModel` ("zero" | "delay") and the per-instance
 * `attrs.delay` override were dropped — the zero-delay engine was removed
 * (every file is delay-aware) and timing is unit-wide.
 */
function dropDelayModel(data: CsxDocument): void {
  const settings = data.settings as unknown as Record<string, unknown> | undefined;
  if (settings !== undefined) delete settings.delayModel;
  for (const c of data.circuits ?? []) {
    for (const comp of c.components ?? []) {
      if (comp.attrs !== undefined) delete comp.attrs.delay;
    }
  }
}

/**
 * v3/v4 → v5: `mem.register`/`mem.ram` carry `showClk`/`showRst` (UI_OVERHAUL
 * §93) — display-only flags for two pins that are always in the model. A part
 * whose clock or reset pin a **wire names** keeps that pin visible: the wiring is
 * the proof it is wanted, and it is how a schematic drawn before these flags
 * comes forward looking exactly as it did. Nothing is dropped.
 */
function revealWiredControlPins(data: CsxDocument): void {
  for (const c of data.circuits ?? []) {
    const wired = new Set<string>();
    for (const w of c.wires ?? []) {
      for (const e of [w.a, w.b]) {
        if (isPinEndpoint(e) && (e.pin === "clk" || e.pin === "rst")) {
          wired.add(`${e.comp}:${e.pin}`);
        }
      }
    }
    if (wired.size === 0) continue;
    for (const comp of c.components ?? []) {
      if (comp.type !== "mem.register" && comp.type !== "mem.ram") continue;
      const showClk = wired.has(`${comp.id}:clk`);
      const showRst = wired.has(`${comp.id}:rst`);
      if (!showClk && !showRst) continue;
      comp.attrs ??= {};
      if (showClk) comp.attrs.showClk = true;
      if (showRst) comp.attrs.showRst = true;
    }
  }
}

/**
 * v5 → v6: **materialise a reset nobody wrote.** Through v5 a floating `rst` was
 * read as deasserted; v6 reads it as `X` like any other floating input. A file
 * written under the old rule therefore gains the driver the rule stood in for:
 * one `wiring.constant` (value 0) per circuit, fanned out to every register/RAM
 * whose `rst` pin no wire names. Mirrors the backend exactly (same `rstTie`
 * naming, same offset position, same wire order) so the editor and engine agree.
 */
function materialiseUnwiredResets(data: CsxDocument): void {
  for (const c of data.circuits ?? []) {
    const wired = new Set<string>();
    for (const w of c.wires ?? []) {
      for (const e of [w.a, w.b]) {
        if (isPinEndpoint(e) && e.pin === "rst") wired.add(e.comp);
      }
    }
    const taken = new Set<string>();
    const needing: { id: string; pos: [number, number] }[] = [];
    for (const comp of c.components ?? []) {
      taken.add(comp.id);
      if ((comp.type !== "mem.register" && comp.type !== "mem.ram") || wired.has(comp.id)) {
        continue;
      }
      const pos = Array.isArray(comp.pos) ? (comp.pos as [number, number]) : [0, 0];
      needing.push({ id: comp.id, pos: [pos[0] ?? 0, pos[1] ?? 0] });
    }
    if (needing.length === 0) continue;
    // A unique id, positioned just off the first part that needs it.
    let src = "rstTie";
    let n = 1;
    while (taken.has(src)) {
      n += 1;
      src = `rstTie${n}`;
    }
    const pos: [number, number] = [
      Math.max(0, needing[0].pos[0] - 2),
      Math.max(0, needing[0].pos[1] - 2),
    ];
    c.components.push({
      id: src,
      type: "wiring.constant",
      pos,
      attrs: { bitsize: 1, value: "0" },
    });
    for (const { id } of needing) {
      c.wires.push({ a: { comp: src, pin: "out" }, b: { comp: id, pin: "rst" }, points: [] });
    }
  }
}

/**
 * Backward compatibility: early frontend builds called the `wiring.pin`
 * terminal "port"; the backend registry has always named it "pin". Files
 * saved (browser download) during that window carry "port" endpoints that
 * fail engine validation (unresolved-pin) — rename them on load.
 */
/** Salvage a wire endpoint that joins its own wire (older editor bug) by making
 * it the free stop at the drawn coordinate. Matches the Rust loader. */
function repairSelfJoins(data: CsxDocument): boolean {
  let repaired = false;
  for (const c of data.circuits) {
    c.wires.forEach((w, idx) => {
      for (const end of ["a", "b"] as const) {
        const ep = w[end];
        if (!isJoinEndpoint(ep) || ep.join.wire !== idx) continue;
        const point = end === "a" ? w.points[0] : w.points[w.points.length - 1];
        w[end] = { free: point ?? [0, 0] };
        repaired = true;
      }
    });
  }
  return repaired;
}

function migratePinTerminals(data: CsxDocument): void {
  for (const c of data.circuits) {
    const pinComps = new Set(c.components.filter((x) => x.type === "wiring.pin").map((x) => x.id));
    for (const w of c.wires) {
      for (const e of [w.a, w.b]) {
        if (isPinEndpoint(e) && e.pin === "port" && pinComps.has(e.comp)) {
          e.pin = "pin";
        }
      }
    }
  }
}

/** Allocate the next unique component id within a circuit: c1, c2, … */
export function allocComponentId(c: CsxCircuit): string {
  let max = 0;
  for (const comp of c.components) {
    const m = /^c(\d+)$/.exec(comp.id);
    if (m !== null) max = Math.max(max, Number(m[1]));
  }
  let id = `c${max + 1}`;
  while (c.components.some((x) => x.id === id)) id = `c${++max + 1}`;
  return id;
}

/** Wire op validation per DESIGN.md §5.2. Throws Error with a precise message. */
export function validateWire(c: CsxCircuit, w: WireInit, selfIdx?: number): void {
  if (w.points.length < 2) throw new Error("a wire needs at least 2 points");
  // Two join endpoints are a valid bridge between two parent wire nodes in the
  // current net model; no pin/free anchor is required.
  for (const e of [w.a, w.b]) {
    if (isFreeEndpoint(e)) {
      // A free end carries only its drawn coordinate — nothing to validate.
      continue;
    }
    if (isPinEndpoint(e)) {
      if (!c.components.some((x) => x.id === e.comp)) {
        throw new Error(`wire endpoint references missing component "${e.comp}"`);
      }
    } else {
      if (e.join.wire === selfIdx) {
        throw new Error("a wire cannot join itself");
      }
      if (e.join.wire < 0 || e.join.wire >= c.wires.length) {
        throw new Error(`wire junctions onto missing wire ${e.join.wire}`);
      }
      const parent = c.wires[e.join.wire];
      const segs = wireSegmentCount(parent.points);
      if (e.join.segment < 0 || e.join.segment >= segs) {
        throw new Error(
          `wire junctions onto segment ${e.join.segment} of wire ${e.join.wire}, ` +
            `which has ${segs} segment(s)`,
        );
      }
    }
  }
  if (isPinEndpoint(w.a) && isPinEndpoint(w.b) && w.a.comp === w.b.comp && w.a.pin === w.b.pin) {
    throw new Error(`wire loops from ${w.a.comp}.${w.a.pin} back to itself`);
  }
}

/**
 * Remove wires by index, cascading to junction dependents (recursively) and
 * renumbering survivors' join targets. Pure: returns a new array; entries
 * not affected are shared by reference.
 */
/**
 * Rotate one component (UI_OVERHAUL §77).
 *
 * Rotation is VISUAL ONLY: a `wiring.pin`'s direction is its `attrs.isOutput`
 * (the core derives a subcircuit's interface from it), and the two are now
 * decoupled — rotating a pin through all four facings never changes whether it
 * is an input or an output. Direction is changed explicitly in the Inspector's
 * "Output" toggle (or by choosing the palette's INPUT/OUTPUT tile).
 *
 * The attribute is kept canonical — an output writes `isOutput: true`, an input
 * leaves it out — so the Inspector's toggle cannot leave a trail of
 * `isOutput: false` for the version diff to report.
 */
function rotatedComponent(
  comp: CsxComponent,
  map: (rot: CsxComponent["rot"]) => CsxComponent["rot"],
): CsxComponent {
  return { ...comp, rot: map(comp.rot) };
}

/**
 * Turn every pin endpoint of a deleted component into a free endpoint at the
 * wire's current end. The polyline keeps its shape, so deleting a part leaves
 * visibly floating wires instead of silently deleting the copper around it.
 */
function detachDeletedPins(wires: readonly CsxWire[], ids: ReadonlySet<string>): CsxWire[] {
  const out: CsxWire[] = [];
  for (const w of wires) {
    const detachA = isPinEndpoint(w.a) && ids.has(w.a.comp);
    const detachB = isPinEndpoint(w.b) && ids.has(w.b.comp);
    if (!detachA && !detachB) {
      out.push(w);
      continue;
    }
    const points = dedupePoints(w.points);
    // An auto-connected pin-to-pin short is legitimately zero-length while both
    // pins exist; once a pin is gone it is a meaningless free dot, so drop it.
    if (new Set(points.map((p) => `${p[0]},${p[1]}`)).size < 2) continue;
    out.push(
      filterMidpoints({
        ...w,
        points,
        ...(detachA && { a: { free: [points[0][0], points[0][1]] as [number, number] } }),
        ...(detachB && {
          b: {
            free: [points[points.length - 1][0], points[points.length - 1][1]] as [number, number],
          },
        }),
      }),
    );
  }
  return out;
}

export function removeWiresCascade(wires: CsxWire[], roots: ReadonlySet<number>): CsxWire[] {
  if (roots.size === 0) return wires;
  const remap = wireRemovalRemap(wires, roots);
  const out: CsxWire[] = [];
  wires.forEach((w, i) => {
    if (!remap.has(i)) return;
    out.push({ ...w, a: remapJoin(w.a, remap), b: remapJoin(w.b, remap) });
  });
  return out;
}

/**
 * The surviving old wire index → new index map for deleting `roots` (and every
 * wire whose junction parent disappears). Cut needs this before it deletes:
 * clipboard external joins store old indices, and deleting shifts them.
 */
export function wireRemovalRemap(
  wires: readonly CsxWire[],
  roots: ReadonlySet<number>,
): Map<number, number> {
  const removed = new Set(roots);
  let grew = true;
  while (grew) {
    grew = false;
    wires.forEach((w, i) => {
      if (removed.has(i)) return;
      for (const e of [w.a, w.b]) {
        if (!isJoinEndpoint(e)) continue;
        const parent = e.join.wire;
        // A join to a wire that is already being removed (or to a stale index)
        // cannot survive: remove the dependent too instead of leaving a wire
        // whose target no longer exists.
        if (parent < 0 || parent >= wires.length || removed.has(parent)) {
          removed.add(i);
          grew = true;
          break;
        }
      }
    });
  }
  const remap = new Map<number, number>();
  let n = 0;
  wires.forEach((_, i) => {
    if (!removed.has(i)) remap.set(i, n++);
  });
  return remap;
}

function remapJoin(e: CsxEndpoint, remap: ReadonlyMap<number, number>): CsxEndpoint {
  if (!isJoinEndpoint(e)) return e; // a pin or a free end is unaffected by renumbering
  const wire = remap.get(e.join.wire);
  if (wire === undefined) {
    // Invariant violation — the closure should have removed this wire too.
    throw new Error(`internal: dangling junction onto wire ${e.join.wire} after cascade`);
  }
  return { join: { wire, segment: e.join.segment } };
}

/** Remap a pin endpoint's component id through the paste id map; null if outside the paste. */
function remapPasteEndpoint(
  e: CsxEndpoint,
  idMap: ReadonlyMap<string, string>,
  wireBase: number,
  side: "a" | "b",
  external: { a?: number; b?: number } | undefined,
  keepOutsideReferences: boolean,
): CsxEndpoint | null {
  if (isPinEndpoint(e)) {
    const comp = idMap.get(e.comp);
    if (comp !== undefined) return { comp, pin: e.pin };
    // Keep a pin reference to the same existing component (the register's clock
    // source, say) when copying within one circuit. Across circuits that id does
    // not exist, so the old "drop the partial wire" rule applies.
    return keepOutsideReferences ? e : null;
  }
  if (isJoinEndpoint(e)) {
    const outside = side === "a" ? external?.a : external?.b;
    if (outside !== undefined) {
      return keepOutsideReferences ? { join: { wire: outside, segment: e.join.segment } } : null;
    }
    // copySelection leaves an included join at a clipboard-local index; move it
    // past the wires already in the destination circuit.
    return { join: { wire: e.join.wire + wireBase, segment: e.join.segment } };
  }
  return e; // a free end is unaffected by the paste's id remapping
}

/** Move a free endpoint's stored coordinate with the rest of the wire. */
function translateEndpoint(e: CsxEndpoint, offset: { x: number; y: number }): CsxEndpoint {
  if (!isFreeEndpoint(e)) return e;
  return { free: [e.free[0] + offset.x, e.free[1] + offset.y] };
}

/** Rotation cycle E→S→W→N (mirrors editor/layout.nextRotation; kept local to stay schema-only). */
function nextRot(rot: CsxComponent["rot"]): CsxComponent["rot"] {
  switch (rot) {
    case undefined:
    case "E":
      return "S";
    case "S":
      return "W";
    case "W":
      return "N";
    case "N":
      return "E";
  }
}

/** Inverse cycle (E→N→W→S) — arrow-key rotation the other way (§20). */
function prevRot(rot: CsxComponent["rot"]): CsxComponent["rot"] {
  switch (rot) {
    case undefined:
    case "E":
      return "N";
    case "N":
      return "W";
    case "W":
      return "S";
    case "S":
      return "E";
  }
}

// ---- wire-geometry repair (keeps routes orthogonal across edits) ----

const REPAIR_EPS = 1e-9;

const FACING_VEC: Record<Rotation, { x: number; y: number }> = {
  N: { x: 0, y: -1 },
  E: { x: 1, y: 0 },
  S: { x: 0, y: 1 },
  W: { x: -1, y: 0 },
};

/** Axis a pin's escape stub runs along for a given facing. */
function facingAxis(facing: Rotation): "h" | "v" {
  return facing === "E" || facing === "W" ? "h" : "v";
}

/** Exact point comparison: authored coordinates are exact, so no tolerance. */
function samePoints(a: readonly [number, number][], b: readonly [number, number][]): boolean {
  return a.length === b.length && a.every((p, i) => p[0] === b[i][0] && p[1] === b[i][1]);
}

/** Whether two authored coordinates name the same point (float-tolerant). */
function nearPoint(a: [number, number], b: [number, number]): boolean {
  return Math.abs(a[0] - b[0]) < REPAIR_EPS && Math.abs(a[1] - b[1]) < REPAIR_EPS;
}

/**
 * Drop midpoints no longer present as vertices of `w.points` (the wire was
 * reshaped and a user midpoint was edited away), clearing the field when none
 * remain. Returns `w` unchanged when nothing was dropped.
 */
function filterMidpoints(w: CsxWire): CsxWire {
  if (w.midpoints === undefined) return w;
  const last = w.points.length - 1;
  const kept = w.midpoints.filter((m) =>
    w.points.some((p, i) => i > 0 && i < last && nearPoint(p, m)),
  );
  if (kept.length === w.midpoints.length) return w;
  if (kept.length === 0) {
    const next = { ...w };
    delete next.midpoints;
    return next;
  }
  return { ...w, midpoints: kept };
}

function sameWireList(a: readonly CsxWire[], b: readonly CsxWire[]): boolean {
  return a.length === b.length && a.every((w, i) => w === b[i]);
}

/**
 * Follow a part's geometry with one wire (UI_OVERHAUL §56/§81): an end that
 * names a pin of a part in `ids` returns to that pin, its adjacent bend is
 * nudged onto the pin's new facing side so the stub never dives back through
 * the body, and the end segment is repaired so the route stays orthogonal —
 * never a diagonal stub. Pure, and the identity when nothing moved (same point
 * list in, same object out), which is what lets the caller cheaply tell which
 * wires really changed. A join end, an orphaned reference, and a pin that did
 * not move are all left exactly as they were.
 */
export function followWire(
  w: CsxWire,
  ids: ReadonlySet<string>,
  byId: ReadonlyMap<string, CsxComponent>,
  geom: NonNullable<CircuitDocument["pinGeometry"]>,
): CsxWire {
  // The format permits empty `points` for one implied straight segment. Older
  // migrations (notably v5→v6 reset ties) write exactly that; materialize the
  // two attachment points so rendering, hit-testing, dragging and segment ops
  // do not have to special-case an undrawn wire everywhere.
  if (w.points.length < 2) {
    const at = (ep: CsxWire["a"]): [number, number] | null => {
      if (isFreeEndpoint(ep)) return [ep.free[0], ep.free[1]];
      if (!isPinEndpoint(ep)) return null;
      const comp = byId.get(ep.comp);
      if (comp === undefined) return null;
      const g = geom(comp, ep.pin);
      return g === null ? null : [g.pos[0], g.pos[1]];
    };
    const a = at(w.a);
    const b = at(w.b);
    if (a !== null && b !== null) w = { ...w, points: [a, b] };
  }
  const ends: ("a" | "b")[] = [];
  if (isPinEndpoint(w.a) && ids.has(w.a.comp)) ends.push("a");
  if (isPinEndpoint(w.b) && ids.has(w.b.comp)) ends.push("b");
  if (ends.length === 0 || w.points.length < 2) return w;
  let points = w.points.map((p) => [p[0], p[1]] as [number, number]);
  for (const end of ends) {
    const ep = end === "a" ? w.a : w.b;
    if (!isPinEndpoint(ep)) continue;
    const comp = byId.get(ep.comp);
    if (comp === undefined) continue;
    const g = geom(comp, ep.pin);
    if (g === null) continue; // orphan endpoint: leave geometry alone
    const idx = end === "a" ? 0 : points.length - 1;
    points[idx] = [g.pos[0], g.pos[1]];
    // A 180° rotation — or a grown body — puts the pin somewhere else: nudge
    // the adjacent bend onto the facing side so the stub stays on its axis.
    if (points.length >= 3) {
      const adjIdx = end === "a" ? 1 : points.length - 2;
      const adj = points[adjIdx];
      const v = FACING_VEC[g.facing];
      const along = (adj[0] - g.pos[0]) * v.x + (adj[1] - g.pos[1]) * v.y;
      if (along < 0) {
        if (v.x !== 0) {
          adj[0] = g.pos[0] + v.x * Math.max(Math.abs(adj[0] - g.pos[0]), 0.5);
        } else {
          adj[1] = g.pos[1] + v.y * Math.max(Math.abs(adj[1] - g.pos[1]), 0.5);
        }
      }
    }
    points = repairEnd(points, end, facingAxis(g.facing));
  }
  return filterMidpoints(samePoints(points, w.points) ? w : { ...w, points });
}

/** Axis of an axis-aligned segment; null when diagonal or zero-length. */
function segmentAxis(a: [number, number], b: [number, number]): "h" | "v" | null {
  if (Math.abs(a[1] - b[1]) < REPAIR_EPS && Math.abs(a[0] - b[0]) < REPAIR_EPS) return null;
  if (Math.abs(a[1] - b[1]) < REPAIR_EPS) return "h";
  if (Math.abs(a[0] - b[0]) < REPAIR_EPS) return "v";
  return null;
}

/**
 * Drop consecutive duplicate points — a zero-length segment is never valid.
 * Falls back to a plain copy when deduping would leave fewer than two points
 * (a caller needs a valid polyline, and such a collapse is a deeper defect).
 */
function dedupePoints(pts: readonly [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (
      last === undefined ||
      Math.abs(last[0] - p[0]) >= REPAIR_EPS ||
      Math.abs(last[1] - p[1]) >= REPAIR_EPS
    ) {
      out.push([p[0], p[1]]);
    }
  }
  return out.length >= 2 ? out : pts.map((p) => [p[0], p[1]]);
}

/**
 * Re-establish orthogonality after one endpoint of a wire moved. Walks
 * inward from that end, alternating segment axes h/v (the pattern every
 * generated route follows): each segment is forced onto its expected axis
 * by sliding the next break point's perpendicular coordinate; the far
 * endpoint never moves — when the walk reaches it, a corner is spliced in
 * instead. Pure; returns a new point list.
 */
export function repairEnd(
  points: readonly [number, number][],
  end: "a" | "b",
  axis: "h" | "v" | null,
): [number, number][] {
  const pts = points.map((p) => [p[0], p[1]] as [number, number]);
  if (axis === null || pts.length < 2) return dedupePoints(pts);
  const forward = end === "a";
  const at = (i: number) => (forward ? i : pts.length - 1 - i);
  let want: "h" | "v" = axis;
  let i = 0;
  let guard = pts.length + 2;
  while (i + 1 < pts.length && guard-- > 0) {
    const p = pts[at(i)];
    const q = pts[at(i + 1)];
    if (segmentAxis(p, q) !== want) {
      if (at(i + 1) === (forward ? pts.length - 1 : 0)) {
        // The far end is the other wire endpoint — splice in a corner.
        const corner: [number, number] = want === "h" ? [q[0], p[1]] : [p[0], q[1]];
        pts.splice(forward ? at(i + 1) : at(i), 0, corner);
        return dedupePoints(pts);
      }
      if (want === "h") q[1] = p[1];
      else q[0] = p[0];
      if (Math.abs(q[0] - p[0]) < REPAIR_EPS && Math.abs(q[1] - p[1]) < REPAIR_EPS) {
        pts.splice(at(i + 1), 1); // collapsed onto p — drop it, retry the same axis
        continue;
      }
    }
    want = want === "h" ? "v" : "h";
    i++;
  }
  return dedupePoints(pts);
}

/** Closest point on segment ab (clamped projection). */
function nearestOnSegment(
  p: [number, number],
  a: [number, number],
  b: [number, number],
): [number, number] {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const lenSq = abx * abx + aby * aby;
  if (lenSq === 0) return [a[0], a[1]];
  let t = ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return [a[0] + t * abx, a[1] + t * aby];
}

/** Closest point on a polyline, with the segment index and parameter. */
function closestOnPolyline(
  points: readonly [number, number][],
  p: [number, number],
): { seg: number; t: number; point: [number, number] } | null {
  if (points.length < 2) return null;
  let best: { seg: number; t: number; point: [number, number]; d: number } | null = null;
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i];
    const b = points[i + 1];
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const len2 = abx * abx + aby * aby;
    const t = len2 === 0 ? 0 : ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / len2;
    const clamped = Math.max(0, Math.min(1, t));
    const q: [number, number] = [a[0] + abx * clamped, a[1] + aby * clamped];
    const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
    if (best === null || d < best.d) best = { seg: i, t: clamped, point: q, d };
  }
  return best;
}

/**
 * Make every junction meeting point a vertex on its parent polyline. Pure
 * geometry: the parent keeps its endpoints and net, but a later segment pick
 * (second click) can stop at the branch/intersection rather than spanning it.
 */
export function insertJunctionVertices(wires: readonly CsxWire[]): CsxWire[] {
  type JoinRef = { child: number; end: "a" | "b"; at: [number, number] };
  const joinsByParent = new Map<number, JoinRef[]>();
  wires.forEach((w, child) => {
    for (const end of ["a", "b"] as const) {
      const ep = w[end];
      if (!isJoinEndpoint(ep)) continue;
      const at = end === "a" ? w.points[0] : w.points[w.points.length - 1];
      if (at === undefined) continue;
      const list = joinsByParent.get(ep.join.wire) ?? [];
      list.push({ child, end, at: [at[0], at[1]] });
      joinsByParent.set(ep.join.wire, list);
    }
  });
  if (joinsByParent.size === 0) return wires as CsxWire[];

  let changed = false;
  const out = wires.slice();
  for (const [parentIdx, joins] of joinsByParent) {
    const parent = out[parentIdx];
    if (parent === undefined || parent.points.length < 2) continue;
    const inserts = new Map<number, { t: number; point: [number, number] }[]>();
    for (const join of joins) {
      const at = join.at;
      const existing = parent.points.some(
        (p) => Math.abs(p[0] - at[0]) < 1e-9 && Math.abs(p[1] - at[1]) < 1e-9,
      );
      if (existing) continue;
      const near = closestOnPolyline(parent.points, at);
      if (near === null) continue;
      const list = inserts.get(near.seg) ?? [];
      if (!list.some((x) => x.point[0] === near.point[0] && x.point[1] === near.point[1])) {
        list.push({ t: near.t, point: near.point });
      }
      inserts.set(near.seg, list);
    }
    if (inserts.size === 0) continue;
    const points: [number, number][] = [];
    for (let i = 0; i < parent.points.length; i++) {
      points.push([parent.points[i][0], parent.points[i][1]]);
      const list = inserts.get(i);
      if (list === undefined) continue;
      list.sort((x, y) => x.t - y.t);
      for (const insert of list) {
        const last = points[points.length - 1];
        if (
          Math.abs(last[0] - insert.point[0]) < 1e-9 &&
          Math.abs(last[1] - insert.point[1]) < 1e-9
        )
          continue;
        points.push([insert.point[0], insert.point[1]]);
      }
    }
    out[parentIdx] = { ...parent, points };
    changed = true;
  }
  if (!changed) return wires as CsxWire[];

  // Re-seat every join's segment index against the new vertices.
  for (let i = 0; i < out.length; i++) {
    const w = out[i];
    let next: CsxWire | null = null;
    for (const end of ["a", "b"] as const) {
      const base: CsxWire = next ?? w;
      const ep: CsxEndpoint = base[end];
      if (!isJoinEndpoint(ep)) continue;
      const parent = out[ep.join.wire];
      if (parent === undefined) continue;
      const at = end === "a" ? base.points[0] : base.points[base.points.length - 1];
      if (at === undefined) continue;
      const near = closestOnPolyline(parent.points, [at[0], at[1]]);
      if (near === null || near.seg === ep.join.segment) continue;
      next = {
        ...base,
        [end]: { join: { wire: ep.join.wire, segment: near.seg } },
      };
    }
    if (next !== null) out[i] = next;
  }
  // A join that was already slightly off its parent (a hand-authored or older
  // file) is now on a known segment; project the child endpoint onto it too.
  return repairJunctionGeometry(out);
}

/** Turn any self-join (a structural impossible bridge) into a free end. */
function sealSelfJoinWires(wires: CsxWire[]): CsxWire[] {
  let changed = false;
  const out = wires.map((w, i) => {
    let next = w;
    for (const end of ["a", "b"] as const) {
      const ep = next[end];
      if (!isJoinEndpoint(ep) || ep.join.wire !== i) continue;
      const point = end === "a" ? next.points[0] : next.points[next.points.length - 1];
      next = { ...next, [end]: { free: point ?? [0, 0] } };
      changed = true;
    }
    return next;
  });
  return changed ? out : wires;
}

/** Re-seat every junction after a parent wire changed shape; identity when clean. */
function repairJunctionGeometry(wires: CsxWire[]): CsxWire[] {
  wires = sealSelfJoinWires(wires);
  if (!junctionNeedsRepair(wires)) return wires;
  let out = wires;
  out = reprojectJunctionDependents(out);
  return out;
}

/** True when any join endpoint is off its parent's referenced segment. */
function junctionNeedsRepair(wires: readonly CsxWire[]): boolean {
  for (const w of wires) {
    if (w.points.length === 1) return true;
    for (const end of ["a", "b"] as const) {
      const ep = w[end];
      if (!isJoinEndpoint(ep)) continue;
      const parent = wires[ep.join.wire];
      if (parent === undefined) return true;
      const seg = ep.join.segment;
      if (seg < 0 || seg >= wireSegmentCount(parent.points)) return true;
      // Empty points are one implied straight segment; there is no stored
      // point to reproject the child onto, and segment 0 is already valid.
      if (parent.points.length < 2) continue;
      const p = end === "a" ? w.points[0] : w.points[w.points.length - 1];
      if (p === undefined) continue;
      const near = nearestOnSegment(p, parent.points[seg], parent.points[seg + 1]);
      if (Math.hypot(p[0] - near[0], p[1] - near[1]) > REPAIR_EPS) return true;
    }
  }
  return false;
}

/**
 * Junction geometry invariant: a join endpoint must lie on its target
 * segment. Re-seat every join to a fixed point, not just later-index children:
 * Rust accepts a join to any wire index (including forward references and
 * chains), and a moved parent can affect a wire that itself parents another
 * join. Iterating to stability also preserves an unrelated join already sitting
 * on an interior parent vertex (its point is still on its stored segment, so
 * there is nothing to change). Pure.
 */
export function reprojectJunctionDependents(wires: readonly CsxWire[]): CsxWire[] {
  const out: CsxWire[] = wires.slice();
  // A join chain is at most one per wire end; n+2 passes are more than enough
  // to propagate a move through every chain, even with forward references.
  const maxRounds = Math.max(2, out.length + 2);
  for (let round = 0; round < maxRounds; round++) {
    let changed = false;
    for (let i = 0; i < out.length; i++) {
      const w = out[i];
      if (w === undefined) continue;
      for (const end of ["a", "b"] as const) {
        const ep = w[end];
        if (!isJoinEndpoint(ep)) continue;
        const parent = out[ep.join.wire];
        if (parent === undefined) continue;
        if (parent.points.length < 2) {
          // Empty points are one implied straight segment; only the segment
          // index has to be canonical.
          if (ep.join.segment !== 0) {
            out[i] = { ...w, [end]: { join: { wire: ep.join.wire, segment: 0 } } };
            changed = true;
          }
          continue;
        }
        if (w.points.length < 2) continue;
        const segCount = wireSegmentCount(parent.points);
        const segment = Math.max(0, Math.min(ep.join.segment, segCount - 1));
        const pts = w.points.map((p) => [p[0], p[1]] as [number, number]);
        const idx = end === "a" ? 0 : pts.length - 1;
        const adjIdx = end === "a" ? 1 : pts.length - 2;
        const at = pts[idx];
        // Keep the stored segment: join identity includes it, and switching to
        // a merely-nearer neighbour would silently change the engine's
        // mid-segment attachment (and timing) on an unrelated edit.
        const targetPoint = nearestOnSegment(
          at,
          parent.points[segment],
          parent.points[segment + 1],
        );
        const pointMoved = Math.hypot(at[0] - targetPoint[0], at[1] - targetPoint[1]) > REPAIR_EPS;
        const segmentMoved = segment !== ep.join.segment;
        if (!pointMoved && !segmentMoved) continue;
        const axis = segmentAxis(pts[idx], pts[adjIdx]);
        if (pointMoved) pts[idx] = [targetPoint[0], targetPoint[1]];
        out[i] = filterMidpoints({
          ...w,
          [end]: { join: { wire: ep.join.wire, segment } },
          points: repairEnd(pts, end, axis),
        });
        changed = true;
      }
    }
    if (!changed) break;
  }
  return out;
}

/**
 * The first free default name for a new pin on `c`: `in0`, `in1`, … for an input,
 * `out0`, … for an output. Compared case-insensitively — the names are labels a
 * person reads, and `IN0` beside `in0` would be a trap (UI_OVERHAUL §99).
 */
export function freePinName(
  c: { components: readonly { name?: string }[] },
  isOutput: boolean,
): string {
  const taken = new Set(c.components.map((x) => (x.name ?? "").toLowerCase()));
  const prefix = isOutput ? "out" : "in";
  let n = 0;
  while (taken.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

/**
 * The first free `<base>2`, `<base>3`, … name (compared case-insensitively),
 * used when a copy/paste clones a part whose name already exists in the target
 * circuit. Interface pins go through [`freePinName`] instead.
 */
export function uniqueName(base: string, taken: ReadonlySet<string>): string {
  let n = 2;
  while (taken.has(`${base}${n}`.toLowerCase())) n++;
  return `${base}${n}`;
}
