import type { PathCmd } from "../render/renderer";
import type { Vec2 } from "../render/geom";
import { roundedPath } from "../render/paths";
import { gateInputRow } from "./catalog";

/**
 * Distinctive gate shapes (DESIGN.md §6 visual language: "a NAND is
 * recognizably 'AND shape + bubble'"; per-input negation bubbles are
 * configuration, not parts). Shapes are drawn in the component's local
 * EAST frame: origin = body top-left, w×h = body size (from the catalog),
 * output on the right.
 *
 * All curves are quadratic Béziers (the renderer's PathCmd set). Circles
 * use the standard 4-quad approximation (control offset r·(4/3)·tan(π/8)).
 */

/** Circle path centered at (cx, cy): 8 quadratic segments, best-fit k ≈ 0.412·r. */
export function circlePath(cx: number, cy: number, r: number): PathCmd[] {
  const k = 0.4118 * r; // quadratic best-fit (curve midpoint lies on the circle)
  const d = r / Math.SQRT2; // 45° projection
  return [
    { t: "M", x: cx + r, y: cy },
    { t: "Q", cx: cx + r, cy: cy + k, x: cx + d, y: cy + d },
    { t: "Q", cx: cx + k, cy: cy + r, x: cx, y: cy + r },
    { t: "Q", cx: cx - k, cy: cy + r, x: cx - d, y: cy + d },
    { t: "Q", cx: cx - r, cy: cy + k, x: cx - r, y: cy },
    { t: "Q", cx: cx - r, cy: cy - k, x: cx - d, y: cy - d },
    { t: "Q", cx: cx - k, cy: cy - r, x: cx, y: cy - r },
    { t: "Q", cx: cx + k, cy: cy - r, x: cx + d, y: cy - d },
    { t: "Q", cx: cx + r, cy: cy - k, x: cx + r, y: cy },
    { t: "Z" },
  ];
}

/**
 * Height budget of a gate's fixed SYMBOL (UI_OVERHAUL §44): the AND/OR shape
 * keeps a 2-input gate's size, and extra inputs hang on the straight input-edge
 * line that grows with them instead of stretching the symbol.
 */
const CAP_H = 3;

/** AND body: flat left, straight top/bottom, semicircular right side. */
function andPath(x: number, y: number, w: number, h: number): PathCmd[] {
  const r = h / 2;
  const ax = x + w - r; // arc center x
  const k = r * 1.05; // bulge control distance (slightly past semicircle)
  return [
    { t: "M", x, y },
    { t: "L", x: ax, y },
    { t: "Q", cx: ax + k, cy: y, x: ax + r, y: y + r },
    { t: "Q", cx: ax + k, cy: y + h, x: ax, y: y + h },
    { t: "L", x, y: y + h },
    { t: "Z" },
  ];
}

/** OR body: concave back, convex top/bottom meeting at a point on the right. */
function orPath(x: number, y: number, w: number, h: number): PathCmd[] {
  const tipX = x + w;
  const midY = y + h / 2;
  return [
    { t: "M", x, y },
    // top edge: convex curve to the tip
    { t: "Q", cx: x + w * 0.55, cy: y + h * 0.04, x: tipX, y: midY },
    // bottom edge: convex curve back to the lower-left
    { t: "Q", cx: x + w * 0.55, cy: y + h * 0.96, x, y: y + h },
    // back edge: concave curve up to the start
    { t: "Q", cx: x + w * 0.22, cy: midY, x, y },
    { t: "Z" },
  ];
}

/** The extra back arc that turns an OR into an XOR (open path, offset left). */
function xorBackPath(x: number, y: number, w: number, h: number): PathCmd[] {
  const bx = x - 0.7;
  return [
    { t: "M", x: bx, y },
    { t: "Q", cx: bx + w * 0.22, cy: y + h / 2, x: bx, y: y + h },
  ];
}

