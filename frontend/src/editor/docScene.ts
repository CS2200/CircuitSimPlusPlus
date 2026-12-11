import type { CircuitDocument } from "../model/document";
import type { CsxCircuit, CsxComponent, CsxWire, Rotation } from "../model/csx";
import { isFreeEndpoint, isJoinEndpoint, isPinEndpoint } from "../model/csx";
import { deriveNets, type NetDerivation, type NetInfo } from "../model/nets";
import type { SelectionModel } from "../model/selection";
import type { Camera, ViewSize } from "../render/camera";
import {
  distToSegment,
  inflateRect,
  pointsBounds,
  rectIntersects,
  type Rect,
  type Vec2,
} from "../render/geom";
import { polylinePath, rectPath, roundRectPath, roundedPath, wirePath } from "../render/paths";
import type { BodyStyle, PathCmd, Renderer, WireState } from "../render/renderer";
import { UniformGrid } from "../render/spatial";
import type { Theme } from "../render/theme";
import { wireStateDash } from "../render/wirePatterns";
import type { WireValue } from "../ipc/types";
import { formatValue, type ValueMode } from "../sim/controller";
import { wireValueState } from "../lib/value";
import { radixText, type ValueCardMode } from "../lib/radix";
import { breakpointCondition } from "../lib/breakpoint";
import { hexWidthFor, maskFor } from "../lib/rleHex";
import { MemoryImage } from "../lib/memoryImage";
import { compLayout, type CompLayout, type PinLayout } from "./layout";
import { generatedWireSet, tunnelLabel, tunnelLabels, tunnelProblems } from "./tunnels";
import {
  showsBodyCaption,
  compSize,
  compSpec,
  gateInputCount,
  gateInputRow,
  isMultiInputGate,
  pinShown,
  typeDisplayName,
  type PinKind,
} from "./catalog";
import {
  BUBBLE_R,
  chipPath,
  circlePath,
  gateShape,
  probePath,
  rotatePath,
  tunnelTagBox,
  tunnelTagPath,
  tunnelTagTextAt,
  type TagDir,
} from "./shapes";

/**
 * DocScene (FRONTEND.md U3): draws a CircuitDocument circuit and answers
 * hit-tests. Rebuilds its draw model (layouts, batched paths, spatial
 * indexes, net derivation) only when (doc revision, circuit index)
 * changes — editing-scale circuits make rebuilds sub-millisecond.
 *
 * Wire coloring: before data flows, every wire shows a DULL version of its
 * identity color (the net's bus hue) — never flat grey. Once a sim session is
 * loaded (U5) the `sim` draw argument supplies per-wire values and the TRUE
 * color comes in (state colors; buses keep the bus hue unless X/Z).
 * Selection/hover/net-extent highlights layer on top. (UI_OVERHAUL §35.)
 */

/** Sim state overlay for one draw pass (U5/U7). */
export interface SimOverlay {
  /** Latest value of the engine net containing this wire, if any. */
  valueForWire(wireIdx: number): WireValue | undefined;
  /**
   * Latest value on a component pin's engine net. Answers even when the pin is
   * unwired (every pin gets a net), so live previews do not require copper.
   */
  valueForPin?: (compId: string, pin: string) => WireValue | undefined;
  /**
   * A named component's value by document id, through the engine's `value_net`
   * (contract v1.2) — the engine nets every pin, so this still answers when the
   * value pin has nothing wired to it (an open register `q`, say).
   */
  valueForNamed?: (compId: string) => WireValue | undefined;
  /** A locally poked value (hex), shown until the next command. */
  poked?: (compId: string) => string | undefined;
  /** Inline value edit in progress (component id + the text typed). */
  editingValue?: { compId: string; text: string } | null;
  /** Document component id to ring in the error color (halt marker). */
  haltCompId?: string | null;
  /** Ordered component ids of the observed critical path (U7 highlight). */
  path?: readonly string[] | null;
  /**
   * Flow playhead (0..1) for the critical-path bubbles: where along the route
   * the leading dot is, source→sink. Null/absent draws only the static route.
   */
  pathFlow?: number | null;
  /** Signal-travel pulses: wire index + phase ∈ [0,1) (U7). */
  pulses?: readonly { wireIdx: number; phase: number }[] | null;
  /** Engine cycle count (a clock's phase when its own output is unwired, §51). */
  cycle?: number;
}

/**
 * Readout `radix` attr (format-v2 §4) → value display mode (default hex).
 * `dec` and `unsigned` are the same readout; unknown/absent → hex
 * (UI_OVERHAUL §57).
 */
function probeDisplayMode(attr: unknown): ValueMode {
  if (attr === "dec" || attr === "unsigned") return "unsigned";
  return attr === "signed" || attr === "hex" || attr === "bin" ? attr : "hex";
}

/**
 * How a part's value pin reads (UI_OVERHAUL §21): a single-bit pin is a plain
 * `0`/`1` with no prefix, a wider one follows the part's chosen radix. The one
 * place this rule lives — the canvas applies it to live values, to a value
 * carried statically by a constant, and to the memory readouts alike, so a
 * 32-bit value is padded to 32 bits wherever it is shown.
 */
function readoutMode(pinBits: number, radix: unknown): ValueMode {
  return pinBits <= 1 ? "unsigned" : probeDisplayMode(radix);
}

/**
 * A pin marker's live colour: the state its wire would show, so a terminal
 * previews 0/high/X/Z before you trace the wire. A known multi-bit pin keeps
 * the bus identity colour (one hue cannot express a mixed value), exactly like
 * its wire; X/Z still win. Absent a value, null leaves the pin's family colour.
 */
/**
 * The "good" green leans toward emerald/mint. The low signal is a deliberately
 * grey-green, so using the raw theme high for both made 0 and 1 read as two
 * shades of the same green; separating the hues keeps a driven 1 obviously
 * "on" rather than just a greener grey.
 */
const HIGH_SIGNAL_GREEN = "#00ffa3";

export function wireStateColor(theme: Pick<Theme, "wire">, state: WireState): string {
  // A definite 0 is not the same message as "nothing here". Give low the base
  // grey warmed toward the high green, while a truly unused wire keeps the
  // neutral disconnected grey (see the wire pass).
  if (state === "low") return mixHex(theme.wire.low, theme.wire.high, 0.3);
  if (state === "high") return mixHex(theme.wire.high, HIGH_SIGNAL_GREEN, 0.45);
  return theme.wire[state];
}

export function pinStateColor(
  val: WireValue | undefined,
  bits: number,
  theme: Theme,
): string | null {
  if (val === undefined) return null;
  const state = wireValueState(val);
  if (bits > 1 && state !== "x" && state !== "z") return theme.bus[0];
  return wireStateColor(theme, state);
}

/**
 * Final colours for the pin markers. Coincident pins share one spot, so an
 * unconnected/floating marker drawn on top must not hide a live state
 * underneath. A definite state (0/1/X) at the point wins; a floating Z marker
 * inherits it rather than covering it with blue.
 */
export function resolvePinMarks(
  marks: readonly { at: Vec2; kind: PinKind; state: string | null; floating?: boolean }[],
  fallback: (kind: PinKind) => string,
): { at: Vec2; kind: PinKind; color: string }[] {
  const stateAt = new Map<string, { color: string; floating: boolean }>();
  for (const mark of marks) {
    if (mark.state === null) continue;
    const key = `${mark.at.x},${mark.at.y}`;
    const floating = mark.floating === true;
    const prev = stateAt.get(key);
    if (prev === undefined || (prev.floating && !floating)) {
      stateAt.set(key, { color: mark.state, floating });
    }
  }
  return marks.map((mark) => {
    const shared = stateAt.get(`${mark.at.x},${mark.at.y}`);
    const color =
      mark.state === null || mark.floating === true
        ? shared?.floating === false
          ? shared.color
          : (mark.state ?? shared?.color ?? null)
        : mark.state;
    return { at: mark.at, kind: mark.kind, color: color ?? fallback(mark.kind) };
  });
}

// ---- family tints, pin markers and live values (UI_OVERHAUL §21) ----

type TintRole = "in" | "out" | "arith" | "plexer" | "memory" | "io";

/** Family tint a component body takes (null = the plain panel colour). */
function tintRoleOf(comp: CsxComponent): TintRole | null {
  if (comp.type === "wiring.pin") return comp.attrs?.isOutput === true ? "out" : "in";
  if (comp.type.startsWith("arith.")) return "arith";
  if (comp.type.startsWith("plexers.")) return "plexer";
  if (comp.type.startsWith("mem.")) return "memory";
  if (comp.type.startsWith("io.")) return "io";
  return null; // gates keep the classic look; wiring parts stay neutral
}

/**
 * A pin's body (UI_OVERHAUL §21/§55): an output pin is a rounded stadium, an
 * input pin a plain square. Shared by the placed body and the placement ghost
 * so the preview matches exactly what lands.
 */
/**
 * A splitter's bus rail and taps in world space, following its rotation.
 *
 * The rail runs parallel to the pin row/column, offset 0.7 units from the edge
 * the `bus` pin sits on. Every split pin gets a straight tap to the rail; the
 * bus pin gets its own tap. `rot` is the component rotation (E/S/W/N).
 */
export function splitterPaths(
  layout: CompLayout,
  rot: NonNullable<CsxComponent["rot"]> = "E",
): { rail: PathCmd[]; taps: PathCmd[] } {
  const bus = layout.pins.find((p) => p.name === "bus");
  const fanouts = layout.pins.filter((p) => p.name !== "bus");
  const taps: PathCmd[] = [];
  if (rot === "N" || rot === "S") {
    const railY = rot === "S" ? layout.rect.y + 0.7 : layout.rect.y + layout.rect.h - 0.7;
    const xs = [...fanouts.map((p) => p.x), bus?.x ?? layout.rect.x + layout.rect.w / 2];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    for (const p of layout.pins) {
      taps.push({ t: "M", x: p.x, y: railY }, { t: "L", x: p.x, y: p.y });
    }
    return {
      rail: [
        { t: "M", x: minX, y: railY },
        { t: "L", x: maxX, y: railY },
      ],
      taps,
    };
  }
  const railX = rot === "E" ? layout.rect.x + 0.7 : layout.rect.x + layout.rect.w - 0.7;
  const ys = [...fanouts.map((p) => p.y), bus?.y ?? layout.rect.y + layout.rect.h / 2];
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  for (const p of layout.pins) {
    taps.push({ t: "M", x: railX, y: p.y }, { t: "L", x: p.x, y: p.y });
  }
  return {
    rail: [
      { t: "M", x: railX, y: minY },
      { t: "L", x: railX, y: maxY },
    ],
    taps,
  };
}

/** Short label drawn beside each comparator pin: operands then relations. */
const COMPARATOR_PIN_LABELS: Readonly<
  Record<string, { readonly text: string; readonly size: number }>
> = {
  a: { text: "A", size: 0.95 },
  b: { text: "B", size: 0.95 },
  lt: { text: "<", size: 1.1 },
  eq: { text: "=", size: 1.1 },
  gt: { text: ">", size: 1.1 },
};

/**
 * Where a comparator's pin label goes: just inside the body beside the input
 * or output pin it names. Rotating the part moves that pin to another edge, so
 * the label has to follow it — the glyph itself stays upright.
 */
export function comparatorPinLabel(
  rect: Rect,
  pin: PinLayout,
): { x: number; y: number; align: "left" | "center" | "right" } {
  switch (pin.facing) {
    case "E":
      return { x: rect.x + rect.w - 0.5, y: pin.y, align: "right" };
    case "W":
      return { x: rect.x + 0.5, y: pin.y, align: "left" };
    case "N":
      return { x: pin.x, y: rect.y + 0.5, align: "center" };
    case "S":
      return { x: pin.x, y: rect.y + rect.h - 0.5, align: "center" };
  }
}

function pinBodyPath(r: Rect, isOutput: boolean): PathCmd[] {
  // Every box body has soft corners (§97): a sharp rectangle is what made the
  // parts read as "just boxes". The radius tracks the smaller side so a thin
  // part is not turned into a lozenge.
  if (!isOutput) return roundRectPath(r.x, r.y, r.w, r.h, Math.min(0.42, Math.min(r.w, r.h) * 0.2));
  return roundedPath(
    [
      { x: r.x, y: r.y },
      { x: r.x + r.w, y: r.y },
      { x: r.x + r.w, y: r.y + r.h },
      { x: r.x, y: r.y + r.h },
      { x: r.x, y: r.y },
    ],
    r.h / 2,
  );
}

/** Theme colour behind a tint role / pin kind. */
function tintColor(theme: Theme, role: TintRole): string {
  switch (role) {
    case "in":
      return theme.bus[2];
    case "out":
      return theme.bus[0];
    case "arith":
      return theme.bus[4];
    case "plexer":
      return theme.bus[3];
    case "memory":
      return theme.bus[1];
    case "io":
      return theme.accent;
  }
}

// ---- the body look (UI_OVERHAUL §97) ----

/** Monospace stack for value readouts: digits line up and read as data. */
const VALUE_FONT = "ui-monospace, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace";

/** More visible parts than this and the soft shadows switch off (blur is per-shape work). */
const SHADOW_MAX_VISIBLE = 500;

/** True when the theme is a light one (shadows and highlights invert their strength). */
function isLightTheme(theme: Theme): boolean {
  return luminance(theme.bg) > 0.45;
}

/**
 * How a part's body is painted: lit from above (a gradient from a lighter top to
 * the body colour), a soft shadow beneath it, and an outline in the part's own
 * family colour — strong enough to read, unlike the old panel-border hairline.
 * A selected part glows in the accent instead of casting a shadow.
 */
function bodyLook(
  theme: Theme,
  fill: string,
  tint: string | null,
  selected: boolean,
  shadows: boolean,
  rect: Rect,
): BodyStyle {
  const light = isLightTheme(theme);
  const fillTop = mixHex(fill, "#ffffff", light ? 0.6 : 0.13);
  const stroke = selected
    ? theme.accent
    : tint !== null
      ? mixHex(tint, theme.panel, light ? 0.2 : 0.3)
      : mixHex(theme.panelBorder, theme.text, light ? 0.3 : 0.28);
  const shadow = !shadows
    ? undefined
    : selected && /^#[0-9a-f]{6}$/i.test(theme.accent)
      ? { color: `${theme.accent}99`, blur: 0.9, dy: 0 }
      : light
        ? { color: "rgba(28, 32, 56, 0.2)", blur: 0.55, dy: 0.16 }
        : { color: "rgba(0, 0, 0, 0.6)", blur: 0.6, dy: 0.2 };
  return {
    fill,
    fillTop,
    y0: rect.y,
    y1: rect.y + rect.h,
    stroke,
    lineWidth: selected ? 0.16 : 0.1,
    shadow,
  };
}

/** A body's resting colour: the panel, warmed by its family tint when it has one. */
function bodyFillOf(theme: Theme, tint: string | null): string {
  const light = isLightTheme(theme);
  if (tint === null) return mixHex(theme.panel, theme.text, light ? 0.035 : 0.07);
  return mixHex(theme.panel, tint, light ? 0.13 : 0.2);
}

/**
 * A readout's colour (§97): a lone bit in its state's colour — `1` like a high
 * wire, `X`/`Z` like an unknown or floating one — kept readable on the body;
 * anything wider in the text colour.
 */
function valueColor(theme: Theme, text: string, fill: string): string {
  const t = text.trim();
  if (t === "1") return readableOn(wireStateColor(theme, "high"), fill, theme.text);
  if (t === "X" || /^0x[X]+$/i.test(t)) return readableOn(theme.wire.x, fill, theme.text);
  if (t === "Z") return readableOn(theme.wire.z, fill, theme.text);
  return theme.text;
}

/**
 * A DULL version of a wire's identity color (UI_OVERHAUL §35): mixed toward the
 * background, so an idle wire reads as a subdued tint that the true color
 * brightens out of when data flows.
 *
 * 0.5 left the idle tint at ~3.3:1 against the default dark background — the
 * "wires vanish in dark mode" report. 0.65 keeps it clearly a tint while
 * lifting it to ~5:1, so an unsimulated wire is never mistaken for the grid.
 */
function dullColor(theme: Theme, color: string): string {
  return mixHex(theme.bg, color, 0.65);
}

/** Mix `base` toward `other` by `t` (0..1); unchanged if either is not a hex. */
function mixHex(base: string, other: string, t: number): string {
  const parse = (hex: string): number[] | null => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
    if (m === null) return null;
    const n = Number.parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const a = parse(base);
  const b = parse(other);
  if (a === null || b === null) return base;
  return `#${a
    .map((v, i) => Math.round(v + (b[i] - v) * t))
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("")}`;
}

/**
 * Clock colours (UI_OVERHAUL §96): the body takes the THEME's "high" wire
 * colour — strongly while the clock drives high, faintly while it is low — so a
 * clock reads like the wires it drives in every theme. The old fixed greens
 * (dark #1f7a3d / light #b9e6c6 under a white wave) clashed with most palettes,
 * and the white wave all but vanished on the light fill.
 */
export function clockColors(
  theme: Pick<Theme, "panel" | "text" | "bg" | "wire">,
  high: boolean,
): { fill: string; wave: string } {
  const fill = mixHex(theme.panel, wireStateColor(theme, "high"), high ? 0.5 : 0.14);
  // The wave in whichever of text / background contrasts with that fill.
  const wave = readableOn(theme.text, fill, theme.bg);
  return { fill, wave };
}

/**
 * A clock body's level: the value the engine drives when it is known
 * (`driven`), else a phase fallback so an UNWIRED clock still alternates as you
 * tick. Before the first rising edge (cycle 0) the clock is idle → `null` (the
 * neutral wave), so loading — or editing, which reloads — never paints a clock
 * "high" and makes the circuit look reset.
 */
export function clockLevelOf(
  driven: boolean | undefined,
  cycle: number | undefined,
): boolean | null {
  if (driven !== undefined) return driven;
  return cycle !== undefined && cycle > 0 ? cycle % 2 === 0 : null;
}

/**
 * A clock's square wave (UI_OVERHAUL §47): it shows the level the clock drives
 * AND the edge that just happened (▲ rising / ▼ falling), in a colour that contrasts
 * with the body (`clockColors`, §96); `high === null` (no sim value) draws a
 * neutral wave with no edge marker.
 */
function drawClockWave(
  renderer: Renderer,
  rect: Rect,
  high: boolean | null,
  waveColor: string,
): void {
  const x0 = rect.x + 0.3;
  const x1 = rect.x + rect.w - 0.3;
  const yHi = rect.y + rect.h * 0.34;
  const yLo = rect.y + rect.h * 0.66;
  const t = (x1 - x0) / 3;
  const levels = [false, true, high ?? false];
  const wave: PathCmd[] = [];
  let y = levels[0] === true ? yHi : yLo;
  wave.push({ t: "M", x: x0, y });
  for (let i = 1; i < 3; i++) {
    const nx = x0 + t * i;
    wave.push({ t: "L", x: nx, y });
    const ny = levels[i] === true ? yHi : yLo;
    if (ny !== y) wave.push({ t: "L", x: nx, y: ny });
    y = ny;
  }
  wave.push({ t: "L", x: x1, y });
  renderer.drawPath(wave, { stroke: waveColor, lineWidth: 0.12 });
  renderer.flush();
  if (high === null) return;

  const lastY = high ? yHi : yLo;
  renderer.drawPath(
    [
      { t: "M", x: x0 + 2 * t, y: lastY },
      { t: "L", x: x1, y: lastY },
    ],
    { stroke: waveColor, lineWidth: high ? 0.22 : 0.12, alpha: high ? 1 : 0.55 },
  );

  // ▲ on the rising edge / ▼ on the falling one, at the last transition.
  const edgeX = high ? x0 + t : x0 + 2 * t;
  const midY = (yHi + yLo) / 2;
  const tipY = high ? midY - 0.32 : midY + 0.32;
  const back = high ? 0.18 : -0.18;
  renderer.drawPath(
    [
      { t: "M", x: edgeX, y: midY },
      { t: "L", x: edgeX, y: tipY },
      { t: "M", x: edgeX - 0.16, y: tipY + back },
      { t: "L", x: edgeX, y: tipY },
      { t: "M", x: edgeX + 0.16, y: tipY + back },
      { t: "L", x: edgeX, y: tipY },
    ],
    { stroke: waveColor, lineWidth: 0.1, alpha: high ? 1 : 0.55 },
  );
  renderer.flush();
}

