import type { MenuDef } from "./components/MenuBar";

/**
 * The application menu tree. Built outside `App.tsx` so the structure is one
 * pure function with explicit inputs, and so it can be unit-tested without a
 * browser. `App` memoizes it on the fields below.
 *
 * Only commands that are still current appear: the Simulation and Subcircuits
 * menus are retired (the transport bar owns run controls; the tab strip owns
 * new/rename), and their shortcuts moved to the canvas.
 */
export interface MenuContext {
  /** A real file path is open (Reload is meaningful). */
  canReload: boolean;
  canUndo: boolean;
  canRedo: boolean;
  selection: number;
  waveOpen: boolean;
  gridOn: boolean;
  wirePatterns: boolean;
  showValues: boolean;
  showTunnelWiring: boolean;
  pulsesOn: boolean;
  showPerf: boolean;
  pathOn: boolean;
  /** No observed timing report means there is no path to highlight. */
  hasTimingPaths: boolean;
  timingTabVisible: boolean;

  onNew: () => void;
  onOpen: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onExportPng: () => void;
  onReload: () => void;
  onOpenHistory: () => void;
  onOpenSettings: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onCut: () => void;
  onCopy: () => void;
  onPaste: () => void;
  onSelectAll: () => void;
  onCheckCircuit: () => void;
  onToggleWave: () => void;
  onToggleGrid: () => void;
  onToggleWirePatterns: () => void;
  onToggleShowValues: () => void;
  onToggleTunnelWiring: () => void;
  onTogglePulses: () => void;
  onToggleShowPerf: () => void;
  onTogglePathHighlight: () => void;
  onToggleTimingTab: () => void;
  onShowShortcuts: () => void;
  onShowAbout: () => void;
}

export function buildMenus(ctx: MenuContext): MenuDef[] {
  return [
    {
      label: "File",
      items: [
        { label: "New Circuit", onSelect: ctx.onNew },
        { label: "Open…", shortcut: "Ctrl+O", onSelect: ctx.onOpen },
        { kind: "sep" },
        { label: "Save", shortcut: "Ctrl+S", onSelect: ctx.onSave },
        { label: "Save As…", shortcut: "Ctrl+Shift+S", onSelect: ctx.onSaveAs },
        { label: "Export view as PNG…", onSelect: ctx.onExportPng },
        {
          label: "Reload from disk",
          disabled: !ctx.canReload,
          onSelect: ctx.onReload,
        },
        { kind: "sep" },
        { label: "Version history…", shortcut: "Ctrl+Alt+H", onSelect: ctx.onOpenHistory },
        { kind: "sep" },
        { label: "Settings…", onSelect: ctx.onOpenSettings },
      ],
    },
    {
      label: "Edit",
      items: [
        {
          label: "Undo",
          shortcut: "Ctrl+Z",
          disabled: !ctx.canUndo,
          onSelect: ctx.onUndo,
        },
        {
          label: "Redo",
          shortcut: "Ctrl+Shift+Z",
          disabled: !ctx.canRedo,
          onSelect: ctx.onRedo,
        },
        { kind: "sep" },
        {
          label: "Cut",
          shortcut: "Ctrl+X",
          disabled: ctx.selection === 0,
          onSelect: ctx.onCut,
        },
        {
          label: "Copy",
          shortcut: "Ctrl+C",
          disabled: ctx.selection === 0,
          onSelect: ctx.onCopy,
        },
        { label: "Paste", shortcut: "Ctrl+V", onSelect: ctx.onPaste },
        { kind: "sep" },
        { label: "Select All", shortcut: "Ctrl+A", onSelect: ctx.onSelectAll },
      ],
    },
    {
      label: "Circuit",
      items: [{ label: "Check Circuit…", onSelect: ctx.onCheckCircuit }],
    },
    {
      label: "View",
      items: [
        {
          label: "Waveform viewer",
          shortcut: "Ctrl+Alt+W",
          checked: ctx.waveOpen,
          onSelect: ctx.onToggleWave,
        },
        { kind: "sep" },
        { label: "Show grid", checked: ctx.gridOn, onSelect: ctx.onToggleGrid },
        {
          label: "Colorblind wire patterns",
          checked: ctx.wirePatterns,
          onSelect: ctx.onToggleWirePatterns,
        },
        {
          label: "Show live values",
          checked: ctx.showValues,
          onSelect: ctx.onToggleShowValues,
        },
        {
          label: "Show tunnel wiring",
          checked: ctx.showTunnelWiring,
          onSelect: ctx.onToggleTunnelWiring,
        },
        {
          label: "Animate signal pulses",
          checked: ctx.pulsesOn,
          onSelect: ctx.onTogglePulses,
        },
        {
          label: "Show performance overlay",
          checked: ctx.showPerf,
          onSelect: ctx.onToggleShowPerf,
        },
        { kind: "sep" },
        // Duplicates the T_obs chip's click on purpose: the chip is the live
        // value, the menu item is the discoverable switch (§28).
        {
          label: "Highlight critical path",
          checked: ctx.pathOn,
          disabled: !ctx.hasTimingPaths,
          onSelect: ctx.onTogglePathHighlight,
        },
        {
          label: "Critical paths (DTA)",
          shortcut: "Ctrl+Alt+P",
          checked: ctx.timingTabVisible,
          onSelect: ctx.onToggleTimingTab,
        },
      ],
    },
    {
      label: "Help",
      items: [
        { label: "Keyboard shortcuts", shortcut: "?", onSelect: ctx.onShowShortcuts },
        { label: "About CircuitSim++", onSelect: ctx.onShowAbout },
      ],
    },
  ];
}
