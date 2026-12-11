import type { CircuitDocument } from "../model/document";
import { removeWiresCascade, wireRemovalRemap } from "../model/document";
import type { CsxCircuit, CsxComponent, CsxEndpoint, CsxWire, Rotation } from "../model/csx";
import { isJoinEndpoint, isPinEndpoint } from "../model/csx";
import type { SelectionModel } from "../model/selection";
import { snap, snapPoint } from "../render/camera";
import { compPins, compSize, gateInputCount, negateList, pinShown } from "./catalog";
import {
  applyClockDefaults,
  applyPasteDefaults,
  nextPlaceSeq,
  type ClipboardDefault,
} from "./clockDefaults";
import type { Rect, Vec2 } from "../render/geom";
import type { PointerInfo } from "../components/CanvasHost";
import { compLayout, nextRotation, prevRotation } from "./layout";
import type { DocScene, Hit, SceneOverlay, SceneWarning, WireHit } from "./docScene";
import { tunnelLabel, generatedWireSet, tunnelLabels } from "./tunnels";
import { cleanPolyline, dirVector, perpendicularDirs, routeLeg, type LegEnd } from "./route";
import { nextValueCardMode, VALUE_CARD_MODES, type ValueCardMode } from "../lib/radix";

/** How close to a branch wire a click counts as "on" it (grid units). */
const BRANCH_TOL = 0.5;

/**
 * Stable identity for a palette placement seed. Two tiles can share a component
 * type (INPUT/OUTPUT are both `wiring.pin`), so the active tile is matched by
 * the whole seed — type, seeded name and attrs — not the type alone.
 */
export function placementKey(spec: {
  type: string;
  attrs?: Record<string, unknown>;
  name?: string;
}): string {
  const attrs = Object.entries(spec.attrs ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(",");
  return `${spec.type}|${spec.name ?? ""}|${attrs}`;
}

/** Distance from `p` to a polyline (0 for a wire with no drawn path). */
function distanceToPolyline(p: Vec2, points: readonly [number, number][]): number {
  if (points.length < 2) return Number.POSITIVE_INFINITY; // undrawn: no geometry
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i + 1 < points.length; i++) {
    const [ax, ay] = points[i];
    const [bx, by] = points[i + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.y - ay) * dy) / len2));
    const nx = ax + t * dx;
    const ny = ay + t * dy;
    best = Math.min(best, Math.hypot(p.x - nx, p.y - ny));
  }
  return best;
}

/**
 * Force a polyline orthogonal by splicing a corner into any diagonal segment
 * (horizontal run, then vertical). The router only ever emits orthogonal routes,
 * so this guards the interactive EDITS — a segment slide on a wire that already
 * crosses itself can otherwise leave a skew.
 */
function orthogonalize(points: readonly Vec2[]): Vec2[] {
  const out: Vec2[] = [];
  for (const p of points) {
    const prev = out[out.length - 1];
    if (prev !== undefined && Math.abs(prev.x - p.x) > 1e-9 && Math.abs(prev.y - p.y) > 1e-9) {
      out.push({ x: p.x, y: prev.y });
    }
    out.push({ x: p.x, y: p.y });
  }
  return cleanPolyline(out);
}

/**
 * ToolMachine (FRONTEND.md U3): the editor interaction state machine,
 * DOM-free and unit-testable. Pointer/key events go in (world coords),
 * document ops + selection + overlay state come out. The React host
 * (EditorCanvas) subscribes via `onChange` to re-render.
 *
 * Gestures:
 *  - click empty space         box select (Ctrl/Shift adds); click = clear
 *  - click component/wire      select (Shift toggles)
 *  - drag component body       move selection, wires glued (one undo step)
 *  - click a pin               start wiring: every further CLICK plants a
 *                              bend exactly where clicked; the route leaves
 *                              pins along their facing and enters targets
 *                              from the correct side (editor/route.ts);
 *                              X flips the corner preference; finish on a
 *                              pin, or drop onto a wire → junction dot;
 *                              Esc / right-click cancels. A DRAG from a pin
 *                              (press → sweep → release) finishes the wire on
 *                              release, over a pin/wire under the pointer
 *                              (UI_OVERHAUL §13), so both gestures work.
 *  - drag from a wire          start wiring with a junction at the press point
 *  - drag a wire bend          re-route the two adjacent legs through the
 *                              dragged point (corner handles select the wire)
 *  - R rotate · Del delete · Ctrl+C/V copy-paste · Ctrl+A select all
 *    (undo/redo and key dispatch live in EditorCanvas/App)
 *
 * Pan/zoom live in CanvasHost (UI_OVERHAUL.md §1: middle-drag,
 * Space+left-drag, right-drag, Shift+left-drag pan) — the machine only ever
 * sees clicks and plain-left gestures.
 */

/** What the pointer is over, for the canvas cursor hint (UI_OVERHAUL §55). */
type HoverCursor = "none" | "pin" | "bubble" | "bend" | "wire" | "target";

type DragState =
  | { kind: "idle" }
  | {
      kind: "maybe-drag";
      start: Vec2;
      wireStart: { wireIdx: number; segment: number; point: Vec2 } | null;
      /**
       * Set when the press landed on an ALREADY-selected wire: a sweep then
       * slides that whole drawn segment perpendicular (its middle, not only a
       * corner handle). Null means the usual "drag off a wire to branch".
       */
      segmentStart: { wireIdx: number; segment: number } | null;
    }
  | { kind: "dragging"; start: Vec2; applied: Vec2 }
  | {
      kind: "wire-bend";
      wireIdx: number;
      pointIdx: number;
      original: [number, number][];
      /** The wire's user midpoints at press time (so a dragged bend keeps its status). */
      midpoints?: [number, number][];
    }
  | {
      kind: "wire-segment";
      wireIdx: number;
      segment: number;
      original: [number, number][];
      /** The wire's user midpoints at press time (so a slid bend keeps its status). */
      midpoints?: [number, number][];
    }
  | { kind: "boxing"; start: Vec2; current: Vec2; additive: boolean };

interface WiringState {
  from: CsxEndpoint;
  /** The sheet this wire started in — a switch abandons it (ids repeat per sheet). */
  circuit: number;
  /** Start-end routing context: pin facing + body, or junction exit dir. */
  startDir: Rotation | null;
  startBody: Rect | null;
  /** Planted anchor points (first = the from-endpoint coordinate). */
  anchors: Vec2[];
  /** User-chosen interior waypoints (the clicks that became wire midpoints). */
  midpoints: Vec2[];
  cursor: Vec2;
  /** X key while routing: prefer turning early (corner flip). */
  flip: boolean;
}

/**
 * Orthogonal route between two free anchors: zero points when already
 * aligned, else one corner — horizontal-first when |dx| ≥ |dy|. Superseded
 * by editor/route.ts for all editor legs; kept for its unit contract and
 * for callers that genuinely have no facing/obstacle context.
 */
export function manhattanRoute(a: Vec2, b: Vec2): Vec2[] {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (dx === 0 || dy === 0) return [];
  return Math.abs(dx) >= Math.abs(dy) ? [{ x: b.x, y: a.y }] : [{ x: a.x, y: b.y }];
}

/** Direction of travel between the last two points (null when unknown). */
function incomingDir(points: readonly Vec2[]): Rotation | null {
  const n = points.length;
  if (n < 2) return null;
  const p = points[n - 2];
  const q = points[n - 1];
  if (Math.abs(q.y - p.y) < 1e-9) return q.x > p.x ? "E" : "W";
  if (Math.abs(q.x - p.x) < 1e-9) return q.y > p.y ? "S" : "N";
  return null;
}

function dot2(a: Vec2, b: Vec2): number {
  return a.x * b.x + a.y * b.y;
}

function p2v(p: [number, number]): Vec2 {
  return { x: p[0], y: p[1] };
}

/** Exact point equality (both coordinates come from the same grid math). */
function sameVec(a: Vec2, b: Vec2): boolean {
  return Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9;
}

/** How close a dropped pin must be to another pin/wire to auto-connect. */
const AUTO_CONNECT_TOL = 0.1;

/** A non-degenerate lead from `a` to `b`; a coincident pair stays a 2-point short. */
function structuralLead(a: Vec2, b: Vec2): [number, number][] {
  if (Math.hypot(b.x - a.x, b.y - a.y) < 1e-6) {
    // Two coincident pins ARE the connection. A two-point wire at one coordinate
    // is the canonical short: the netlist unions its endpoints, the renderer
    // draws nothing, and the pins visibly touch. (The route check allows this
    // one structural zero-length case.)
    return [
      [a.x, a.y],
      [b.x, b.y],
    ];
  }
  if (a.x === b.x || a.y === b.y) {
    return [
      [a.x, a.y],
      [b.x, b.y],
    ];
  }
  // Orthogonal detour (wires never run diagonally).
  return [
    [a.x, a.y],
    [b.x, a.y],
    [b.x, b.y],
  ];
}

function samePinEnd(a: CsxEndpoint, b: CsxEndpoint): boolean {
  return isPinEndpoint(a) && isPinEndpoint(b) && a.comp === b.comp && a.pin === b.pin;
}

/** Stable key for one endpoint in a planned connection. */
function endpointKey(e: CsxEndpoint): string {
  if (isPinEndpoint(e)) return `p:${e.comp}:${e.pin}`;
  if (isJoinEndpoint(e)) return `j:${e.join.wire}:${e.join.segment}`;
  return `f:${e.free[0]}:${e.free[1]}`;
}

function pairKey(a: CsxEndpoint, b: CsxEndpoint): string {
  return [endpointKey(a), endpointKey(b)].sort().join("|");
}

/** Does an existing wire directly join these two pins? */
function wireConnectsPins(c: CsxCircuit, a: CsxEndpoint, b: CsxEndpoint): boolean {
  return c.wires.some(
    (w) => (samePinEnd(w.a, a) && samePinEnd(w.b, b)) || (samePinEnd(w.a, b) && samePinEnd(w.b, a)),
  );
}

/** Is this pin already an endpoint of, or branched onto, the given wire? */
function pinOnWire(c: CsxCircuit, pin: CsxEndpoint, wireIdx: number): boolean {
  const target = c.wires[wireIdx];
  if (target === undefined) return true;
  if (samePinEnd(target.a, pin) || samePinEnd(target.b, pin)) return true;
  return c.wires.some(
    (w) =>
      [w.a, w.b].some((e) => samePinEnd(e, pin)) &&
      [w.a, w.b].some((e) => isJoinEndpoint(e) && e.join.wire === wireIdx),
  );
}

/** True when two endpoints name the same pin or the same wire junction. */
function sameEndpoint(a: CsxEndpoint, b: CsxEndpoint): boolean {
  if (isPinEndpoint(a) && isPinEndpoint(b)) return a.comp === b.comp && a.pin === b.pin;
  if (isJoinEndpoint(a) && isJoinEndpoint(b)) {
    return a.join.wire === b.join.wire && a.join.segment === b.join.segment;
  }
  return false;
}

/** True when `a` is at least as close to `p` as `b` is (hit-test tie-break). */
function nearer(a: Vec2, b: Vec2, p: Vec2): boolean {
  return Math.hypot(p.x - a.x, p.y - a.y) <= Math.hypot(p.x - b.x, p.y - b.y);
}

const DRAG_THRESHOLD = 0.3; // grid units before a press becomes a drag
/** Two presses on the same wire within this window are a double-press (move). */
const WIRE_DOUBLE_PRESS_MS = 350;

/**
 * How far the pointer may wander from where it went down and still count as a
 * CLICK rather than a drag. A real mouse rarely holds perfectly still, and
 * `DRAG_THRESHOLD` (0.3) is small enough that an ordinary click can "sweep" —
 * which used to turn a click on a pin into a drag that then cancelled itself on
 * release, so the wire never started. Anything past this is an intended drag.
 */
const CLICK_SLOP = 1; // grid units
const PASTE_OFFSET = 1;
/**
 * Pin grab radius used when a DRAG-release finishes a wire (UI_OVERHAUL §13):
 * a whole grid unit, so dropping the wire anywhere on the target part's edge
 * connects to its nearest terminal instead of silently staying in routing
 * mode (the bug that made wiring feel unusable).
 */
const RELEASE_PIN_TOL = 1;

