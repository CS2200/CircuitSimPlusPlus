import { useCallback, useEffect, useMemo, useState } from "react";
import { getCore } from "./ipc";
import {
  loadBoolPref,
  loadBoundedNumPref,
  saveBoolPref,
  saveNumPref,
  PREF_AUTOSAVE,
  PREF_AUTOSAVE_FILE,
  PREF_CLASSIC_NAV,
  PREF_DEFAULT_BITS,
  PREF_DEFAULT_HZ,
  PREF_DEFAULT_INPUTS,
  PREF_GRID,
  PREF_INVERT_TOUCHPAD,
  PREF_INVERT_ZOOM,
  PREF_PAUSE_ON_UNKNOWN,
  PREF_PULSES,
  PREF_PULSE_SPEED,
  PREF_SHOW_PERF,
  PREF_SHOW_VALUES,
  PREF_TIME_24H,
  PREF_TUNNEL_WIRING,
  PREF_UPDATE_CHECK,
  PREF_WIRE_PATTERNS,
} from "./prefs";
import {
  DEFAULT_ACCENT,
  DEFAULT_THEME,
  loadAccentPref,
  loadThemePref,
  saveAccentPref,
  saveThemePref,
  type AccentId,
  type ThemeId,
} from "./theme";

/**
 * The per-machine Settings/Appearance state (UI_OVERHAUL §2/§25). One object
 * keeps load, persistence and "Reset to defaults" in a single place; App and
 * the Settings dialog share the same `SettingsValues` shape, so the dialog can
 * apply a field generically.
 */
export interface SettingsValues {
  theme: ThemeId;
  accent: AccentId;
  /** Canvas signal-pulse animation. */
  pulsesOn: boolean;
  /** Pulse speed as a percentage (100 = normal). */
  pulseSpeed: number;
  gridOn: boolean;
  /** Colorblind-friendly dash patterns for wire states. */
  wirePatterns: boolean;
  /** Reveal the generated net-side wiring of every tunnel group. */
  showTunnelWiring: boolean;
  /** Classic navigation: scroll pans, pinch/Ctrl+scroll zooms. */
  classicNav: boolean;
  /** Flip both trackpad pan axes (classic navigation only). */
  invertTouchpad: boolean;
  /** Flip the pinch / Ctrl+scroll zoom direction. */
  invertZoom: boolean;
  /** Timestamps: 24-hour (default) or `h:MM AM/PM`. */
  time24h: boolean;
  showValues: boolean;
  showPerf: boolean;
  /** Bit width seeded on newly placed parts. */
  defaultBits: number;
  /** Gate input count seeded on newly placed gates. */
  defaultInputs: number;
  /** Pause the run when a component reads an unknown/floating value. */
  pauseOnUnknown: boolean;
  /** Default clock-speed exponent (hz = 10^(exp/10)). */
  defaultHz: number;
  updateCheckOn: boolean;
  /** Crash-recovery copy + (named docs) periodic file write. */
  autosaveOn: boolean;
  /** Autosave rewrites the real `.csx` for named documents. */
  autosaveFileOn: boolean;
}

const DEFAULTS: SettingsValues = {
  theme: DEFAULT_THEME,
  accent: DEFAULT_ACCENT,
  pulsesOn: true,
  pulseSpeed: 100,
  gridOn: false,
  wirePatterns: false,
  showTunnelWiring: false,
  classicNav: true,
  invertTouchpad: false,
  invertZoom: false,
  time24h: true,
  showValues: true,
  showPerf: false,
  defaultBits: 1,
  defaultInputs: 2,
  pauseOnUnknown: false,
  defaultHz: 10,
  updateCheckOn: true,
  autosaveOn: true,
  autosaveFileOn: true,
};