/** 7-segment hex display (UI decision): which bars light for each digit. */
const SEGMENTS: Readonly<Record<string, string>> = {
  "0": "abcdef",
  "1": "bc",
  "2": "abdeg",
  "3": "abcdg",
  "4": "bcfg",
  "5": "acdfg",
  "6": "acdefg",
  "7": "abc",
  "8": "abcdefg",
  "9": "abcdfg",
  a: "abcefg",
  b: "cdefg",
  c: "adef",
  d: "bcdeg",
  e: "adefg",
  f: "aefg",
};
const SEG_LIT = "#e5534b";

/** Draw a big 7-segment hex digit filling `rect` (lit bars `on`, dark `off`). */
function drawSevenSeg(
  renderer: Renderer,
  rect: Rect,
  digit: string | null,
  on: string,
  off: string,
): void {
  const m = 0.42;
  const t = 0.32;
  const x0 = rect.x + m;
  const x1 = rect.x + rect.w - m;
  const y0 = rect.y + m;
  const y1 = rect.y + rect.h - m;
  const ym = (y0 + y1) / 2;
  const hw = x1 - x0;
  const lit = digit !== null ? (SEGMENTS[digit] ?? "") : "";
  const bars: Record<string, Rect> = {
    a: { x: x0 + t, y: y0, w: hw - 2 * t, h: t },
    b: { x: x1 - t, y: y0 + t, w: t, h: ym - y0 - 1.5 * t },
    c: { x: x1 - t, y: ym + t / 2, w: t, h: y1 - ym - 1.5 * t },
    d: { x: x0 + t, y: y1 - t, w: hw - 2 * t, h: t },
    e: { x: x0, y: ym + t / 2, w: t, h: y1 - ym - 1.5 * t },
    f: { x: x0, y: y0 + t, w: t, h: ym - y0 - 1.5 * t },
    g: { x: x0 + t, y: ym - t / 2, w: hw - 2 * t, h: t },
  };
  for (const [name, r] of Object.entries(bars)) {
    // Pill-shaped bars (rounded ends) read as a real 7-segment display; the
    // old sharp rectangles looked mis-scaled and blocky (UI decision).
    const radius = Math.min(r.w, r.h) / 2;
    renderer.drawPath(
      roundedPath(
        [
          { x: r.x, y: r.y },
          { x: r.x + r.w, y: r.y },
          { x: r.x + r.w, y: r.y + r.h },
          { x: r.x, y: r.y + r.h },
          { x: r.x, y: r.y },
        ],
        radius,
      ),
      { fill: lit.includes(name) ? on : off },
    );
  }
  renderer.flush();
}

/**
 * A value readout sized to the pin's DECLARED width, so the digits follow the
 * bit size: widening a register from 4 to 8 bits turns `0x5` into `0x05`
 * immediately, whatever the engine (or the mock) happens to send. Hex pads to
 * `ceil(bits/4)` digits and binary to `bits`; decimal is a plain number and is
 * left alone, and `X`/`Z` stay symbolic — there is nothing to zero-pad.
 */
export function valueTextAtWidth(val: WireValue, mode: ValueMode, bits: number): string {
  const w = Math.min(32, Math.max(1, bits));
  const text = formatValue(val, mode, w);
  if (text === "X" || text === "Z") return text;
  if (mode === "hex") {
    return `0x${text.replace(/^0x/, "").toUpperCase().padStart(hexWidthFor(w), "0")}`;
  }
  if (mode === "bin") return `0b${text.replace(/^0b/, "").padStart(w, "0")}`;
  return text;
}

/** A hex string (net mask or attr) as a plain number, or null if not one. */
function hexToNumber(hex: string | null | undefined): number | null {
  if (hex === null || hex === undefined || hex === "") return null;
  return /^[0-9a-fA-F]+$/.test(hex) ? Number(BigInt(`0x${hex}`)) : null;
}

/**
 * The word a memory's DOCUMENT image (`attrs.contents`, RLE-hex) holds at
 * `addr` — the chip's DATA preview for when the session has no read to give: an
 * unwired data output, or nothing loaded yet. Null when the image is not in the
 * file (a file `autoload`, which only the engine can read) or the address is
 * past the end.
 *
 * Parsed images are cached: the scene rebuilds on every document revision, and
 * re-parsing a 1M-word image each time was hundreds of milliseconds. The cache
 * is small and keyed by the exact contents text (plus depth/width).
 */
interface PreviewCacheEntry {
  contents: string;
  depth: number;
  bits: number;
  image: MemoryImage;
}
const PREVIEW_CACHE_LIMIT = 4;
const previewCache: PreviewCacheEntry[] = [];

function previewImage(contents: string, depth: number, bits: number): MemoryImage | null {
  const hit = previewCache.findIndex(
    (e) => e.contents === contents && e.depth === depth && e.bits === bits,
  );
  if (hit >= 0) {
    const [entry] = previewCache.splice(hit, 1);
    if (entry !== undefined) {
      previewCache.push(entry); // refresh LRU position
      return entry.image;
    }
  }
  try {
    const image = MemoryImage.parse(contents, depth, bits);
    previewCache.push({ contents, depth, bits, image });
    if (previewCache.length > PREVIEW_CACHE_LIMIT) previewCache.shift();
    return image;
  } catch {
    return null; // a malformed image is the Inspector's problem, not the canvas's
  }
}

export function memPreviewWord(
  contents: unknown,
  addr: number | null,
  bits: number,
  depth = 256,
): number | null {
  if (addr === null || typeof contents !== "string" || contents.length === 0) return null;
  const safeDepth = Number.isFinite(depth) ? Math.max(1, Math.floor(depth)) : 256;
  const image = previewImage(contents, safeDepth, bits);
  if (image === null) return null;
  const word = image.wordAt(addr);
  return word === undefined ? null : word & maskFor(bits);
}

/** Relative luminance of a `#rrggbb` colour: 0 (black) … 1 (white), WCAG weights. */
function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const channel = (v: number): number => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * channel((n >> 16) & 0xff) +
    0.7152 * channel((n >> 8) & 0xff) +
    0.0722 * channel(n & 0xff)
  );
}

/**
 * A readable text colour on `bg`: the author's own when it contrasts enough,
 * else the fallback. An annotation's colour is stored ABSOLUTELY, so a white
 * note on a light sheet is invisible — this keeps it legible when the theme
 * flips without rewriting what the user authored.
 */
export function readableOn(color: string, bg: string, fallback: string): string {
  const a = luminance(color);
  const b = luminance(bg);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  return ratio < 2 ? fallback : color;
}

/** Font size that keeps `text` inside a `w × h` body (never below 0.5). */
function fitTextSize(text: string, w: number, h: number, base = 1): number {
  const byWidth = (w * 0.92) / Math.max(1, text.length * 0.62);
  return Math.max(0.5, Math.min(base, byWidth, h * 0.6));
}

/**
 * A live value line sized to fit a body, shortening with an ellipsis when the
 * value is too long (UI_OVERHAUL §56) — a 32-bit binary readout stays inside
 * the part, and hovering shows the whole thing. `size` stays readable (≥ 0.6);
 * the surplus is cut rather than shrunk to an unreadable hairline.
 */
export function fitValueLine(
  text: string,
  w: number,
  h: number,
  base = 1,
): { text: string; size: number; full: boolean } {
  const avail = w * 0.86;
  const maxSize = Math.max(0.5, Math.min(base, h * 0.6));
  const size = Math.max(0.6, Math.min(maxSize, avail / (Math.max(1, text.length) * 0.62)));
  const maxChars = Math.max(1, Math.floor(avail / (size * 0.62)));
  if (text.length <= maxChars) return { text, size, full: true };
  return { text: `${text.slice(0, Math.max(1, maxChars - 1))}…`, size, full: false };
}

/**
 * Shorten a label to `maxChars`, ending with an ellipsis when it is cut — a long
 * subcircuit pin name must not spill across the instance box (same treatment as
 * the value readouts, UI_OVERHAUL §56).
 */
export function ellipsize(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** Binary bits per card line (UI_OVERHAUL §56): a 32-bit word wraps in two. */
const CARD_BIN_WRAP = 16;

/**
 * The value card's lines (UI_OVERHAUL §56): what a shift+click on a wire reads
 * out, **padded to the NET's own declared width** — 32 bits of zero read as 32
 * zeros, not `0x0`, because the width is the thing you asked the net about. The
 * base comes from the card's cycle (binary first), and a wide binary readout
 * wraps onto further lines, indented so the digits stay aligned and the bits
 * stay countable. `X`/`Z` and a net whose pins disagree about width stay
 * unpadded: there is no width to pad to.
 */
export function valueCardLines(
  val: WireValue | undefined,
  mode: ValueCardMode,
  bits: number | null,
): string[] {
  if (val === undefined) return ["no sim loaded"];
  const text = bits === null ? formatValue(val, mode) : valueTextAtWidth(val, mode, bits);
  if (mode !== "bin" || text.length <= CARD_BIN_WRAP + 2) return [text];
  const body = text.replace(/^0b/, "");
  const out: string[] = [];
  for (let i = 0; i < body.length; i += CARD_BIN_WRAP) {
    out.push((i === 0 ? "0b" : "  ") + body.slice(i, i + CARD_BIN_WRAP));
  }
  return out;
}

/**
 * Pin whose net value is shown on the body (UI_OVERHAUL §21): clocks, pins,
 * probes, registers, RAM/ROM and I/O parts are all live readouts.
 */
const VALUE_PIN: Readonly<Record<string, string>> = {
  "wiring.clock": "out",
  "wiring.pin": "pin",
  "wiring.probe": "in",
  "mem.register": "q",
  "mem.ram": "dout",
  "mem.rom": "out",
  "io.led": "in",
  "io.hexdisplay": "in",
};

/** CSS font stacks for the text annotation's `font` attr (UI_OVERHAUL §40). */
const TEXT_FONTS: Readonly<Record<string, string>> = {
  sans: "system-ui, sans-serif",
  serif: "Georgia, 'Times New Roman', serif",
  mono: "ui-monospace, monospace",
};

/** Side of the body a part's name label is drawn on (UI_OVERHAUL §28). */
export type LabelPos = "N" | "S" | "W" | "E";

/** Anchor (and text alignment) for a name label around a body rect. */
function labelAnchor(
  rect: Rect,
  pos: LabelPos,
): { x: number; y: number; align: "left" | "center" | "right" } {
  switch (pos) {
    case "S":
      return { x: rect.x + rect.w / 2, y: rect.y + rect.h + 0.9, align: "center" };
    case "W":
      return { x: rect.x - 0.5, y: rect.y + rect.h / 2, align: "right" };
    case "E":
      return { x: rect.x + rect.w + 0.5, y: rect.y + rect.h / 2, align: "left" };
    case "N":
    default:
      return { x: rect.x + rect.w / 2, y: rect.y - 0.9, align: "center" };
  }
}

/**
 * Friendly preview names for pins whose registry name is cryptic
 * (UI_OVERHAUL §33): the comparator's outputs read as words instead of
 * `lt`/`eq`/`gt` in the hover card.
 */
const PIN_DISPLAY: Readonly<Record<string, string>> = {
  lt: "less than",
  eq: "equal to",
  gt: "greater than",
  // Memory control pins read as words in the hover preview (UI_OVERHAUL §52);
  // the format keeps the short registry name (`we`).
  we: "write enable",
  en: "enable",
  addr: "address",
  din: "data in",
  dout: "data out",
};

/** Display name for a pin in the hover preview (falls back to the raw name). */
function pinDisplayName(name: string): string {
  return PIN_DISPLAY[name] ?? name;
}

/** One pin's declared width on a conflicting net (for a diagnostic's details). */
export interface WarningPin {
  compId: string;
  pin: string;
  bits: number;
  /** Pin direction, so a safe width fix can prefer the driver's width. */
  kind: PinKind;
}

/**
 * A width mismatch that can be repaired without guessing: the net has an
 * unambiguous driver width (or a strict majority when no pin drives), and the
 * pins that disagree can be resized by changing their part's `bitsize`.
 * Inout pins (splitters/tunnels) are deliberately never auto-resized.
 */
export interface WidthFix {
  width: number;
  pins: WarningPin[];
}

export function safeWidthFix(warning: SceneWarning): WidthFix | null {
  if (warning.kind !== "width-mismatch" || warning.tunnel === true) return null;
  const pins = warning.pins ?? [];
  if (pins.length < 2) return null;
  const distinct = new Set(pins.map((p) => p.bits));
  if (distinct.size < 2) return null;

  const driverWidths = new Set(pins.filter((p) => p.kind === "out").map((p) => p.bits));
  if (driverWidths.size > 1) return null; // drivers disagree: no safe guess
  let width: number;
  if (driverWidths.size === 1) {
    width = [...driverWidths][0];
  } else {
    // No output pin: only a strict majority can name the intended width.
    const counts = new Map<number, number>();
    for (const p of pins) counts.set(p.bits, (counts.get(p.bits) ?? 0) + 1);
    const [bestWidth, bestCount] = [...counts].sort((a, b) => b[1] - a[1])[0];
    if (bestCount <= pins.length / 2) return null;
    width = bestWidth;
  }

  const targets = pins.filter((p) => p.bits !== width);
  // A splitter/tunnel pin is a connection shape, not a resizeable data pin.
  if (targets.some((p) => p.kind === "inout")) return null;
  // Never shrink/expand a different output driver to match a sink majority.
  if (targets.some((p) => p.kind === "out")) return null;
  return targets.length > 0 ? { width, pins: targets } : null;
}

/**
 * A canvas diagnostic the user should be told about, not just shown as an
 * animation. `at` is the marker/anchor point; the optional ids let hover and
 * click find the same warning from the wire/pin under the pointer.
 */
export interface SceneWarning {
  kind: "width-mismatch" | "dangling-pin";
  /** A complete sentence, suitable for a hover card or the Inspector. */
  message: string;
  /** Where to draw the marker / anchor a hover card. */
  at: Vec2;
  /** The wire this warning belongs to (width mismatch: one representative wire). */
  wireIdx?: number;
  /** The derived net this warning belongs to. */
  netId?: number;
  compId?: string;
  pin?: string;
  /** Width mismatch: the distinct declared widths, ascending. */
  widths?: number[];
  /** Width mismatch: every pin on the net, with its declared width. */
  pins?: WarningPin[];
  /** Width mismatch on a tunnel group rather than a wire net. */
  tunnel?: boolean;
  /** Dangling pin: the part's display name (e.g. "Register"). */
  partName?: string;
}

/**
 * Break a diagnostic sentence into card lines (the `drawCard` box is sized from
 * the longest line). Word wrap at spaces; a single overlong token is hard-cut.
 */
export function wrapCardText(text: string, maxChars = 44): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter((w) => w !== "")) {
    let rest = word;
    while (rest.length > maxChars) {
      if (line !== "") {
        lines.push(line);
        line = "";
      }
      lines.push(rest.slice(0, maxChars));
      rest = rest.slice(maxChars);
    }
    if (line === "") line = rest;
    else if (line.length + 1 + rest.length <= maxChars) line = `${line} ${rest}`;
    else {
      lines.push(line);
      line = rest;
    }
  }
  if (line !== "") lines.push(line);
  return lines;
}

/** The human sentence for a net whose pins declare different widths. */
export function widthMismatchMessage(widths: readonly number[]): string {
  const list =
    widths.length <= 2
      ? widths.map((w) => `${w}-bit`).join(" and ")
      : `${widths
          .slice(0, -1)
          .map((w) => `${w}-bit`)
          .join(", ")} and ${widths[widths.length - 1]}-bit`;
  return (
    `Width mismatch: this net joins ${list} pins. ` +
    "A wire's width comes from the parts it connects; resize them so their widths agree."
  );
}

/** Point at arc-length fraction t ∈ [0,1] along a polyline. */
function pointAlong(points: [number, number][], t: number): Vec2 {
  const first = points[0];
  if (points.length === 1 || t <= 0) return { x: first[0], y: first[1] };
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  }
  let target = total * Math.min(1, t);
  for (let i = 1; i < points.length; i++) {
    const dx = points[i][0] - points[i - 1][0];
    const dy = points[i][1] - points[i - 1][1];
    const len = Math.hypot(dx, dy);
    if (target <= len && len > 0) {
      const f = target / len;
      return { x: points[i - 1][0] + dx * f, y: points[i - 1][1] + dy * f };
    }
    target -= len;
  }
  const last = points[points.length - 1];
  return { x: last[0], y: last[1] };
}

/**
 * Flatten a drawn path (rounded polylines) into a point list. Quadratic
 * corners get a few samples so the critical-path bubbles follow the same
 * route the accent line draws instead of cutting corners.
 */
function flattenPath(cmds: readonly PathCmd[]): [number, number][] {
  const out: [number, number][] = [];
  let cur: [number, number] | null = null;
  for (const cmd of cmds) {
    if (cmd.t === "M" || cmd.t === "L") {
      cur = [cmd.x, cmd.y];
      out.push(cur);
      continue;
    }
    if (cmd.t !== "Q" || cur === null) continue;
    const p0 = cur;
    const p1: [number, number] = [cmd.cx, cmd.cy];
    const p2: [number, number] = [cmd.x, cmd.y];
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const u = 1 - t;
      out.push([
        u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0],
        u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1],
      ]);
    }
    cur = p2;
  }
  return out;
}

export type PinHit = { kind: "pin"; compId: string; pin: string; pos: Vec2 };
export type WireHit = {
  kind: "wire";
  wireIdx: number;
  segment: number;
  point: Vec2;
  /** Set when a tunnel **tag** was the target rather than the route (UI_OVERHAUL §91). */
  label?: true;
};
export type CompHit = { kind: "component"; compId: string };
export type Hit = PinHit | WireHit | CompHit;

/** Transient render state owned by the tool machine (ghosts + hover). */
export interface SceneOverlay {
  hoverHit: Hit | null;
  /** Wire currently being routed (points so far + cursor). */
  wireInProgress: Vec2[] | null;
  /** Component type being placed + ghost position. */
  placing: {
    type: string;
    pos: Vec2;
    rot: CsxComponent["rot"];
    attrs?: Record<string, unknown>;
  } | null;
  /**
   * A pending paste: the copied parts (already translated under the pointer)
   * and their internal wire geometry. Drawn translucent until the drop.
   */
  pasting: {
    components: readonly CsxComponent[];
    wires: readonly { points: readonly [number, number][] }[];
  } | null;
  /** Box-select rectangle in progress. */
  boxRect: Rect | null;
  /** Shift-click wire info card: which wire, where to anchor, and which base it reads in. */
  wireInfo: { wireIdx: number; pos: Vec2; mode: ValueCardMode } | null;
  /** The diagnostic under the pointer (4.2); the hover pass explains it. */
  warning?: SceneWarning | null;
  /**
   * A gate input bubble zone under the pointer (UI_OVERHAUL §103): ringed so
   * the click-to-toggle target is visible even before a bubble exists.
   */
  bubbleHover?: Vec2 | null;
  /**
   * Part ids to outline as added or changed by the document being previewed
   * (version history, UI_OVERHAUL §76). Deliberately NOT the selection: a
   * selection also draws the rotate handle and wire corner dots, which a
   * read-only preview must not offer.
   */
  changedIds?: ReadonlySet<string> | null;
  /** Canvas clock (ms) for animated warnings; absent → static. */
  now?: number;
  /**
   * Settings → Canvas: draw state dash patterns (low dotted, Z dashed,
   * X dash-dot) so wire values remain distinguishable without colour.
   */
  wirePatterns?: boolean;
  /**
   * A wire to flash because a load-error "Fix" jumped to it. This is a
   * temporary spotlight, not selection: the wire may be hidden generated
   * tunnel wiring, so the spotlight reveals and flashes it even when ordinary
   * selection would leave it hidden.
   */
  spotlightWire?: number | null;
  /**
   * View ▸ Show tunnel wiring: reveal every generated net-side wire at once,
   * so a student can see the autorouted infrastructure without selecting each
   * tunnel group individually.
   */
  revealGeneratedWires?: boolean;
  /**
   * A specific pin to flash (Inspector “Show c320.b” for a tunnel width
   * mismatch), so the student can see the other end of the bad connection.
   */
  pinSpotlight?: { compId: string; pin: string } | null;
}