/** The clipboard payload. `externalJoins` is keyed by clipboard-wire index. */
type PasteBuffer = {
  components: CsxComponent[];
  wires: CsxWire[];
  defaults: ClipboardDefault[];
  externalJoins: Map<number, { a?: number; b?: number }>;
  /** Geometry keys for the outside parent wires, keyed the same way. */
  externalKeys: Map<number, { a?: string; b?: string }>;
  /** Circuit the clipboard was taken from; outside refs only make sense there. */
  sourceCircuit: number;
};

/**
 * Body top-left for a placement whose CENTER sits at `pos` (UI_OVERHAUL §10):
 * the ghost follows the cursor under its middle — like the palette drag-drop
 * path — instead of hanging the body's top-left off the pointer. Rounded to
 * whole grid units because `.csx` positions are integers.
 */
function placementBodyPos(
  p: { type: string; pos: Vec2; attrs?: Record<string, unknown>; rot?: CsxComponent["rot"] },
  circuits: readonly CsxCircuit[],
): Vec2 {
  if (p.type === "wiring.tunnel") {
    const probe: CsxComponent = {
      id: "$placing",
      type: p.type,
      pos: [0, 0],
      rot: p.rot ?? "E",
      ...(p.attrs !== undefined && { attrs: p.attrs }),
    };
    const local = compLayout(probe, circuits).pins.find((pin) => pin.name === "local");
    if (local !== undefined) {
      return {
        x: Math.round(p.pos.x) - Math.round(local.x),
        y: Math.round(p.pos.y) - Math.round(local.y),
      };
    }
  }
  const { w, h } = compSize({ type: p.type, attrs: p.attrs ?? {} }, circuits);
  return { x: Math.round(p.pos.x - w / 2), y: Math.round(p.pos.y - h / 2) };
}

/**
 * Canvas context menu state (UI_OVERHAUL §75): what a right-click on the canvas
 * offers. The machine REPORTS it (the host renders the menu and routes the
 * chosen command back through the public ones below), so it is plain data.
 */
export interface CanvasMenuState {
  /** Viewport position of the press — where the overlay goes. */
  x: number;
  y: number;
  /** What the pointer was over (the menu's title and item set). */
  on: "component" | "wire" | "canvas";
  /** The part type under the pointer, for the title (null off a part). */
  compType: string | null;
  /** How many components / wires the commands would act on. */
  components: number;
  wires: number;
  /** A single wire segment is narrowed: Delete shortens the wire (§65). */
  segment: boolean;
  /** A paste is possible (the clipboard holds components). */
  clipboard: boolean;
  /** A wire under the pointer / in the selection carries user midpoints (v10). */
  midpoints: boolean;
}

export class ToolMachine {
  private drag: DragState = { kind: "idle" };
  private wiring: WiringState | null = null;
  private placing: {
    type: string;
    pos: Vec2;
    rot: CsxComponent["rot"];
    /** Placement attrs (e.g. a subcircuit instance's target circuit). */
    attrs?: Record<string, unknown>;
    /** Shift-picked from the palette: keep placing until cancelled. */
    sticky: boolean;
    /** A `wiring.pin`'s seeded name (the palette's `CLK`/`RST` tiles). */
    name?: string;
  } | null = null;
  private hoverHit: Hit | null = null;
  /** The warning under the pointer, so hover can explain a flash (4.2). */
  private hoverWarning: SceneWarning | null = null;
  /** What the pointer is over — drives the canvas cursor hint (§55). */
  private hoverCursor: HoverCursor = "none";
  /** The gate input bubble zone under the pointer, for the hover ring (§103). */
  private hoverBubble: Vec2 | null = null;
  /** The wire a press started on (a bend drag or a junction wire), if any. */
  private pressWireIdx: number | null = null;
  /** Last wire press, for the double-press-to-move gesture. */
  private lastWirePress: { wireIdx: number; at: number; pos: Vec2 } | null = null;
  /** The momentary io.button currently held, if any. */
  private pressButton: string | null = null;
  private wireInfo: { wireIdx: number; pos: Vec2; mode: ValueCardMode } | null = null;
  /**
   * The base each wire's info card reads in, remembered per wire for the life of
   * this document (a new ToolMachine is built per document, so the map starts
   * empty on load). A wire not in it yet reads binary (UI_OVERHAUL §56).
   */
  private readonly wireInfoModes = new Map<number, ValueCardMode>();
  /**
   * Left-press origin and whether the pointer has swept past
   * `DRAG_THRESHOLD` since. Distinguishes a drag-wire gesture (press on a
   * pin/wire → sweep → release) from a click: a swept release finishes the
   * wire on whatever is under the pointer. Click-click wiring is unaffected.
   */
  private pressStart: Vec2 | null = null;
  private pressSwept = false;
  /**
   * The furthest the pointer travelled from `pressStart` during this press —
   * monotonic, unlike `pressSwept` (which only records that the drag threshold
   * was crossed at all). `up` uses it to tell a jittery CLICK (`≤ CLICK_SLOP`)
   * from a deliberate drag that happens to end back near where it began.
   */
  private pressMaxDist = 0;
  /** The pointer's last world position (paste drops under the mouse). */
  private lastPointer: Vec2 | null = null;
  private clipboard: PasteBuffer | null = null;
  /**
   * A paste waiting to be dropped: the clipboard payload plus the translation
   * currently under the pointer. Nothing is inserted into the document (and
   * nothing reconnects) until the click/release.
   */
  private pasting: (PasteBuffer & { offset: Vec2; center: Vec2 }) | null = null;
  /** Fired when a component is double-clicked (opens the right-dock Inspector). */
  onEditComponent?: (compId: string, focusField?: string) => void;
  /** Fired by Shift+click on a clock: step the simulation one tick (§47). */
  onTick?: () => void;
  /** Right-click on a subcircuit instance: jump to its definition (App switches tabs). */
  /** `compId` is the instance that was opened, so the app can enter *it*. */
  onOpenSubcircuit?: (circuit: string, compId?: string) => void;
  /** A right-click opened the canvas context menu (§75). */
  onCanvasMenu?: (menu: CanvasMenuState) => void;
  /**
   * A momentary push button held down (`down` true) or released (`down` false):
   * drives its `out` pin while pressed (UI decision).
   */
  onButton?: (compId: string, down: boolean) => void;
  /** Bumped on every state change so the host re-renders. */
  version = 0;

  constructor(
    private readonly doc: CircuitDocument,
    private readonly scene: DocScene,
    private readonly selection: SelectionModel,
    private readonly circuitIdx: () => number,
    private readonly onChange: () => void,
  ) {}

  // ---- external triggers ----

  startPlacing(
    type: string,
    sticky = false,
    attrs?: Record<string, unknown>,
    rot: CsxComponent["rot"] = "E",
    name?: string,
  ): void {
    this.cancel();
    this.placing = { type, pos: { x: 0, y: 0 }, rot, attrs, sticky, name };
    this.changed();
  }

  /**
   * An OUT-OF-BAND document edit (Inspector commit, undo/redo, history
   * restore) can move the pin an in-progress wire started from. Re-anchor the
   * first leg to the new geometry; if the pin disappeared (a type/width
   * change), abandon the route rather than commit a dangling endpoint. A
   * junction-started route is abandoned too: its parent wire may have changed
   * shape underneath it.
   */
  documentEdited(): void {
    const w = this.wiring;
    if (w === null) return;
    if (!isPinEndpoint(w.from)) {
      this.wiring = null;
      this.changed();
      return;
    }
    this.scene.sync(this.doc, this.circuitIdx());
    const pos = this.scene.pinPosition(w.from.comp, w.from.pin);
    if (pos === null) {
      this.wiring = null;
      this.changed();
      return;
    }
    w.anchors[0] = pos;
    w.startDir = this.scene.pinFacing(w.from.comp, w.from.pin);
    w.startBody = this.scene.rectOf(w.from.comp);
    this.changed();
  }

  /** Esc / right-click: abort wiring, placement, a pending paste, or any gesture. */
  cancel(): void {
    const any =
      this.wiring !== null ||
      this.placing !== null ||
      this.pasting !== null ||
      this.drag.kind !== "idle" ||
      this.wireInfo !== null;
    this.wiring = null;
    this.placing = null;
    this.pasting = null;
    this.drag = { kind: "idle" };
    this.wireInfo = null;
    this.pressStart = null;
    this.pressSwept = false;
    this.pressMaxDist = 0;
    this.pressWireIdx = null;
    this.hoverBubble = null;
    if (this.pressButton !== null) {
      this.onButton?.(this.pressButton, false);
      this.pressButton = null;
    }
    if (any) this.changed();
  }

  /**
   * Right-click with nothing in progress (UI_OVERHAUL §75): pick what is under
   * the pointer, make it the thing the menu acts on, and hand the host the state
   * it needs to render that menu.
   *
   * The BODY wins over a wire it happens to overlap (bodies are drawn on top),
   * and this is the idle-hover pick rather than the press pick, so right-clicking
   * a part never reads it as the wire crossing it. A part or wire under the
   * pointer that is not already selected BECOMES the selection, so the menu acts
   * on exactly what the user sees highlighted (and the Inspector follows);
   * right-clicking inside a multi-selection leaves the whole thing alone.
   */
  private openContextMenu(world: Vec2, info: PointerInfo): void {
    this.cancel(); // a fresh gesture dismisses the wire-info card
    const comp = this.scene.pickComponent(world);
    // A tunnel's TAG is the wire's handle (§91): right-clicking one acts on that
    // wire, exactly as left-clicking it does.
    const wire =
      comp === null ? (this.scene.pickWireLabel(world) ?? this.scene.pickWire(world)) : null;
    let on: CanvasMenuState["on"] = "canvas";
    let compType: string | null = null;
    if (comp !== null) {
      on = "component";
      if (!this.selection.hasComponent(comp.compId)) this.selection.set([comp.compId], []);
      compType =
        this.doc.circuit(this.circuitIdx()).components.find((c) => c.id === comp.compId)?.type ??
        null;
    } else if (wire !== null) {
      on = "wire";
      if (!this.selection.hasWire(wire.wireIdx)) this.selection.set([], [wire.wireIdx]);
    }
    this.onCanvasMenu?.({
      x: info.clientX,
      y: info.clientY,
      on,
      compType,
      components: this.selection.components.size,
      wires: this.selection.wires.size,
      segment: this.selection.segment !== null,
      clipboard: this.clipboard !== null && this.clipboard.components.length > 0,
      midpoints: [...this.selection.wires].some(
        (i) => this.doc.circuit(this.circuitIdx()).wires[i]?.midpoints !== undefined,
      ),
    });
    this.changed();
  }

  // ---- pointer input ----

