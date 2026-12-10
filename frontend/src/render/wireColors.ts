/**
 * Wire-colour ownership (UI_OVERHAUL §12).
 *
 * A custom wire colour is an IDENTITY ("this is the data bus"), while the
 * renderer also owns a small palette of MEANING, matching old CircuitSim:
 * red for a contended/X net, amber/yellow for a warning, blue for Z
 * (floating), green for high, grey for low, plus the violation orange. A
 * custom colour that happens to land on one of those hues therefore reads as
 * a state it does not have. The UI offers only the identity hues
 * (cyan/purple/pink); files that already carry a reserved colour still render
 * it, but it blinks so it cannot be mistaken for a diagnostic — and the
 * Inspector tells the user to pick another.
 *
 * The test is hue-family based, not an exact hex list: a hand-authored
 * `#ff0000` or an old preset from another theme must be caught too.
 */

/** Identity colours offered by the Inspector — never a state/error hue. */
export const WIRE_COLOR_PRESETS = ["#4dd0e1", "#b478e6", "#f368a0"] as const;

export type WireColorRole = "danger" | "warning" | "high" | "z" | "low" | null;

function rgbOf(hex: string): [number, number, number] | null {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (match === null) return null;
  const n = Number.parseInt(match[1], 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** Hue in degrees (0–360), saturation/lightness in 0–1. */
function hslOf(hex: string): { h: number; s: number; l: number } | null {
  const rgb = rgbOf(hex);
  if (rgb === null) return null;
  const [r, g, b] = rgb.map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s, l };
}

/**
 * The semantic family a wire colour collides with, or null when it is a safe
 * identity colour. Cyan (≈180–200°) and purple/pink (≈265–345°) are the
 * identity gaps; everything else is reserved.
 */
export function wireColorRole(color: string): WireColorRole {
  const hsl = hslOf(color);
  if (hsl === null) return null;
  const { h, s, l } = hsl;
  // Grey/near-black/near-white collide with the low distance and Z/idle marks.
  if (s < 0.2 || l < 0.08 || l > 0.96) return "low";
  if (h < 18 || h >= 345) return "danger";
  if (h < 70) return "warning";
  if (h < 175) return "high";
  if (h < 200) return null; // cyan — identity
  if (h < 265) return "z";
  return null; // purple / pink — identity
}

/** True when this custom colour is reserved for a state/diagnostic. */
export function isReservedWireColor(color: string): boolean {
  return wireColorRole(color) !== null;
}
