/**
 * Wire a newly placed part's `clk`/`rst` pins to the circuit's clock and reset — the UI's
 * half of the rule in DESIGN.md §4.3 ("Clock — one source, by default"; the reset source is
 * the bullet below it).
 *
 * CircuitSim CE's parts follow **one global clock**, so no course design ever has an
 * unwired clock. In the new model the pins are always in the part (format-v2 §4), so a
 * placement would otherwise drop a component into a design that reads a floating net — the
 * exact situation the old tool avoided by not having the pin at all. Placing therefore
 * wires it: **at the root to the design's own source parts** — the `wiring.clock` and the
 * `wiring.reset`, creating either when absent — and in a **subcircuit** to a `wiring.pin`
 * named `CLK` / `RST`, creating that port when the circuit has none. A subcircuit needs the
 * port because a net cannot cross a circuit boundary; a root pin would be a control nothing
 * drives.
 *
 * The convention is a *convenience*, not a format rule. In v13 the control connection
 * is a tunnel group: the source pin gets a `wiring.tunnel` port, the new part's control
 * pin gets another, and both share one label. `CLOCK`/`RESET` in any capitalisation are
 * accepted when *finding* a source, because people type `Clock`; the Inspector says what
 * the convention is, and a **custom clock stays a re-route away** — a part whose `clk` is
 * fed by logic follows that logic, not the global clock.
 *
 * One undo step: the caller passes the placement's coalesce key, so the part and the wiring
 * it caused undo together.
 */
import { compPins, compSize, compSpec } from "./catalog";
import { compLayout, pinPosition } from "./layout";
import { inflateRect, rectIntersects, type Rect, type Vec2 } from "../render/geom";
import type { CircuitDocument } from "../model/document";
import type { CsxCircuit, CsxComponent } from "../model/csx";
import { isPinEndpoint } from "../model/csx";
import { tunnelLabel, tunnelLabels } from "./tunnels";

/** Which pins are wired by default, the names a source may already carry, and the label a
 * created source gets. Case-insensitive on the way *in*, canonical on the way *out*. */
const DEFAULTS: Record<string, { aliases: string[]; label: string }> = {
  clk: { aliases: ["clk", "clock"], label: "CLK" },
  rst: { aliases: ["rst", "reset"], label: "RST" },
};

/** Unit vector pointing OUT of the body from a pin on that facing. */
const OUTWARD: Record<NonNullable<CsxComponent["rot"]>, Vec2> = {
  N: { x: 0, y: -1 },
  E: { x: 1, y: 0 },
  S: { x: 0, y: 1 },
  W: { x: -1, y: 0 },
};

/** A tag whose point aims INTO the part has its body on the outside. */
const OPPOSITE: Record<NonNullable<CsxComponent["rot"]>, NonNullable<CsxComponent["rot"]>> = {
  N: "S",
  E: "W",
  S: "N",
  W: "E",
};

/** `local` pin offset from the tunnel body origin, per tag direction. */
const TAG_LOCAL: Record<NonNullable<CsxComponent["rot"]>, Vec2> = {
  N: { x: 1, y: 0 },
  E: { x: 3, y: 1 },
  S: { x: 1, y: 3 },
  W: { x: 0, y: 1 },
};

let placeSeq = 0;

/**
 * A fresh coalesce key for one placement: it groups the placed part with the wiring this
 * module adds for it, and — being unique — never merges two placements into one undo step.
 */
export function nextPlaceSeq(): number {
  return ++placeSeq;
}

/** The pin of a source component a default wire attaches to. */
const SOURCE_PIN: Record<string, string> = {
  "wiring.pin": "pin",
  "wiring.clock": "out",
  "wiring.reset": "out",
};

/**
 * The source part a **root** circuit's default prefers, per convention (DESIGN.md §4.3).
 * A root `CLK`/`RST` pin would have nothing driving it — the design's clock and reset are
 * parts, so the root gets the part instead. Subcircuits still get a `wiring.pin` named
 * `CLK`/`RST`, because a net cannot cross a circuit boundary and the port is the bridge.
 */