  down(world: Vec2, info: PointerInfo): void {
    this.lastPointer = world;
    if (info.button === 2) {
      // Idle right-click on a subcircuit instance opens its definition.
      // Otherwise right-click is the universal cancel — and, with nothing in
      // progress to cancel, it opens the canvas context menu (§75).
      if (
        this.pasting === null &&
        this.placing === null &&
        this.wiring === null &&
        this.drag.kind === "idle"
      ) {
        const hit = this.scene.pickComponent(world);
        if (hit !== null) {
          const comp = this.doc
            .circuit(this.circuitIdx())
            .components.find((c) => c.id === hit.compId);
          const target = comp?.type === "subcircuit" ? comp.attrs?.circuit : undefined;
          if (typeof target === "string" && target !== "") {
            this.onOpenSubcircuit?.(target, comp?.id);
            return;
          }
        }
        this.openContextMenu(world, info);
        return;
      }
      this.cancel();
      return;
    }
    if (info.button !== 0) return;
    if (this.pasting !== null) {
      // The press only repositions the ghost; the release drops it. Swallow the
      // press so it cannot also start a selection/drag underneath the paste.
      const offset = this.pasteOffsetAt(world, this.pasting.center);
      this.pasting = { ...this.pasting, offset };
      this.changed();
      return;
    }
    // any fresh gesture dismisses the wire info card
    this.wireInfo = null;
    // Track this press: a press that sweeps (before releasing) is a drag.
    this.pressStart = world;
    this.pressSwept = false;
    this.pressMaxDist = 0;
    this.pressWireIdx = null;

    if (this.placing !== null) {
      const p = this.placing;
      const body = placementBodyPos(p, this.doc.circuits);
      // One undo step for the placement *and* the wiring it causes (§4.3's one-clock
      // rule; `applyClockDefaults` explains the convention).
      // Unique per placement: a coalesce key groups *this* placement with the wiring it
      // causes, and must not merge two placements into one undo step.
      const placeKey = `place:${nextPlaceSeq()}`;
      const placed = this.doc.addComponent(
        this.circuitIdx(),
        {
          type: p.type,
          pos: [body.x, body.y],
          rot: p.rot,
          ...(p.attrs !== undefined && { attrs: p.attrs }),
          ...(p.name !== undefined && { name: p.name }),
        },
        placeKey,
      );
      applyClockDefaults(this.doc, this.circuitIdx(), placed, placeKey);
      // A part placed on a pin/wire connects the same way a dragged one does.
      // (Tunnels are excluded: a placed port stays floating by design.)
      this.autoConnectPlaced(placed, placeKey);
      // Select what was just placed: the natural follow-up is to rotate, edit
      // or wire it, and R/arrows/Delete act on the selection (UI_OVERHAUL §23).
      this.selection.set([placed], []);
      // One placement per palette pick; shift-picked (sticky) keeps placing
      // until Esc/right-click (UX decision).
      if (!p.sticky) this.placing = null;
      this.changed();
      return;
    }

    if (this.wiring !== null) {
      this.wiringClick(world);
      return;
    }

    // Floating rotate button above the selection (drawn by DocScene; the
    // hit area mirrors it — checked before pins so it always wins).
    const rot = this.scene.rotateButtonFor(this.selection.components);
    if (rot !== null && Math.hypot(world.x - rot.center.x, world.y - rot.center.y) <= rot.r) {
      this.rotateSelection();
      return;
    }

    // A tunnel's LABEL is its handle (UI_OVERHAUL §87): a hidden route has to be
    // clickable somewhere, and the label is where the old schematic showed the name.
    const label = this.scene.pickWireLabel(world);
    if (label !== null) {
      if (info.shiftKey) {
        // Shift+click a TAG reads the tunnel's value (UI_OVERHAUL §56). The tag is
        // the only part of a hidden route you can SEE, so it has to be able to
        // answer for it — otherwise the gesture would need the route it hides.
        this.inspectWire(label.wireIdx, world);
        this.changed();
        return;
      }
      if (!this.selection.hasWire(label.wireIdx)) this.selection.set([], [label.wireIdx]);
      this.changed();
      return;
    }

    const pin = this.scene.pickPin(world);
    const bubble = this.scene.pickInputBubble(world);
    // A gate input's bubble zone (drawn or not) toggles that input's negation
    // (UI_OVERHAUL §102); the port still starts a wire. When both are in range
    // the nearer one wins, so a click on the port wires and a click on the
    // bubble just outside it toggles.
    if (bubble !== null && (pin === null || nearer(bubble.pos, pin.pos, world))) {
      this.toggleInputNegation(bubble.compId, bubble.input);
      return;
    }
    if (pin !== null) {
      this.wiring = {
        from: { comp: pin.compId, pin: pin.pin },
        circuit: this.circuitIdx(),
        startDir: this.scene.pinFacing(pin.compId, pin.pin),
        startBody: this.scene.rectOf(pin.compId),
        anchors: [pin.pos],
        midpoints: [],
        cursor: pin.pos,
        flip: false,
      };
      this.changed();
      return;
    }

    // Interior bend points of existing wires drag directly (before the
    // wire-body check, so grabbing a corner never starts a junction wire).
    const corner = this.scene.pickWireCorner(world);
    if (corner !== null && !info.shiftKey) {
      if (!this.selection.hasWire(corner.wireIdx)) {
        this.selection.set([], [corner.wireIdx]);
      }
      this.pressWireIdx = corner.wireIdx;
      const bendWire = this.doc.circuit(this.circuitIdx()).wires[corner.wireIdx];
      this.drag = {
        kind: "wire-bend",
        wireIdx: corner.wireIdx,
        pointIdx: corner.pointIdx,
        original: bendWire.points.map((p) => [p[0], p[1]] as [number, number]),
        ...(bendWire.midpoints !== undefined && {
          midpoints: bendWire.midpoints.map((m) => [m[0], m[1]] as [number, number]),
        }),
      };
      this.changed();
      return;
    }

    const wire = this.scene.pickWire(world);
    if (wire !== null) {
      if (info.shiftKey) {
        // shift+click a wire → what's on it (net info card). Shift+clicking the
        // SAME wire again cycles the base it reads in (§56).
        this.inspectWire(wire.wireIdx, world);
        this.changed();
        return;
      }
      // Was the wire already selected BEFORE this press? A single press-drag
      // always branches off the wire. A double-press-drag is the move gesture:
      // it slides the grabbed segment (the old selected-wire behaviour).
      const wasSelected = this.selection.hasWire(wire.wireIdx);
      const now = Date.now();
      const doublePress =
        this.lastWirePress !== null &&
        this.lastWirePress.wireIdx === wire.wireIdx &&
        now - this.lastWirePress.at <= WIRE_DOUBLE_PRESS_MS &&
        Math.hypot(world.x - this.lastWirePress.pos.x, world.y - this.lastWirePress.pos.y) <=
          CLICK_SLOP;
      this.lastWirePress = { wireIdx: wire.wireIdx, at: now, pos: { x: world.x, y: world.y } };
      if (!wasSelected) {
        this.selection.set([], [wire.wireIdx]); // first click: the whole wire
      } else {
        this.narrowSelection(world, wire); // second: just the piece (§65)
      }
      this.pressWireIdx = wire.wireIdx;
      this.drag = {
        kind: "maybe-drag",
        start: world,
        wireStart: doublePress
          ? null
          : { wireIdx: wire.wireIdx, segment: wire.segment, point: wire.point },
        segmentStart: doublePress ? { wireIdx: wire.wireIdx, segment: wire.segment } : null,
      };
      this.changed();
      return;
    }

    const comp = this.scene.pickComponent(world);
    if (comp !== null) {
      const hitComp = this.doc
        .circuit(this.circuitIdx())
        .components.find((x) => x.id === comp.compId);
      // Momentary parts: the general-purpose button and the design's reset — the same
      // behaviour (1 only while held, so a graded run sees it released), a square contact.
      if (hitComp?.type === "io.button" || hitComp?.type === "wiring.reset") {
        // Momentary push button (UI decision): its `out` is 1 only while held.
        // Also arm a drag: moving past the threshold cancels the press and moves
        // the part, so the auto-created reset can be placed out of the way.
        if (!this.selection.hasComponent(comp.compId)) this.selection.set([comp.compId], []);
        this.pressButton = comp.compId;
        this.onButton?.(comp.compId, true);
        this.drag = { kind: "maybe-drag", start: world, wireStart: null, segmentStart: null };
        this.changed();
        return;
      }
      if (info.shiftKey) {
        // Shift+click a clock ticks the sim once, in place (UI_OVERHAUL §47) —
        // an in-place way to advance the waveform you're looking at.
        const hit = this.doc
          .circuit(this.circuitIdx())
          .components.find((x) => x.id === comp.compId);
        if (hit?.type === "wiring.clock") {
          this.onTick?.();
          return;
        }
        this.selection.toggleComponent(comp.compId);
      } else if (!this.selection.hasComponent(comp.compId)) {
        this.selection.set([comp.compId], []);
      }
      this.drag = { kind: "maybe-drag", start: world, wireStart: null, segmentStart: null };
      this.changed();
      return;
    }

    this.drag = {
      kind: "boxing",
      start: world,
      current: world,
      additive: info.shiftKey || info.ctrlKey,
    };
    this.changed();
  }

  /**
   * Show the wire info card at `world` (UI_OVERHAUL §56). The FIRST look at a
   * wire reads binary — the bits of a wide net are usually the question being
   * asked — and each further shift+click on the same wire advances that wire's
   * base: binary → hex → decimal → binary. Remembered per wire, so looking away
   * and coming back does not lose the base you chose.
   */
  private inspectWire(wireIdx: number, world: Vec2): void {
    const previous = this.wireInfoModes.get(wireIdx);
    const mode = previous === undefined ? VALUE_CARD_MODES[0] : nextValueCardMode(previous);
    this.wireInfoModes.set(wireIdx, mode);
    this.wireInfo = { wireIdx, pos: world, mode };
  }

  /**
   * Flip one gate input's inversion bubble (`negate`, format-v2 §4) — the
   * click-on-the-port gesture of UI_OVERHAUL §102. One undo step; an emptied
   * list clears the attr so the file stays canonical. The bubble is a real
   * logic change, so this is a document edit like any other (undoable).
   */
  private toggleInputNegation(compId: string, input: number): void {
    const comp = this.doc.circuit(this.circuitIdx()).components.find((c) => c.id === compId);
    if (comp === undefined) return;
    if (input < 0 || input >= gateInputCount(comp.attrs ?? {})) return;
    const cur = negateList(comp.attrs?.negate);
    const next = cur.includes(input)
      ? cur.filter((i) => i !== input)
      : [...cur, input].sort((a, b) => a - b);
    const attrs: Record<string, unknown> = { ...(comp.attrs ?? {}) };
    if (next.length > 0) attrs.negate = next;
    else delete attrs.negate;
    this.doc.updateComponent(this.circuitIdx(), compId, { attrs }, `negate:${compId}:${input}`);
    this.changed();
  }

  /**
   * Shift+press on a clock ticks the sim immediately (UI_OVERHAUL §50): doing it
   * on the PRESS means the Shift+left PAN gesture never swallows it. Returns
   * true when the press was consumed.
   */
  tickClockAt(world: Vec2): boolean {
    if (this.pasting !== null || this.placing !== null || this.wiring !== null) return false;
    const hit = this.scene.pickComponent(world);
    if (hit === null) return false;
    const comp = this.doc.circuit(this.circuitIdx()).components.find((x) => x.id === hit.compId);
    if (comp?.type !== "wiring.clock") return false;
    this.onTick?.();
    return true;
  }