/** Triangle body for NOT/BUFFER (output at the right vertex). */
function triPath(x: number, y: number, w: number, h: number): PathCmd[] {
  return [
    { t: "M", x, y },
    { t: "L", x: x + w, y: y + h / 2 },
    { t: "L", x, y: y + h },
    { t: "Z" },
  ];
}

/** Trapezoid for mux (wide input side → narrow output side) / demux (flip). */
function trapPath(x: number, y: number, w: number, h: number, wideLeft: boolean): PathCmd[] {
  const inset = h * 0.18;
  const l0 = wideLeft ? y : y + inset;
  const l1 = wideLeft ? y + h : y + h - inset;
  const r0 = wideLeft ? y + inset : y;
  const r1 = wideLeft ? y + h - inset : y + h;
  return [
    { t: "M", x, y: l0 },
    { t: "L", x: x + w, y: r0 },
    { t: "L", x: x + w, y: r1 },
    { t: "L", x, y: l1 },
    { t: "Z" },
  ];
}

export const BUBBLE_R = 0.38;

/** Rotate path commands about a center point (E identity; S = 90° cw, y-down). */
export function rotatePath(
  cmds: PathCmd[],
  cx: number,
  cy: number,
  rot: "N" | "E" | "S" | "W",
): PathCmd[] {
  if (rot === "E") return cmds;
  const rotPt = (x: number, y: number): Vec2 => {
    const ox = x - cx;
    const oy = y - cy;
    switch (rot) {
      case "S":
        return { x: cx - oy, y: cy + ox };
      case "W":
        return { x: cx - ox, y: cy - oy };
      case "N":
        return { x: cx + oy, y: cy - ox };
    }
  };
  return cmds.map((c) => {
    if (c.t === "Z") return c;
    const p = rotPt(c.x, c.y);
    if (c.t === "Q") {
      const q = rotPt(c.cx, c.cy);
      return { t: "Q", cx: q.x, cy: q.y, x: p.x, y: p.y };
    }
    return { ...c, x: p.x, y: p.y };
  });
}

export type GateFamily = "and" | "or" | "xor" | "tri";

export interface GateShape {
  /** The body outline: filled + stroked by default. */
  body: PathCmd[];
  /** False for a schematic stroke-only body (the resistor zigzag). */
  filled?: boolean;
  /** Extra open strokes (e.g. the XOR back arc). */
  extra: PathCmd[][];
  /** Output bubble center, if the output is negated (NAND/NOR/XNOR/NOT). */
  outBubble: Vec2 | null;
  /** Input bubble centers, for the inputs the `negate` attribute inverts (optional:
   * only the gate families that can carry bubbles fill it in). */
  inBubbles?: Vec2[];
}

/**
 * IC-style chip body for RAM/ROM (UI_OVERHAUL §46): a rounded rectangle with a
 * small notch pip on its bottom edge, so a memory part reads as a chip. Shared
 * by the placed body and the placement ghost.
 */
export function chipPath(x: number, y: number, w: number, h: number): PathCmd[] {
  const inset = 0.3;
  const cx = x + w / 2;
  const nr = 0.6;
  return [
    { t: "M", x: x + inset, y },
    { t: "L", x: x + w - inset, y },
    { t: "Q", cx: x + w, cy: y, x: x + w, y: y + inset },
    { t: "L", x: x + w, y: y + h - inset },
    { t: "Q", cx: x + w, cy: y + h, x: x + w - inset, y: y + h },
    { t: "L", x: x + inset, y: y + h },
    { t: "Q", cx: x, cy: y + h, x, y: y + h - inset },
    { t: "L", x, y: y + inset },
    { t: "Q", cx: x, cy: y, x: x + inset, y },
    { t: "Z" },
    // orientation notch (a pip bulging up into the bottom edge)
    { t: "M", x: cx - nr, y: y + h },
    { t: "Q", cx, cy: y + h - nr * 1.4, x: cx + nr, y: y + h },
  ];
}