const ROOT_SOURCE: Record<string, string> = {
  CLK: "wiring.clock",
  RST: "wiring.reset",
};

function findSource(c: CsxCircuit, aliases: string[]): CsxComponent | undefined {
  return c.components.find(
    (x) => x.type === "wiring.pin" && aliases.includes((x.name ?? "").toLowerCase()),
  );
}

function pinOf(comp: CsxComponent, preferred?: string): string {
  const known = SOURCE_PIN[comp.type];
  if (known !== undefined) return known;
  const pins = compSpec(comp.type).pins(comp.attrs ?? {});
  if (preferred !== undefined) {
    const hit = pins.find((p) => p.name === preferred && p.kind !== "in");
    if (hit !== undefined) return hit.name;
  }
  const out = pins.find((p) => p.kind === "out");
  return (out ?? pins[0]).name;
}

/** Does an axis-aligned segment (possibly diagonal) touch `r`? Slab clip. */
function segmentHitsRect(a: Vec2, b: Vec2, r: Rect): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const p = [-dx, dx, -dy, dy];
  const q = [a.x - r.x, r.x + r.w - a.x, a.y - r.y, r.y + r.h - a.y];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return false;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) t0 = Math.max(t0, t);
      else t1 = Math.min(t1, t);
      if (t0 > t1) return false;
    }
  }
  return true;
}

/** True when a body rect is clear of every component body and wire segment. */
function freeRect(doc: CircuitDocument, circuitIdx: number, rect: Rect, margin: number): boolean {
  const circuits = doc.circuits;
  const inflated = inflateRect(rect, margin);
  for (const comp of circuits[circuitIdx].components) {
    if (rectIntersects(inflated, compLayout(comp, circuits).rect)) return false;
  }
  for (const w of circuits[circuitIdx].wires) {
    for (let s = 0; s + 1 < w.points.length; s++) {
      const a = { x: w.points[s][0], y: w.points[s][1] };
      const b = { x: w.points[s + 1][0], y: w.points[s + 1][1] };
      if (segmentHitsRect(a, b, inflated)) return false;
    }
  }
  return true;
}

/**
 * A free spot for a default clock/reset source. Clocked parts put their control
 * pins on the bottom edge, so "below the part" is tried first: the default wire
 * then leaves down and never crosses the body. Later rings step farther out
 * when the near slots are occupied; each caller creates its source immediately,
 * so the clock and reset cannot land on top of each other.
 */
export function freeSourcePosition(
  doc: CircuitDocument,
  circuitIdx: number,
  placed: CsxComponent,
  sourceType: string,
): [number, number] {
  const circuits = doc.circuits;
  const pr = compLayout(placed, circuits).rect;
  const attrs = sourceType === "wiring.pin" ? { bitsize: 1 } : {};
  const { w, h } = compSize({ type: sourceType, attrs }, circuits);
  const gap = 4;
  for (let ring = 0; ring < 8; ring++) {
    const d = gap + ring * 4;
    const candidates: [number, number][] = [
      [pr.x, pr.y + pr.h + d], // below-left
      [pr.x + pr.w + d, pr.y + pr.h + d], // below-right
      [pr.x + pr.w + d, pr.y], // right
      [pr.x - w - d, pr.y], // left
      [pr.x, pr.y - h - d], // above-left
      [pr.x + pr.w + d, pr.y - h - d], // above-right
      [pr.x - w - d, pr.y + pr.h - h], // left-below
      [pr.x - w - d, pr.y - h - d], // left-above
    ];
    for (const [x, y] of candidates) {
      if (freeRect(doc, circuitIdx, { x, y, w, h }, 1)) return [x, y];
    }
  }
  return [pr.x, pr.y + pr.h + gap];
}

/**
 * Wire `compId`'s default pins (see the module doc). Called right after a placement, with
 * that placement's coalesce key.
 *
 * v13: the control connection is a tunnel group, not a named wire. Ensure the
 * source pin has a control tunnel port, place a tunnel port on the new part's
 * control pin, and give both ports the same label — the document's tunnel
 * regeneration then builds the hidden net side.
 */