  move(world: Vec2): void {
    this.lastPointer = world;
    if (this.pasting !== null) {
      const offset = this.pasteOffsetAt(world, this.pasting.center);
      if (offset.x !== this.pasting.offset.x || offset.y !== this.pasting.offset.y) {
        this.pasting = { ...this.pasting, offset };
        this.changed();
      }
      return;
    }
    this.hover(world);
    // Drag-vs-click: remember whether this press has travelled far enough to
    // count as a drag (drives drag-wiring on release).
    if (this.pressStart !== null) {
      const travel = Math.hypot(world.x - this.pressStart.x, world.y - this.pressStart.y);
      if (travel > this.pressMaxDist) this.pressMaxDist = travel;
      if (travel > DRAG_THRESHOLD) this.pressSwept = true;
    }
    if (this.wiring !== null) {
      this.wiring.cursor = world;
      this.changed();
      return;
    }
    switch (this.drag.kind) {
      case "maybe-drag": {
        const d = Math.hypot(world.x - this.drag.start.x, world.y - this.drag.start.y);
        if (d <= DRAG_THRESHOLD) break;
        // A momentary button/ reset that starts moving is a drag, not a press:
        // deassert it and let the normal component drag take over.
        if (this.pressButton !== null) {
          const id = this.pressButton;
          this.pressButton = null;
          this.onButton?.(id, false);
          const start = this.drag.start;
          const total = {
            x: snap(world.x - start.x, 1),
            y: snap(world.y - start.y, 1),
          };
          this.drag = { kind: "dragging", start, applied: { x: 0, y: 0 } };
          if ((total.x !== 0 || total.y !== 0) && this.selection.components.size > 0) {
            // Parts move live; their wires settle once, on release (see up).
            this.doc.moveComponents(this.circuitIdx(), this.selection.components, total, {
              moveWires: false,
            });
            this.drag = { ...this.drag, applied: total };
          }
          this.changed();
          break;
        }
        // An already-selected wire: the sweep slides the grabbed segment
        // perpendicular, from anywhere along it (not only its corner).
        if (this.drag.segmentStart !== null) {
          const { wireIdx, segment } = this.drag.segmentStart;
          const segWire = this.doc.circuit(this.circuitIdx()).wires[wireIdx];
          const original = segWire?.points.map((p) => [p[0], p[1]] as [number, number]);
          if (original === undefined) break;
          const midpoints = segWire.midpoints?.map((m) => [m[0], m[1]] as [number, number]);
          this.drag = {
            kind: "wire-segment",
            wireIdx,
            segment,
            original,
            ...(midpoints !== undefined && { midpoints }),
          };
          this.slideSegment(original, wireIdx, segment, world, midpoints);
          this.changed();
          break;
        }
        if (this.drag.wireStart !== null) {
          // drag off a wire → wire starting at a junction on it; the exit
          // direction is decided once, at gesture start (stable preview)
          const ws = this.drag.wireStart;
          const seg = this.scene.segmentPoints(ws.wireIdx, ws.segment);
          const dirs = seg === null ? null : perpendicularDirs(seg.a, seg.b);
          const dragVec = { x: world.x - ws.point.x, y: world.y - ws.point.y };
          const startDir =
            dirs === null
              ? null
              : dirs.reduce((best, dir) =>
                  dot2(dirVector(dir), dragVec) > dot2(dirVector(best), dragVec) ? dir : best,
                );
          this.wiring = {
            from: { join: { wire: ws.wireIdx, segment: ws.segment } },
            circuit: this.circuitIdx(),
            startDir,
            startBody: null,
            anchors: [ws.point],
            midpoints: [],
            cursor: world,
            flip: false,
          };
          this.drag = { kind: "idle" };
        } else {
          this.drag = { kind: "dragging", start: this.drag.start, applied: { x: 0, y: 0 } };
        }
        this.changed();
        break;
      }
      case "dragging": {
        // grid-quantized total delta — no per-event rounding jumps
        const total = {
          x: snap(world.x - this.drag.start.x, 1),
          y: snap(world.y - this.drag.start.y, 1),
        };
        const delta = { x: total.x - this.drag.applied.x, y: total.y - this.drag.applied.y };
        if (delta.x !== 0 || delta.y !== 0) {
          if (this.selection.components.size > 0) {
            // Live drag: only the parts. The wires follow in `up`, so a large
            // mux/splitter fan-out does not re-route/reconnect at every step.
            this.doc.moveComponents(this.circuitIdx(), this.selection.components, delta, {
              moveWires: false,
            });
            this.changed();
          }
          this.drag = { ...this.drag, applied: total };
        }
        break;
      }
      case "wire-bend": {
        // Slide one interior bend point. A corner has no free axis (its
        // neighbours pin both coordinates), so dragging it re-routes the two
        // adjacent legs through the new point — recomputed from the drag's
        // original snapshot every event (stable, orthogonal, pin-aware).
        const d = this.drag;
        const circuit = this.doc.circuit(this.circuitIdx());
        const w = circuit.wires[d.wireIdx];
        if (w === undefined || d.pointIdx <= 0 || d.pointIdx + 1 >= d.original.length) break;
        const p = snapPoint(world, 1);
        const prev = d.original[d.pointIdx - 1];
        const next = d.original[d.pointIdx + 1];
        const cur = d.original[d.pointIdx];
        const stuck =
          (p.x === prev[0] && p.y === prev[1]) ||
          (p.x === next[0] && p.y === next[1]) ||
          (p.x === cur[0] && p.y === cur[1]);
        if (stuck) break; // keep every segment non-zero-length
        // Facing/body context when the neighbour IS a wire endpoint (a pin).
        const ctxA: LegEnd =
          d.pointIdx === 1 && isPinEndpoint(w.a)
            ? { dir: this.scene.pinFacing(w.a.comp, w.a.pin), body: this.scene.rectOf(w.a.comp) }
            : { dir: null, body: null };
        const ctxB: LegEnd =
          d.pointIdx === d.original.length - 2 && isPinEndpoint(w.b)
            ? { dir: this.scene.pinFacing(w.b.comp, w.b.pin), body: this.scene.rectOf(w.b.comp) }
            : { dir: null, body: null };
        const leg1 = routeLeg(p2v(prev), ctxA, p, { dir: null, body: null });
        const leg2 = routeLeg(p, { dir: null, body: null }, p2v(next), ctxB);
        const points: [number, number][] = cleanPolyline([
          ...d.original.slice(0, d.pointIdx).map(p2v),
          ...leg1.slice(1),
          ...leg2.slice(1),
          ...d.original.slice(d.pointIdx + 1).map(p2v),
        ]).map((q) => [q.x, q.y]);
        // If the dragged bend was a user midpoint, it stays one, moved to `p`.
        const mapped: [number, number][] | undefined =
          d.midpoints === undefined
            ? undefined
            : d.midpoints.map((m): [number, number] =>
                m[0] === cur[0] && m[1] === cur[1] ? [p.x, p.y] : m,
              );
        this.doc.updateWirePoints(
          this.circuitIdx(),
          d.wireIdx,
          points,
          undefined,
          undefined,
          mapped,
        );
        this.changed();
        break;
      }
      case "wire-segment":
        this.slideSegment(
          this.drag.original,
          this.drag.wireIdx,
          this.drag.segment,
          world,
          this.drag.midpoints,
        );
        this.changed();
        break;
      case "boxing":
        this.drag = { ...this.drag, current: world };
        this.changed();
        break;
      case "idle":
        break;
    }
  }

  /**
   * Slide one drawn segment perpendicular (a horizontal segment moves up/down,
   * a vertical one left/right) from the pointer. Both segment endpoints take the
   * new coordinate; where a segment ends at a junction or a pin (an interior
   * bend), a matching bend is inserted so the wire stays orthogonal and pinned
   * ends never move. Recomputed from the drag's original snapshot each event, so
   * the gesture is stable.
   */
  private slideSegment(
    original: readonly [number, number][],
    wireIdx: number,
    segment: number,
    world: Vec2,
    midpoints?: readonly [number, number][],
  ): void {
    const n = original.length;
    if (n < 2 || segment < 0 || segment + 1 >= n) return;
    const a = original[segment];
    const b = original[segment + 1];
    const horizontal = Math.abs(a[1] - b[1]) < 1e-9;
    const vertical = Math.abs(a[0] - b[0]) < 1e-9;
    if (!horizontal && !vertical) return; // legacy diagonal: leave it alone
    const c = snap(horizontal ? world.y : world.x, 1);
    const out: Vec2[] = [];
    for (let i = 0; i < n; i++) {
      const moved: Vec2 = horizontal ? { x: original[i][0], y: c } : { x: c, y: original[i][1] };
      if (i !== segment && i !== segment + 1) {
        out.push({ x: original[i][0], y: original[i][1] });
      } else if (i === 0) {
        // A terminal (pin/junction) end stays put; a bend joins it to the slid
        // segment.
        out.push({ x: original[0][0], y: original[0][1] }, moved);
      } else if (i === n - 1) {
        out.push(moved, { x: original[n - 1][0], y: original[n - 1][1] });
      } else {
        out.push(moved);
      }
    }
    const cleaned = orthogonalize(out).map((p) => [p.x, p.y] as [number, number]);
    // A user midpoint sitting on one of the slid endpoints rides along.
    const mapped: [number, number][] | undefined =
      midpoints === undefined
        ? undefined
        : midpoints.map((m): [number, number] => {
            const onA = m[0] === a[0] && m[1] === a[1];
            const onB = m[0] === b[0] && m[1] === b[1];
            if (onA || onB) return horizontal ? [m[0], c] : [c, m[1]];
            return m;
          });
    this.doc.updateWirePoints(this.circuitIdx(), wireIdx, cleaned, undefined, undefined, mapped);
  }

  up(info: PointerInfo, world?: Vec2): void {
    if (info.button !== 0) return;
    if (world !== undefined) this.lastPointer = world;
    if (this.pasting !== null) {
      if (world !== undefined) {
        this.pasting = { ...this.pasting, offset: this.pasteOffsetAt(world, this.pasting.center) };
      }
      this.pressStart = null;
      this.pressSwept = false;
      this.pressMaxDist = 0;
      this.pressWireIdx = null;
      this.commitPaste();
      return;
    }
    if (this.pressButton !== null) {
      // Release the momentary button. If it never became a drag, the same
      // press/up is just the button gesture.
      this.onButton?.(this.pressButton, false);
      this.pressButton = null;
      this.pressStart = null;
      this.pressSwept = false;
      this.pressMaxDist = 0;
      this.pressWireIdx = null;
      this.drag = { kind: "idle" };
      this.changed();
      return;
    }
    const swept = this.pressSwept;
    const fromWire = this.pressWireIdx;
    // How far the pointer actually travelled: a jittery click and an abandoned
    // drag both cross `DRAG_THRESHOLD`, so `swept` alone cannot tell them apart.
    const dragged = this.pressMaxDist > CLICK_SLOP;
    this.pressStart = null;
    this.pressSwept = false;
    this.pressMaxDist = 0;
    this.pressWireIdx = null;
    // Wiring (UI_OVERHAUL §13) supports both gestures:
    //  - click-click: a press WITHOUT movement commits nothing — the next
    //    click plants a waypoint or finishes the wire (unchanged);
    //  - drag: pressing on a pin/wire, sweeping, and releasing finishes the
    //    wire on the pin/wire under the pointer. Without this, a drag-released
    //    wire stayed in routing mode and every later click bent it — which
    //    made wiring feel broken.
    if (this.wiring !== null) {
      const w = this.wiring;
      const release = world ?? w.cursor;
      // A release over a real target finishes the wire (the drag gesture), no
      // matter how briefly the pointer was down.
      if (swept) {
        const routed = this.releaseRoute(w, release);
        if (routed !== null) {
          this.commitWire(w, routed.b, routed.points);
          this.drag = { kind: "idle" };
          return;
        }
      }
      // No target under the release, and the press barely moved: it was a CLICK.
      // Leave the wire in progress so the next click plants a waypoint or
      // finishes it. A real mouse drifts during a click, and treating that as an
      // abandoned drag used to cancel the wire the instant it was started — so
      // "click output, click input, click elsewhere" silently became "nothing,
      // input starts a wire, elsewhere extends it" (still routing forever).
      if (!dragged) {
        this.drag = { kind: "idle" };
        this.changed();
        return;
      }
      // Released back on the wire's own source part (or the start pin): treat it
      // as "never mind" rather than hanging a stub beside the pin.
      if (isPinEndpoint(w.from)) {
        const hitPin = this.scene.pickPin(release);
        const hitComp = this.scene.pickComponent(release);
        if (
          (hitPin !== null && hitPin.compId === w.from.comp) ||
          (hitComp !== null && hitComp.compId === w.from.comp)
        ) {
          this.wiring = null;
          this.drag = { kind: "idle" };
          this.changed();
          return;
        }
      }
      // Released over empty space: hang the wire there with a FREE endpoint
      // (electrically open until it is later attached). Dragging a wire out
      // and letting go is how a dangling end is drawn; click-click wiring can
      // also finish in space with Enter (`finishFree`).
      const { points } = this.buildRoute(w, release);
      const end = points.at(-1) ?? w.cursor;
      this.commitWire(w, { free: [end.x, end.y] }, points);
      this.drag = { kind: "idle" };
      return;
    }
    if (this.drag.kind === "boxing") {
      // A plain click on empty canvas starts a wire from that grid point, but
      // only when nothing is selected: with a selection, empty space is the
      // familiar "click off to deselect" gesture. A real drag still box-selects.
      if (!dragged && !this.drag.additive && this.selection.isEmpty) {
        const at = snapPoint(world ?? this.drag.current, 1);
        this.wiring = {
          from: { free: [at.x, at.y] },
          circuit: this.circuitIdx(),
          startDir: null,
          startBody: null,
          anchors: [at],
          midpoints: [],
          cursor: at,
          flip: false,
        };
        this.drag = { kind: "idle" };
        this.changed();
        return;
      }
      const rect = normRect(this.drag.start, this.drag.current);
      const found = this.scene.pickRect(rect);
      if (this.drag.additive) {
        const comps = new Set(this.selection.components);
        const wires = new Set(this.selection.wires);
        for (const id of found.components) comps.add(id);
        for (const i of found.wires) wires.add(i);
        this.selection.set(comps, wires);
      } else {
        this.selection.set(found.components, found.wires);
      }
    }
    const finishedDrag = this.drag;
    const wasComponentDrag = finishedDrag.kind === "dragging";
    const movedComponent =
      finishedDrag.kind === "dragging" &&
      (finishedDrag.applied.x !== 0 || finishedDrag.applied.y !== 0);
    // The live drag moved only the parts. Now that the gesture is over, move
    // the attached copper once, as part of the same undo step, and only then
    // look for new pin/wire connections.
    if (wasComponentDrag && movedComponent) {
      this.doc.moveComponents(this.circuitIdx(), this.selection.components, finishedDrag.applied, {
        moveParts: false,
        moveWires: true,
      });
    }
    this.drag = { kind: "idle" };
    if (movedComponent || (dragged && wasComponentDrag)) {
      const moveKey = `move:${this.circuitIdx()}:${[...this.selection.components].sort().join(",")}`;
      this.attachMovedTunnels(world);
      // Any moved part that lands pin-on-pin (or pin-on-wire) connects, not
      // just tunnels. Same undo key as the move.
      this.autoConnectIds(this.selection.components, moveKey);
      // A re-targeted tunnel lead / translated control wire can move a parent
      // under branches that were not themselves moved; settle their junctions
      // before the gesture ends.
      this.doc.repairJunctions(this.circuitIdx(), moveKey);
    }
    // A wire grabbed and dragged (a bend moved) must not stay highlighted once
    // released — press the handle again to keep editing it (UI_OVERHAUL §55).
    if (dragged && fromWire !== null) this.deselectWires();
    this.changed();
  }