const CELL = 8;
const WIRE_RADIUS = 0.12;
const WIRE_W = 0.16;
/**
 * Width (world units) of a width-mismatch flash RING around a wire. It is a
 * constant, NOT scaled by the wire's own thickness, so a 32-bit bus's flash
 * stays a thin pulse instead of a large blob (UI_OVERHAUL §59).
 */
const MISMATCH_RING = 0.3;
const PIN_R = 0.22;
const PICK_TOL = 0.45;
const PIN_TOL = 0.55;
const CORNER_TOL = 0.4;

/**
 * Which pins to flag on ONE component: its unconnected **inputs**, but only once
 * the part is otherwise wired up. So a gate with its output wired and no inputs
 * is flagged (the classic "forgot to connect it"), while a part nobody has
 * touched yet is left alone. Unused outputs and inouts (a splitter's taps) are
 * never mistakes.
 *
 * Pure, so the rule is unit-tested rather than buried in the draw loop.
 */
export function danglingPins<T extends { name: string; kind: PinKind }>(
  pins: readonly T[],
  wired: (pin: string) => boolean,
): T[] {
  let wiredCount = 0;
  for (const p of pins) if (wired(p.name)) wiredCount++;
  if (wiredCount === 0 || wiredCount === pins.length) return [];
  return pins.filter((p) => p.kind === "in" && !wired(p.name));
}

/**
 * Rendered wire thickness for a bit width (UI_OVERHAUL §15): 1-bit wires keep
 * the base width, buses grow with the SQUARE ROOT of the bit count so 8, 16
 * and 32-bit are each clearly heavier (32-bit ≈ 3.5× a 1-bit wire) without a
 * wide bus swallowing the drawing.
 */
function wireWidthForBits(bits: number): number {
  return WIRE_W * (1 + 0.55 * (Math.sqrt(Math.max(1, bits)) - 1));
}

/**
 * Canvas grid spacing in grid cells for a zoom level (UI_OVERHAUL §15): the
 * smallest power-of-two GROUP of cells that keeps neighbouring lines at least
 * `minPx` apart on screen, so the grid stays readable at every zoom.
 */
export function gridStepFor(scale: number, minPx = 14): number {
  let step = 1;
  while (step * scale < minPx) step *= 2;
  return step;
}

/** Dash pattern for a revealed tunnel route and its guides (world units, §87). */
const TUNNEL_DASH: readonly number[] = [0.55, 0.45];

/** A tunnel tag's site: the wire end its point touches, and the way that point aims. */
export interface TagSite {
  at: Vec2;
  /**
   * Which way the point aims: **back along the wire, at the pin it names** — so the
   * tag lies on its own wire, just outside the part, and points at the connection
   * (UI_OVERHAUL §91).
   */
  dir: TagDir;
}

/**
 * Where a tunnel's tags plant (UI_OVERHAUL §91): one at each **pin** endpoint — the
 * sites an imported old-format schematic had its `Tunnel` markers, and the only
 * visible handle a route that is otherwise hidden can offer. A join endpoint gets
 * none: a junction is not a place a tunnel was drawn. Pure; endpoints are read from
 * the drawn polyline, so a wire with no points yet (a legal, hand-authored straight
 * line) has no tag until it is routed.
 *
 * The four orientations come from the wire (CircuitSim CE stored the same choice as
 * the tunnel's `Direction` property, because its tunnel was a part you placed; here
 * the geometry already says it) — see `tagDirAt`.
 */
/**
 * Where a tunnel's tags plant (UI_OVERHAUL §91): one at each **pin** endpoint — the
 * sites an imported old-format schematic had its `Tunnel` markers, and the only
 * visible handle a route that is otherwise hidden can offer. A join endpoint gets
 * none: a junction is not a place a tunnel was drawn. Pure; endpoints are read from
 * the drawn polyline, so a wire with no points yet (a legal, hand-authored straight
 * line) has no tag until it is routed.
 *
 * `outwardOf` says which way a pin faces, away from its part's body. It is what the
 * orientation is really about (see `tagDirAt`), and the scene has it from the layout;
 * without it the wire's own direction stands in.
 */
export function tunnelTagSites(
  w: CsxWire,
  outwardOf?: (comp: string, pin: string) => TagDir | undefined,
): TagSite[] {
  const name = w.name ?? "";
  if (name === "" || w.points.length < 2) return [];
  const out: TagSite[] = [];
  const site = (i: number, ep: CsxWire["a"]): TagSite => {
    const facing =
      outwardOf !== undefined && isPinEndpoint(ep) ? outwardOf(ep.comp, ep.pin) : undefined;
    return {
      at: p2v(w.points[i]),
      dir: tagDirAt(w.points, i, facing),
    };
  };
  if (isPinEndpoint(w.a)) out.push(site(0, w.a));
  if (isPinEndpoint(w.b)) out.push(site(w.points.length - 1, w.b));
  return out;
}

/**
 * The way a tag's point aims at wire end `i`.
 *
 * The point aims **at the part the pin belongs to**, so the tag's body hangs outside
 * it, pointing at the connection. `facing` is the pin's outward direction when the
 * caller knows it, and that is the whole story: a tag on a pin facing east hangs with
 * its body to the east of the pin and its point aimed west at it, whichever way the
 * wire happens to leave. It also means the orientation is a property of the *pin*, so
 * bending a wire's first segment does not flip its tag.
 *
 * CE stores the same choice as the tunnel's `Direction`, and this is the closest a pin
 * can come to it. Two placements do not work here, both learned by looking:
 *
 * - CE's own geometry puts the body in the half-plane *behind* the point, which is
 *   fine for a tunnel because a tunnel is a part with empty canvas behind it. A wire
 *   end here is a pin of the part it connects, so that side is the part: the body
 *   would sit on top of the readouts the tag exists to explain.
 * - Deriving the direction from the wire alone (this feature's first cut): it puts the
 *   tag *beside* a wire that leaves its pin inward — which converted copper does, since
 *   a spoke follows the old wire route — and "beside an inward wire" is inside the part.
 *
 * Falling back to the wire (no `facing`): the point aims back along the wire at its own
 * pin, which is right whenever the wire leaves outward, i.e. on anything hand-drawn.
 * A routed wire is Manhattan, so the dominant axis wins; a zero-length first segment is
 * skipped; and a wire with no usable segment keeps the plain south-pointing tag.
 */
function tagDirAt(points: readonly [number, number][], i: number, facing?: TagDir): TagDir {
  if (facing !== undefined) return tagOpposite(facing);
  const step = i === 0 ? 1 : -1;
  for (let j = i; j + step >= 0 && j + step < points.length; j += step) {
    const dx = points[j + step][0] - points[j][0];
    const dy = points[j + step][1] - points[j][1];
    if (dx === 0 && dy === 0) continue;
    // `out` is the direction the wire leaves the pin (screen axes: +y is down).
    if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? "W" : "E"; // out E -> point W; out W -> point E
    return dy > 0 ? "N" : "S"; // out S -> point N; out N -> point S
  }
  return "S";
}

/** The direction that faces back the other way. */
function tagOpposite(dir: TagDir): TagDir {
  switch (dir) {
    case "N":
      return "S";
    case "S":
      return "N";
    case "E":
      return "W";
    case "W":
      return "E";
  }
}

/** Text size inside a tag, and the padding around it (world units, §91). */
export const TAG_TEXT = 0.7;
const TAG_PAD = 0.45;
/** Floor width: a one-character name still has to read as a tag, not a dot. */
const TAG_MIN_W = 1.3;

/**
 * A tag's width for a name. `measure` measures the **text** through the live
 * renderer (`Renderer.measureText`), so the box fits the glyphs the flush will
 * draw; without it (a pure caller, or a test) the app's own 0.62 em/char estimate
 * is used, which is the factor the rest of the canvas fits text with.
 */
export function tagWidth(name: string, measure?: (text: string) => number): number {
  const text = measure === undefined ? name.length * TAG_TEXT * 0.62 : measure(name);
  return Math.max(TAG_MIN_W, text + 2 * TAG_PAD);
}

/**
 * The tag hit test (UI_OVERHAUL §87/§91) — the click target for a hidden route.
 * The box is the drawn pennant: the body above the wire end, its tip on it, plus
 * the pointer's own slack. `tagWidthOf` is the **drawn box width** for a name when
 * the caller knows it (the scene caches what the renderer measured, so the box you
 * can see is the box you can click); a pure caller gets the estimate. Pure.
 */
export function pickWireLabelAt(
  wires: readonly CsxWire[],
  world: Vec2,
  tol = PICK_TOL,
  opts: {
    /** The drawn box width for a name (the scene caches what it measured). */
    tagWidthOf?: (name: string) => number;
    /** Which way a pin faces (see `tunnelTagSites`). */
    outwardOf?: (comp: string, pin: string) => TagDir | undefined;
  } = {},
): WireHit | null {
  for (let i = 0; i < wires.length; i++) {
    const w = wires[i];
    const name = w.name ?? "";
    if (name === "") continue;
    const box = opts.tagWidthOf === undefined ? tagWidth(name) : opts.tagWidthOf(name);
    const slack = tol * 0.5;
    for (const site of tunnelTagSites(w, opts.outwardOf)) {
      // The whole pennant is the target — body and point — whichever way it aims.
      const r = tunnelTagBox(site.at, site.dir, box);
      if (world.x < r.x - slack || world.x > r.x + r.w + slack) continue;
      if (world.y < r.y - slack || world.y > r.y + r.h + slack) continue;
      // `segment: 0` is meaningless for a tag — the click path selects the whole
      // wire — and `label` is what tells the hover pass this is the tag, not the
      // route (UI_OVERHAUL §91).
      return {
        kind: "wire",
        wireIdx: i,
        segment: 0,
        point: site.at,
        label: true,
      };
    }
  }
  return null;
}

/** Nearest point on `target` to the polyline `to` (for the straight tunnel guide). */
function nearestOnPolyline(
  target: readonly [number, number][],
  to: readonly [number, number][],
): Vec2 {
  let best: Vec2 | null = null;
  let bestD = Infinity;
  for (let t = 0; t + 1 < target.length; t++) {
    const a = p2v(target[t]);
    const b = p2v(target[t + 1]);
    for (let o = 0; o < to.length; o++) {
      const q = p2v(to[o]);
      const n = nearestOnSegment(q, a, b);
      const d = Math.hypot(n.x - q.x, n.y - q.y);
      if (d < bestD) {
        bestD = d;
        best = n;
      }
    }
  }
  return best ?? { x: target[0][0], y: target[0][1] };
}
/**
 * Draw a translucent ghost of `ghost` — the shape the real part will have —
 * plus its visible pins. Shared by the palette placement ghost and the pending
 * paste (which may draw several parts).
 */
function drawGhostComponent(
  renderer: Renderer,
  theme: Theme,
  ghost: CsxComponent,
  circuits: readonly CsxCircuit[],
): void {
  const layout = compLayout(ghost, circuits);
  // Preview the REAL part: the component's silhouette (gate shape or box) plus
  // its pins — not just the bounding rectangle (UI_OVERHAUL §10).
  const local = compSize(ghost, circuits);
  const rot = ghost.rot ?? "E";
  const gcx = layout.rect.x + layout.rect.w / 2;
  const gcy = layout.rect.y + layout.rect.h / 2;
  const shape = gateShape(
    ghost.type,
    gcx - local.w / 2,
    gcy - local.h / 2,
    local.w,
    local.h,
    [],
    gateInputCount(ghost.attrs ?? {}),
  );
  const stroke = { stroke: theme.accent, lineWidth: 0.16 };
  if (shape !== null) {
    renderer.drawPath(rotatePath(shape.body, gcx, gcy, rot), {
      ...stroke,
      ...(shape.filled === false ? {} : { fill: "rgba(91,141,239,0.10)" }),
    });
    for (const extra of shape.extra) {
      renderer.drawPath(rotatePath(extra, gcx, gcy, rot), stroke);
    }
    if (shape.outBubble !== null) {
      const b = rotPt(shape.outBubble.x, shape.outBubble.y, gcx, gcy, rot);
      renderer.drawPath(circlePath(b.x, b.y, BUBBLE_R), stroke);
    }
  } else if (ghost.type === "wiring.splitter") {
    // Match the placed body: the probe's silhouette is its hexagon, a memory
    // part is a chip, and the splitter is a bus rail (UI_OVERHAUL §50).
    const { rail, taps } = splitterPaths(layout, rot);
    renderer.drawPath(rail, { ...stroke, lineWidth: 0.22 });
    renderer.drawPath(taps, { ...stroke, lineWidth: 0.14 });
  } else {
    // Match the placed body exactly — an output pin's stadium included
    // (UI_OVERHAUL §55).
    const outPin = ghost.type === "wiring.pin" && ghost.attrs?.isOutput === true;
    const tunnelLocal =
      ghost.type === "wiring.tunnel" ? layout.pins.find((p) => p.name === "local") : undefined;
    const body =
      tunnelLocal !== undefined
        ? tunnelTagPath({ x: tunnelLocal.x, y: tunnelLocal.y }, rot, 2.2, 1.1)
        : ghost.type === "wiring.probe"
          ? probePath(layout.rect.x, layout.rect.y, layout.rect.w, layout.rect.h)
          : ghost.type === "mem.ram" || ghost.type === "mem.rom"
            ? chipPath(layout.rect.x, layout.rect.y, layout.rect.w, layout.rect.h)
            : pinBodyPath(layout.rect, outPin);
    renderer.drawPath(body, {
      ...stroke,
      fill: "rgba(91,141,239,0.10)",
    });
  }
  renderer.flush();
  renderer.drawDots(
    layout.pins.filter((p) => pinShown(ghost, p.name)).map((p) => ({ x: p.x, y: p.y })),
    PIN_R,
    theme.accent,
  );
}

export class DocScene {
  private circuitIdx = -1;
  private revision = -1;
  /** All circuits (subcircuit instances resolve their pins against these). */
  private circuits: readonly CsxCircuit[] = [];
  private layouts = new Map<string, CompLayout>();
  private components: CsxComponent[] = [];
  private wires: CsxWire[] = [];
  private wirePaths: PathCmd[][] = [];
  /** Components by id, for the pin-visibility gate (§93) during hit tests. */
  private compsById = new Map<string, CsxComponent>();
  /**
   * Coincident terminals that are electrically one node (auto-connected pins,
   * or pins that meet through other copper). Drawn as a collar around the pin
   * markers so the hidden zero-length short is visible.
   */
  private pinJunctions: { at: Vec2; count: number }[] = [];
  /** Junction dots at wire joins, tagged with the wire whose join they mark. */
  private junctionDots: { at: Vec2; wire: number }[] = [];
  /** Free (dangling) wire ends to mark with an "X" — electrically open stops. */
  private freeEnds: { at: Vec2; wire: number }[] = [];
  private wireIndex = new UniformGrid(CELL);
  private wireBits: number[] = [];
  /** Declared-width disagreement per wire (UI_OVERHAUL §17). */
  private wireMismatch: boolean[] = [];
  /** Generated tunnel net-side wires, hidden unless their group is inspected. */
  private generatedWires = new Set<number>();
  private generatedByLabel = new Map<string, Set<number>>();
  /**
   * The short structural lead at a tunnel's `local` pin. A pin-to-pin lead is
   * usually coincident now that pins are integral; the polyline's hidden spur is
   * painted into the tag body, and this pass only restyles a short NON-coincident
   * gap (legacy/hand-routed) so it reads as part of the tag.
   */
  private tunnelLeads: { wire: number; comp: string; a: Vec2; b: Vec2; far: Vec2 }[] = [];
  /** Tunnel ports/groups with an editor-invalid state, blinking on the canvas. */
  private tunnelInvalid = new Set<string>();
  /** Width-mismatch offenders (red, flashing) and the rest of their group (yellow). */
  private tunnelWidthBad = new Set<string>();
  private tunnelWidthRest = new Set<string>();
  /** Pin positions left dangling on a wired-up part (computed in `sync`). */
  private danglingPins: Vec2[] = [];
  /** Diagnostics the canvas draws and hover explains (computed in `sync`). */
  private warnings: SceneWarning[] = [];
  /** Last level a clock drove, and when it flipped (UI_OVERHAUL §47). */
  private clockLevel = new Map<string, boolean>();
  private clockChangedAt = new Map<string, number>();
  /**
   * Full value text per component whose on-body readout had to be shortened
   * with an ellipsis this frame (UI_OVERHAUL §56); hover reveals it.
   */
  private truncated = new Map<string, string>();
  /**
   * Measured tunnel-tag width per name (UI_OVERHAUL §91). Kept across frames
   * because one name is drawn at every site it has, and because the *pick* has to
   * agree with the box that was drawn — a tag you can see but cannot click is a
   * bug, and so is one you can click but cannot see.
   */
  private tagWidths = new Map<string, number>();
  private nets: NetDerivation = { nets: [], wireToNet: new Map(), pinToNet: new Map(), errors: [] };
  bounds: Rect = { x: 0, y: 0, w: 100, h: 60 };

