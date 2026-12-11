/**
 * Interface preferences (per-user, per-machine localStorage) that are not
 * theme data: booleans, numeric seeds/speeds, and the startup update check
 * (DESIGN.md §9). Missing/corrupt/unreadable storage falls back to the default;
 * writes are best-effort (private mode, quota).
 */

export const PREF_PULSES = "csx.pulses";
export const PREF_UPDATE_CHECK = "csx.updateCheck";
/** Clock times in 24-hour form (default) or `h:MM AM/PM`. */
export const PREF_TIME_24H = "csx.time24h";
/**
 * Canvas grid overlay (UI_OVERHAUL §15) — off by default.
 */
export const PREF_GRID = "csx.grid";
/**
 * Classic canvas navigation: two-finger/plain wheel scrolling pans, while
 * pinch (or Ctrl+wheel) zooms — the legacy CircuitSim default. On by default;
 * turn it off to make the wheel always zoom.
 */
export const PREF_CLASSIC_NAV = "csx.classicNav";
/** Flip both touchpad scroll axes (classic navigation only). */
export const PREF_INVERT_TOUCHPAD = "csx.invertTouchpad";
/** Flip the zoom direction for pinch / Ctrl+scroll. */
export const PREF_INVERT_ZOOM = "csx.invertZoom";
/** Colorblind-friendly dashed/dotted patterns for wire states. */
export const PREF_WIRE_PATTERNS = "csx.wirePatterns";
/** Signal-pulse animation speed, as a percentage (100 = normal). */
export const PREF_PULSE_SPEED = "csx.pulseSpeed";

/** Autosave: crash-recovery copy + (named docs) periodic file write. */
export const PREF_AUTOSAVE = "csx.autosave";
/** Autosave also rewrites the real `.csx` (named documents only). */
export const PREF_AUTOSAVE_FILE = "csx.autosave.file";
/** Live value readouts on parts (UI_OVERHAUL §25) — on by default. */
export const PREF_SHOW_VALUES = "csx.showValues";
/** Reveal generated tunnel net-side wiring (View ▸ Show tunnel wiring). */
export const PREF_TUNNEL_WIRING = "csx.tunnelWiring";
/** Frame-rate overlay in the canvas corner —
 *  off by default. */
export const PREF_SHOW_PERF = "csx.showPerf";
/** Bit width seeded on newly placed parts. */
export const PREF_DEFAULT_BITS = "csx.defaultBits";
/** Gate input count seeded on newly placed gates. */
export const PREF_DEFAULT_INPUTS = "csx.defaultInputs";
/** Pause on the first read of an unknown value (DESIGN.md §4.1) — off by default: the run
 * carries on and the `X` shows up where it is used. The editor's "stop and ask". */
export const PREF_PAUSE_ON_UNKNOWN = "csx.pauseOnUnknown";
/** Where the transport speed slider starts (exponent: hz = 10^(exp/10)). */
export const PREF_DEFAULT_HZ = "csx.defaultHz";

export function loadBoolPref(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    if (v === "1") return true;
    if (v === "0") return false;
    return fallback; // missing or unreadable value — stay silent
  } catch {
    return fallback; // no localStorage (headless/test)
  }
}

export function saveBoolPref(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    /* preference is best-effort */
  }
}

/** Integer preference; missing/corrupt/unreadable → the fallback. */
export function loadNumPref(key: string, fallback: number): number {
  try {
    const v = localStorage.getItem(key);
    if (v === null) return fallback;
    const n = Number(v);
    return Number.isInteger(n) ? n : fallback;
  } catch {
    return fallback;
  }
}

/** Integer preference clamped to an inclusive range; corrupt/out-of-range →
 *  the closest bound. Numeric prefs feed layout and animation, so an arbitrary
 *  stored value must not create zeros, infinities, or absurd part widths. */
export function loadBoundedNumPref(
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = loadNumPref(key, fallback);
  return Math.min(max, Math.max(min, n));
}

export function saveNumPref(key: string, value: number): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* preference is best-effort */
  }
}