  /**
   * A tunnel dropped with its local point near a pin or wire adopts that
   * connection: moving the tag onto the target is the deliberate gesture (unlike
   * a plain placement, which stays floating). An unwired local pin grows a new
   * lead; a tunnel that already carries one has that lead's far end re-targeted,
   * so a "prepared" (already wired) tunnel can be re-used on another pin too.
   * The move and the connection coalesce into one undo step.
   */
  private attachMovedTunnels(release?: Vec2): void {
    const c = this.doc.circuit(this.circuitIdx());
    const key = `move:${this.circuitIdx()}:${[...this.selection.components].sort().join(",")}`;
    for (const id of this.selection.components) {
      const comp = c.components.find((x) => x.id === id);
      if (comp === undefined || comp.type !== "wiring.tunnel") continue;
      const local = this.scene.pinPosition(comp.id, "local");
      if (local === null) continue;
      const localWire = c.wires.findIndex((w) =>
        [w.a, w.b].some((e) => isPinEndpoint(e) && e.comp === comp.id && e.pin === "local"),
      );
      const localPin =
        (release === undefined ? null : this.scene.pickPinExcept(release, comp.id, 1.2)) ??
        this.scene.pickPinExcept(local, comp.id, 1.1);
      if (localPin !== null) {
        this.attachTunnelLead(
          comp.id,
          local,
          localWire,
          { comp: localPin.compId, pin: localPin.pin },
          localPin.pos,
          key,
        );
        continue;
      }
      const wire =
        (release === undefined ? null : this.scene.pickWire(release, 1.2)) ??
        this.scene.pickWire(local, 1.1);
      if (wire === null) continue;
      this.attachTunnelLead(
        comp.id,
        local,
        localWire,
        { join: { wire: wire.wireIdx, segment: wire.segment } },
        wire.point,
        key,
      );
    }
  }

  /**
   * Give a tunnel's local pin a lead to `target`. When the port already has a
   * local wire, the wire's far end is moved instead of adding a second lead, so
   * dragging a prepared port never leaves the old connection behind.
   */
  private attachTunnelLead(
    compId: string,
    local: Vec2,
    wireIdx: number,
    target: CsxEndpoint,
    targetPos: Vec2,
    key: string,
  ): void {
    const points = structuralLead(local, targetPos);
    if (wireIdx >= 0) {
      const wire = this.doc.circuit(this.circuitIdx()).wires[wireIdx];
      if (wire === undefined) return;
      const end: "a" | "b" =
        isPinEndpoint(wire.a) && wire.a.comp === compId && wire.a.pin === "local" ? "b" : "a";
      const far = end === "a" ? wire.a : wire.b;
      if (sameEndpoint(far, target)) return;
      // A lead cannot join itself. Dropping a port back onto its own lead is a
      // no-op, not a corrupt wire (the model guard would throw).
      if (isJoinEndpoint(target) && target.join.wire === wireIdx) return;
      // `points` runs local → target; the wire's own order may be the reverse.
      const oriented = end === "b" ? points : [...points].reverse();
      this.doc.retargetWireEnd(this.circuitIdx(), wireIdx, end, target, oriented, key);
      return;
    }
    this.doc.addWire(
      this.circuitIdx(),
      { a: { comp: compId, pin: "local" }, b: target, points },
      key,
    );
  }

  /**
   * Connect a component that was just placed or dropped from the palette: any
   * of its pins that land exactly on another pin or wire grows a lead. A TUNNEL
   * is deliberately excluded — placing a port leaves it floating; moving it is
   * the connect gesture (see `attachMovedTunnels`).
   */
  autoConnectPlaced(compId: string, key?: string): void {
    const comp = this.doc.circuit(this.circuitIdx()).components.find((x) => x.id === compId);
    if (comp === undefined || comp.type === "wiring.tunnel") return;
    this.autoConnectIds(new Set([compId]), key);
  }

  /**
   * Auto-connect every coincident pin of the given components to another pin or
   * to a wire under it. This is the "drop a part onto a pin" gesture: two
   * splitters lined up pin-to-pin grow one lead per pair, and a constant/input
   * dropped on a gate input grows the usual lead. Wires are added under the
   * caller's coalesce key, so the move/placement and its leads are one undo.
   */
  private autoConnectIds(ids: ReadonlySet<string>, key?: string): void {
    if (ids.size === 0) return;
    // The part may have just been placed/moved and the surrounding copper re-
    // generated (clock/reset tunnels, paste routing). Pick against the CURRENT
    // document, or an old wire index can attach the new lead to whatever wire
    // inherited that index.
    this.scene.sync(this.doc, this.circuitIdx());
    const c = this.doc.circuit(this.circuitIdx());
    const planned = new Set<string>();
    const connections: { a: CsxEndpoint; b: CsxEndpoint; points: [number, number][] }[] = [];
    const connectKey = key ?? `auto:${this.circuitIdx()}:${[...ids].sort().join(",")}`;
    for (const id of ids) {
      const comp = c.components.find((x) => x.id === id);
      if (comp === undefined) continue;
      for (const pin of compLayout(comp, this.doc.circuits).pins) {
        if (!pinShown(comp, pin.name)) continue;
        const a: CsxEndpoint = { comp: id, pin: pin.name };
        const at = { x: pin.x, y: pin.y };
        const targets = this.scene.pinsAt(at, AUTO_CONNECT_TOL, id);
        let hitPin = false;
        for (const target of targets) {
          const b: CsxEndpoint = { comp: target.compId, pin: target.pin };
          hitPin = true;
          const pair = pairKey(a, b);
          if (planned.has(pair) || wireConnectsPins(c, a, b)) continue;
          // Already on the same net through other copper: a second wire would
          // only add a loop.
          const na = this.scene.netOfPin(id, pin.name);
          const nb = this.scene.netOfPin(target.compId, target.pin);
          if (na !== undefined && nb !== undefined && na === nb) continue;
          planned.add(pair);
          connections.push({ a, b, points: structuralLead(at, target.pos) });
        }
        if (hitPin) continue;
        const wire = this.scene.pickWire(at, AUTO_CONNECT_TOL);
        if (wire === null) continue;
        if (pinOnWire(c, a, wire.wireIdx)) continue;
        const b: CsxEndpoint = { join: { wire: wire.wireIdx, segment: wire.segment } };
        const pair = pairKey(a, b);
        if (planned.has(pair)) continue;
        planned.add(pair);
        connections.push({ a, b, points: structuralLead(at, wire.point) });
      }
    }
    for (const connection of connections) {
      try {
        this.doc.addWire(
          this.circuitIdx(),
          { a: connection.a, b: connection.b, points: connection.points },
          connectKey,
        );
      } catch {
        // A stale join target is not worth aborting the other connections.
      }
    }
  }

  /** Clear the wire selection but keep selected components (UI_OVERHAUL §55). */
  private deselectWires(): void {
    if (this.selection.wires.size > 0) {
      this.selection.set(new Set(this.selection.components), []);
    }
  }

  /** Classify what is under the pointer for the cursor hint (UI_OVERHAUL §55). */
  private hoverCursorAt(world: Vec2): HoverCursor {
    if (this.wiring !== null) {
      this.hoverBubble = null;
      return "target";
    }
    const pin = this.scene.pickPin(world);
    const bubble = this.scene.pickInputBubble(world);
    // A bubble beats the pin it sits just outside (same nearest-wins rule as the
    // press), so the cursor says "toggle" where a click would toggle.
    if (bubble !== null && (pin === null || nearer(bubble.pos, pin.pos, world))) {
      this.hoverBubble = bubble.pos;
      return "bubble";
    }
    this.hoverBubble = null;
    if (pin !== null) return "pin";
    if (this.scene.pickWireCorner(world) !== null) return "bend";
    // A tunnel TAG is a wire's handle (§91) and wins over both the wire and a
    // selected wire's move handle, so a hidden route stays reachable.
    if (this.scene.pickWireLabel(world) !== null) return "wire";
    const wire = this.scene.pickWire(world);
    // A wire's body is a branch handle (single press-drag); a corner remains a
    // bend handle. Moving a segment takes a double press-drag.
    if (wire !== null) return "wire";
    return "none";
  }

  hover(world: Vec2): void {
    this.lastPointer = world;
    if (this.pasting !== null) {
      const offset = this.pasteOffsetAt(world, this.pasting.center);
      if (offset.x !== this.pasting.offset.x || offset.y !== this.pasting.offset.y) {
        this.pasting = { ...this.pasting, offset };
        this.changed();
      }
      return;
    }
    if (this.placing !== null) {
      this.placing = { ...this.placing, pos: world };
      this.hoverWarning = null;
      this.changed();
      return;
    }
    // Cursor hint (UI_OVERHAUL §55): signal what a press here would grab or
    // start, so wiring/dragging is discoverable.
    const prevBubble = this.hoverBubble;
    const cursor = this.hoverCursorAt(world);
    const bubbleMoved =
      (prevBubble === null) !== (this.hoverBubble === null) ||
      (prevBubble !== null && this.hoverBubble !== null && !sameVec(prevBubble, this.hoverBubble));
    if (cursor !== this.hoverCursor || bubbleMoved) {
      this.hoverCursor = cursor;
      this.changed();
    }
    // While wiring, pins + wires are live targets (junction preview); idle
    // hover is pins first (net-extent highlight), then a tunnel TAG (§91 — it is
    // the visible marker, and it sits over the invisible body edge it names, so it
    // must win there), then component bodies (so markers can show their
    // detail card) — hovering a plain wire still does nothing.
    const hit =
      this.wiring !== null
        ? this.scene.pick(world)
        : (this.scene.pickPin(world) ??
          this.scene.pickWireLabel(world) ??
          this.scene.pickComponent(world) ??
          null);
    if (JSON.stringify(hit ?? null) !== JSON.stringify(this.hoverHit ?? null)) {
      this.hoverHit = hit;
      this.changed();
    }
    // Diagnostic hover (4.2): a blinking mismatch or a dangling pin explains
    // itself under the pointer, independently of what `pick` returned — a
    // mismatch wire may sit over a part body, and a dangling pin already is a
    // pin hit. Wiring hides it (targets are live then).
    const warning = this.wiring === null ? this.scene.warningAt(world) : null;
    if (JSON.stringify(warning ?? null) !== JSON.stringify(this.hoverWarning ?? null)) {
      this.hoverWarning = warning;
      this.changed();
    }
  }

  /**
   * Double-click: select the component and open the right-dock Inspector
   * (UI_OVERHAUL §3.2 — kept as a shortcut; single selection alone also
   * opens the Inspector).
   *
   * A SUBCIRCUIT instance is the exception (UI_OVERHAUL §80): clicking into the box
   * should open what it stands for, not a panel. Everything else opens the
   * Inspector, and a constant jumps straight into its value input (§53); a register
   * is edited inline by typing (App handles it).
   */
  doubleClick(world: Vec2): void {
    if (this.pasting !== null) return;
    const comp = this.scene.pickComponent(world);
    if (comp === null) return;
    this.selection.set([comp.compId], []);
    const hit = this.doc.circuit(this.circuitIdx()).components.find((x) => x.id === comp.compId);
    const target = hit?.type === "subcircuit" ? hit.attrs?.circuit : undefined;
    if (typeof target === "string" && target !== "") this.onOpenSubcircuit?.(target, comp.compId);
    else {
      const focus =
        hit?.type === "wiring.constant" || hit?.type === "debug.breakpoint" ? "value" : undefined;
      this.onEditComponent?.(comp.compId, focus);
    }
    this.changed();
  }