/**
 * Pointed-hexagon body for the probe (UI_OVERHAUL §40): a shape that reads as
 * "probe" without a type word. Shared by the placed body, the placement ghost
 * and the palette icon, so the preview matches the part you get.
 */
export function probePath(x: number, y: number, w: number, h: number): PathCmd[] {
  const k = Math.min(h, w / 2);
  return roundedPath(
    [
      { x: x + k / 2, y },
      { x: x + w - k / 2, y },
      { x: x + w, y: y + h / 2 },
      { x: x + w - k / 2, y: y + h },
      { x: x + k / 2, y: y + h },
      { x, y: y + h / 2 },
      { x: x + k / 2, y },
    ],
    0.08,
  );
}

/**
 * Body height and tip length of a tunnel tag (world units, UI_OVERHAUL §91).
 */
export const TAG_H = 1.2;
export const TAG_TIP = 0.45;

/** Which way a tag's point aims — the four shapes CircuitSim CE's `TunnelPeer` draws. */
export type TagDir = "N" | "S" | "E" | "W";

/**
 * A tag's outline in its own frame: the point at the origin, aiming `dir`, with the
 * body on the far side of the point.
 *
 * The body stays **landscape** in all four cases — its width is the name's, its
 * height the tag's — which is the whole of CircuitSim CE's `TunnelPeer`: it keeps
 * the label flat and horizontal, and moves the *point* to another edge (the top or
 * bottom of a wide body, the left or right end of one). Rotating the body instead
 * would stand a short name up in a tall box, which is not what the old tool shows.
 */
function tagOutline(dir: TagDir, w: number, h: number): Vec2[] {
  const hw = w / 2;
  const hh = h / 2;
  const tip = TAG_TIP;
  switch (dir) {
    case "S":
      return [
        { x: 0, y: 0 },
        { x: hw, y: -tip },
        { x: hw, y: -tip - h },
        { x: -hw, y: -tip - h },
        { x: -hw, y: -tip },
        { x: 0, y: 0 },
      ];
    case "N":
      return [
        { x: 0, y: 0 },
        { x: hw, y: tip },
        { x: hw, y: tip + h },
        { x: -hw, y: tip + h },
        { x: -hw, y: tip },
        { x: 0, y: 0 },
      ];
    case "W":
      return [
        { x: 0, y: 0 },
        { x: tip, y: -hh },
        { x: tip + w, y: -hh },
        { x: tip + w, y: hh },
        { x: tip, y: hh },
        { x: 0, y: 0 },
      ];
    case "E":
      return [
        { x: 0, y: 0 },
        { x: -tip, y: -hh },
        { x: -tip - w, y: -hh },
        { x: -tip - w, y: hh },
        { x: -tip, y: hh },
        { x: 0, y: 0 },
      ];
  }
}

/** The outline above, moved to `at` in world space. */
function tagWorld(at: Vec2, dir: TagDir, w: number, h: number): Vec2[] {
  return tagOutline(dir, w, h).map((p) => ({ x: at.x + p.x, y: at.y + p.y }));
}

/**
 * A tunnel tag (UI_OVERHAUL §91): the marker an old-format schematic's `Tunnel`
 * component left at the place it connected, and the handle a hidden route offers.
 *
 * A pennant, its point on the wire end it names — the shape CircuitSim CE's
 * `TunnelPeer` draws, and the reason this reads as a label *attached* to the wire
 * rather than one floating above the drawing. `at` is that wire end and `dir` is the
 * direction the point aims; the body hangs to the side of it (see `tagOutline`).
 */
export function tunnelTagPath(at: Vec2, dir: TagDir, w: number, h = TAG_H): PathCmd[] {
  return roundedPath(tagWorld(at, dir, w, h), 0.12);
}