export function applyClockDefaults(
  doc: CircuitDocument,
  circuitIdx: number,
  compId: string,
  coalesceKey: string,
  only?: ReadonlySet<string>,
): void {
  const placed = doc.circuits[circuitIdx]?.components.find((x) => x.id === compId);
  if (placed === undefined) return;

  for (const pin of compPins(placed, doc.circuits)) {
    const def = DEFAULTS[pin.name.toLowerCase()];
    if (def === undefined) continue;
    if (only !== undefined && !only.has(pin.name)) continue;

    let circuit = doc.circuits[circuitIdx];
    let source: CsxComponent | undefined = findSource(circuit, def.aliases);

    // The design's own clock and reset at the root: a part follows them, and a root
    // `CLK`/`RST` pin would have nothing driving it.
    if (source === undefined && circuitIdx === 0) {
      const want = ROOT_SOURCE[def.label];
      if (want !== undefined) {
        source = circuit.components.find((x) => x.type === want);
        if (source === undefined) {
          const id = doc.addComponent(
            circuitIdx,
            { type: want, pos: freeSourcePosition(doc, circuitIdx, placed, want) },
            coalesceKey,
          );
          circuit = doc.circuits[circuitIdx];
          source = circuit.components.find((x) => x.id === id);
        }
      }
    }

    if (source === undefined) {
      const id = doc.addComponent(
        circuitIdx,
        {
          type: "wiring.pin",
          pos: freeSourcePosition(doc, circuitIdx, placed, "wiring.pin"),
          name: def.label,
          attrs: { bitsize: 1 },
        },
        coalesceKey,
      );
      circuit = doc.circuits[circuitIdx];
      source = circuit.components.find((x) => x.id === id);
    }
    if (source === undefined) continue;

    const sourcePin = pinOf(source, "out");
    const sourceAt = pinPosition(source, sourcePin, doc.circuits);
    const partAt = pinPosition(placed, pin.name, doc.circuits);
    if (sourceAt === null || partAt === null) continue;

    // Reuse the control port already attached to the source, if any. Its label
    // is the group identity, even when migration gave it a suffix (`CLK0`).
    const sourcePort = tunnelPortOnPin(doc.circuits[circuitIdx], source.id, sourcePin);
    let label = sourcePort === undefined ? "" : tunnelLabel(sourcePort);
    if (sourcePort !== undefined && label === "") {
      label = uniqueTunnelLabel(doc, circuitIdx, def.label);
      doc.updateComponent(
        circuitIdx,
        sourcePort.id,
        { attrs: { ...sourcePort.attrs, label, bitsize: 1 } },
        coalesceKey,
      );
    }
    if (sourcePort === undefined) {
      label = uniqueTunnelLabel(doc, circuitIdx, def.label);
      const pos = freeSourcePosition(doc, circuitIdx, source, "wiring.tunnel");
      const id = doc.addComponent(
        circuitIdx,
        { type: "wiring.tunnel", pos, attrs: { label, bitsize: 1 } },
        coalesceKey,
      );
      doc.addWire(
        circuitIdx,
        {
          a: { comp: id, pin: "local" },
          b: { comp: source.id, pin: sourcePin },
          points: [
            [pos[0] + 3, pos[1] + 1],
            [sourceAt.x, sourceAt.y],
          ],
        },
        coalesceKey,
      );
    }
    if (label === "") continue;

    // Put the control tag OUTSIDE the part, with its point aiming back at the
    // control pin. A register/RAM's clk/rst are on the bottom, so the tag hangs
    // below the body; sources get a larger clearance below (freeSourcePosition's
    // gap) so the two do not overlap.
    const layout = compLayout(placed, doc.circuits);
    const facing = layout.pins.find((p) => p.name === pin.name)?.facing ?? "E";
    const rot = OPPOSITE[facing];
    const out = OUTWARD[facing];
    const local: Vec2 = {
      x: Math.round(partAt.x) + out.x,
      y: Math.round(partAt.y) + out.y,
    };
    const off = TAG_LOCAL[rot];
    const portPos: [number, number] = [local.x - off.x, local.y - off.y];
    const portId = doc.addComponent(
      circuitIdx,
      { type: "wiring.tunnel", pos: portPos, rot },
      coalesceKey,
    );
    const points: [number, number][] =
      local.x === partAt.x || local.y === partAt.y
        ? [
            [local.x, local.y],
            [partAt.x, partAt.y],
          ]
        : [
            [local.x, local.y],
            [partAt.x, local.y],
            [partAt.x, partAt.y],
          ];
    doc.addWire(
      circuitIdx,
      {
        a: { comp: portId, pin: "local" },
        b: { comp: compId, pin: pin.name },
        points,
      },
      coalesceKey,
    );
    // Setting the label regenerates the group (and makes the one undo step).
    doc.updateComponent(circuitIdx, portId, { attrs: { label, bitsize: 1 } }, coalesceKey);
  }
}