  // ---- commands (keyboard/menu) ----

  /** R: step the rotation cycle (E→S→W→N); ccw reverses it. */
  rotateSelection(ccw = false): void {
    if (this.placing !== null) {
      const rot = this.placing.rot;
      this.placing = { ...this.placing, rot: ccw ? prevRotation(rot) : nextRotation(rot) };
      this.changed();
      return;
    }
    if (this.selection.components.size > 0) {
      // A structural edit invalidates any in-progress wire: its start anchor was
      // captured at press time, so the start pin may have moved/rotated away.
      this.wiring = null;
      if (this.selection.components.size > 1) {
        // Multi-part rotation turns the whole selection as a block: positions
        // and internal wires move with it, not just each symbol's facing.
        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        for (const id of this.selection.components) {
          const r = this.scene.rectOf(id);
          if (r === null) continue;
          minX = Math.min(minX, r.x);
          minY = Math.min(minY, r.y);
          maxX = Math.max(maxX, r.x + r.w);
          maxY = Math.max(maxY, r.y + r.h);
        }
        if (Number.isFinite(minX) && Number.isFinite(minY)) {
          const pivot = { x: Math.round((minX + maxX) / 2), y: Math.round((minY + maxY) / 2) };
          const circuit = this.doc.circuit(this.circuitIdx());
          const sizes = new Map<string, { w: number; h: number }>();
          for (const id of this.selection.components) {
            const comp = circuit.components.find((x) => x.id === id);
            if (comp !== undefined) sizes.set(id, compSize(comp, this.doc.circuits));
          }
          this.doc.rotateGroup(this.circuitIdx(), this.selection.components, pivot, sizes, ccw);
          this.changed();
          return;
        }
      }
      this.doc.rotateComponents(this.circuitIdx(), this.selection.components, ccw);
      this.changed();
    }
  }

  /**
   * Arrow keys: make the selection (or the placement ghost) face the direction
   * of the arrow — right → East, left → West, up → North, down → South. This
   * is absolute, not a step: the part ends up pointing at that arrow whatever
   * it faced before (UI_OVERHAUL §22).
   */
  faceSelection(rot: Rotation): void {
    if (this.placing !== null) {
      if (this.placing.rot === rot) return;
      this.placing = { ...this.placing, rot };
      this.changed();
      return;
    }
    if (this.selection.components.size > 0) {
      this.wiring = null; // a facing change moves the start pin too (see rotateSelection)
      this.doc.setRotation(this.circuitIdx(), this.selection.components, rot);
      this.changed();
    }
  }

  /**
   * Second click on an already-selected wire (UI_OVERHAUL §65): narrow to the
   * piece under the cursor. A branch wire hanging off this one at that segment
   * wins (that is the thing people mean when they click a leg near a junction —
   * and the pick otherwise grabs the trunk and Delete takes everything); with no
   * branch there, the segment itself is selected and Delete shortens the wire.
   */
  private narrowSelection(world: Vec2, wire: WireHit): void {
    const branch = this.branchUnder(world, wire.wireIdx, wire.segment);
    if (branch !== null) {
      this.selection.set([], [branch]);
      return;
    }
    this.selection.narrowToSegment(wire.wireIdx, wire.segment);
  }

  /**
   * A wire junctioned onto `wire` at `segment` whose own path passes under the
   * cursor, if any (a junction can host several branches of one trunk segment).
   */
  private branchUnder(world: Vec2, wire: number, segment: number): number | null {
    const wires = this.doc.circuit(this.circuitIdx()).wires;
    for (let i = 0; i < wires.length; i++) {
      if (i === wire) continue;
      const w = wires[i];
      const anchored = [w.a, w.b].some(
        (e) => isJoinEndpoint(e) && e.join.wire === wire && e.join.segment === segment,
      );
      if (anchored && distanceToPolyline(world, w.points) <= BRANCH_TOL) return i;
    }
    return null;
  }

  /**
   * Drop the user-chosen midpoints (format v10) of the selected wire(s),
   * re-routing each to a clean route — "straighten this wire". No-op when
   * nothing (or nothing with midpoints) is selected.
   */
  clearMidpoints(): void {
    this.wiring = null;
    const wires =
      this.selection.segment !== null ? [this.selection.segment.wire] : [...this.selection.wires];
    if (wires.length === 0) return;
    this.doc.clearWireMidpoints(this.circuitIdx(), wires);
    this.changed();
  }

  deleteSelection(): void {
    if (this.selection.isEmpty) return;
    this.wiring = null; // deleting/re-routing under an in-progress wire invalidates it
    const piece = this.selection.segment;
    if (piece !== null) {
      this.doc.removeSegment(this.circuitIdx(), piece.wire, piece.seg);
    } else {
      this.doc.deleteSelection(this.circuitIdx(), this.selection.components, this.selection.wires);
    }
    this.selection.clear();
    this.changed();
  }

  /** Cut (UI_OVERHAUL §36): copy the selection, then delete it. */
  cut(): void {
    if (this.selection.isEmpty) return;
    // A narrowed segment is not copyable, so Cut takes the same path as Delete.
    if (this.selection.segment === null) {
      this.clipboard = {
        ...copySelection(
          this.doc.circuit(this.circuitIdx()),
          this.selection.components,
          this.doc.circuits,
          this.selection.wires,
        ),
        sourceCircuit: this.circuitIdx(),
      };
    }
    this.deleteSelection();
  }

  copy(): void {
    if (this.selection.isEmpty) return;
    this.clipboard = {
      ...copySelection(
        this.doc.circuit(this.circuitIdx()),
        this.selection.components,
        this.doc.circuits,
        this.selection.wires,
      ),
      sourceCircuit: this.circuitIdx(),
    };
    this.changed();
  }

  /**
   * Begin a paste: the copied group follows the pointer as a ghost until a
   * click/release drops it. Nothing is inserted or reconnected while it moves,
   * so the user positions it before the document settles.
   */
  paste(): void {
    if (this.clipboard === null || this.clipboard.components.length === 0) return;
    this.cancel();
    this.selection.clear();
    const pointer = this.lastPointer;
    const center = this.clipboardCenter();
    this.pasting = {
      ...this.clipboard,
      center,
      offset:
        pointer === null
          ? { x: PASTE_OFFSET, y: PASTE_OFFSET }
          : this.pasteOffsetAt(pointer, center),
    };
    this.changed();
  }