/** The tag's extent in world units — body and point — for hit testing (§91). */
export function tunnelTagBox(
  at: Vec2,
  dir: TagDir,
  w: number,
  h = TAG_H,
): { x: number; y: number; w: number; h: number } {
  const pts = tagWorld(at, dir, w, h);
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

/** Where a tag's label goes: the middle of its body (never rotated — CE draws it flat). */
export function tunnelTagTextAt(at: Vec2, dir: TagDir, w: number, h = TAG_H): Vec2 {
  const hw = w / 2;
  const hh = h / 2;
  switch (dir) {
    case "S":
      return { x: at.x, y: at.y - TAG_TIP - hh };
    case "N":
      return { x: at.x, y: at.y + TAG_TIP + hh };
    case "W":
      return { x: at.x + TAG_TIP + hw, y: at.y };
    case "E":
      return { x: at.x - TAG_TIP - hw, y: at.y };
  }
}

/**
 * Body shape for a component type in its local EAST frame. `gate.*` get
 * distinctive shapes; mux/demux get trapezoids; everything else keeps the
 * clean box (register/RAM/arithmetic families, U4 polish may refine).
 *
 * For negated-output variants the body is shrunk left by 2·BUBBLE_R so the
 * bubble sits inside the catalog's pin footprint (pin stays at dx = w).
 */
export function gateShape(
  type: string,
  x: number,
  y: number,
  w: number,
  h: number,
  negate: readonly number[] = [],
  /** The gate's input count (from `attrs.inputs`), so the input bubbles land on
   * the same y rule the catalog gives the pins. */
  inputs?: number,
): GateShape | null {
  switch (type) {
    case "gate.and":
    case "gate.nand":
    case "gate.or":
    case "gate.nor":
    case "gate.xor":
    case "gate.xnor": {
      // The SYMBOL keeps a 2-input gate's size, vertically centred. Extra inputs
      // never reshape it: they hang on a straight vertical input-edge line that
      // grows to hold them all (UI_OVERHAUL §44).
      const capH = Math.min(h, CAP_H);
      const capY = y + (h - capH) / 2;
      const negated = type === "gate.nand" || type === "gate.nor" || type === "gate.xnor";
      const back = type === "gate.xor" || type === "gate.xnor";
      const n = Math.max(2, inputs ?? 2);

      // Gates are ALWAYS extended by one grid unit (the catalog sizes them 5
      // wide): the first block is the input lead area — every input draws a stub
      // from its port to the body, and a negated input's bubble (`negate`)
      // replaces that stub. So the SYMBOL always shifts right one unit (the
      // bubble sits between the port and the body — CircuitSim CE's
      // `translate(BLOCK_SIZE, 0)`), and negating an input never resizes the
      // gate: the bubble's home is always visible.
      const bodyX = x + 1;
      const bw = w - 1 - (negated ? 2 * BUBBLE_R : 0);
      const body =
        type === "gate.and" || type === "gate.nand"
          ? andPath(bodyX, capY, bw, capH)
          : orPath(bodyX, capY, bw, capH);
      const extra: PathCmd[][] = [];
      if (back) extra.push(xorBackPath(bodyX, capY, bw, capH));
      if (h > capH) {
        // The input edge: one straight line that every input pin attaches to.
        extra.push([
          { t: "M", x: bodyX, y },
          { t: "L", x: bodyX, y: y + h },
        ]);
      }
      // The pin rule the catalog uses for `in{i}` (integer rows).
      const pinY = (i: number): number => y + gateInputRow(i, n, h);
      const inBubbles: Vec2[] = [];
      for (let i = 0; i < n; i++) {
        if (negate.includes(i)) {
          // The bubble fills the lead unit, tangent to the port (CE draws a full
          // block; BUBBLE_R keeps it consistent with the output bubble).
          inBubbles.push({ x: x + BUBBLE_R, y: pinY(i) });
        } else {
          // A plain input: a stub from the port to the body, so the port never
          // "floats" (CE's fake wire). Negating the input swaps this for a
          // bubble — nothing else moves.
          extra.push([
            { t: "M", x, y: pinY(i) },
            { t: "L", x: bodyX, y: pinY(i) },
          ]);
        }
      }
      return {
        body,
        extra,
        outBubble: negated ? { x: x + w - BUBBLE_R, y: y + h / 2 } : null,
        inBubbles,
      };
    }
    case "gate.not":
      return {
        body: triPath(x, y, w - 2 * BUBBLE_R, h),
        extra: [],
        outBubble: { x: x + w - BUBBLE_R, y: y + h / 2 },
        inBubbles: [],
      };
    case "gate.buffer":
      return { body: triPath(x, y, w, h), extra: [], outBubble: null, inBubbles: [] };
    case "io.button": {
      // A push button (UI_OVERHAUL §48), oriented so the plunger/cap point RIGHT
      // along the lead to the output pin (UI decision: rotated 90° clockwise).
      const cy = y + h / 2;
      const cx = x + h * 0.42; // contact circle sits left of centre
      const r = Math.min(w, h) * 0.3;
      const capX = x + w - h * 0.42; // cap bar sits right of centre
      return {
        body: circlePath(cx, cy, r),
        extra: [
          // plunger stem (contact → cap)
          [
            { t: "M", x: cx + r, y: cy },
            { t: "L", x: capX, y: cy },
          ],
          // cap bar (vertical, since the button is rotated)
          [
            { t: "M", x: capX, y: cy - h * 0.33 },
            { t: "L", x: capX, y: cy + h * 0.33 },
          ],
          // lead from the cap to the output pin
          [
            { t: "M", x: capX, y: cy },
            { t: "L", x: x + w, y: cy },
          ],
        ],
        outBubble: null,
      };
    }
    case "wiring.reset": {
      // The reset source (DESIGN.md §4.3): `io.button`'s geometry with a **square**
      // contact, so the design's reset is the one deliberate button on the sheet while
      // the round one stays general-purpose. Same orientation as the general button —
      // plunger and cap point right, along the lead to the output pin.
      const cy = y + h / 2;
      const side = Math.min(w, h) * 0.52;
      const sx = x + h * 0.42 - side / 2;
      const sy = cy - side / 2;
      const capX = x + w - h * 0.42;
      return {
        body: [
          { t: "M", x: sx, y: sy },
          { t: "L", x: sx + side, y: sy },
          { t: "L", x: sx + side, y: sy + side },
          { t: "L", x: sx, y: sy + side },
          { t: "Z" },
        ],
        extra: [
          // plunger stem (contact → cap)
          [
            { t: "M", x: sx + side, y: cy },
            { t: "L", x: capX, y: cy },
          ],
          // cap bar (vertical, since the button is rotated)
          [
            { t: "M", x: capX, y: cy - h * 0.33 },
            { t: "L", x: capX, y: cy + h * 0.33 },
          ],
          // lead from the cap to the output pin
          [
            { t: "M", x: capX, y: cy },
            { t: "L", x: x + w, y: cy },
          ],
        ],
        outBubble: null,
      };
    }
    case "wiring.controlled-buffer":
      // A buffer triangle with an enable lead on the bottom edge (UI_OVERHAUL
      // §43): the extra stroke connects the body's lower slanted edge to the
      // `en` pin at (x + w/2, y + h).
      return {
        body: triPath(x, y, w, h),
        extra: [
          [
            { t: "M", x: x + w / 2, y: y + (3 * h) / 4 },
            { t: "L", x: x + w / 2, y: y + h },
          ],
        ],
        outBubble: null,
      };
    case "wiring.resistor":
      // A two-terminal zigzag, drawn horizontally between the two edge pins.
      return {
        body: [
          { t: "M", x, y: y + h / 2 },
          { t: "L", x: x + w * 0.18, y: y + h / 2 },
          { t: "L", x: x + w * 0.28, y: y + h * 0.25 },
          { t: "L", x: x + w * 0.4, y: y + h * 0.75 },
          { t: "L", x: x + w * 0.52, y: y + h * 0.25 },
          { t: "L", x: x + w * 0.64, y: y + h * 0.75 },
          { t: "L", x: x + w * 0.76, y: y + h / 2 },
          { t: "L", x: x + w, y: y + h / 2 },
        ],
        filled: false,
        extra: [],
        outBubble: null,
      };
    case "wiring.ground":
      // A rake below an upward stem: the port is the top edge, so a GND
      // symbol hangs from its wire the way a schematic draws it.
      return {
        body: [
          { t: "M", x: x + w / 2, y },
          { t: "L", x: x + w / 2, y: y + h * 0.62 },
          { t: "M", x: x + w * 0.18, y: y + h * 0.62 },
          { t: "L", x: x + w * 0.82, y: y + h * 0.62 },
          { t: "M", x: x + w * 0.3, y: y + h * 0.79 },
          { t: "L", x: x + w * 0.7, y: y + h * 0.79 },
          { t: "M", x: x + w * 0.42, y: y + h * 0.92 },
          { t: "L", x: x + w * 0.58, y: y + h * 0.92 },
        ],
        extra: [],
        outBubble: null,
      };
    case "wiring.power":
      // A bar above a downward stem: VCC's port is the bottom edge.
      return {
        body: [
          { t: "M", x: x + w / 2, y: y + h * 0.2 },
          { t: "L", x: x + w / 2, y: y + h },
          { t: "M", x: x + w * 0.18, y: y + h * 0.2 },
          { t: "L", x: x + w * 0.82, y: y + h * 0.2 },
        ],
        extra: [],
        outBubble: null,
      };
    case "wiring.transistor":
      // A MOSFET (UI_OVERHAUL §78): a gate lead and its plate on the left, the
      // channel broken into three segments beside it (enhancement mode), and the
      // drain/source leads leaving the channel for the body's edges. Drawn inside
      // the catalog's rect, so nothing about picking or routing changes.
      return {
        body: [
          { t: "M", x, y: y + h * 0.5 },
          { t: "L", x: x + w * 0.32, y: y + h * 0.5 },
          { t: "M", x: x + w * 0.32, y: y + h * 0.16 },
          { t: "L", x: x + w * 0.32, y: y + h * 0.84 },
          { t: "M", x: x + w * 0.46, y: y + h * 0.16 },
          { t: "L", x: x + w * 0.46, y: y + h * 0.38 },
          { t: "M", x: x + w * 0.46, y: y + h * 0.42 },
          { t: "L", x: x + w * 0.46, y: y + h * 0.58 },
          { t: "M", x: x + w * 0.46, y: y + h * 0.62 },
          { t: "L", x: x + w * 0.46, y: y + h * 0.84 },
          { t: "M", x: x + w * 0.46, y: y + h * 0.24 },
          { t: "L", x: x + w, y: y + h * 0.24 },
          { t: "M", x: x + w * 0.46, y: y + h * 0.76 },
          { t: "L", x: x + w, y: y + h * 0.76 },
        ],
        extra: [],
        outBubble: null,
      };
    case "plexers.mux":
      return { body: trapPath(x, y, w, h, true), extra: [], outBubble: null };
    case "plexers.demux":
      return { body: trapPath(x, y, w, h, false), extra: [], outBubble: null };
    default:
      return null; // box families
  }
}

/** Bubble paths for a gate shape (output bubble + per-input negation bubbles). */
export function bubblePaths(shape: GateShape, inputBubbles: Vec2[]): PathCmd[][] {
  const out: PathCmd[][] = [];
  if (shape.outBubble !== null)
    out.push(circlePath(shape.outBubble.x, shape.outBubble.y, BUBBLE_R));
  for (const p of inputBubbles) out.push(circlePath(p.x, p.y, BUBBLE_R));
  return out;
}