  /** Rebuild the draw model if the document (or open circuit) changed. */
  sync(doc: CircuitDocument, circuitIdx: number): void {
    if (doc.revision === this.revision && circuitIdx === this.circuitIdx) return;
    this.revision = doc.revision;
    this.circuitIdx = circuitIdx;
    this.circuits = doc.circuits;
    const c = doc.circuit(circuitIdx);
    this.components = c.components;
    this.compsById = new Map(c.components.map((x) => [x.id, x]));
    this.wires = c.wires;
    this.generatedByLabel = new Map();
    for (const label of tunnelLabels(c)) {
      this.generatedByLabel.set(label, generatedWireSet(c, label));
    }
    this.generatedWires = new Set<number>();
    for (const wires of this.generatedByLabel.values()) {
      for (const i of wires) this.generatedWires.add(i);
    }
    const tunnelIssues = tunnelProblems(c, this.circuits);
    this.tunnelInvalid = new Set<string>();
    this.tunnelWidthBad = new Set<string>();
    this.tunnelWidthRest = new Set<string>();
    for (const problem of tunnelIssues) {
      if (problem.offending !== undefined && problem.offending.length > 0) {
        // Only the port(s) that disagree flash red; the rest of the group is
        // the yellow "check the others too" context.
        for (const id of problem.offending) {
          this.tunnelInvalid.add(id);
          this.tunnelWidthBad.add(id);
        }
        for (const id of problem.compIds) {
          if (!problem.offending.includes(id)) this.tunnelWidthRest.add(id);
        }
      } else {
        for (const id of problem.compIds) this.tunnelInvalid.add(id);
      }
    }
    this.tagWidths.clear();
    this.layouts = new Map(c.components.map((x) => [x.id, compLayout(x, this.circuits)]));
    // Spatial index first: crossing hops for the wire paths need it.
    this.wireIndex = new UniformGrid(CELL);
    c.wires.forEach((w, i) => {
      for (let s = 0; s + 1 < w.points.length; s++) {
        this.wireIndex.insert(i, pointsBounds([p2v(w.points[s]), p2v(w.points[s + 1])]));
      }
    });
    // Wire paths, with a hop where this wire crosses an earlier one
    // (crossing ≠ junction; the hop makes that visible, DESIGN.md §5.2).
    const hops = this.crossingHops(c.wires);
    this.wirePaths = c.wires.map((w, i) => wirePath(w.points.map(p2v), WIRE_RADIUS, hops[i]));
    this.junctionDots = [];
    this.freeEnds = [];
    this.tunnelLeads = [];
    /** Parent wires joined at a point, so a now-joined free end stops its X. */
    const joinedParents = new Map<string, Set<number>>();
    c.wires.forEach((w, i) => {
      if (isJoinEndpoint(w.b)) {
        const at = p2v(w.points[w.points.length - 1]);
        this.junctionDots.push({ at, wire: i });
        const key = `${at.x},${at.y}`;
        const parents = joinedParents.get(key) ?? new Set<number>();
        parents.add(w.b.join.wire);
        joinedParents.set(key, parents);
      }
      if (isJoinEndpoint(w.a)) {
        const at = p2v(w.points[0]);
        this.junctionDots.push({ at, wire: i });
        const key = `${at.x},${at.y}`;
        const parents = joinedParents.get(key) ?? new Set<number>();
        parents.add(w.a.join.wire);
        joinedParents.set(key, parents);
      }
      // A free end is a hanging stop, not a junction: mark it distinctly (an X).
      if (isFreeEndpoint(w.b))
        this.freeEnds.push({ at: p2v(w.points[w.points.length - 1]), wire: i });
      if (isFreeEndpoint(w.a)) this.freeEnds.push({ at: p2v(w.points[0]), wire: i });
      // A tunnel's local lead gets its own on-top pass (see `draw`).
      if (w.points.length >= 2) {
        const n = w.points.length;
        if (
          isPinEndpoint(w.a) &&
          w.a.pin === "local" &&
          this.compsById.get(w.a.comp)?.type === "wiring.tunnel"
        ) {
          this.tunnelLeads.push({
            wire: i,
            comp: w.a.comp,
            a: p2v(w.points[0]),
            b: p2v(w.points[1]),
            far: p2v(w.points[n - 1]),
          });
        }
        if (
          isPinEndpoint(w.b) &&
          w.b.pin === "local" &&
          this.compsById.get(w.b.comp)?.type === "wiring.tunnel"
        ) {
          this.tunnelLeads.push({
            wire: i,
            comp: w.b.comp,
            a: p2v(w.points[n - 1]),
            b: p2v(w.points[n - 2]),
            far: p2v(w.points[0]),
          });
        }
      }
    });
    // A free end that another wire now joins at the same point is no longer an
    // open stop: the join is the electrical contact, so its stale X must go.
    // Only the JOINED parent loses its X — another wire merely ending there is
    // still a separate node.
    this.freeEnds = this.freeEnds.filter((e) => {
      const parents = joinedParents.get(`${e.at.x},${e.at.y}`);
      return parents === undefined || !parents.has(e.wire);
    });
    this.nets = deriveNets(c);
    // Coincident terminals: mark only when they are actually one electrical
    // node. Auto-connect writes a hidden zero-length wire, so the pin markers
    // overlap (the output disc wins) and the join is otherwise invisible.
    this.pinJunctions = [];
    {
      const groups = new Map<
        string,
        { at: Vec2; pins: { comp: string; net: number | undefined }[] }
      >();
      for (const [id, layout] of this.layouts) {
        const comp = this.compsById.get(id);
        for (const p of layout.pins) {
          if (comp !== undefined && !pinShown(comp, p.name)) continue;
          const key = `${p.x},${p.y}`;
          const group = groups.get(key) ?? { at: { x: p.x, y: p.y }, pins: [] };
          group.pins.push({ comp: id, net: this.nets.pinToNet.get(`${id}:${p.name}`) });
          groups.set(key, group);
        }
      }
      for (const group of groups.values()) {
        if (new Set(group.pins.map((p) => p.comp)).size < 2) continue;
        const counts = new Map<number, number>();
        for (const p of group.pins) {
          if (p.net === undefined) continue;
          counts.set(p.net, (counts.get(p.net) ?? 0) + 1);
        }
        if ([...counts.values()].some((n) => n >= 2)) {
          this.pinJunctions.push({ at: group.at, count: group.pins.length });
        }
      }
    }
    this.wireBits = c.wires.map((_, i) => {
      const netId = this.nets.wireToNet.get(i);
      const net = netId !== undefined ? this.nets.nets[netId] : undefined;
      const inf = inferNetBits(net, this.layouts);
      // Use the WIDEST declared width on the net (UI_OVERHAUL §15): a width
      // edit then shows up immediately, and a net whose endpoints disagree
      // still draws as the bus you wired (the engine reports the mismatch).
      if (inf.conflict.length > 0) return Math.max(1, inf.conflict[inf.conflict.length - 1]);
      return Math.max(1, inf.bits ?? 1);
    });
    // Bitsize mismatch (UI_OVERHAUL §17): a net whose pins declare different
    // widths is flagged per wire (a blinking halo) and once per net (a steady
    // badge). The badge is what makes the flash an ERROR rather than merely an
    // animation.
    this.wireMismatch = c.wires.map((_, i) => {
      const netId = this.nets.wireToNet.get(i);
      const net = netId !== undefined ? this.nets.nets[netId] : undefined;
      return inferNetBits(net, this.layouts).conflict.length > 0;
    });
    // Pins left dangling on a part that IS wired up (see `danglingPins`).
    // Computed HERE, before the draw, so `hasWarning()` can already tell the
    // host to keep animating — computing it during the draw left the blink
    // frozen on one frame.
    this.danglingPins = [];
    const warnings: SceneWarning[] = [];
    const warnedNets = new Set<number>();
    for (let i = 0; i < c.wires.length; i++) {
      if (!this.wireMismatch[i]) continue;
      const netId = this.nets.wireToNet.get(i);
      const net = netId !== undefined ? this.nets.nets[netId] : undefined;
      if (netId === undefined || net === undefined || warnedNets.has(netId)) continue;
      warnedNets.add(netId);
      const inf = inferNetBits(net, this.layouts);
      const widths = inf.conflict.length > 0 ? inf.conflict : [];
      const pins = netPinWidths(net, this.layouts);
      // One badge per net, on its first wire's midpoint: a bus net can be many
      // wires long, and one marker per wire would be confetti.
      const firstWire = this.wires[net.wires[0]];
      const at = firstWire === undefined ? { x: 0, y: 0 } : pointAlong(firstWire.points, 0.5);
      warnings.push({
        kind: "width-mismatch",
        message: widthMismatchMessage(widths),
        at,
        wireIdx: net.wires[0],
        netId,
        widths,
        pins,
      });
    }
    for (const comp of this.components) {
      const layout = this.layouts.get(comp.id);
      if (layout === undefined) continue;
      const visible = layout.pins.filter((p) => pinShown(comp, p.name));
      for (const p of danglingPins(visible, (pin) => this.nets.pinToNet.has(`${comp.id}:${pin}`))) {
        const at = { x: p.x, y: p.y };
        this.danglingPins.push(at);
        warnings.push({
          kind: "dangling-pin",
          message:
            `Unconnected input '${pinDisplayName(p.name)}' on ` +
            `${typeDisplayName(comp.type)}. Wire it, or remove the part if it is unused.`,
          at,
          compId: comp.id,
          pin: p.name,
          partName: typeDisplayName(comp.type),
        });
      }
    }
    // A hanging wire end is already marked with an X, and a floating net can be
    // deliberate (a tri-state lane waiting for its turn), so it is not a
    // warning. Tunnel ports still report their own disconnected/width problems
    // above.
    // Tunnel width mismatch: the warning belongs to the exact port that
    // disagrees, so hover/Inspector name that connection rather than the whole
    // group. The rest of the group gets the yellow marker in the draw pass.
    for (const problem of tunnelIssues) {
      if (problem.expected === undefined || problem.offending === undefined) continue;
      const widths = [...new Set(problem.widths?.map((w) => w.bits) ?? [])].sort((a, b) => a - b);
      const pins = (problem.widths ?? []).map((w) => ({
        compId: w.compId,
        pin: "local",
        bits: w.bits,
        kind: "inout" as const,
      }));
      for (const id of problem.offending) {
        const layout = this.layouts.get(id);
        if (layout === undefined) continue;
        const local = layout.pins.find((p) => p.name === "local");
        warnings.push({
          kind: "width-mismatch",
          message: problem.message,
          at:
            local !== undefined
              ? { x: local.x, y: local.y }
              : {
                  x: layout.rect.x + layout.rect.w / 2,
                  y: layout.rect.y + layout.rect.h / 2,
                },
          compId: id,
          widths,
          pins,
          tunnel: true,
        });
      }
    }
    this.warnings = warnings;
    this.bounds = computeBounds(
      c.components.map((x) => this.layouts.get(x.id)!.rect),
      c.wires,
    );
  }

  // ---- hit testing ----

  /** Nearest pin within tolerance (for wiring start/finish + hover). */
  pickPin(world: Vec2, tol = PIN_TOL): PinHit | null {
    let best: { d: number; compId: string; pin: string; pos: Vec2 } | null = null;
    for (const [id, layout] of this.layouts) {
      const comp = this.compsById.get(id);
      for (const p of layout.pins) {
        if (comp !== undefined && !pinShown(comp, p.name)) continue;
        const d = Math.hypot(world.x - p.x, world.y - p.y);
        if (d <= tol && (best === null || d < best.d)) {
          best = { d, compId: id, pin: p.name, pos: { x: p.x, y: p.y } };
        }
      }
    }
    return best === null
      ? null
      : { kind: "pin", compId: best.compId, pin: best.pin, pos: best.pos };
  }

  /** Like [`pickPin`], ignoring one component (e.g. the dragged tunnel itself). */
  pickPinExcept(world: Vec2, excludeCompId: string, tol = PIN_TOL): PinHit | null {
    let best: { d: number; compId: string; pin: string; pos: Vec2 } | null = null;
    for (const [id, layout] of this.layouts) {
      if (id === excludeCompId) continue;
      const comp = this.compsById.get(id);
      for (const p of layout.pins) {
        if (comp !== undefined && !pinShown(comp, p.name)) continue;
        const d = Math.hypot(world.x - p.x, world.y - p.y);
        if (d <= tol && (best === null || d < best.d)) {
          best = { d, compId: id, pin: p.name, pos: { x: p.x, y: p.y } };
        }
      }
    }
    return best === null
      ? null
      : { kind: "pin", compId: best.compId, pin: best.pin, pos: best.pos };
  }

  /**
   * Every visible pin within `tol` of a point (nearest excluded component). Used
   * by auto-connect: two parts placed pin-to-pin can have several coincident
   * pairs, so this returns all of them, not just the nearest.
   */
  pinsAt(
    world: Vec2,
    tol: number,
    excludeCompId?: string,
  ): { compId: string; pin: string; pos: Vec2 }[] {
    const out: { compId: string; pin: string; pos: Vec2 }[] = [];
    for (const [id, layout] of this.layouts) {
      if (id === excludeCompId) continue;
      const comp = this.compsById.get(id);
      for (const p of layout.pins) {
        if (comp !== undefined && !pinShown(comp, p.name)) continue;
        if (Math.hypot(world.x - p.x, world.y - p.y) <= tol) {
          out.push({ compId: id, pin: p.name, pos: { x: p.x, y: p.y } });
        }
      }
    }
    return out;
  }

  /** Nearest pin of ONE component (drop-on-part wiring, UI_OVERHAUL §13). */
  nearestPinOf(compId: string, world: Vec2): { pin: string; pos: Vec2 } | null {
    const layout = this.layouts.get(compId);
    if (layout === undefined || layout.pins.length === 0) return null;
    const comp = this.compsById.get(compId);
    let best: { pin: string; pos: Vec2; d: number } | null = null;
    for (const p of layout.pins) {
      if (comp !== undefined && !pinShown(comp, p.name)) continue;
      const d = Math.hypot(world.x - p.x, world.y - p.y);
      if (best === null || d < best.d) best = { pin: p.name, pos: { x: p.x, y: p.y }, d };
    }
    return best === null ? null : { pin: best.pin, pos: best.pos };
  }

  /** Nearest wire segment within tolerance (junction placement + selection). */
  pickWire(world: Vec2, tol = PICK_TOL): WireHit | null {
    const candidates = this.wireIndex.queryRect(inflateRect(pointRect(world), tol));
    let best: { d: number; wireIdx: number; segment: number; point: Vec2 } | null = null;
    for (const i of candidates) {
      if (this.generatedWires.has(i)) continue;
      const pts = this.wires[i].points;
      for (let s = 0; s + 1 < pts.length; s++) {
        const a = p2v(pts[s]);
        const b = p2v(pts[s + 1]);
        const d = distToSegment(world, a, b);
        if (d <= tol && (best === null || d < best.d)) {
          best = { d, wireIdx: i, segment: s, point: nearestOnSegment(world, a, b) };
        }
      }
    }
    return best === null ? null : { kind: "wire", ...best };
  }

  /** A named wire's tag under the point (UI_OVERHAUL §87/§91): the hidden route's handle. */
  pickWireLabel(world: Vec2, tol = PICK_TOL): WireHit | null {
    // Widths come from what the last frame measured; the estimate covers a name
    // that has not been drawn yet (a wire named through the Inspector and
    // clicked before the next frame).
    return pickWireLabelAt(this.wires, world, tol, {
      // Widths come from what the last frame measured; the estimate covers a name
      // that has not been drawn yet (a wire named through the Inspector and
      // clicked before the next frame).
      tagWidthOf: (name) => this.tagWidths.get(name) ?? tagWidth(name),
      outwardOf: (comp, pin) => this.outwardOf(comp, pin),
    });
  }

  /**
   * Which way a pin faces, away from its part's body (UI_OVERHAUL §91). This is
   * what a tunnel tag orients itself by, so a tag pointed at a pin's outward
   * side never lands on the part — whatever direction the wire leaves in, and
   * whichever way the wire's copper runs.
   *
   * Read straight off the layout, which is the single source of truth for pin
   * geometry — the same `facing` wire routing leaves a pin on.
   */
  outwardOf(compId: string, pin: string): TagDir | undefined {
    return this.layouts.get(compId)?.pins.find((p) => p.name === pin)?.facing;
  }

  /** Topmost component body under the point (for dragging/selecting). */
  /**
   * The visible hit bounds of a component. A tunnel's tag extends past its
   * nominal body rect, so dragging it by the visible pennant must still pick it.
   */
  private componentBounds(comp: CsxComponent): Rect {
    const layout = this.layouts.get(comp.id);
    if (layout === undefined) return { x: 0, y: 0, w: 0, h: 0 };
    let r = layout.rect;
    if (comp.type === "wiring.tunnel") {
      const local = layout.pins.find((p) => p.name === "local");
      if (local !== undefined) {
        const tag = tunnelTagBox({ x: local.x, y: local.y }, comp.rot ?? "E", 2.2, 1.1);
        const x = Math.min(r.x, tag.x);
        const y = Math.min(r.y, tag.y);
        r = {
          x,
          y,
          w: Math.max(r.x + r.w, tag.x + tag.w) - x,
          h: Math.max(r.y + r.h, tag.y + tag.h) - y,
        };
      }
    }
    return r;
  }

  pickComponent(world: Vec2): CompHit | null {
    for (let i = this.components.length - 1; i >= 0; i--) {
      const comp = this.components[i];
      const rect = this.componentBounds(comp);
      if (
        world.x >= rect.x &&
        world.x <= rect.x + rect.w &&
        world.y >= rect.y &&
        world.y <= rect.y + rect.h
      ) {
        return { kind: "component", compId: comp.id };
      }
    }
    return null;
  }

  /** Pins-first picking (what the pointer means at this spot). */
  pick(world: Vec2): Hit | null {
    return this.pickPin(world) ?? this.pickWire(world) ?? this.pickComponent(world);
  }

  /**
   * A gate's input bubble zones in world coords — one per input, whether or not
   * that input is currently negated (UI_OVERHAUL §102). Used by click-to-toggle
   * (`tools.ts`): a plain click on an input's bubble flips that input's
   * `negate`. The geometry mirrors the draw pass exactly (the same
   * `gateShape` input rule and `BUBBLE_R`), so the zone lands on the bubble the
   * user sees — and on the empty spot where one would appear.
   */
  inputBubbleZones(compId: string): { input: number; pos: Vec2 }[] {
    const comp = this.compsById.get(compId);
    const layout = this.layouts.get(compId);
    if (comp === undefined || layout === undefined || !isMultiInputGate(comp.type)) return [];
    const local = compSize(comp, this.circuits);
    const rot = comp.rot ?? "E";
    const cx = layout.rect.x + layout.rect.w / 2;
    const cy = layout.rect.y + layout.rect.h / 2;
    const x = cx - local.w / 2;
    const y = cy - local.h / 2;
    const n = gateInputCount(comp.attrs ?? {});
    const zones: { input: number; pos: Vec2 }[] = [];
    for (let i = 0; i < n; i++) {
      const p = rotPt(x + BUBBLE_R, y + gateInputRow(i, n, local.h), cx, cy, rot);
      zones.push({ input: i, pos: p });
    }
    return zones;
  }

  /** Nearest gate input bubble zone within tolerance (click-to-toggle, §102). */
  pickInputBubble(world: Vec2, tol = PIN_TOL): { compId: string; input: number; pos: Vec2 } | null {
    let best: { d: number; compId: string; input: number; pos: Vec2 } | null = null;
    for (const comp of this.components) {
      for (const z of this.inputBubbleZones(comp.id)) {
        const d = Math.hypot(world.x - z.pos.x, world.y - z.pos.y);
        if (d <= tol && (best === null || d < best.d)) {
          best = { d, compId: comp.id, input: z.input, pos: z.pos };
        }
      }
    }
    return best === null ? null : { compId: best.compId, input: best.input, pos: best.pos };
  }

  /** Everything intersecting a world rect (box select). */
  pickRect(rect: Rect): { components: string[]; wires: number[] } {
    const components = this.components
      .filter((x) => rectIntersects(this.componentBounds(x), rect))
      .map((x) => x.id);
    const wires = this.wireIndex
      .queryRect(rect)
      .filter(
        (i) =>
          !this.generatedWires.has(i) &&
          rectIntersects(pointsBounds(this.wires[i].points.map(p2v)), rect),
      );
    return { components, wires };
  }

  netOfWire(wireIdx: number): number | undefined {
    return this.nets.wireToNet.get(wireIdx);
  }

  /**
   * True when the scene wants the canvas to keep ANIMATING: some wire on this
   * sheet has a declared-width mismatch (§19), or a wired-up part has a pin
   * left dangling — without this the blink would freeze on one frame.
   */
  hasWarning(): boolean {
    return this.tunnelInvalid.size > 0 || this.tunnelWidthRest.size > 0 || this.warnings.length > 0;
  }

  /** Every diagnostic on this sheet, for badges, hover, and the status bar. */
  warningsOnSheet(): readonly SceneWarning[] {
    return this.warnings;
  }

  /** The width-mismatch diagnostic for a wire's net, if there is one. */
  warningForWire(wireIdx: number): SceneWarning | null {
    const netId = this.nets.wireToNet.get(wireIdx);
    if (netId === undefined) return null;
    return this.warnings.find((w) => w.kind === "width-mismatch" && w.netId === netId) ?? null;
  }

  /** Every diagnostic that belongs to a component (dangling pins today). */
  warningsForComponent(compId: string): readonly SceneWarning[] {
    return this.warnings.filter((w) => w.compId === compId);
  }