  /** Bounding-box centre of the clipboard's parts (computed once per paste). */
  private clipboardCenter(): Vec2 {
    const comps = this.clipboard?.components;
    if (comps === undefined || comps.length === 0) return { x: 0, y: 0 };
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const comp of comps) {
      const r = compLayout(comp, this.doc.circuits).rect;
      minX = Math.min(minX, r.x);
      minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.w);
      maxY = Math.max(maxY, r.y + r.h);
    }
    if (!Number.isFinite(minX)) return { x: 0, y: 0 };
    return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
  }

  /** Translation that puts the clipboard's bounding-box centre under `pointer`. */
  private pasteOffsetAt(pointer: Vec2, center: Vec2): Vec2 {
    // Whole grid units: pasted positions are integers.
    return {
      x: Math.round(Math.round(pointer.x) - center.x),
      y: Math.round(Math.round(pointer.y) - center.y),
    };
  }

  /**
   * Resolve the clipboard's outside junctions against the CURRENT destination
   * circuit. The clipboard may have sat there through a cut, delete, or other
   * edit that renumbered/replaced the parent wires; its saved indices are only
   * hints. Match the parent by geometry, drop branches whose parent is gone,
   * and cascade that drop through clipboard-internal junctions.
   */
  private preparePaste(
    p: PasteBuffer & { offset: Vec2; center: Vec2 },
    keepOutside: boolean,
  ): { wires: CsxWire[]; externalJoins: Map<number, { a?: number; b?: number }> } {
    if (!keepOutside) return { wires: p.wires, externalJoins: new Map() };
    const c = this.doc.circuit(this.circuitIdx());
    const copiedIds = new Set(p.components.map((x) => x.id));
    const resolved = new Map<number, { a?: number; b?: number }>();
    const missing = new Set<number>();
    for (let i = 0; i < p.wires.length; i++) {
      const wire = p.wires[i];
      // A wire kept because it touches a copied control pin can also name an
      // outside part that has since been deleted or changed type. Drop it here
      // (with its clipboard-internal dependents) BEFORE the model paste, so a
      // later skip cannot shift the clipboard indices that its joins use.
      for (const end of ["a", "b"] as const) {
        const ep = wire[end];
        if (!isPinEndpoint(ep) || copiedIds.has(ep.comp)) continue;
        const comp = c.components.find((x) => x.id === ep.comp);
        if (
          comp === undefined ||
          (this.doc.pinResolver !== undefined && !this.doc.pinResolver(comp).includes(ep.pin))
        ) {
          missing.add(i);
          break;
        }
      }
      const sides = p.externalJoins.get(i);
      if (sides === undefined) continue;
      const keys = p.externalKeys.get(i);
      const entry: { a?: number; b?: number } = {};
      for (const side of ["a", "b"] as const) {
        const saved = sides[side];
        if (saved === undefined) continue;
        const key = keys?.[side];
        const found = key === undefined ? -1 : c.wires.findIndex((w) => externalWireKey(w) === key);
        if (found < 0) missing.add(i);
        else entry[side] = found;
      }
      if (entry.a !== undefined || entry.b !== undefined) resolved.set(i, entry);
    }
    if (missing.size === 0) return { wires: p.wires, externalJoins: resolved };

    const clipRemap = wireRemovalRemap(p.wires, missing);
    const wires = removeWiresCascade(p.wires, missing);
    const externalJoins = new Map<number, { a?: number; b?: number }>();
    for (const [i, sides] of resolved) {
      const moved = clipRemap.get(i);
      if (moved !== undefined) externalJoins.set(moved, sides);
    }
    return { wires, externalJoins };
  }

  /** Drop the pending paste at its current translation (one undo step). */
  private commitPaste(): void {
    const p = this.pasting;
    if (p === null) return;
    const { components, defaults, sourceCircuit, offset } = p;
    this.pasting = null;
    const key = `paste:${nextPlaceSeq()}`;
    const sameCircuit = this.circuitIdx() === sourceCircuit;
    const prepared = this.preparePaste(p, sameCircuit);
    const pasted = this.doc.paste(
      this.circuitIdx(),
      components,
      prepared.wires,
      offset,
      key,
      prepared.externalJoins,
      sameCircuit,
    );
    // A copied register's common clk/rst wire is normally carried and already
    // wired; this fallback only covers a pin whose wire was not carried (for
    // example a cross-circuit paste). `applyPasteDefaults` skips wired pins.
    for (let i = 0; i < pasted.length; i++) {
      const pins = defaults.filter((d) => d.compIndex === i).map((d) => d.pin);
      if (pins.length === 0) continue;
      applyPasteDefaults(this.doc, this.circuitIdx(), pasted[i], key, pins);
    }
    // The dropped copy should connect to whatever its pins landed on, exactly
    // like a part placed from the palette. Tunnels keep their rule (they
    // connect when moved), so they are excluded. The scene is synced first so
    // pin/wire picking sees the pasted geometry, not the pre-paste document.
    this.scene.sync(this.doc, this.circuitIdx());
    const circuit = this.doc.circuit(this.circuitIdx());
    const connectable = new Set(
      pasted.filter((id) => circuit.components.find((c) => c.id === id)?.type !== "wiring.tunnel"),
    );
    this.autoConnectIds(connectable, key);
    this.doc.repairJunctions(this.circuitIdx(), key);
    this.selection.set(pasted, []);
    this.changed();
  }

  selectAll(): void {
    const c = this.doc.circuit(this.circuitIdx());
    const generated = new Set<number>();
    for (const label of tunnelLabels(c)) {
      for (const i of generatedWireSet(c, label)) generated.add(i);
    }
    this.selection.set(
      c.components.map((x) => x.id),
      c.wires.map((_, i) => i).filter((i) => !generated.has(i)),
    );
    this.changed();
  }

  // ---- overlay for the renderer ----

  overlay(): SceneOverlay {
    const paste = this.pasting;
    const pasteIds =
      paste === null ? new Set<string>() : new Set(paste.components.map((c) => c.id));
    return {
      hoverHit: this.hoverHit,
      bubbleHover: this.hoverBubble,
      wireInProgress: this.wiring !== null ? this.routePreview() : null,
      // The ghost carries the RESOLVED body position, so what you see while
      // hovering is exactly where the click will drop it (centered).
      placing:
        this.placing === null
          ? null
          : { ...this.placing, pos: placementBodyPos(this.placing, this.doc.circuits) },
      pasting:
        paste === null
          ? null
          : {
              components: paste.components.map((c) => ({
                ...c,
                pos: [c.pos[0] + paste.offset.x, c.pos[1] + paste.offset.y] as [number, number],
              })),
              // Only fully-internal wires can be previewed faithfully. A control
              // or explicitly-copied wire that reaches outside the clipboard is
              // re-routed at drop, so showing its old translated route would
              // promise geometry the paste does not keep.
              wires: paste.wires.flatMap((w, i) => {
                if (paste.externalJoins.has(i)) return [];
                if ([w.a, w.b].some((e) => isPinEndpoint(e) && !pasteIds.has(e.comp))) return [];
                return [
                  {
                    points: w.points.map(
                      (p) => [p[0] + paste.offset.x, p[1] + paste.offset.y] as [number, number],
                    ),
                  },
                ];
              }),
            },
      boxRect: this.drag.kind === "boxing" ? normRect(this.drag.start, this.drag.current) : null,
      wireInfo: this.wireInfo,
      warning: this.hoverWarning,
    };
  }

  get isBusy(): boolean {
    return (
      this.wiring !== null ||
      this.placing !== null ||
      this.pasting !== null ||
      this.drag.kind !== "idle"
    );
  }

  /** CSS cursor for the canvas given the current gesture/hover (UI_OVERHAUL §55). */
  get cursor(): string | undefined {
    if (this.pasting !== null) return "copy";
    if (this.placing !== null) return "copy";
    if (this.wiring !== null) return "crosshair";
    if (this.drag.kind === "wire-bend") return "grabbing";
    if (this.drag.kind === "dragging") return "move";
    switch (this.hoverCursor) {
      case "pin":
        return "crosshair";
      case "bubble":
        // A gate input bubble is a toggle (UI_OVERHAUL §102): a clickable cue.
        return "pointer";
      case "bend":
        return "move";
      case "wire":
        return "pointer";
      default:
        return undefined; // leave the pan cursor to the CSS
    }
  }

  get placingType(): string | null {
    return this.placing?.type ?? null;
  }

  /** The full palette seed being placed (type + attrs/name), for tile highlighting. */
  get placingKey(): string | null {
    return this.placing === null ? null : placementKey(this.placing);
  }

  /** How many parts a pending paste will drop, or null when not pasting. */
  get pastingCount(): number | null {
    return this.pasting?.components.length ?? null;
  }

  get isWiring(): boolean {
    return this.wiring !== null;
  }

  /** A paste ghost is waiting to be dropped. */
  get isPasting(): boolean {
    return this.pasting !== null;
  }

  /** Enter while a paste ghost is pending: drop it where it is. */
  finishPaste(): boolean {
    if (this.pasting === null) return false;
    this.commitPaste();
    return true;
  }

  // ---- internals ----

  /**
   * Finish the in-progress wire at the cursor with a free (dangling) endpoint
   * (Enter, or a drag released in space). The wire is committed; the freely
   * hanging end is electrically open until it is attached to a pin or wire.
   */
  finishFree(): void {
    const w = this.wiring;
    if (w === null) return;
    const { points } = this.buildRoute(w, w.cursor);
    const end = points.at(-1) ?? w.cursor;
    this.commitWire(w, { free: [end.x, end.y] }, points);
  }

  /** X while routing: flip the corner preference of the leg being drawn. */
  flipRoute(): void {
    if (this.wiring === null) return;
    this.wiring.flip = !this.wiring.flip;
    this.changed();
  }

  /** The ghost route: planted anchors + the leg to the cursor/target. */
  private routePreview(): Vec2[] {
    return this.buildRoute(this.wiring!, this.wiring!.cursor).points;
  }

  /**
   * Route through the planted anchors to `world`. Finishing on a pin uses
   * the pin's facing; dropping onto a wire enters perpendicular to it;
   * otherwise the leg follows the snapped cursor.
   */
  private buildRoute(
    w: WiringState,
    world: Vec2,
    pinTol?: number,
  ): { points: Vec2[]; finish: { b: CsxEndpoint; endPos: Vec2 } | null } {
    const last = w.anchors.at(-1)!;
    const firstLeg = w.anchors.length === 1;
    // A sheet switch under an in-progress wire abandons it: the anchors name the
    // OLD circuit's components, and ids repeat per sheet (c1, c2, …), so
    // committing here could silently attach the wire to a different part.
    if (w.circuit !== this.circuitIdx()) {
      this.wiring = null;
      return { points: [], finish: null };
    }
    // The start part can move under an in-progress wire through a path the
    // ToolMachine never sees — an Inspector edit (rotate/attrs), undo/redo, or a
    // load. Re-read the pin's geometry so the committed start lands on it
    // instead of the position captured at press time. (Only the FIRST leg: a
    // planted bend is frozen, and re-anchoring the start would skew it.)
    if (firstLeg && isPinEndpoint(w.from)) {
      const pos = this.scene.pinPosition(w.from.comp, w.from.pin);
      if (pos !== null) {
        w.anchors[0] = pos;
        w.startDir = this.scene.pinFacing(w.from.comp, w.from.pin);
        w.startBody = this.scene.rectOf(w.from.comp);
      }
    }
    const aEnd: LegEnd = firstLeg
      ? { dir: w.startDir, body: w.startBody }
      : { dir: null, body: null };
    const incoming = incomingDir(w.anchors);

    const pin = this.scene.pickPin(world, pinTol);
    if (
      pin !== null &&
      !(isPinEndpoint(w.from) && w.from.comp === pin.compId && w.from.pin === pin.pin)
    ) {
      const bEnd: LegEnd = {
        dir: this.scene.pinFacing(pin.compId, pin.pin),
        body: this.scene.rectOf(pin.compId),
      };
      const leg = routeLeg(last, aEnd, pin.pos, bEnd, { flip: w.flip, incoming });
      return {
        points: cleanPolyline([...w.anchors, ...leg.slice(1)]),
        finish: { b: { comp: pin.compId, pin: pin.pin }, endPos: pin.pos },
      };
    }
    const wire = this.scene.pickWire(world);
    if (wire !== null) {
      const seg = this.scene.segmentPoints(wire.wireIdx, wire.segment);
      const dirs = seg === null ? null : perpendicularDirs(seg.a, seg.b);
      const ends: LegEnd[] =
        dirs === null ? [{ dir: null, body: null }] : dirs.map((dir) => ({ dir, body: null }));
      const leg = routeLeg(last, aEnd, wire.point, ends, { flip: w.flip, incoming });
      return {
        points: cleanPolyline([...w.anchors, ...leg.slice(1)]),
        finish: {
          b: { join: { wire: wire.wireIdx, segment: wire.segment } },
          endPos: wire.point,
        },
      };
    }
    // A click/release on a part's BODY (rather than exactly on a terminal) means
    // "connect to this part" — the same rule a drag-release already follows
    // (UI_OVERHAUL §13). Big parts are mostly body, and without this a near-miss
    // planted a waypoint INSIDE the part, kept the tool routing forever, and drew
    // a wire straight through the shape (with no obstacle on that leg).
    const body = this.scene.pickComponent(world);
    if (body !== null && !(isPinEndpoint(w.from) && w.from.comp === body.compId)) {
      const pin = this.scene.nearestPinOf(body.compId, world);
      if (pin !== null) {
        const bEnd: LegEnd = {
          dir: this.scene.pinFacing(body.compId, pin.pin),
          body: this.scene.rectOf(body.compId),
        };
        const leg = routeLeg(last, aEnd, pin.pos, bEnd, { flip: w.flip, incoming });
        return {
          points: cleanPolyline([...w.anchors, ...leg.slice(1)]),
          finish: { b: { comp: body.compId, pin: pin.pin }, endPos: pin.pos },
        };
      }
    }
    const cursor = snapPoint(world, 1);
    const leg = routeLeg(last, aEnd, cursor, { dir: null, body: null }, { flip: w.flip, incoming });
    return { points: cleanPolyline([...w.anchors, ...leg.slice(1)]), finish: null };
  }

  /** Click while wiring: finish on a pin/wire, else plant a bend. */
  private wiringClick(world: Vec2): void {
    this.finishOrBend(world);
  }

  /**
   * Finish the wire when `world` is on a valid target (a pin that isn't the
   * start pin, or a wire → junction); otherwise plant a waypoint.
   *
   * `buildRoute` returns the FULL accumulated route (anchors + the new leg), so
   * the anchors are *replaced* by it — appending its tail would fold the whole
   * route back onto itself and every additional waypoint would double the list
   * (diagonals, reversals, self-overlaps).
   */
  private finishOrBend(world: Vec2): void {
    const w = this.wiring!;
    // Clicking the START pin again means "never mind" — cancel, rather than
    // plant a degenerate bend beside it (a confused double-click).
    if (isPinEndpoint(w.from)) {
      const hit = this.scene.pickPin(world);
      if (hit !== null && hit.compId === w.from.comp && hit.pin === w.from.pin) {
        this.wiring = null;
        this.changed();
        return;
      }
    }
    const last = w.anchors.at(-1);
    const { points, finish } = this.buildRoute(w, world);
    if (finish !== null) {
      this.commitWire(w, finish.b, points);
      return;
    }
    const planted = points.at(-1);
    // A click that resolved back onto the current anchor extends nothing (a
    // double-click on the same spot) — do not record a duplicate midpoint.
    if (planted === undefined || (last !== undefined && sameVec(last, planted))) {
      this.changed();
      return;
    }
    w.anchors = points;
    // The clicked point is a user-chosen waypoint: remember it so the wire's
    // midpoints survive re-routing when a part is later moved/rotated.
    w.midpoints.push(planted);
    // Move the live cursor onto the planted point. `down` never updates it (only
    // `move` does), so without this a bare Enter after a waypoint click would
    // build the last leg back to the stale cursor — the start pin — closing the
    // wire into a loop around whatever it crossed.
    w.cursor = planted;
    this.changed();
  }

  private commitWire(w: WiringState, b: CsxEndpoint, points: readonly Vec2[]): void {
    // The final leg can retrace its anchor (e.g. Enter/click finish at the last
    // snapped point); never persist a zero-length segment.
    const pts: [number, number][] = cleanPolyline(points).map((p) => [p.x, p.y]);
    if (pts.length >= 2) {
      // Keep only the clicked waypoints that survived as STRICT-INTERIOR
      // vertices — a collinear click leaves no corner, and the endpoints are not
      // midpoints, so neither is recorded.
      const midpoints: [number, number][] = w.midpoints
        .map((p) => [p.x, p.y] as [number, number])
        .filter((m) => {
          const at = pts.findIndex((p) => p[0] === m[0] && p[1] === m[1]);
          return at > 0 && at < pts.length - 1;
        });
      try {
        this.doc.addWire(this.circuitIdx(), {
          a: w.from,
          b,
          points: pts,
          ...(midpoints.length > 0 && { midpoints }),
          ...(w.flip && { flip: true }),
        });
        this.matchProbeWidth(w.from, b);
      } catch {
        // invalid wire (e.g. onto itself): abort quietly
      }
    }
    this.wiring = null;
    this.drag = { kind: "idle" };
    // A finished wire is never left selected: the next click starts a fresh
    // gesture instead of re-routing the wire just produced (component
    // selections are preserved).
    this.selection.set(new Set(this.selection.components), new Set());
    this.changed();
  }

  /**
   * A probe only observes, so a wire landing on one makes it adopt the width of
   * whatever it is attached to — instead of leaving the user to set `bitsize`
   * by hand and then flagging a width mismatch on a part that has no business
   * having an opinion. The other end may be a pin OR a junction onto a wire; both
   * carry a width, so attaching to a wire behaves like attaching to a pin.
   *
   * A **breakpoint** is the same kind of part (UI_OVERHAUL §90): it watches
   * `in`, and watching a bus while declaring one bit would be a width mismatch
   * on the one pin whose whole job is to mirror its driver.
   */
  private matchProbeWidth(a: CsxEndpoint, b: CsxEndpoint): void {
    const comps = this.doc.circuit(this.circuitIdx()).components;
    /**
     * The width of whatever the other end attaches to. A PIN declares it; a
     * JUNCTION carries the width of the wire it joins (the same net the pin would
     * be on), so attaching a watcher to a wire behaves exactly like attaching it
     * to a pin — the architectural rule the two paths used to disagree on.
     */
    const widthOf = (ep: CsxEndpoint): number | undefined => {
      if (isPinEndpoint(ep)) {
        const driver = comps.find((c) => c.id === ep.comp);
        if (driver === undefined) return undefined;
        return compPins(driver, this.doc.circuits).find((p) => p.name === ep.pin)?.bitsize;
      }
      if (isJoinEndpoint(ep)) return this.scene.wireBitsAt(ep.join.wire);
      return undefined; // a free end carries no width
    };
    for (const [probeEnd, otherEnd] of [
      [a, b],
      [b, a],
    ] as const) {
      if (!isPinEndpoint(probeEnd) || probeEnd.pin !== "in") continue;
      const probe = comps.find((c) => c.id === probeEnd.comp);
      const watcher = probe?.type === "wiring.probe" || probe?.type === "debug.breakpoint";
      if (!watcher) continue;
      const width = widthOf(otherEnd);
      if (width === undefined || width === (probe.attrs?.bitsize ?? 1)) continue;
      this.doc.updateComponent(this.circuitIdx(), probe.id, {
        attrs: { ...(probe.attrs ?? {}), bitsize: width },
      });
    }
  }

  /**
   * Where a drag-released wire lands (UI_OVERHAUL §13): a pin/wire under the
   * pointer, or — when the drop is on a part's BODY rather than exactly on a
   * terminal — that part's nearest pin (big parts are mostly body, and missing
   * the terminal used to leave the gesture stuck in routing mode). `buildRoute`
   * owns the body rule so the live preview and the click-wiring path agree with
   * this drag path; `RELEASE_PIN_TOL` just widens the near-miss radius on drop.
   * Null when there is nothing to attach to.
   */
  private releaseRoute(w: WiringState, release: Vec2): { b: CsxEndpoint; points: Vec2[] } | null {
    const near = this.buildRoute(w, release, RELEASE_PIN_TOL);
    return near.finish === null ? null : { b: near.finish.b, points: near.points };
  }

  private changed(): void {
    // Picking reads the scene's draw model — keep it fresh (revision-gated).
    this.scene.sync(this.doc, this.circuitIdx());
    this.version++;
    this.onChange();
  }
}

