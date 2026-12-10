import type { WireState } from "./renderer";

/**
 * Optional non-colour encoding for wire states (Settings → Canvas).
 *
 * The palette already carries meaning — low grey, high green, Z blue, X red —
 * but students with colour-vision differences cannot rely on the hue alone.
 * These dash patterns keep every state distinguishable in monochrome:
 *
 *   low  ........  dotted
 *   high ────────  solid
 *   Z    ─ ─ ─ ─  dashed
 *   X    ─ · ─ ·  dash-dot
 *
 * `null` means "draw the normal solid stroke". Units are world grid units, so
 * the pattern scales with zoom just like the wire itself.
 */
export const WIRE_STATE_DASH: Readonly<Record<WireState, readonly number[] | null>> = {
  low: [0.14, 0.22],
  high: null,
  z: [0.55, 0.35],
  x: [0.7, 0.2, 0.12, 0.2],
  disconnected: [0.14, 0.22],
};

export function wireStateDash(state: WireState): readonly number[] | null {
  return WIRE_STATE_DASH[state];
}