function initialSettings(): SettingsValues {
  return {
    ...DEFAULTS,
    theme: loadThemePref(),
    accent: loadAccentPref(),
    pulsesOn: loadBoolPref(PREF_PULSES, DEFAULTS.pulsesOn),
    // Numeric seeds feed layout/animation: clamp a corrupt stored value so it
    // cannot freeze pulses, blank the clock select, or place absurd widths.
    pulseSpeed: loadBoundedNumPref(PREF_PULSE_SPEED, DEFAULTS.pulseSpeed, 10, 300),
    gridOn: loadBoolPref(PREF_GRID, DEFAULTS.gridOn),
    wirePatterns: loadBoolPref(PREF_WIRE_PATTERNS, DEFAULTS.wirePatterns),
    showTunnelWiring: loadBoolPref(PREF_TUNNEL_WIRING, DEFAULTS.showTunnelWiring),
    classicNav: loadBoolPref(PREF_CLASSIC_NAV, DEFAULTS.classicNav),
    invertTouchpad: loadBoolPref(PREF_INVERT_TOUCHPAD, DEFAULTS.invertTouchpad),
    invertZoom: loadBoolPref(PREF_INVERT_ZOOM, DEFAULTS.invertZoom),
    time24h: loadBoolPref(PREF_TIME_24H, DEFAULTS.time24h),
    showValues: loadBoolPref(PREF_SHOW_VALUES, DEFAULTS.showValues),
    showPerf: loadBoolPref(PREF_SHOW_PERF, DEFAULTS.showPerf),
    defaultBits: loadBoundedNumPref(PREF_DEFAULT_BITS, DEFAULTS.defaultBits, 1, 32),
    defaultInputs: loadBoundedNumPref(PREF_DEFAULT_INPUTS, DEFAULTS.defaultInputs, 2, 32),
    pauseOnUnknown: loadBoolPref(PREF_PAUSE_ON_UNKNOWN, DEFAULTS.pauseOnUnknown),
    defaultHz: loadBoundedNumPref(PREF_DEFAULT_HZ, DEFAULTS.defaultHz, 0, 30),
    updateCheckOn: loadBoolPref(PREF_UPDATE_CHECK, DEFAULTS.updateCheckOn),
    autosaveOn: loadBoolPref(PREF_AUTOSAVE, DEFAULTS.autosaveOn),
    autosaveFileOn: loadBoolPref(PREF_AUTOSAVE_FILE, DEFAULTS.autosaveFileOn),
  };
}

export interface SettingsSetters {
  setTheme: (v: ThemeId) => void;
  setAccent: (v: AccentId) => void;
  setPulsesOn: (v: boolean) => void;
  setPulseSpeed: (v: number) => void;
  setGridOn: (v: boolean) => void;
  setWirePatterns: (v: boolean) => void;
  setShowTunnelWiring: (v: boolean) => void;
  setClassicNav: (v: boolean) => void;
  setInvertTouchpad: (v: boolean) => void;
  setInvertZoom: (v: boolean) => void;
  setTime24h: (v: boolean) => void;
  setShowValues: (v: boolean) => void;
  setShowPerf: (v: boolean) => void;
  setDefaultBits: (v: number) => void;
  setDefaultInputs: (v: number) => void;
  setPauseOnUnknown: (v: boolean) => void;
  setDefaultHz: (v: number) => void;
  setUpdateCheckOn: (v: boolean) => void;
  setAutosaveOn: (v: boolean) => void;
  setAutosaveFileOn: (v: boolean) => void;
}