  /**
   * The diagnostic under the pointer (4.2): a dangling pin wins, then a
   * mismatched wire. `null` when the pointer is over ordinary copper — the
   * hover pass keeps its old behavior there.
   */
  warningAt(world: Vec2): SceneWarning | null {
    let bestPin: SceneWarning | null = null;
    let bestPinD = Number.POSITIVE_INFINITY;
    for (const w of this.warnings) {
      if (w.kind !== "dangling-pin") continue;
      const d = Math.hypot(world.x - w.at.x, world.y - w.at.y);
      if (d <= PIN_TOL && d < bestPinD) {
        bestPinD = d;
        bestPin = w;
      }
    }
    if (bestPin !== null) return bestPin;
    // A tunnel width mismatch lives on the port body/local pin, not on a wire.
    const comp = this.pickComponent(world);
    if (comp !== null) {
      const warning = this.warnings.find(
        (w) => w.kind === "width-mismatch" && w.tunnel === true && w.compId === comp.compId,
      );
      if (warning !== undefined) return warning;
    }
    const wire = this.pickWire(world);
    if (wire !== null) {
      const warning = this.warningForWire(wire.wireIdx);
      if (warning !== null) return warning;
    }
    return null;
  }

  netOfPin(compId: string, pin: string): number | undefined {
    return this.nets.pinToNet.get(`${compId}:${pin}`);
  }

  wiresInNet(netId: number): readonly number[] {
    return this.nets.nets[netId]?.wires ?? [];
  }

  /** The inferred bit width of one drawn wire (1 when unknown). */
  wireBitsAt(wireIdx: number): number {
    return Math.max(1, this.wireBits[wireIdx] ?? 1);
  }

  /**
   * Text a pin reads with no live sim value (UI_OVERHAUL §40/§48): the
   * configured value of a `wiring.constant` on the same net, else null. Lets a
   * probe — and a RAM's address — show "the value of the thing it is wired to"
   * before/without a run.
   */
  staticPinText(comp: CsxComponent, pin: string): string | null {
    const netId = this.netOfPin(comp.id, pin);
    if (netId === undefined) return null;
    const net = this.nets.nets[netId];
    if (net === undefined) return null;
    for (const key of net.pins) {
      const cid = key.slice(0, key.indexOf(":"));
      const other = this.components.find((c) => c.id === cid);
      if (other?.type === "wiring.constant") {
        const v = other.attrs?.value;
        if (typeof v === "string" && v !== "") return v;
      }
    }
    return null;
  }

  /** The session's live value on one of a component's pins, if it has one. */
  private livePinValue(
    comp: CsxComponent,
    pin: string,
    sim: SimOverlay | undefined,
  ): WireValue | undefined {
    // The engine nets every pin, so a pin preview works with no wire at all —
    // that is what keeps an open comparator output reading 0/1.
    const direct = sim?.valueForPin?.(comp.id, pin);
    if (direct !== undefined) return direct;
    const netId = this.nets.pinToNet.get(`${comp.id}:${pin}`);
    const wireIdx = netId !== undefined ? this.nets.nets[netId]?.wires[0] : undefined;
    return wireIdx !== undefined ? sim?.valueForWire(wireIdx) : undefined;
  }

  // ---- routing support (editor/route.ts inputs) ----

  /** Outward facing of a pin (which body edge it sits on); null if gone. */
  pinFacing(compId: string, pin: string): Rotation | null {
    const layout = this.layouts.get(compId);
    return layout?.pins.find((p) => p.name === pin)?.facing ?? null;
  }

  /** Current world position of a pin; null if the component or pin is gone. */
  pinPosition(compId: string, pin: string): Vec2 | null {
    const p = this.layouts.get(compId)?.pins.find((x) => x.name === pin);
    return p === undefined ? null : { x: p.x, y: p.y };
  }

  /** Component body rect in world units; null if the component is gone. */
  rectOf(compId: string): Rect | null {
    return this.layouts.get(compId)?.rect ?? null;
  }

  /** Endpoints of one wire segment (junction approach directions). */
  segmentPoints(wireIdx: number, segment: number): { a: Vec2; b: Vec2 } | null {
    const w = this.wires[wireIdx];
    if (w === undefined || segment < 0 || segment + 1 >= w.points.length) return null;
    return { a: p2v(w.points[segment]), b: p2v(w.points[segment + 1]) };
  }

  /** Nearest interior bend point of a wire (corner-drag handles). */
  pickWireCorner(
    world: Vec2,
    tol = CORNER_TOL,
  ): { wireIdx: number; pointIdx: number; point: Vec2 } | null {
    const candidates = this.wireIndex.queryRect(inflateRect(pointRect(world), tol));
    // Structural junction vertices are branch anchors, not user bend handles;
    // clicking one should select the wire/branch rather than enter bend mode.
    const junctionAt = new Set(this.junctionDots.map((j) => `${j.at.x},${j.at.y}`));
    let best: { d: number; wireIdx: number; pointIdx: number } | null = null;
    for (const i of candidates) {
      if (this.generatedWires.has(i)) continue;
      const pts = this.wires[i].points;
      for (let k = 1; k + 1 < pts.length; k++) {
        if (junctionAt.has(`${pts[k][0]},${pts[k][1]}`)) continue;
        const d = Math.hypot(world.x - pts[k][0], world.y - pts[k][1]);
        if (d <= tol && (best === null || d < best.d)) {
          best = { d, wireIdx: i, pointIdx: k };
        }
      }
    }
    if (best === null) return null;
    return {
      wireIdx: best.wireIdx,
      pointIdx: best.pointIdx,
      point: p2v(this.wires[best.wireIdx].points[best.pointIdx]),
    };
  }

  /**
   * Floating rotate button above the current component selection: centered
   * over the selection's bounding box, one grid unit above its top edge.
   * Null for an empty/invalid selection (the caller draws and hit-tests it).
   */
  rotateButtonFor(ids: Iterable<string>): { center: Vec2; r: number } | null {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let any = false;
    for (const id of ids) {
      const rect = this.layouts.get(id)?.rect;
      if (rect === undefined) continue;
      any = true;
      minX = Math.min(minX, rect.x);
      maxX = Math.max(maxX, rect.x + rect.w);
      minY = Math.min(minY, rect.y);
    }
    if (!any) return null;
    return { center: { x: (minX + maxX) / 2, y: minY - 1.15 }, r: 0.62 };
  }

  /**
   * Crossing points per wire index: where wire `i` crosses wire `j > i` at
   * a strict interior of both segments, the later wire `j` gets a hop
   * (rendering only; connectivity is untouched). Shared endpoints and
   * junction meeting points never hop.
   */
  private crossingHops(wires: readonly CsxWire[]): { at: Vec2; axis: "h" | "v" }[][] {
    const hops: { at: Vec2; axis: "h" | "v" }[][] = wires.map(() => []);
    const seen = new Set<string>();
    wires.forEach((wi, i) => {
      for (let s = 0; s + 1 < wi.points.length; s++) {
        const a = p2v(wi.points[s]);
        const b = p2v(wi.points[s + 1]);
        for (const j of this.wireIndex.queryRect(pointsBounds([a, b]))) {
          if (j <= i) continue;
          const wj = wires[j];
          for (let t = 0; t + 1 < wj.points.length; t++) {
            const hit = crossingPoint(a, b, p2v(wj.points[t]), p2v(wj.points[t + 1]));
            if (hit === null) continue;
            const key = `${j}:${hit.at.x}:${hit.at.y}`;
            if (seen.has(key)) continue;
            seen.add(key);
            hops[j].push(hit);
          }
        }
      }
    });
    return hops;
  }

  // ---- drawing ----

  /**
   * Canvas grid (opt-in setting, UI_OVERHAUL §15). Lines are drawn in GROUPS:
   * the step doubles (1, 2, 4, 8 … grid cells) until adjacent lines are at
   * least `GRID_MIN_PX` apart on screen, so the grid stays readable at every
   * zoom instead of collapsing into a wash.
   */
  private drawGrid(renderer: Renderer, theme: Theme, camera: Camera, view: ViewSize): void {
    const step = gridStepFor(camera.scale);
    const rect = camera.visibleWorldRect(view);
    const left = Math.floor(rect.x / step) * step;
    const right = rect.x + rect.w;
    const top = Math.floor(rect.y / step) * step;
    const bottom = rect.y + rect.h;
    const cmds: PathCmd[] = [];
    for (let x = left; x <= right; x += step) {
      cmds.push({ t: "M", x, y: top }, { t: "L", x, y: bottom });
    }
    for (let y = top; y <= bottom; y += step) {
      cmds.push({ t: "M", x: left, y }, { t: "L", x: right, y });
    }
    if (cmds.length === 0) return;
    // 1 CSS px at any zoom (lineWidth is in world units).
    renderer.drawPath(cmds, { stroke: theme.grid, lineWidth: 1 / camera.scale });
    renderer.flush();
  }