/** The control tunnel port whose `local` lead reaches `compId.pin`, if any. */
function tunnelPortOnPin(
  circuit: CsxCircuit,
  compId: string,
  pin: string,
): CsxComponent | undefined {
  const tunnels = circuit.components.filter((c) => c.type === "wiring.tunnel");
  for (const tunnel of tunnels) {
    const attached = circuit.wires.some((w) => {
      const endpoints = [w.a, w.b];
      const onPin = endpoints.some((e) => isPinEndpoint(e) && e.comp === compId && e.pin === pin);
      const onLocal = endpoints.some(
        (e) => isPinEndpoint(e) && e.comp === tunnel.id && e.pin === "local",
      );
      return onPin && onLocal;
    });
    if (attached) return tunnel;
  }
  return undefined;
}

/** First free control label: `CLK`, then `CLK0`, `CLK1`, … */
function uniqueTunnelLabel(doc: CircuitDocument, circuitIdx: number, preferred: string): string {
  const taken = new Set(tunnelLabels(doc.circuits[circuitIdx]));
  if (!taken.has(preferred)) return preferred;
  for (let n = 0; ; n++) {
    const candidate = `${preferred}${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * A copied clocked part's default control, recorded in the clipboard: the pin's
 * index in the copied component list, and the pin name. The original source part
 * is not copied; a common control wire keeps the reference to it, and this
 * fallback covers a pin whose wire was not carried (or was dropped by a
 * cross-circuit paste), reconnecting it to the destination's clock/reset (a new
 * source is only created when the destination has none).
 *
 * A pin whose original source was custom logic is deliberately not recorded:
 * the common control wire keeps that source reference; if it was not carried,
 * the paste leaves the pin dangling rather than silently re-routing it to the
 * global clock, which is the "preserve intent" rule in the review.
 */
export interface ClipboardDefault {
  compIndex: number;
  pin: string;
}

/**
 * Reconnect a pasted part's default clock/reset pins to the destination's
 * existing source. Pins already wired by a copied wire are skipped, so a
 * copied custom clock is never replaced by the global clock. The whole paste
 * (components + wires + this reconnection) is one undo step.
 */
export function applyPasteDefaults(
  doc: CircuitDocument,
  circuitIdx: number,
  compId: string,
  coalesceKey: string,
  pins: readonly string[],
): void {
  const c = doc.circuits[circuitIdx];
  if (c === undefined) return;
  const wired = new Set<string>();
  for (const w of c.wires) {
    for (const e of [w.a, w.b]) {
      if (isPinEndpoint(e) && e.comp === compId) wired.add(e.pin);
    }
  }
  // Keep only the pins that are not already wired by a copied wire.
  const only = new Set(pins.filter((p) => !wired.has(p)));
  if (only.size === 0) return;
  applyClockDefaults(doc, circuitIdx, compId, coalesceKey, only);
}