/** Settings state + persistence + the shipped-defaults reset. */
export function useSettings(): {
  values: SettingsValues;
  /** Apply one field (the Settings dialog's generic setter). */
  set: <K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) => void;
  setters: SettingsSetters;
  reset: () => void;
} {
  const [values, setValues] = useState<SettingsValues>(initialSettings);

  const set = useCallback(<K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) => {
    setValues((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));
  }, []);

  const setters: SettingsSetters = useMemo(
    () => ({
      setTheme: (v) => set("theme", v),
      setAccent: (v) => set("accent", v),
      setPulsesOn: (v) => set("pulsesOn", v),
      setPulseSpeed: (v) => set("pulseSpeed", v),
      setGridOn: (v) => set("gridOn", v),
      setWirePatterns: (v) => set("wirePatterns", v),
      setShowTunnelWiring: (v) => set("showTunnelWiring", v),
      setClassicNav: (v) => set("classicNav", v),
      setInvertTouchpad: (v) => set("invertTouchpad", v),
      setInvertZoom: (v) => set("invertZoom", v),
      setTime24h: (v) => set("time24h", v),
      setShowValues: (v) => set("showValues", v),
      setShowPerf: (v) => set("showPerf", v),
      setDefaultBits: (v) => set("defaultBits", v),
      setDefaultInputs: (v) => set("defaultInputs", v),
      setPauseOnUnknown: (v) => set("pauseOnUnknown", v),
      setDefaultHz: (v) => set("defaultHz", v),
      setUpdateCheckOn: (v) => set("updateCheckOn", v),
      setAutosaveOn: (v) => set("autosaveOn", v),
      setAutosaveFileOn: (v) => set("autosaveFileOn", v),
    }),
    [set],
  );

  const reset = useCallback(() => setValues(DEFAULTS), []);

  // Preference persistence (best-effort; non-fatal without storage).
  useEffect(() => {
    saveThemePref(values.theme);
    // Mirror onto <html> too (index.html sets it before first paint), so the
    // page background and native widgets follow a theme picked in Settings.
    document.documentElement.dataset.theme = values.theme;
  }, [values.theme]);
  useEffect(() => {
    saveAccentPref(values.accent);
  }, [values.accent]);
  useEffect(() => {
    saveBoolPref(PREF_PULSES, values.pulsesOn);
    saveNumPref(PREF_PULSE_SPEED, values.pulseSpeed);
  }, [values.pulsesOn, values.pulseSpeed]);
  useEffect(() => {
    saveBoolPref(PREF_GRID, values.gridOn);
  }, [values.gridOn]);
  useEffect(() => {
    saveBoolPref(PREF_WIRE_PATTERNS, values.wirePatterns);
  }, [values.wirePatterns]);
  useEffect(() => {
    saveBoolPref(PREF_CLASSIC_NAV, values.classicNav);
  }, [values.classicNav]);
  useEffect(() => {
    saveBoolPref(PREF_INVERT_TOUCHPAD, values.invertTouchpad);
  }, [values.invertTouchpad]);
  useEffect(() => {
    saveBoolPref(PREF_INVERT_ZOOM, values.invertZoom);
  }, [values.invertZoom]);
  useEffect(() => {
    saveBoolPref(PREF_TIME_24H, values.time24h);
  }, [values.time24h]);
  useEffect(() => {
    saveBoolPref(PREF_SHOW_VALUES, values.showValues);
  }, [values.showValues]);
  useEffect(() => {
    saveBoolPref(PREF_SHOW_PERF, values.showPerf);
  }, [values.showPerf]);
  useEffect(() => {
    saveBoolPref(PREF_TUNNEL_WIRING, values.showTunnelWiring);
  }, [values.showTunnelWiring]);
  useEffect(() => {
    saveNumPref(PREF_DEFAULT_BITS, values.defaultBits);
  }, [values.defaultBits]);
  useEffect(() => {
    saveNumPref(PREF_DEFAULT_INPUTS, values.defaultInputs);
  }, [values.defaultInputs]);
  useEffect(() => {
    saveBoolPref(PREF_PAUSE_ON_UNKNOWN, values.pauseOnUnknown);
    // A load or reset rebuilds the engine, so the *adapter* re-sends this after
    // one (`ipc/tauri.ts`'s `reapplyPrefs`); here it just has to reach the
    // engine now.
    void getCore().api.setPauseOnUnknown(values.pauseOnUnknown);
  }, [values.pauseOnUnknown]);
  useEffect(() => {
    saveNumPref(PREF_DEFAULT_HZ, values.defaultHz);
  }, [values.defaultHz]);
  useEffect(() => {
    saveBoolPref(PREF_UPDATE_CHECK, values.updateCheckOn);
  }, [values.updateCheckOn]);
  useEffect(() => {
    saveBoolPref(PREF_AUTOSAVE, values.autosaveOn);
  }, [values.autosaveOn]);
  useEffect(() => {
    saveBoolPref(PREF_AUTOSAVE_FILE, values.autosaveFileOn);
  }, [values.autosaveFileOn]);

  return { values, set, setters, reset };
}