function normRect(a: Vec2, b: Vec2): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  };
}

/**
 * Control pins that are shared by every instance of a part: copying the part
 * should keep these wired to the same existing net. Data/address/output pins
 * are not here — their wires copy only when explicitly selected.
 */
const COMMON_CONTROL_PINS: Record<string, readonly string[]> = {
  "mem.register": ["en", "clk", "rst"],
  "mem.ram": ["we", "clk", "rst"],
};
const SUB_CONTROL_NAMES = new Set(["clk", "clock", "en", "we", "rst", "reset"]);

function isControlPin(comp: CsxComponent, pin: string, circuits?: readonly CsxCircuit[]): boolean {
  const known = COMMON_CONTROL_PINS[comp.type];
  if (known !== undefined) return known.includes(pin.toLowerCase());
  if (comp.type !== "subcircuit") return false;
  // A subcircuit's clock/reset/enable ports are control too; other ports are
  // payload. Only names the component actually exposes count.
  return (
    compPins(comp, circuits).some((p) => p.name === pin) && SUB_CONTROL_NAMES.has(pin.toLowerCase())
  );
}

/**
 * Stable identity for a wire that a copied branch joins from OUTSIDE the
 * clipboard. Paste must find the same parent after cut/delete renumbered the
 * wire array, and must not join whichever wire later inherited its old index.
 * Geometry + the two non-join endpoints is unique enough in a real sheet; a
 * parent that was moved/reshaped while the clipboard sat is treated as gone
 * (drop the branch) rather than guessed at.
 */
function externalWireKey(w: CsxWire): string {
  const end = (e: CsxEndpoint): string => {
    if (isPinEndpoint(e)) return `p:${e.comp}:${e.pin}`;
    if (isJoinEndpoint(e)) return `j:${e.join.segment}`;
    return `f:${e.free[0]},${e.free[1]}`;
  };
  return `${JSON.stringify(w.points)}|${end(w.a)}|${end(w.b)}`;
}

/**
 * Copy a component selection: the selected components plus every wire
 * whose BOTH endpoints resolve inside the copy (pin → copied component;
 * junction → copied parent wire, recursively). Junction indices are
 * remapped to the new wire order.
 *
 * Common control wires (register en/clk/rst, RAM we/clk/rst, subcircuit
 * CLK/RST/EN/WE ports) are added automatically: they keep pointing at the same
 * existing component/junction, so a copied register taps the same clock/enable/
 * reset nets. Other pins' wires come along only when explicitly selected. A
 * wire's endpoint outside the copied components stays attached to that existing
 * pin/junction; the paste routes the new wire to it and does not copy the part.
 *
 * `defaults` records clocked pins whose original source was a default
 * clock/reset. A copied common wire already keeps the source reference; this is
 * only the fallback for a pin whose wire was not carried (for example a
 * cross-circuit paste), where the paste reconnects to the destination's source.
 * A custom-logic source is not recorded: the paste leaves that pin dangling
 * instead of re-routing it.
 */
export function copySelection(
  c: { components: CsxComponent[]; wires: CsxWire[] },
  compSet: ReadonlySet<string>,
  circuits?: readonly CsxCircuit[],
  selectedWires?: ReadonlySet<number>,
): {
  components: CsxComponent[];
  wires: CsxWire[];
  defaults: ClipboardDefault[];
  /** Join targets outside the clipboard, per copied-wire index and side. */
  externalJoins: Map<number, { a?: number; b?: number }>;
  /** Geometry keys for those parents, so paste can re-find them after renumbering. */
  externalKeys: Map<number, { a?: string; b?: string }>;
} {
  const components = c.components.filter((x) => compSet.has(x.id)).map((x) => structuredClone(x));
  const copiedOld = new Set<number>();
  let grew = true;
  while (grew) {
    grew = false;
    c.wires.forEach((w, i) => {
      if (copiedOld.has(i)) return;
      // A free end is "outside" the selection, so a wire hanging off one is not
      // dragged into a copy (it would dangle from a component that moved).
      const okA = isPinEndpoint(w.a)
        ? compSet.has(w.a.comp)
        : isJoinEndpoint(w.a)
          ? copiedOld.has(w.a.join.wire)
          : false;
      const okB = isPinEndpoint(w.b)
        ? compSet.has(w.b.comp)
        : isJoinEndpoint(w.b)
          ? copiedOld.has(w.b.join.wire)
          : false;
      if (okA && okB) {
        copiedOld.add(i);
        grew = true;
      }
    });
  }
  // Control pins are the same wherever the part is instantiated: a register's
  // clk/en/rst or a RAM's clk/rst/we come along even when their wires were not
  // selected. Everything else (data, address, outputs) needs an explicit wire
  // selection, so a copied register taps the same clock/enable/reset nets but
  // does not accidentally duplicate a data bus.
  const selected = c.components.filter((x) => compSet.has(x.id));
  c.wires.forEach((w, i) => {
    if (copiedOld.has(i)) return;
    for (const e of [w.a, w.b]) {
      if (!isPinEndpoint(e) || !compSet.has(e.comp)) continue;
      const comp = selected.find((x) => x.id === e.comp);
      if (comp !== undefined && isControlPin(comp, e.pin, circuits)) {
        copiedOld.add(i);
        return;
      }
    }
  });
  // A wire the user explicitly selected is part of the copy even when the
  // component at its other end is not. Tunnels are the common case: the route
  // leaves the selected mux and ends somewhere else on the sheet.
  if (selectedWires !== undefined) {
    for (const i of selectedWires) if (c.wires[i] !== undefined) copiedOld.add(i);
  }
  const remap = new Map<number, number>();
  let n = 0;
  c.wires.forEach((_, i) => {
    if (copiedOld.has(i)) remap.set(i, n++);
  });
  const wires: CsxWire[] = [];
  const externalJoins = new Map<number, { a?: number; b?: number }>();
  const externalKeys = new Map<number, { a?: string; b?: string }>();
  c.wires.forEach((w, i) => {
    if (!copiedOld.has(i)) return;
    const clone = structuredClone(w);
    const index = wires.length;
    for (const side of ["a", "b"] as const) {
      const e = clone[side];
      if (!isJoinEndpoint(e)) continue;
      const target = remap.get(e.join.wire);
      if (target !== undefined) {
        clone[side] = { join: { wire: target, segment: e.join.segment } };
      } else {
        // The parent wire is outside the copy. Leave its ORIGINAL index on the
        // endpoint and record it, so paste does not shift it past the destination.
        const entry = externalJoins.get(index) ?? {};
        entry[side] = e.join.wire;
        externalJoins.set(index, entry);
        const parent = c.wires[e.join.wire];
        if (parent !== undefined) {
          const keyEntry = externalKeys.get(index) ?? {};
          keyEntry[side] = externalWireKey(parent);
          externalKeys.set(index, keyEntry);
        }
      }
    }
    wires.push(clone);
  });
  return {
    components,
    wires,
    defaults: copyDefaults(c, components, circuits),
    externalJoins,
    externalKeys,
  };
}

/** Clocked pins of the copied components whose original source is a default clock/reset. */
function copyDefaults(
  c: { components: CsxComponent[]; wires: CsxWire[] },
  copied: readonly CsxComponent[],
  circuits?: readonly CsxCircuit[],
): ClipboardDefault[] {
  const defaults: ClipboardDefault[] = [];
  const sourceOf = (wire: CsxWire, comp: CsxComponent, pin: string): CsxComponent | undefined => {
    const other = [wire.a, wire.b].find(
      (e) => !(isPinEndpoint(e) && e.comp === comp.id && e.pin === pin),
    );
    if (other === undefined || !isPinEndpoint(other)) return undefined;
    const direct = c.components.find((x) => x.id === other.comp);
    if (direct === undefined) return undefined;
    if (direct.type !== "wiring.tunnel") return direct;
    // v13: the control wire lands on a tunnel port's local pin. Follow that
    // port's group to the member whose local lead reaches the actual source.
    const label = tunnelLabel(direct);
    if (label === "") return undefined;
    for (const port of c.components) {
      if (port.type !== "wiring.tunnel" || tunnelLabel(port) !== label) continue;
      for (const w of c.wires) {
        const ends = [w.a, w.b];
        const onLocal = ends.some(
          (e) => isPinEndpoint(e) && e.comp === port.id && e.pin === "local",
        );
        if (!onLocal) continue;
        const upstream = ends.find(
          (e) => isPinEndpoint(e) && !(e.comp === port.id && e.pin === "local"),
        );
        if (upstream !== undefined && isPinEndpoint(upstream)) {
          const src = c.components.find((x) => x.id === upstream.comp);
          if (src !== undefined && src.id !== comp.id) return src;
        }
      }
    }
    return undefined;
  };
  copied.forEach((comp, compIndex) => {
    for (const pin of compPins(comp, circuits)) {
      const name = pin.name.toLowerCase();
      if (name !== "clk" && name !== "rst") continue;
      const wire = c.wires.find((w) =>
        [w.a, w.b].some((e) => isPinEndpoint(e) && e.comp === comp.id && e.pin === pin.name),
      );
      if (wire === undefined) continue;
      const src = sourceOf(wire, comp, pin.name);
      if (src === undefined) continue;
      if (src.type === "wiring.clock" || src.type === "wiring.reset") {
        defaults.push({ compIndex, pin: pin.name });
      } else if (
        src.type === "wiring.pin" &&
        ["clk", "clock", "rst", "reset"].includes((src.name ?? "").toLowerCase())
      ) {
        defaults.push({ compIndex, pin: pin.name });
      }
    }
  });
  return defaults;
}