  draw(
    renderer: Renderer,
    theme: Theme,
    camera: Camera,
    view: ViewSize,
    selection: SelectionModel,
    overlay: SceneOverlay,
    sim?: SimOverlay,
    grid = false,
    showValues = true,
  ): void {
    const visible = inflateRect(camera.visibleWorldRect(view), 2);
    this.truncated.clear();

    // Behind everything (the renderer has already filled the background).
    if (grid) this.drawGrid(renderer, theme, camera, view);

    // Net-extent highlight: on PIN hover (the no-tunnels navigability
    // feature, DESIGN.md §7.1) and for the wire info card. Idle wire hover
    // does nothing (UX decision).
    let highlightWires: Set<number> | null = null;
    {
      const netId =
        overlay.hoverHit?.kind === "pin"
          ? this.netOfPin(overlay.hoverHit.compId, overlay.hoverHit.pin)
          : overlay.wireInfo !== null
            ? this.netOfWire(overlay.wireInfo.wireIdx)
            : undefined;
      if (netId !== undefined) highlightWires = new Set(this.wiresInNet(netId));
    }

    // Wires layer. With a sim loaded, single-bit wires take their STATE colour
    // (high/low/X/Z); a bus keeps the theme's bus colour unless it is X/Z, since
    // one colour cannot express a mixed-width value, and buses are told apart by
    // WEIGHT and position instead. Idle wires are a dull tint of that colour,
    // not grey (UI_OVERHAUL §35).
    const wireIds = this.wireIndex.queryRect(visible);
    // Tunnels under inspection (UI_OVERHAUL §91): the wire whose TAG is under the
    // pointer — its route must not be hidden by the pass below — and the names it
    // lights, which is every tag of the same tunnel. Computed here because the
    // hiding happens here.
    const hoveredTag =
      overlay.hoverHit?.kind === "wire" && overlay.hoverHit.label === true
        ? overlay.hoverHit.wireIdx
        : null;
    const inspected = new Set<number>(selection.wires);
    if (hoveredTag !== null) inspected.add(hoveredTag);
    const litNames = new Set<string>();
    for (const i of inspected) {
      const nm = this.wires[i]?.name ?? "";
      if (nm !== "") litNames.add(nm);
    }
    // v13 generated net-side wiring is hidden unless its group is explicitly
    // selected (or a generated wire is revealed through the wire-info card).
    // Hovering a port must not leak the hidden hub back onto the sheet.
    const revealedGenerated = new Set<number>(selection.wires);
    if (overlay.revealGeneratedWires === true) {
      for (const i of this.generatedWires) revealedGenerated.add(i);
    }
    if (overlay.wireInfo !== null) revealedGenerated.add(overlay.wireInfo.wireIdx);
    if (overlay.spotlightWire != null) revealedGenerated.add(overlay.spotlightWire);
    for (const id of selection.components) {
      const comp = this.compsById.get(id);
      if (comp === undefined) continue;
      const label = tunnelLabel(comp);
      if (label === "") continue;
      for (const i of this.generatedByLabel.get(label) ?? []) revealedGenerated.add(i);
    }
    for (const i of wireIds) {
      const selected = selection.hasWire(i);
      const wire = this.wires[i];
      const name = wire?.name ?? "";
      const generated = this.generatedWires.has(i);
      // A tunnel's route is HIDDEN unless you are inspecting it: a named wire
      // (v12 legacy) or generated v13 net-side wiring. The port tag is the
      // visible handle; selecting/hovering the group reveals the route.
      const revealed =
        selected || overlay.wireInfo?.wireIdx === i || hoveredTag === i || revealedGenerated.has(i);
      if ((name !== "" || generated) && !revealed) continue;
      const bits = Math.max(1, this.wireBits[i]);
      const isBus = bits > 1;
      const simVal = sim?.valueForWire(i);
      const state = simVal === undefined ? null : wireValueState(simVal);
      // Literally unused copper: no pin touches this net at all. That — and
      // only that — earns the flat "nothing here" grey; a definite 0 stays a
      // signal and keeps its green-tinged low colour. Using the derived net
      // covers a free trunk plus the branch wires that merely join it, not just
      // a single wire whose own two endpoints happen to be free.
      const wireNet = this.nets.wireToNet.get(i);
      const unused = wireNet !== undefined && this.nets.nets[wireNet]?.pins.length === 0;
      // Every bus shares the theme's ONE bus colour; identity comes from weight
      // and position, not from a user-chosen stroke.
      const identity = theme.bus[0];
      let stroke: string;
      if (unused) {
        stroke = theme.wire.disconnected;
      } else if (simVal === undefined) {
        // No data yet: a dull version of the bus colour, so a drawn wire is
        // tinted rather than flat grey, and the true colour can "light up" when
        // data flows (UI_OVERHAUL §35).
        stroke = dullColor(theme, identity);
      } else {
        stroke = isBus && state !== "x" && state !== "z" ? identity : wireStateColor(theme, state!);
      }
      // Thickness ∝ width (UI_OVERHAUL §12/§15): sqrt-ish growth, so 8/16/32
      // bit buses read as clearly different weights beside a 1-bit wire.
      const width = wireWidthForBits(bits);
      // Optional non-colour state encoding (Settings → Canvas). Solid high is
      // the norm; low becomes dotted, Z dashed, and X dash-dot, so a student
      // can read the state even when the palette's hues are not distinguishable.
      const stateDash =
        overlay.wirePatterns === true && state !== null ? wireStateDash(state) : null;
      // Halos nest: mismatch (widest) → selection → core. A width mismatch
      // BLINKS in the wire's own colour (UI_OVERHAUL §42) — a pulsing glow
      // rather than a fixed amber ring — while the canvas is animating (§19);
      // selection is an accent halo under the core.
      if (this.wireMismatch[i]) {
        // A width mismatch FLASHES — a hard on/off blink, not a smooth pulse —
        // so it reads as an error rather than an animation (UI decision). The
        // ring is a small constant, never scaled by the bus width (§59).
        const t = overlay.now;
        const on = t === undefined ? true : Math.floor(t / 120) % 2 === 0;
        renderer.drawPath(this.wirePaths[i], {
          stroke,
          lineWidth: width + MISMATCH_RING * (on ? 1.35 : 0.7),
          alpha: on ? 1 : 0.35,
        });
      }
      if (selected && name === "") {
        renderer.drawPath(this.wirePaths[i], { stroke: theme.accent, lineWidth: width * 1.9 });
      }
      if (name !== "" || generated) {
        // A revealed tunnel: DASHED, so it reads as a hidden connection under
        // inspection rather than as ordinary wiring (§87).
        renderer.drawDashedPath(
          this.wirePaths[i],
          {
            stroke,
            lineWidth: selected ? width * 1.25 : width,
            alpha: 0.95,
          },
          TUNNEL_DASH,
        );
      } else {
        const style = {
          stroke,
          lineWidth: selected ? width * 1.25 : width,
          alpha: 1,
        };
        if (stateDash !== null && stateDash.length > 0) {
          renderer.drawDashedPath(this.wirePaths[i], style, stateDash);
        } else {
          renderer.drawPath(this.wirePaths[i], style);
        }
      }
      // A load-error Fix spotlights its wire: flash a bright accent halo so the
      // offending wire is obvious even when it is hidden generated tunnel
      // wiring that the normal view never draws. The spotlight reveals it
      // above; this is the "here it is" pulse.
      if (overlay.spotlightWire === i) {
        const t = overlay.now;
        const on = t === undefined ? true : Math.floor(t / 110) % 2 === 0;
        renderer.drawPath(this.wirePaths[i], {
          stroke: theme.accent,
          lineWidth: width * 2.2 + (on ? 0.45 : 0.05),
          alpha: on ? 1 : 0.3,
        });
      }
      // Every named wire's TAG is drawn in the overlay pass below (UI_OVERHAUL
      // §91): it belongs over the parts, and it is the marker this hidden route
      // leaves behind.
      // The narrowed piece (UI_OVERHAUL §65): the second click picks ONE drawn
      // segment, so show exactly which one Delete would take.
      const piece = selection.segment;
      const pts = this.wires[i]?.points;
      if (piece !== null && piece.wire === i && pts !== undefined && pts.length >= 2) {
        const seg = Math.max(0, Math.min(piece.seg, pts.length - 2));
        const [ax, ay] = pts[seg];
        const [bx, by] = pts[seg + 1];
        renderer.drawPath(
          polylinePath([
            { x: ax, y: ay },
            { x: bx, y: by },
          ]),
          { stroke: theme.accent, lineWidth: width * 2.4 },
        );
      }
    }
    renderer.flush();
    // Tunnel guides (UI_OVERHAUL §87): for a selected named wire, a faint straight
    // dashed line to every OTHER wire sharing its name — "where it should go", which
    // is exactly what a namesake pair that is not electrically joined conspicuously
    // lacks (the Inspector is where the mismatch gets spelled out).
    for (const i of selection.wires) {
      const mine = this.wires[i];
      const name = mine?.name ?? "";
      if (name === "" || mine === undefined) continue;
      for (let j = 0; j < this.wires.length; j++) {
        const other = this.wires[j];
        if (j === i || other === undefined || (other.name ?? "") !== name) continue;
        if (other.points.length < 2 || mine.points.length < 2) continue;
        const from = nearestOnPolyline(mine.points, other.points);
        const to = nearestOnPolyline(other.points, mine.points);
        renderer.drawDashedPath(
          polylinePath([from, to]),
          { stroke: theme.accent, lineWidth: 0.14, alpha: 0.5 },
          TUNNEL_DASH,
        );
      }
    }
    renderer.flush();
    // Net-extent highlight pass (hover brighten, DESIGN.md §7.1).
    if (highlightWires !== null) {
      for (const i of highlightWires) {
        if (this.generatedWires.has(i) && !revealedGenerated.has(i)) continue;
        renderer.drawPath(this.wirePaths[i], { stroke: theme.accent, lineWidth: WIRE_W * 2.2 });
      }
      renderer.flush();
    }

    // Components layer.
    // Soft shadows are per-shape work: a crowded or far-zoomed view goes flat
    // rather than slow (§97).
    let visibleParts = 0;
    for (const layout of this.layouts.values()) {
      if (rectIntersects(layout.rect, visible)) visibleParts++;
    }
    const shadowsOn = visibleParts <= SHADOW_MAX_VISIBLE && camera.scale >= 5;
    // Pin markers are grouped by colour: their family/direction colour at rest,
    // or the live state of their net once a sim drives it (see the marker pass
    // below). Grouping keeps the batcher to one path per colour.
    const inMark = mixHex(theme.panel, theme.bus[2], 0.8);
    const outMark = mixHex(theme.panel, theme.bus[0], 0.85);
    const inDots = new Map<string, Vec2[]>();
    const outDots = new Map<string, Vec2[]>();
    const otherDots = new Map<string, Vec2[]>();
    const pinMarks: {
      at: Vec2;
      kind: PinKind;
      state: string | null;
      floating?: boolean;
    }[] = [];
    const addDot = (groups: Map<string, Vec2[]>, color: string, at: Vec2): void => {
      const group = groups.get(color);
      if (group !== undefined) group.push(at);
      else groups.set(color, [at]);
    };
    for (const comp of this.components) {
      const layout = this.layouts.get(comp.id)!;
      if (!rectIntersects(layout.rect, visible)) continue;
      const selected = selection.hasComponent(comp.id);
      // Pin terminals are collected up front so every part — including the ones
      // drawn by a special case below (text/splitter/LED) — gets its markers
      // (UI_OVERHAUL §50).
      for (const p of layout.pins) {
        if (!pinShown(comp, p.name)) continue; // §93: hidden clk/rst pins
        // A tunnel's tag POINT is its terminal; a pin marker there would blunt
        // the pennant and hide the very place that connects. The lead pass
        // below draws the stem instead.
        if (comp.type === "wiring.tunnel" && p.name === "local") continue;
        const dot = { x: p.x, y: p.y };
        // A live pin previews the colour its wire would take (UI_OVERHAUL §21):
        // low grey, high green, X/Z in their warning/floating colours; a known
        // bus keeps the shared bus hue. With no sim value it keeps its family
        // colour, so a freshly placed or unconnected part stays calm.
        const live = showValues ? this.livePinValue(comp, p.name, sim) : undefined;
        pinMarks.push({
          at: dot,
          kind: p.kind,
          state: pinStateColor(live, p.bitsize, theme),
          floating: live !== undefined && wireValueState(live) === "z",
        });
      }
      // A text annotation: no body box and no pins — just the label, sitting at
      // the rect's left, vertically centred (UI_OVERHAUL §37). A selection
      // outlines the (invisible) hit box so the annotation can be grabbed.
      if (comp.type === "misc.text") {
        const attrs = comp.attrs ?? {};
        const text = typeof attrs.text === "string" ? attrs.text : "";
        const authored =
          typeof attrs.color === "string" && /^#[0-9a-f]{6}$/i.test(attrs.color)
            ? attrs.color
            : theme.text;
        // A white note on a light sheet would be invisible (the colour is stored
        // absolutely), so it falls back to the theme's text colour when it
        // cannot be read against the canvas.
        const color = readableOn(authored, theme.bg, theme.text);
        const font = TEXT_FONTS[typeof attrs.font === "string" ? attrs.font : "sans"];
        if (selected) {
          renderer.drawPath(rectPath(layout.rect.x, layout.rect.y, layout.rect.w, layout.rect.h), {
            stroke: theme.accent,
            lineWidth: 0.06,
          });
        }
        renderer.drawText(layout.rect.x + 0.3, layout.rect.y + layout.rect.h / 2, text, {
          color,
          size: 1.2,
          align: "left",
          font,
        });
        renderer.flush();
        continue;
      }
      // A splitter is a bus rail with a tap per split pin (UI_OVERHAUL §46):
      // there is no box body — the old rectangle read as a mux.
      if (comp.type === "wiring.splitter") {
        const { rail, taps } = splitterPaths(layout, comp.rot ?? "E");
        renderer.drawPath(rail, { stroke: theme.textDim, lineWidth: 0.22 });
        renderer.drawPath(taps, { stroke: theme.textDim, lineWidth: 0.14 });
        if (selected) {
          renderer.drawPath(
            rectPath(
              layout.rect.x - 0.25,
              layout.rect.y - 0.25,
              layout.rect.w + 0.5,
              layout.rect.h + 0.5,
            ),
            { stroke: theme.accent, lineWidth: 0.06 },
          );
        }
        renderer.flush();
        continue;
      }
      // An LED (UI_OVERHAUL §49): a dome that lights in its own colour and
      // throws a glow when the net it reads drives a 1 — live from the sim, or
      // static from a connected constant, so it lights without a run.
      if (comp.type === "io.led") {
        const attrs = comp.attrs ?? {};
        const color =
          typeof attrs.color === "string" && /^#[0-9a-f]{6}$/i.test(attrs.color)
            ? attrs.color
            : theme.accent;
        const intensity =
          typeof attrs.intensity === "number" ? Math.max(0, Math.min(100, attrs.intensity)) : 80;
        const netId = this.netOfPin(comp.id, "in");
        const wireIdx = netId === undefined ? undefined : this.nets.nets[netId]?.wires[0];
        const live = wireIdx !== undefined ? sim?.valueForWire(wireIdx) : undefined;
        const liveState = live !== undefined ? wireValueState(live) : undefined;
        const stat = this.staticPinText(comp, "in");
        // A constant drives the net for real — trust it over a stale Z/X (§51).
        const on =
          liveState !== undefined && liveState !== "z" && liveState !== "x"
            ? liveState === "high"
            : stat !== null && stat !== "" && Number.parseInt(stat, 16) !== 0;
        const r = Math.min(layout.rect.w, layout.rect.h) * 0.34;
        const lx = layout.rect.x + layout.rect.w / 2;
        const ly = layout.rect.y + layout.rect.h / 2;
        if (on && intensity > 0) {
          // Illuminate the space around it: soft rings in the LED's colour that
          // really bloom at 100% (UI_OVERHAUL §50).
          const k = intensity / 100;
          for (let i = 4; i >= 1; i--) {
            renderer.drawPath(circlePath(lx, ly, r * (1 + 0.55 * i * (0.6 + k))), {
              fill: color,
              alpha: (0.05 + 0.4 * k) / i,
            });
          }
          renderer.flush();
        }
        renderer.drawPath(circlePath(lx, ly, r), { fill: on ? color : theme.panel });
        renderer.drawPath(circlePath(lx, ly, r), { stroke: theme.textDim, lineWidth: 0.12 });
        // The `in` pin sits on the BOTTOM edge (UI decision): a single lead
        // rises from it into the dome, with the LED's base bar across the body.
        const baseY = ly + r * 0.85;
        renderer.drawPath(
          [
            { t: "M", x: lx - r * 0.8, y: baseY },
            { t: "L", x: lx + r * 0.8, y: baseY },
            { t: "M", x: lx, y: layout.rect.y + layout.rect.h },
            { t: "L", x: lx, y: baseY },
          ],
          { stroke: theme.textDim, lineWidth: 0.14 },
        );
        if (selected) {
          renderer.drawPath(rectPath(layout.rect.x, layout.rect.y, layout.rect.w, layout.rect.h), {
            stroke: theme.accent,
            lineWidth: 0.06,
          });
        }
        renderer.flush();
        continue;
      }
      // A 7-segment hex display (UI decision): its input's low nibble as a big
      // lit digit on a dark bezel.
      if (comp.type === "io.hexdisplay") {
        const netId = this.netOfPin(comp.id, "in");
        const hxWireIdx = netId === undefined ? undefined : this.nets.nets[netId]?.wires[0];
        const live = hxWireIdx !== undefined ? sim?.valueForWire(hxWireIdx) : undefined;
        const stat = this.staticPinText(comp, "in");
        const hexText = live !== undefined ? live.v : stat !== null && stat !== "" ? stat : null;
        const digit =
          hexText === null
            ? null
            : (Number.parseInt(hexText === "" ? "0" : hexText, 16) & 0xf).toString(16);
        const body = roundRectPath(layout.rect.x, layout.rect.y, layout.rect.w, layout.rect.h, 0.4);
        // A dark bezel in every theme: the lit segments need the contrast.
        renderer.drawBody(body, {
          ...bodyLook(theme, "#15161c", null, selected, shadowsOn, layout.rect),
          fillTop: "#24262f",
        });
        drawSevenSeg(renderer, layout.rect, digit, SEG_LIT, theme.panelBorder);
        renderer.flush();
        continue;
      }
      // Family tint (UI_OVERHAUL §21): a hint of the part's family on its body
      // and a stronger hint on its outline, so pins/memory/arithmetic read
      // apart at a glance without shouting.
      const role = tintRoleOf(comp);
      const tint = role === null ? null : tintColor(theme, role);
      let bodyFill = bodyFillOf(theme, tint);
      /** The colour the outline takes (the clock borrows its "high" colour). */
      let edgeTint = tint;
      // A clock's WHOLE body flips between a strong and a faint tint of the
      // theme's "high" colour (§96), with its waveform drawn on top. Level
      // is the live `out` value, or the sim's phase so an unwired clock still
      // alternates as you tick (UI_OVERHAUL §51).
      let clockHigh: boolean | null = null;
      if (comp.type === "wiring.clock") {
        const clkNet = this.nets.pinToNet.get(`${comp.id}:out`);
        const clkWire = clkNet !== undefined ? this.nets.nets[clkNet]?.wires[0] : undefined;
        const clkVal = clkWire !== undefined ? sim?.valueForWire(clkWire) : undefined;
        const clkState = clkVal !== undefined ? wireValueState(clkVal) : undefined;
        // With no driven value (an unwired clock) fall back to the sim's phase
        // so it still alternates as you tick — but only AFTER a rising edge:
        // at cycle 0 the clock is idle, and painting it "high" made every edit
        // (which reloaded and reset the cycle) look like the clock lit up.
        const driven =
          clkState !== undefined && clkState !== "z" && clkState !== "x"
            ? clkState === "high"
            : undefined;
        clockHigh = clockLevelOf(driven, sim?.cycle);
        if (clockHigh !== null) bodyFill = clockColors(theme, clockHigh).fill;
        edgeTint = theme.wire.high;
      }
      const look = bodyLook(theme, bodyFill, edgeTint, selected, shadowsOn, layout.rect);
      const strokeStyle = { stroke: look.stroke, lineWidth: look.lineWidth };
      // Distinctive shape (local EAST frame → rotated about the body's
      // center), or a box. The EAST-frame shape is built CENTERED on the
      // (possibly axis-swapped) body rect: for N/S the rect is h×w, so
      // anchoring the shape at rect.x/y would rotate it about the wrong
      // point and draw the body offset from its pins.
      const local = compSize(comp, this.circuits);
      const rot = comp.rot ?? "E";
      const spec = compSpec(comp.type);
      const cx = layout.rect.x + layout.rect.w / 2;
      const cy = layout.rect.y + layout.rect.h / 2;
      const shape = gateShape(
        comp.type,
        cx - local.w / 2,
        cy - local.h / 2,
        local.w,
        local.h,
        Array.isArray(comp.attrs?.negate) ? (comp.attrs.negate as number[]) : [],
        gateInputCount(comp.attrs ?? {}),
      );
      if (shape !== null) {
        const body = rotatePath(shape.body, cx, cy, rot);
        if (shape.filled === false) renderer.drawPath(body, strokeStyle);
        else renderer.drawBody(body, look);
        for (const extra of shape.extra) {
          renderer.drawPath(rotatePath(extra, cx, cy, rot), strokeStyle);
        }
        // output bubble (NAND/NOR/XNOR/NOT) + per-input negation bubbles
        const bubbles: Vec2[] = [];
        if (shape.outBubble !== null) {
          const b = shape.outBubble;
          const p = rotPt(b.x, b.y, cx, cy, rot);
          bubbles.push(p);
        }
        for (const b of shape.inBubbles ?? []) {
          bubbles.push(rotPt(b.x, b.y, cx, cy, rot));
        }
        for (const b of bubbles) {
          renderer.drawPath(circlePath(b.x, b.y, BUBBLE_R), { fill: bodyFill });
          renderer.drawPath(circlePath(b.x, b.y, BUBBLE_R), strokeStyle);
        }
        // A plexer's trapezoid says "plexer", not WHICH plexer: the abbreviation
        // (MUX / DEMUX) belongs on the body, exactly as §17's rule 3 lists it —
        // the shape is the mark for a NAND, whose outline is unmistakable, but a
        // bare trapezoid is ambiguous (UI_OVERHAUL §68). The predicate is shared with
        // the palette icon (§83), which had drifted and drawn bare trapezoids.
        if (showsBodyCaption(comp.type)) {
          const mark = spec.caption(comp.attrs ?? {});
          renderer.drawText(cx, cy, mark, {
            color: mixHex(theme.textDim, theme.text, 0.35),
            size: fitTextSize(mark, local.w, local.h, spec.markSize ?? 1.0),
            align: "center",
            weight: 600,
          });
        }
        // other shaped bodies have no caption — a named part shows its name beside it
        if (comp.name !== undefined && comp.name !== "") {
          const na = labelAnchor(layout.rect, comp.namePos ?? "N");
          renderer.drawText(na.x, na.y, comp.name, {
            color: mixHex(theme.textDim, theme.text, 0.35),
            size: 0.9,
            align: na.align,
            weight: 500,
          });
        }
      } else {
        // Input pins are square, output pins are rounded (UI_OVERHAUL §21); the
        // probe gets its own pointed-hexagon body (§36).
        const outPin = comp.type === "wiring.pin" && comp.attrs?.isOutput === true;
        const tunnelLocal =
          comp.type === "wiring.tunnel" ? layout.pins.find((p) => p.name === "local") : undefined;
        // The probe's pointed hexagon points along its pin, so it must rotate
        // with the part (built in the local EAST frame, centred on the body,
        // then rotated — same as the gate shapes). RAM/ROM chips are symmetric.
        const bodyPath =
          tunnelLocal !== undefined
            ? tunnelTagPath({ x: tunnelLocal.x, y: tunnelLocal.y }, rot, 2.2, 1.1)
            : comp.type === "wiring.probe"
              ? rotatePath(
                  probePath(cx - local.w / 2, cy - local.h / 2, local.w, local.h),
                  cx,
                  cy,
                  rot,
                )
              : comp.type === "mem.ram" || comp.type === "mem.rom"
                ? chipPath(layout.rect.x, layout.rect.y, layout.rect.w, layout.rect.h)
                : pinBodyPath(layout.rect, outPin);
        renderer.drawBody(bodyPath, look);
        // An unnamed probe is a valid temporary state (it is just not traceable
        // yet): a steady amber outline, not the invalid blink. It tells the
        // student to name it without making the canvas feel broken.
        if (comp.type === "wiring.probe" && (comp.name ?? "") === "") {
          renderer.drawPath(bodyPath, {
            stroke: theme.bus[0],
            lineWidth: 0.14,
            alpha: 0.95,
          });
        }
        // A pin says which way it points (§99): IN / OUT across the top, in its
        // family colour, so an interface reads at a glance — the value sits below.
        const isPort = comp.type === "wiring.pin";
        if (isPort) {
          const tagColor = readableOn(tint ?? theme.textDim, bodyFill, theme.text);
          renderer.drawText(cx, layout.rect.y + 0.5, outPin ? "OUT" : "IN", {
            color: tagColor,
            size: 0.55,
            align: "center",
            weight: 700,
          });
        }
        // The body ALWAYS shows the type mark: a symbol where the family has
        // one (arith: + − × ÷ = ~ «), otherwise a short abbreviation (REG, RAM,
        // MUX, …). A user-assigned name is drawn ABOVE the part and never
        // replaces the mark, so a named part stays recognizable
        // (UI_OVERHAUL §17).
        let caption = spec.caption(comp.attrs ?? {});
        if (tunnelLocal !== undefined) {
          const label = tunnelLabel(comp);
          const mark = label === "" ? "TUN" : label;
          const textAt = tunnelTagTextAt({ x: tunnelLocal.x, y: tunnelLocal.y }, rot, 2.2, 1.1);
          renderer.drawText(textAt.x, textAt.y, mark, {
            color: label === "" ? theme.textDim : theme.text,
            size: fitTextSize(mark, 2.2, 1.1, 0.9),
            align: "center",
            weight: 600,
          });
          caption = "";
        }
        // Live values (UI_OVERHAUL §21): constants always show their configured
        // value; clocks, pins, probes, registers, RAM/ROM and I/O show the value
        // on their VALUE_PIN net in place of the mark — on the BODY only, never
        // repeated beside the pin (that read as noise; RAM/ROM put Addr/Data on
        // the chip instead, below).
        let valueText: string | null = null;
        let valuePin: string | null = null;
        if (comp.type === "wiring.constant" && comp.attrs?.value !== undefined) {
          const outPin = layout.pins.find((p) => p.name === "out");
          valueText = radixText(String(comp.attrs.value), comp.attrs.radix, outPin?.bitsize ?? 1);
        } else if (sim !== undefined && showValues) {
          const pinName = VALUE_PIN[comp.type];
          if (pinName !== undefined) {
            const docNet = this.nets.pinToNet.get(`${comp.id}:${pinName}`);
            const wireIdx = docNet !== undefined ? this.nets.nets[docNet]?.wires[0] : undefined;
            // An unwired value pin has no wire to resolve, but the engine still
            // nets the pin (contract v1.2), so fall back to the value it pushes
            // there — a register with `q` open reads its real stored value
            // instead of the zero placeholder below.
            const val =
              wireIdx !== undefined ? sim.valueForWire(wireIdx) : sim.valueForNamed?.(comp.id);
            if (val !== undefined) {
              // A single-bit readout is a plain 0/1 — no hex prefix (§21); wider
              // ones are padded to the pin's DECLARED width, so the digit count
              // follows the bit size (4-bit `0x5` → 8-bit `0x05`).
              const pinBits = layout.pins.find((p) => p.name === pinName)?.bitsize ?? 1;
              const mode = readoutMode(pinBits, comp.attrs?.radix);
              valueText = valueTextAtWidth(val, mode, pinBits);
              valuePin = pinName;
            }
          }
        }
        // A constant always drives its net: when the sim reports high-Z/X for it
        // (the session hasn't seen a recent edit yet), read the constant instead
        // of showing a stale Z (UI_OVERHAUL §51).
        if (valueText !== null && valuePin !== null) {
          const docNet = this.nets.pinToNet.get(`${comp.id}:${valuePin}`);
          const wireIdx = docNet !== undefined ? this.nets.nets[docNet]?.wires[0] : undefined;
          const val = wireIdx !== undefined ? sim?.valueForWire(wireIdx) : undefined;
          const st = val !== undefined ? wireValueState(val) : undefined;
          if (st === "z" || st === "x") {
            const stat = this.staticPinText(comp, valuePin);
            if (stat !== null) {
              const pinBits = layout.pins.find((p) => p.name === valuePin)?.bitsize ?? 1;
              valueText = valueTextAtWidth(
                { v: stat, x: "", z: "" },
                readoutMode(pinBits, comp.attrs?.radix),
                pinBits,
              );
            }
          }
        }
        // Memory parts read out ADDRESS + data on the body instead of the word
        // "RAM"/"ROM" (UI_OVERHAUL §46); everything else shows its value in
        // place of the type mark.
        const isMemory = comp.type === "mem.ram" || comp.type === "mem.rom";
        let addrText: string | null = null;
        /** The address as a NUMBER, when it is known (for the data preview). */
        let addrNum: number | null = null;
        if (isMemory && showValues) {
          const addrBits = layout.pins.find((p) => p.name === "addr")?.bitsize ?? 1;
          const val = this.livePinValue(comp, "addr", sim);
          const st = val !== undefined ? wireValueState(val) : undefined;
          if (val !== undefined && st !== "z" && st !== "x") {
            addrText = valueTextAtWidth(val, readoutMode(addrBits, comp.attrs?.radix), addrBits);
            addrNum = hexToNumber(val.v);
          } else {
            // A constant drives the address for real — show it immediately, even
            // before a run or over a stale Z/X (UI_OVERHAUL §51).
            const stat = this.staticPinText(comp, "addr");
            if (stat !== null) {
              addrText = valueTextAtWidth(
                { v: stat, x: "", z: "" },
                readoutMode(addrBits, comp.attrs?.radix),
                addrBits,
              );
              addrNum = hexToNumber(stat);
            }
          }
        }
        // The DATA field is what the chip READS at that address. The engine's own
        // `dout`/`out` IS that async read, so it wins whenever the session has
        // one; with no read to show — the data output left open, or nothing
        // loaded yet — this falls back to the word the DOCUMENT's own image holds
        // there, so the chip still says something useful while editing. A RAM
        // that is WRITING (`we` high) shows the value going in instead.
        if (isMemory && showValues) {
          const dataPin = VALUE_PIN[comp.type];
          const dataBits = layout.pins.find((p) => p.name === dataPin)?.bitsize ?? 1;
          const memDepth = typeof comp.attrs?.depth === "number" ? comp.attrs.depth : 256;
          const weVal = comp.type === "mem.ram" ? this.livePinValue(comp, "we", sim) : undefined;
          const dataMode = readoutMode(dataBits, comp.attrs?.radix);
          if (weVal !== undefined && wireValueState(weVal) === "high") {
            const dinVal = this.livePinValue(comp, "din", sim);
            if (dinVal !== undefined) valueText = valueTextAtWidth(dinVal, dataMode, dataBits);
          } else if (valueText === null) {
            const word = memPreviewWord(comp.attrs?.contents, addrNum, dataBits, memDepth);
            if (word !== null) {
              valueText = valueTextAtWidth(
                { v: word.toString(16), x: "", z: "" },
                dataMode,
                dataBits,
              );
            }
          }
        }
        // Static fallback (UI_OVERHAUL §40): with no live sim value, a probe
        // still reads what it is wired to (a directly connected constant).
        if (valueText === null && comp.type === "wiring.probe") {
          const staticVal = this.staticPinText(comp, "in");
          if (staticVal !== null) {
            const pinBits = layout.pins.find((p) => p.name === "in")?.bitsize ?? 1;
            valueText = valueTextAtWidth(
              { v: staticVal, x: "", z: "" },
              readoutMode(pinBits, comp.attrs?.radix),
              pinBits,
            );
            valuePin = "in";
          }
        }
        // An in-progress inline edit (#2) shows the text typed so far — already
        // in the part's configured base — with a caret, overriding both the net
        // and the poked value. Registers and input pins are edited this way.
        if (showValues && sim !== undefined) {
          const ed = sim.editingValue;
          if (ed !== undefined && ed !== null && ed.compId === comp.id) {
            valueText = ed.text;
          }
        }
        // A locally poked value wins over the net (and the §61 placeholder
        // below), so the readout updates the instant you type: the engine's
        // value is delay-gated and absent when the value pin is unwired (an open
        // register `q`, or an input pin's own terminal). See SimController.poked.
        if (showValues && sim !== undefined) {
          const poked = sim.poked?.(comp.id);
          if (poked !== undefined) {
            const vp = VALUE_PIN[comp.type];
            const bits = layout.pins.find((p) => p.name === vp)?.bitsize ?? 1;
            valueText = valueTextAtWidth(
              { v: poked, x: "", z: "" },
              readoutMode(bits, comp.attrs?.radix),
              bits,
            );
          }
        }
        // A register ALWAYS reads a value (UI_OVERHAUL §61): its stored value,
        // and zero when there is nothing live yet — an unwired `q`, or no run.
        // A register powers on at 0, so a lone register reads `0x00000000`
        // instead of the bare "REG" mark.
        if (valueText === null && showValues && comp.type === "mem.register") {
          const q = layout.pins.find((p) => p.name === "q");
          const bits = q?.bitsize ?? 1;
          valueText = valueTextAtWidth(
            { v: "0", x: "", z: "" },
            readoutMode(bits, comp.attrs?.radix),
            bits,
          );
        }
        if (valueText !== null && !isMemory) caption = valueText;
        // A pin with nothing to read yet shows a dash, not the word "PIN" (§99).
        else if (isPort) caption = "—";
        /** The value sits under a pin's IN/OUT tag; everywhere else it is centred. */
        const textY = isPort ? cy + 0.32 : cy;
        const textH = isPort ? layout.rect.h - 0.75 : layout.rect.h;
        // A RAM/ROM's ADDRESS also reads its driver before a run (UI_OVERHAUL
        // §48), and over a stale Z/X (§51).
        if (isMemory && addrText === null) {
          addrText = this.staticPinText(comp, "addr");
        }
        if (comp.name !== undefined && comp.name !== "") {
          const na = labelAnchor(layout.rect, comp.namePos ?? "N");
          renderer.drawText(na.x, na.y, comp.name, {
            color: mixHex(theme.textDim, theme.text, 0.35),
            size: 0.9,
            align: na.align,
            weight: 500,
          });
        }
        // Memory readouts (UI_OVERHAUL §46/§50): the type word plus Addr/Data,
        // stacked and centred in the same light style as the rest.
        if (isMemory) {
          const mc = layout.rect.x + layout.rect.w / 2;
          const mid = layout.rect.y + layout.rect.h / 2;
          const lines = [caption, `Addr: ${addrText ?? "—"}`, `Data: ${valueText ?? "—"}`];
          let cut = false;
          lines.forEach((line, i) => {
            const fit = fitValueLine(line, layout.rect.w, layout.rect.h, 0.9);
            if (!fit.full) cut = true;
            renderer.drawText(mc, mid + (i - 1) * 1.2, fit.text, {
              color: i === 0 ? mixHex(theme.textDim, theme.text, 0.35) : theme.text,
              size: fit.size,
              align: "center",
              font: i === 0 ? undefined : VALUE_FONT,
              weight: i === 0 ? 600 : 500,
            });
          });
          // Hover reveals the full Address/Data readouts (§56).
          if (cut) this.truncated.set(comp.id, lines.slice(1).join("   "));
        }
        // The comparator's operands are labelled A/B and its three outputs each
        // get their own relation symbol next to the pin (<, =, >) instead of one
        // centered mark (UI_OVERHAUL §31); a clock/idle probe draws its own
        // glyph instead of a type word, and a probe shows ONLY its live value
        // (§36).
        if (comp.type === "arith.comparator") {
          for (const p of layout.pins) {
            const label = COMPARATOR_PIN_LABELS[p.name];
            if (label === undefined) continue;
            // The label follows the pin onto whichever edge the part's rotation
            // put it (drawText centres on y, textBaseline: middle).
            const at = comparatorPinLabel(layout.rect, p);
            renderer.drawText(at.x, at.y, label.text, {
              color: theme.textDim,
              size: label.size,
              align: at.align,
            });
          }
        } else if (comp.type === "wiring.clock") {
          // The body already flips between the theme's strong and faint
          // "high" tint (computed above). Track the level so a flip can flash,
          // then draw the waveform on top in a contrasting colour (§96).
          const high = clockHigh;
          if (high !== null) {
            const prev = this.clockLevel.get(comp.id);
            if (prev !== undefined && prev !== high && overlay.now !== undefined) {
              this.clockChangedAt.set(comp.id, overlay.now);
            }
            this.clockLevel.set(comp.id, high);
          }
          const at = this.clockChangedAt.get(comp.id);
          if (at !== undefined && overlay.now !== undefined) {
            const k = 1 - (overlay.now - at) / 450;
            if (k > 0) {
              renderer.drawPath(
                rectPath(
                  layout.rect.x - 0.25,
                  layout.rect.y - 0.25,
                  layout.rect.w + 0.5,
                  layout.rect.h + 0.5,
                ),
                { stroke: theme.accent, lineWidth: 0.16, alpha: k },
              );
              renderer.flush();
            }
          }
          drawClockWave(
            renderer,
            layout.rect,
            high,
            high === null ? theme.textDim : clockColors(theme, high).wave,
          );
        } else if (comp.type === "wiring.probe" && valueText === null) {
          // The probe shows only its value; with nothing to read it stays bare
          // (the pointed shape already says "probe", UI_OVERHAUL §36).
        } else if (comp.type === "debug.breakpoint") {
          // A breakpoint reads out the condition it stops on, under its mark
          // (UI_OVERHAUL §90). Both lines are needed: the part is a plain box, so
          // unlike the probe's pointed shape there is nothing else saying what it
          // is — and unlike a constant's readout, this value is a *comparison*
          // rather than something the part carries.
          const lines = [caption, breakpointCondition(comp.attrs)];
          lines.forEach((lineText, i) => {
            const fit = fitValueLine(lineText, layout.rect.w, layout.rect.h, 0.85);
            if (!fit.full) this.truncated.set(comp.id, lineText);
            renderer.drawText(cx, cy + (i === 0 ? -0.55 : 0.55), fit.text, {
              color: i === 0 ? theme.textDim : theme.text,
              size: fit.size,
              align: "center",
            });
          });
        } else if (isMemory) {
          // RAM/ROM drew its stacked Addr/Data lines above.
        } else if (valueText !== null && !isMemory) {
          // A live (or static) value line: keep it readable and shorten with an
          // ellipsis when a wide readout (e.g. 32-bit binary) would overrun the
          // body — hovering then reveals the whole thing (UI_OVERHAUL §56).
          const line = fitValueLine(caption, layout.rect.w, textH, spec.markSize ?? 1.0);
          if (!line.full) this.truncated.set(comp.id, caption);
          // Set as data (§97): monospace, and a single bit in its state's
          // colour — a 1 lights up like a high wire.
          renderer.drawText(cx, textY, line.text, {
            color: valueColor(theme, caption, bodyFill),
            size: line.size,
            align: "center",
            font: VALUE_FONT,
            weight: 600,
          });
        } else if (caption !== "") {
          renderer.drawText(
            cx,
            textY,
            caption,
            // Type marks/symbols are sized to fit the body (§18).
            {
              color: mixHex(theme.textDim, theme.text, 0.35),
              size: fitTextSize(caption, layout.rect.w, textH, spec.markSize ?? 1.0),
              align: "center",
              weight: 600,
            },
          );
        }
        // Subcircuit instances: label each interface pin just inside the
        // box (inputs at the left edge, outputs at the right).
        if (comp.type === "subcircuit") {
          // Each side of the box gets half its width; a long pin name is
          // ellipsized so it cannot spill across the instance (UI §56).
          const labelSize = 0.7;
          const maxChars = Math.max(1, Math.floor((layout.rect.w / 2 - 0.9) / (labelSize * 0.62)));
          for (const p of layout.pins) {
            const left = p.kind === "in";
            renderer.drawText(
              left ? layout.rect.x + 0.5 : layout.rect.x + layout.rect.w - 0.5,
              p.y + 0.35,
              ellipsize(p.name, maxChars),
              { color: theme.textDim, size: labelSize, align: left ? "left" : "right" },
            );
          }
        }
      }
    }
    // A coincident pin can sit under an unconnected one; the top marker would
    // otherwise hide its live colour. `resolvePinMarks` lets touching markers
    // share the live state, so the contact never drops the signal preview.
    const marks = resolvePinMarks(pinMarks, (kind) =>
      kind === "out" ? outMark : kind === "in" ? inMark : theme.textDim,
    );
    for (const mark of marks) {
      if (mark.kind === "out") addDot(outDots, mark.color, mark.at);
      else if (mark.kind === "in") addDot(inDots, mark.color, mark.at);
      else addDot(otherDots, mark.color, mark.at);
    }
    renderer.flush();
    // Pin markers (UI_OVERHAUL §21): input pins are squares, output pins are
    // circles, and their colour now previews the live net state (the family
    // colour when there is nothing to read). §97: terminals read as hardware —
    // an input is a rounded square, an output a disc, ringed in the canvas
    // colour that seats them on the body's edge. (Zoomed far out, where a ring
    // is sub-pixel, the cheap square blits are kept.)
    if (camera.scale < 6) {
      for (const [color, dots] of inDots) renderer.drawDots(dots, PIN_R, color);
      for (const [color, dots] of otherDots) renderer.drawDots(dots, PIN_R, color);
      for (const [color, dots] of outDots) {
        for (const d of dots) {
          renderer.drawPath(circlePath(d.x, d.y, PIN_R), { fill: color });
        }
      }
      renderer.flush();
    } else {
      const ring = { stroke: theme.bg, lineWidth: 0.07 };
      const r = PIN_R * 1.05;
      const squares = (dots: Vec2[]): PathCmd[] =>
        dots.flatMap((d) => roundRectPath(d.x - r, d.y - r, 2 * r, 2 * r, r * 0.45));
      for (const [color, dots] of inDots) {
        const marks = squares(dots);
        renderer.drawPath(marks, { fill: color });
        renderer.drawPath(marks, ring);
      }
      for (const [color, dots] of otherDots) {
        const marks = squares(dots);
        renderer.drawPath(marks, { fill: color });
        renderer.drawPath(marks, ring);
      }
      for (const [color, dots] of outDots) {
        const marks = dots.flatMap((d) => circlePath(d.x, d.y, r * 1.08));
        renderer.drawPath(marks, { fill: color });
        renderer.drawPath(marks, ring);
      }
      renderer.flush();
    }

    // Tunnel local leads, over the body and both pin markers (see the note in
    // the components pass above). A wire that already touches the pin draws a
    // zero-length segment; the tag point is then the visible contact.
    if (this.tunnelLeads.length > 0) {
      for (const lead of this.tunnelLeads) {
        if (samePoint(lead.a, lead.b)) continue;
        // A tag point already exactly on its pin: no stem is needed (the spur
        // that keeps the wire polyline non-degenerate is hidden under the tag).
        if (samePoint(lead.a, lead.far)) continue;
        // Only the structural gap at the port is re-styled; once the lead is a
        // real run it is ordinary copper and keeps its state colour.
        if (Math.hypot(lead.b.x - lead.a.x, lead.b.y - lead.a.y) > 1.25) continue;
        // The stem is part of the PORT, not a signal run: draw it in the tag's
        // own neutral outline colour. State-colouring a half-cell structural
        // lead made an unknown net (or a fresh, unwired group) look like a red
        // X-marked break exactly where the tag should read as attached.
        const selected = selection.hasComponent(lead.comp);
        const stroke = selected ? theme.accent : mixHex(theme.bg, theme.textDim, 0.7);
        renderer.drawPath(polylinePath([lead.a, lead.b]), {
          stroke,
          lineWidth: WIRE_W,
        });
      }
      renderer.flush();
    }

    // Coincident, electrically-joined terminals: a junction collar around the
    // overlapping pin markers. The pin itself keeps its direction colour; the
    // ring is the "these are one node" cue for the hidden zero-length short.
    if (this.pinJunctions.length > 0) {
      for (const join of this.pinJunctions) {
        const r = PIN_R * 1.9;
        renderer.drawPath(circlePath(join.at.x, join.at.y, r), {
          stroke: theme.text,
          lineWidth: 0.1,
          alpha: 0.95,
        });
        if (join.count > 2) {
          renderer.drawPath(circlePath(join.at.x, join.at.y, r + 0.09), {
            stroke: theme.text,
            lineWidth: 0.06,
            alpha: 0.55,
          });
        }
      }
      renderer.flush();
    }

    // Dangling pins (computed in `sync`): a fast HARD blink in the warning
    // colour, so a forgotten input is unmissable. Steady while the canvas is
    // not animating, so it is never invisible.
    if (this.danglingPins.length > 0) {
      const t = overlay.now;
      if (t === undefined || Math.floor(t / 260) % 2 === 0) {
        renderer.drawDots(this.danglingPins, PIN_R * 1.35, theme.warning);
      }
    }

    // Tunnel width mismatch: the rest of the group is YELLOW context; the port
    // that actually disagrees is the RED flashing one below.
    if (this.tunnelWidthRest.size > 0) {
      for (const id of this.tunnelWidthRest) {
        const layout = this.layouts.get(id);
        if (layout === undefined || this.tunnelInvalid.has(id)) continue;
        const r = layout.rect;
        renderer.drawPath(roundRectPath(r.x - 0.12, r.y - 0.12, r.w + 0.24, r.h + 0.24, 0.4), {
          stroke: theme.warning,
          lineWidth: 0.12,
          alpha: 0.9,
        });
      }
      renderer.flush();
    }

    // Invalid tunnel ports/groups blink like an unconnected pin: a hard ring
    // plus a small "!" badge. Steady when the canvas is not animating. A width
    // offender gets its "!" at the local connection point; other tunnel errors
    // keep the body-corner badge.
    if (this.tunnelInvalid.size > 0) {
      const t = overlay.now;
      if (t === undefined || Math.floor(t / 300) % 2 === 0) {
        for (const id of this.tunnelInvalid) {
          const layout = this.layouts.get(id);
          if (layout === undefined) continue;
          const r = layout.rect;
          renderer.drawPath(roundRectPath(r.x - 0.12, r.y - 0.12, r.w + 0.24, r.h + 0.24, 0.4), {
            stroke: theme.wire.x,
            lineWidth: 0.16,
          });
          const local = this.tunnelWidthBad.has(id)
            ? layout.pins.find((p) => p.name === "local")
            : undefined;
          const bx = local !== undefined ? local.x : r.x + r.w + 0.15;
          const by = local !== undefined ? local.y - 0.55 : r.y - 0.15;
          renderer.drawPath(circlePath(bx, by, 0.38), {
            fill: theme.wire.x,
            stroke: theme.panel,
            lineWidth: 0.07,
          });
          renderer.drawText(bx, by, "!", {
            color: theme.bg,
            size: 0.75,
            align: "center",
            weight: 700,
          });
        }
      }
    }

    // “Show other end” (Inspector tunnel width warning): a flashing ring and
    // pin name on the connected comparator/register pin.
    if (overlay.pinSpotlight !== null && overlay.pinSpotlight !== undefined) {
      const spot = overlay.pinSpotlight;
      const pin = this.layouts.get(spot.compId)?.pins.find((p) => p.name === spot.pin);
      if (pin !== undefined) {
        const t = overlay.now;
        const on = t === undefined ? true : Math.floor(t / 120) % 2 === 0;
        renderer.drawPath(circlePath(pin.x, pin.y, PIN_R * (on ? 2.2 : 1.7)), {
          stroke: theme.accent,
          lineWidth: 0.16,
          alpha: on ? 1 : 0.35,
        });
        renderer.drawText(pin.x, pin.y - 1.15, pin.name, {
          color: theme.accent,
          size: 0.72,
          align: "center",
        });
        renderer.flush();
      }
    }

    // Junction dots. Generated tunnel joins are part of the hidden net-side
    // wiring: their dot must hide with the wire, otherwise the hub leaks back
    // onto the sheet as a lone square.
    renderer.drawDots(
      this.junctionDots
        .filter((d) => !this.generatedWires.has(d.wire) || revealedGenerated.has(d.wire))
        .map((d) => d.at),
      PIN_R * 1.1,
      theme.wire.disconnected,
    );

    // Free (dangling) wire ends: a small X marks an electrically open stop, so a
    // hanging wire is never mistaken for a connected one.
    if (this.freeEnds.length > 0) {
      const r = PIN_R * 1.15;
      const crosses: PathCmd[] = this.freeEnds.flatMap(({ at: p }) => [
        { t: "M", x: p.x - r, y: p.y - r },
        { t: "L", x: p.x + r, y: p.y + r },
        { t: "M", x: p.x - r, y: p.y + r },
        { t: "L", x: p.x + r, y: p.y - r },
      ]);
      renderer.drawPath(crosses, { stroke: theme.warning, lineWidth: 0.16 });
    }

    // Handles on selected wires: a dot on every interior bend (drag the corner)
    // AND a smaller dot at each drawn segment's midpoint, because a segment can
    // be slid perpendicular by its middle too, not only by a corner (§65).
    if (selection.wires.size > 0) {
      const corners: Vec2[] = [];
      const mids: Vec2[] = [];
      for (const i of selection.wires) {
        const pts = this.wires[i]?.points;
        if (pts === undefined) continue;
        for (let k = 1; k + 1 < pts.length; k++) corners.push(p2v(pts[k]));
        for (let s = 0; s + 1 < pts.length; s++) {
          mids.push({
            x: (pts[s][0] + pts[s + 1][0]) / 2,
            y: (pts[s][1] + pts[s + 1][1]) / 2,
          });
        }
      }
      if (mids.length > 0) renderer.drawDots(mids, PIN_R * 0.55, theme.accent);
      if (corners.length > 0) renderer.drawDots(corners, PIN_R * 0.8, theme.accent);
    }

    // Version-history preview (§76): outline the parts the previewed version
    // adds or changes. A pass of its own over the layout rects, so it covers
    // every part shape including the special-cased ones above, and outside the
    // body so it reads as an annotation rather than a selection.
    const changedIds = overlay.changedIds ?? null;
    if (changedIds !== null && changedIds.size > 0) {
      for (const comp of this.components) {
        if (!changedIds.has(comp.id)) continue;
        const layout = this.layouts.get(comp.id);
        if (layout === undefined || !rectIntersects(layout.rect, visible)) continue;
        const r = layout.rect;
        renderer.drawPath(rectPath(r.x - 0.28, r.y - 0.28, r.w + 0.56, r.h + 0.56), {
          stroke: theme.accent,
          lineWidth: 0.1,
        });
      }
      renderer.flush();
    }

    // Floating rotate button above the component selection (hidden while
    // wiring/placing, when a click on it would be ambiguous).
    if (overlay.wireInProgress === null && overlay.placing === null) {
      const btn = this.rotateButtonFor(selection.components);
      if (btn !== null) {
        renderer.drawPath(circlePath(btn.center.x, btn.center.y, btn.r), { fill: theme.panel });
        renderer.drawPath(circlePath(btn.center.x, btn.center.y, btn.r), {
          stroke: theme.accent,
          lineWidth: 0.12,
        });
        renderer.drawText(btn.center.x, btn.center.y + 0.04, "↻", {
          color: theme.accent,
          size: btn.r * 1.3,
          align: "center",
        });
        renderer.flush();
      }
    }

    // Gate input bubble hint (UI_OVERHAUL §103): ring the zone a click would
    // toggle, so the target is visible even before a bubble exists.
    if (overlay.bubbleHover != null) {
      const b = overlay.bubbleHover;
      renderer.drawPath(circlePath(b.x, b.y, BUBBLE_R + 0.12), {
        stroke: theme.accent,
        lineWidth: 0.1,
      });
      renderer.flush();
    }

    // Propagation pulses (U7): a dot traveling each changed wire.
    if (sim?.pulses != null && sim.pulses.length > 0) {
      for (const pulse of sim.pulses) {
        const w = this.wires[pulse.wireIdx];
        if (w === undefined) continue;
        const p = pointAlong(w.points, pulse.phase);
        renderer.drawPath(circlePath(p.x, p.y, PIN_R * 1.3), { fill: theme.accent });
      }
      renderer.flush();
    }

    // Observed critical path (U7): accent route through the path's
    // components in order, each ringed.
    if (sim?.path != null && sim.path.length > 0) {
      const centers = sim.path
        .map((id) => this.layouts.get(id))
        .filter((l): l is CompLayout => l !== undefined)
        .map((l) => ({ x: l.rect.x + l.rect.w / 2, y: l.rect.y + l.rect.h / 2 }));
      const routeCmds = roundedPath(centers, 0.4);
      if (centers.length > 1) {
        renderer.drawPath(routeCmds, {
          stroke: theme.accent,
          lineWidth: WIRE_W * 1.6,
        });
      }
      for (const c of centers) {
        renderer.drawPath(circlePath(c.x, c.y, 0.5), { stroke: theme.accent, lineWidth: 0.18 });
      }
      // Flow bubbles: the Timing table's replay. A short train of dots travels
      // driver→endpoint along the same route, so the path reads as electricity
      // flowing rather than a static line.
      if (sim.pathFlow != null && centers.length > 1) {
        const points = flattenPath(routeCmds);
        const phase = sim.pathFlow;
        for (let i = 0; i < 4; i++) {
          // Trail only *behind* the head within the current pass. Wrapping a
          // trailing dot to the end of the route made the head at the source
          // appear to jump back at every loop.
          const t = phase - i * 0.045;
          if (t < 0) break;
          const p = pointAlong(points, t);
          renderer.drawPath(circlePath(p.x, p.y, 0.34 - i * 0.05), {
            fill: theme.accent,
            alpha: 1 - i * 0.2,
          });
        }
        // A soft head glow makes the leading dot pop.
        const head = pointAlong(points, phase);
        renderer.drawPath(circlePath(head.x, head.y, 0.62), {
          fill: theme.accent,
          alpha: 0.22,
        });
      }
      renderer.flush();
    }

    // Halt marker (U5): ring the offending component in the error color.
    if (sim?.haltCompId != null) {
      const layout = this.layouts.get(sim.haltCompId);
      if (layout !== undefined) {
        const pad = 0.6;
        renderer.drawPath(
          roundedPath(
            [
              { x: layout.rect.x - pad, y: layout.rect.y - pad },
              { x: layout.rect.x + layout.rect.w + pad, y: layout.rect.y - pad },
              { x: layout.rect.x + layout.rect.w + pad, y: layout.rect.y + layout.rect.h + pad },
              { x: layout.rect.x - pad, y: layout.rect.y + layout.rect.h + pad },
              { x: layout.rect.x - pad, y: layout.rect.y - pad },
            ],
            0.5,
          ),
          { stroke: theme.wire.x, lineWidth: 0.22 },
        );
        renderer.flush();
      }
    }

    // Tunnel tags (UI_OVERHAUL §91). Drawn here, over the parts, because a tag is a
    // marker ON the drawing rather than part of it — CircuitSim CE drew its `Tunnel`
    // component on top for the same reason. A tag names a wire end (the route itself
    // is hidden, §87); every tag sharing a lit name lights up together, so *showing
    // the tunnel* means seeing both ends at once rather than following an invisible
    // line. `inspected` is the hovered or selected tunnel, `litNames` its namesakes.
    for (const i of wireIds) {
      const wire = this.wires[i];
      const name = wire?.name ?? "";
      if (name === "" || wire === undefined) continue;
      const strong = inspected.has(i);
      const lit = strong || litNames.has(name);
      const w =
        this.tagWidths.get(name) ?? tagWidth(name, (t) => renderer.measureText(t, TAG_TEXT));
      this.tagWidths.set(name, w);
      for (const site of tunnelTagSites(wire, (c, p) => this.outwardOf(c, p))) {
        renderer.drawPath(tunnelTagPath(site.at, site.dir, w), {
          fill: strong ? "rgba(91,141,239,0.22)" : theme.panel,
          stroke: lit ? theme.accent : theme.panelBorder,
          lineWidth: lit ? 0.12 : 0.08,
        });
        const text = tunnelTagTextAt(site.at, site.dir, w);
        renderer.drawText(text.x, text.y, name, {
          color: lit ? theme.accent : theme.textDim,
          size: TAG_TEXT,
          align: "center",
        });
      }
    }
    renderer.flush();

    // Tool ghosts.
    if (overlay.wireInProgress !== null && overlay.wireInProgress.length >= 2) {
      renderer.drawPath(roundedPath(overlay.wireInProgress, WIRE_RADIUS), {
        stroke: theme.accent,
        lineWidth: WIRE_W,
      });
      renderer.flush();
    }
    if (overlay.pasting !== null) {
      // The copied group's own wires, then its parts over them — the same layer
      // order the real document uses.
      for (const w of overlay.pasting.wires) {
        if (w.points.length < 2) continue;
        renderer.drawPath(
          roundedPath(
            w.points.map(([x, y]) => ({ x, y })),
            WIRE_RADIUS,
          ),
          { stroke: theme.accent, lineWidth: WIRE_W },
        );
      }
      renderer.flush();
      for (const comp of overlay.pasting.components) {
        drawGhostComponent(renderer, theme, comp, this.circuits);
      }
    }
    if (overlay.placing !== null) {
      const ghost: CsxComponent = {
        id: "$ghost",
        type: overlay.placing.type,
        pos: [overlay.placing.pos.x, overlay.placing.pos.y],
        rot: overlay.placing.rot ?? "E",
        ...(overlay.placing.attrs !== undefined && { attrs: overlay.placing.attrs }),
      };
      drawGhostComponent(renderer, theme, ghost, this.circuits);
    }
    if (overlay.boxRect !== null) {
      const r = overlay.boxRect;
      renderer.drawPath(rectPath(r.x, r.y, r.w, r.h), { fill: "rgba(91,141,239,0.15)" });
      renderer.drawPath(rectPath(r.x, r.y, r.w, r.h), { stroke: theme.accent, lineWidth: 0.08 });
      renderer.flush();
    }

    // A width mismatch is an ERROR, not just a blink (UI_OVERHAUL §17). A steady
    // badge above the offending net names it while the wire itself flashes; the
    // hover card (and the Inspector) carry the sentence. Drawing the badge
    // regardless of `overlay.now` keeps it visible when animation is off.
    const mismatchWarnings = this.warnings.filter(
      (w) => w.kind === "width-mismatch" && w.tunnel !== true,
    );
    if (mismatchWarnings.length > 0) {
      const badgeR = 0.5;
      const badges: PathCmd[] = [];
      for (const w of mismatchWarnings) {
        const bx = w.at.x;
        const by = w.at.y - 1.05;
        // A short stem ties the badge to the wire, so it cannot read as a part.
        renderer.drawPath(
          polylinePath([
            { x: bx, y: w.at.y },
            { x: bx, y: by + badgeR },
          ]),
          { stroke: theme.wire.x, lineWidth: 0.12 },
        );
        badges.push(...circlePath(bx, by, badgeR));
      }
      renderer.drawPath(badges, { fill: theme.wire.x, stroke: theme.panel, lineWidth: 0.08 });
      renderer.flush();
      for (const w of mismatchWarnings) {
        renderer.drawText(w.at.x, w.at.y - 1.05, "!", {
          color: theme.bg,
          size: 0.9,
          align: "center",
          weight: 700,
        });
      }
      renderer.flush();
    }

    // Hover feedback: ordinary pins/components as before, plus the diagnostic
    // under the pointer (4.2) — a width mismatch, a dangling input, or a hanging
    // wire end explains itself instead of only blinking.
    const hit = overlay.hoverHit;
    const warning = overlay.warning ?? null;
    const pinWarning =
      hit?.kind === "pin" &&
      warning !== null &&
      warning.kind === "dangling-pin" &&
      warning.compId === hit.compId &&
      warning.pin === hit.pin
        ? warning
        : null;
    if (hit?.kind === "pin") {
      // Accent ring + one concise line: the pin's friendly name (the
      // comparator's lt/eq/gt read as words, §33), plus its width only when it
      // is wider than a single bit (§29). A dangling pin appends the reason.
      renderer.drawDots([hit.pos], PIN_R * 1.5, theme.accent);
      const spec = this.layouts.get(hit.compId)?.pins.find((p) => p.name === hit.pin);
      const bits = spec !== undefined && spec.bitsize > 1 ? ` · ${spec.bitsize}b` : "";
      const lines = [`${pinDisplayName(hit.pin)}${bits}`];
      if (pinWarning !== null) lines.push(...wrapCardText(`⚠ ${pinWarning.message}`));
      drawCard(renderer, theme, { x: hit.pos.x + 0.6, y: hit.pos.y - 1.0 }, lines);
    } else if (hit?.kind === "wire" && overlay.wireInProgress !== null) {
      // junction-on-drop preview (only while routing a wire)
      renderer.drawDots([hit.point], PIN_R * 1.3, theme.accent);
    } else if (hit?.kind === "component") {
      // A readout that had to be shortened on the body shows its full value
      // above the part on hover (UI_OVERHAUL §56), plus any dangling-input
      // count so the part itself explains its warning.
      const full = this.truncated.get(hit.compId);
      const layout = this.layouts.get(hit.compId);
      const lines: string[] = full !== undefined ? [full] : [];
      const compWarnings = this.warningsForComponent(hit.compId).filter(
        (w) => w.kind === "dangling-pin",
      );
      if (compWarnings.length > 0) {
        const names = compWarnings.map((w) => pinDisplayName(w.pin ?? "")).join(", ");
        const noun = compWarnings.length === 1 ? "input" : "inputs";
        lines.push(`⚠ ${compWarnings.length} unconnected ${noun}: ${names}`);
      }
      if (lines.length > 0 && layout !== undefined) {
        drawCard(renderer, theme, { x: layout.rect.x, y: layout.rect.y - 1.5 }, lines);
      }
    }
    if (warning !== null && pinWarning === null) {
      drawCard(
        renderer,
        theme,
        { x: warning.at.x + 0.7, y: warning.at.y - 1.6 },
        wrapCardText(warning.message),
      );
    }

    // Wire info card (shift+click): the value on the wire, read to the NET's own
    // width, in the base the card is cycling (UI_OVERHAUL §56). Needs a loaded sim.
    if (overlay.wireInfo !== null) {
      const val = sim?.valueForWire(overlay.wireInfo.wireIdx);
      const netId = this.nets.wireToNet.get(overlay.wireInfo.wireIdx);
      const net = netId !== undefined ? this.nets.nets[netId] : undefined;
      const bits = inferNetBits(net, this.layouts).bits;
      drawCard(
        renderer,
        theme,
        { x: overlay.wireInfo.pos.x + 0.7, y: overlay.wireInfo.pos.y - 1.6 },
        valueCardLines(val, overlay.wireInfo.mode, bits),
      );
    }

    // A selected target the user has panned off-screen: a small arrow at the
    // viewport edge points toward it, so "Fix" (or a manual selection) never
    // silently points at nothing.
    this.drawOffscreenSelection(renderer, theme, camera, view, selection);
  }

