import { describe, expect, it, vi } from "vitest";
import { buildMenus, type MenuContext } from "./menus";
import type { MenuItem } from "./components/MenuBar";

type Item = Exclude<MenuItem, { kind: "sep" }>;

const context = (over: Partial<MenuContext> = {}): MenuContext => ({
  canReload: true,
  canUndo: true,
  canRedo: false,
  selection: 0,
  waveOpen: false,
  gridOn: false,
  wirePatterns: false,
  showValues: true,
  showTunnelWiring: false,
  pulsesOn: true,
  showPerf: false,
  pathOn: false,
  hasTimingPaths: false,
  timingTabVisible: false,
  onNew: vi.fn(),
  onOpen: vi.fn(),
  onSave: vi.fn(),
  onSaveAs: vi.fn(),
  onExportPng: vi.fn(),
  onReload: vi.fn(),
  onOpenHistory: vi.fn(),
  onOpenSettings: vi.fn(),
  onUndo: vi.fn(),
  onRedo: vi.fn(),
  onCut: vi.fn(),
  onCopy: vi.fn(),
  onPaste: vi.fn(),
  onSelectAll: vi.fn(),
  onCheckCircuit: vi.fn(),
  onToggleWave: vi.fn(),
  onToggleGrid: vi.fn(),
  onToggleWirePatterns: vi.fn(),
  onToggleShowValues: vi.fn(),
  onToggleTunnelWiring: vi.fn(),
  onTogglePulses: vi.fn(),
  onToggleShowPerf: vi.fn(),
  onTogglePathHighlight: vi.fn(),
  onToggleTimingTab: vi.fn(),
  onShowShortcuts: vi.fn(),
  onShowAbout: vi.fn(),
  ...over,
});

const item = (menus: ReturnType<typeof buildMenus>, menu: string, label: string): Item => {
  const found = menus
    .find((m) => m.label === menu)
    ?.items.find((i) => i.kind !== "sep" && i.label === label);
  if (found === undefined || found.kind === "sep") throw new Error(`no item ${menu}/${label}`);
  return found;
};

describe("buildMenus", () => {
  it("has the five current menus, with Simulation/Subcircuits retired", () => {
    expect(buildMenus(context()).map((m) => m.label)).toEqual([
      "File",
      "Edit",
      "Circuit",
      "View",
      "Help",
    ]);
  });

  it("disables file/edit actions that have no target", () => {
    const menus = buildMenus(context({ canReload: false, canUndo: false, selection: 0 }));
    expect(item(menus, "File", "Reload from disk").disabled).toBe(true);
    expect(item(menus, "Edit", "Undo").disabled).toBe(true);
    expect(item(menus, "Edit", "Copy").disabled).toBe(true);
    expect(item(menus, "Edit", "Redo").disabled).toBe(true);
  });

  it("reflects toggles and calls the matching action", () => {
    const ctx = context({
      waveOpen: true,
      gridOn: true,
      wirePatterns: true,
      pulsesOn: false,
      hasTimingPaths: true,
      pathOn: true,
    });
    const menus = buildMenus(ctx);
    expect(item(menus, "View", "Waveform viewer")).toMatchObject({ checked: true });
    expect(item(menus, "View", "Show grid")).toMatchObject({ checked: true });
    expect(item(menus, "View", "Colorblind wire patterns")).toMatchObject({ checked: true });
    expect(item(menus, "View", "Animate signal pulses")).toMatchObject({ checked: false });
    expect(item(menus, "View", "Highlight critical path")).toMatchObject({ checked: true });

    item(menus, "View", "Show grid").onSelect();
    expect(ctx.onToggleGrid).toHaveBeenCalledOnce();
    item(menus, "Circuit", "Check Circuit…").onSelect();
    expect(ctx.onCheckCircuit).toHaveBeenCalledOnce();
  });

  it("disables the path highlight when no run has produced timing", () => {
    const menus = buildMenus(context({ hasTimingPaths: false }));
    expect(item(menus, "View", "Highlight critical path").disabled).toBe(true);
  });
});