  /** Edge arrows for selected wires/components outside the visible world rect. */
  private drawOffscreenSelection(
    renderer: Renderer,
    theme: Theme,
    camera: Camera,
    view: ViewSize,
    selection: SelectionModel,
  ): void {
    const visible = camera.visibleWorldRect(view);
    const px = 1 / camera.scale;
    const inset = 14 * px;
    const targets: Vec2[] = [];
    for (const i of selection.wires) {
      const wire = this.wires[i];
      if (wire === undefined || wire.points.length === 0) continue;
      const mid = wire.points[Math.floor(wire.points.length / 2)];
      targets.push(p2v(mid));
    }
    for (const id of selection.components) {
      const layout = this.layouts.get(id);
      if (layout === undefined) continue;
      targets.push({
        x: layout.rect.x + layout.rect.w / 2,
        y: layout.rect.y + layout.rect.h / 2,
      });
    }
    let drew = false;
    for (const target of targets) {
      if (
        target.x >= visible.x &&
        target.x <= visible.x + visible.w &&
        target.y >= visible.y &&
        target.y <= visible.y + visible.h
      ) {
        continue;
      }
      const cx = Math.max(visible.x + inset, Math.min(visible.x + visible.w - inset, target.x));
      const cy = Math.max(visible.y + inset, Math.min(visible.y + visible.h - inset, target.y));
      const dx = target.x - cx;
      const dy = target.y - cy;
      const len = Math.hypot(dx, dy);
      if (len < 1e-9) continue;
      const ux = dx / len;
      const uy = dy / len;
      const tip = { x: cx + ux * 11 * px, y: cy + uy * 11 * px };
      const base = { x: cx - ux * 4 * px, y: cy - uy * 4 * px };
      const half = 6 * px;
      const cmds: PathCmd[] = [
        { t: "M", x: tip.x, y: tip.y },
        { t: "L", x: base.x - uy * half, y: base.y + ux * half },
        { t: "L", x: base.x + uy * half, y: base.y - ux * half },
        { t: "Z" },
      ];
      renderer.drawPath(cmds, { fill: theme.accent, stroke: theme.accent, lineWidth: 1 * px });
      drew = true;
    }
    if (drew) renderer.flush();
  }
}

/** Small floating card (tooltip / info popup) drawn near a world point. */
function drawCard(renderer: Renderer, theme: Theme, pos: Vec2, lines: string[]): void {
  const size = 0.8;
  const lineH = 1.1;
  const padX = 0.45;
  const padY = 0.32;
  const w = Math.max(...lines.map((l) => l.length)) * size * 0.62 + 2 * padX;
  const h = lines.length * lineH + 2 * padY;
  renderer.drawPath(rectPath(pos.x, pos.y, w, h), { fill: theme.panel });
  renderer.drawPath(rectPath(pos.x, pos.y, w, h), { stroke: theme.panelBorder, lineWidth: 0.08 });
  renderer.flush();
  lines.forEach((line, i) => {
    renderer.drawText(pos.x + padX, pos.y + padY + lineH * (i + 0.5), line, {
      color: i === 0 ? theme.text : theme.textDim,
      size,
      align: "left",
    });
  });
  renderer.flush();
}

/** Every pin on a net, with its declared width (for a diagnostic's details). */
function netPinWidths(net: NetInfo, layouts: ReadonlyMap<string, CompLayout>): WarningPin[] {
  const out: WarningPin[] = [];
  for (const key of net.pins) {
    const [compId, pin] = key.split(":");
    const layoutPin = layouts.get(compId)?.pins.find((p) => p.name === pin);
    if (layoutPin !== undefined) {
      out.push({ compId, pin, bits: layoutPin.bitsize, kind: layoutPin.kind });
    }
  }
  return out.sort((a, b) => a.bits - b.bits || a.pin.localeCompare(b.pin));
}

/** Infer a net's bit width from the pin metadata of its member components. */
function inferNetBits(
  net: NetInfo | undefined,
  layouts: ReadonlyMap<string, CompLayout>,
): { bits: number | null; conflict: number[] } {
  if (net === undefined) return { bits: null, conflict: [] };
  const sizes = new Set<number>();
  for (const key of net.pins) {
    const [compId, pinName] = key.split(":");
    const pin = layouts.get(compId)?.pins.find((p) => p.name === pinName);
    if (pin !== undefined) sizes.add(pin.bitsize);
  }
  const arr = [...sizes].sort((a, b) => a - b);
  return arr.length <= 1 ? { bits: arr[0] ?? null, conflict: [] } : { bits: null, conflict: arr };
}

function p2v(p: [number, number]): Vec2 {
  return { x: p[0], y: p[1] };
}

function samePoint(a: Vec2, b: Vec2): boolean {
  return Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9;
}

/**
 * Strict-interior crossing of two axis-aligned segments, if any. `axis` is
 * the axis of the second segment (the wire that will hop: horizontal wires
 * bump up, vertical wires bump right). Parallel, degenerate (legacy
 * diagonal) and endpoint-touching configurations return null.
 */
function crossingPoint(a: Vec2, b: Vec2, c: Vec2, d: Vec2): { at: Vec2; axis: "h" | "v" } | null {
  const EPS = 1e-6;
  const abH = Math.abs(a.y - b.y) < 1e-9;
  const abV = Math.abs(a.x - b.x) < 1e-9;
  const cdH = Math.abs(c.y - d.y) < 1e-9;
  const cdV = Math.abs(c.x - d.x) < 1e-9;
  if (abH && cdV) {
    const x = c.x;
    const y = a.y;
    const inA = x > Math.min(a.x, b.x) + EPS && x < Math.max(a.x, b.x) - EPS;
    const inC = y > Math.min(c.y, d.y) + EPS && y < Math.max(c.y, d.y) - EPS;
    return inA && inC ? { at: { x, y }, axis: "v" } : null;
  }
  if (abV && cdH) {
    const x = a.x;
    const y = c.y;
    const inA = y > Math.min(a.y, b.y) + EPS && y < Math.max(a.y, b.y) - EPS;
    const inC = x > Math.min(c.x, d.x) + EPS && x < Math.max(c.x, d.x) - EPS;
    return inA && inC ? { at: { x, y }, axis: "h" } : null;
  }
  return null;
}

/** Rotate one point about a center (same convention as layout.ts). */
function rotPt(x: number, y: number, cx: number, cy: number, rot: "N" | "E" | "S" | "W"): Vec2 {
  const ox = x - cx;
  const oy = y - cy;
  switch (rot) {
    case "E":
      return { x, y };
    case "S":
      return { x: cx - oy, y: cy + ox };
    case "W":
      return { x: cx - ox, y: cy - oy };
    case "N":
      return { x: cx + oy, y: cy - ox };
  }
}

function pointRect(p: Vec2): Rect {
  return { x: p.x, y: p.y, w: 0, h: 0 };
}

function nearestOnSegment(p: Vec2, a: Vec2, b: Vec2): Vec2 {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const lenSq = abx * abx + aby * aby;
  if (lenSq === 0) return a;
  let t = ((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return { x: a.x + t * abx, y: a.y + t * aby };
}

function computeBounds(rects: Rect[], wires: CsxWire[]): Rect {
  // Empty circuit: start at the origin, not some arbitrary offset.
  if (rects.length === 0 && wires.length === 0) return { x: -25, y: -18, w: 50, h: 36 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  for (const w of wires) {
    const b = pointsBounds(w.points.map(p2v));
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  const pad = 20;
  return { x: minX - pad, y: minY - pad, w: maxX - minX + 2 * pad, h: maxY - minY + 2 * pad };
}
