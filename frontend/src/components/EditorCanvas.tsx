import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import CanvasHost, { type CanvasHostProps } from "./CanvasHost";
import { simulationRoot, type CircuitDocument } from "../model/document";
import { SelectionModel } from "../model/selection";
import type { Rect, Vec2 } from "../render/geom";
import { DocScene, type SimOverlay, type SceneWarning } from "../editor/docScene";
import { applyClockDefaults, nextPlaceSeq } from "../editor/clockDefaults";
import { ToolMachine, type CanvasMenuState } from "../editor/tools";
import { compSize } from "../editor/catalog";
import { compLayout } from "../editor/layout";
import type { SimController } from "../sim/controller";
import { PULSE_MS, PulseTracker } from "../sim/pulses";

/** Pulses animate up to this effective speed (U7). */
const PULSE_MAX_EFF_HZ = 120;
/** Duration of one critical-path flow replay (a few passes down the route). */
const PATH_FLOW_MS = 2600;
const PATH_FLOW_PASSES = 3;

/**
 * EditorCanvas (FRONTEND.md U3): the circuit editor — CanvasHost plumbing
 * + DocScene rendering + ToolMachine interaction. Owns the selection model
 * and the keyboard map; reports status for the chrome (statusbar/palette)
 * via `onStatus`.
 */

export interface EditorStatus {
  cursor: Vec2 | null;
  selection: number;
  /** Selected component ids at report time (one → the Inspector shows it). */
  selectedComponents: readonly string[];
  /** Selected wire indices at report time (one → the Inspector styles it). */
  selectedWires: readonly number[];
  /** Document revision at report time (invalidates external edits/undo). */
  revision: number;
  dirty: boolean;
  placing: string | null;
  /** Full placement seed (see `placementKey` in tools.ts) for palette highlighting. */
  placingKey: string | null;
  /** Parts waiting to be dropped by a paste ghost, or null. */
  pasting: number | null;
  /** True while a wire is being drawn (UI: the status bar says how to finish). */
  wiring: boolean;
  /** Diagnostics on this sheet (status-bar summary + hover explanations). */
  warnings: readonly SceneWarning[];
  busy: boolean;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
}

const sameCursor = (a: Vec2 | null, b: Vec2 | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    Math.abs(a.x - b.x) < 0.05 && // the status bar shows one decimal
    Math.abs(a.y - b.y) < 0.05);

const sameList = (a: readonly (string | number)[], b: readonly (string | number)[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * True when two editor reports paint the same status. Pointer moves fire one
 * per event, but the status bar only shows tenths, the selection, and flags;
 * re-rendering the whole app for sub-tenth motion is pure waste. The arrays are
 * compared by content because the tool machine rebuilds them each report.
 */
export function editorStatusEqual(a: EditorStatus, b: EditorStatus): boolean {
  return (
    sameCursor(a.cursor, b.cursor) &&
    a.selection === b.selection &&
    sameList(a.selectedComponents, b.selectedComponents) &&
    sameList(a.selectedWires, b.selectedWires) &&
    a.revision === b.revision &&
    a.dirty === b.dirty &&
    a.placing === b.placing &&
    a.placingKey === b.placingKey &&
    a.pasting === b.pasting &&
    a.wiring === b.wiring &&
    a.busy === b.busy &&
    a.canUndo === b.canUndo &&
    a.canRedo === b.canRedo &&
    a.undoLabel === b.undoLabel &&
    a.redoLabel === b.redoLabel &&
    a.warnings.length === b.warnings.length &&
    a.warnings.every(
      (w, i) =>
        w.kind === b.warnings[i].kind &&
        w.message === b.warnings[i].message &&
        w.compId === b.warnings[i].compId &&
        w.wireIdx === b.warnings[i].wireIdx,
    )
  );
}

export interface EditorHandle {
  startPlacing(
    type: string,
    sticky?: boolean,
    attrs?: Record<string, unknown>,
    rot?: "N" | "E" | "S" | "W",
    name?: string,
  ): void;
  /** Redraw after an out-of-band doc mutation (properties dialog, …). */
  refresh(): void;
  placeAt(type: string, world: Vec2, attrs?: Record<string, unknown>): void;
  cancel(): void;
  undo(): void;
  redo(): void;
  /** Rotate the selection (or the placement ghost) a quarter turn; ccw reverses. */
  rotate(ccw?: boolean): void;
  deleteSelection(): void;
  copy(): void;
  cut(): void;
  paste(): void;
  selectAll(): void;
  /** Drop the selected wire's user midpoints and straighten it (format v10). */
  clearMidpoints(): void;
  /**
   * Select exactly these parts (the load-error banner's Fix, §100). `focus`
   * (default true) frames them; a structural edit that selects what it just
   * created passes false so the camera does not jump into a tiny new part.
   */
  select(components: readonly string[], focus?: boolean): void;
  /** Select exactly this wire (a wire load error's Fix, §100). */
  selectWire(wireIdx: number): void;
  /** Select and flash a specific pin (“Show other end” on a tunnel warning). */
  highlightPin(compId: string, pin: string): void;
}

export default forwardRef<
  EditorHandle,
  {
    doc: CircuitDocument;
    themeName: string;
    /** Index of the sheet being edited (subcircuits are separate sheets). */
    sheetIdx?: number;
    /**
     * Instance path of the subcircuit being viewed (`""` = root / definition).
     * Non-empty means the open sheet is a **specific instance**: `wireToNet`
     * comes from that instance's map, and the scope chrome turns red (CE's own
     * "you are inside an instance" cue) so it is never mistaken for the class.
     */
    instancePath?: string;
    onStatus?: (s: EditorStatus) => void;
    onEditComponent?: (compId: string, focusField?: string) => void;
    /** Right-click a subcircuit instance: enter it (definition or instance view). */
    onOpenSubcircuit?: (circuit: string, compId?: string) => void;
    /** A right-click on the canvas opened the context menu (§75). */
    onCanvasMenu?: (menu: CanvasMenuState) => void;
    /** User-facing messages (toasts). */
    onNotify?: (message: string) => void;
    /** Sim session (U5): wire state overlay + halt marker. */
    sim?: SimController;
    /** Observed critical path to highlight (U7), as document comp ids. */
    pathIds?: readonly string[] | null;
    /** Bumped to replay the critical-path flow animation and frame the path. */
    pathPlayKey?: number;
    /** Signal-pulse animation (Settings → Canvas); default on. */
    pulsesOn?: boolean;
    /** Pulse animation duration in ms (the user's speed pref; UI_OVERHAUL §70). */
    pulseMs?: number;
    /** Coarse canvas grid (Settings → Canvas, UI_OVERHAUL §15); default off. */
    gridOn?: boolean;
    /** Colorblind-friendly dash patterns for wire states (Settings → Canvas). */
    wirePatterns?: boolean;
    /** Live value readouts on parts (Settings → Canvas, §25); default on. */
    showValues?: boolean;
    /** Frame-rate overlay in the canvas corner (Settings → Canvas); default off. */
    showPerf?: boolean;
    /** Reveal all generated tunnel net-side wiring (View ▸ Show tunnel wiring). */
    revealTunnelWiring?: boolean;
    /** Classic navigation (Settings → Canvas): scroll pans, pinch/Ctrl zooms. */
    classicNav?: boolean;
    /** Flip both trackpad pan axes. */
    invertTouchpad?: boolean;
    /** Flip the pinch / Ctrl+scroll zoom direction. */
    invertZoom?: boolean;
  }
>(function EditorCanvas(
  {
    doc,
    themeName,
    sheetIdx = 0,
    instancePath = "",
    onStatus,
    onEditComponent,
    onOpenSubcircuit,
    onCanvasMenu,
    onNotify,
    sim,
    pathIds = null,
    pathPlayKey = 0,
    pulsesOn = true,
    pulseMs = PULSE_MS,
    gridOn = false,
    wirePatterns = false,
    showValues = true,
    showPerf = false,
    revealTunnelWiring = false,
    classicNav = true,
    invertTouchpad = false,
    invertZoom = false,
  },
  ref,
) {
  const [tick, setTick] = useState(0);
  // One tracker per document (fresh pulse state per circuit).
  // eslint-disable-next-line react-hooks/exhaustive-deps -- doc identity is the reset signal
  const pulses = useMemo(() => new PulseTracker(pulseMs), [doc, pulseMs]);
  const [pulsesLive, setPulsesLive] = useState(false);
  const lastPulseChanges = useRef<readonly unknown[] | null>(null);
  // Critical-path flow replay (Timing tab): a short, wall-clock animation, not
  // sim state — clicking a path should teach the route without advancing time.
  const [pathPlaying, setPathPlaying] = useState(false);
  const pathAnimRef = useRef<{ start: number } | null>(null);
  // Blinking warnings (width mismatch, dangling pins) keep the canvas
  // animating while any is present (gated by the same animation pref as
  // signal pulses, §19).
  const [warningLive, setWarningLive] = useState(false);
  const warningRef = useRef(false);
  /**
   * Per-view pin/named lookup maps. They only change on a load or a view
   * switch, so rebuilding them inside `draw` (once per animation frame) is
   * pure waste. Keyed by object identity of the source maps.
   */
  const overlayMapsRef = useRef<{
    circuit: unknown;
    instance: string;
    rawPinMap: unknown;
    named: unknown;
    pinMap: Map<string, number>;
    namedValueNets: Map<string, number>;
  } | null>(null);
  // A load-error Fix spotlights one wire for a couple of seconds: it flashes
  // even when the wire is hidden generated tunnel wiring, so the student can
  // see which connection the banner is talking about.
  const [spotlight, setSpotlight] = useState<number | null>(null);
  const spotlightTimer = useRef<number | null>(null);
  // A load-error Fix frames the target with the same camera reveal the Timing
  // path uses. A fresh key re-frames even when the same wire is clicked twice.
  const [locateFocus, setLocateFocus] = useState<{ rect: Rect; key: number } | null>(null);
  const locateKey = useRef(0);
  const locateTimer = useRef<number | null>(null);
  const [pinSpotlight, setPinSpotlight] = useState<{ compId: string; pin: string } | null>(null);
  const pinSpotlightTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (spotlightTimer.current !== null) window.clearTimeout(spotlightTimer.current);
      if (locateTimer.current !== null) window.clearTimeout(locateTimer.current);
      if (pinSpotlightTimer.current !== null) window.clearTimeout(pinSpotlightTimer.current);
    },
    [],
  );
  // Tools/scene read the CURRENT sheet through a ref so a sheet switch does
  // not rebuild the whole tool machine (doc identity still does).
  const sheetRef = useRef(sheetIdx);
  sheetRef.current = sheetIdx;
  // Replay the critical-path flow whenever a Timing row is clicked.
  useEffect(() => {
    if (pathPlayKey <= 0) return;
    pathAnimRef.current = { start: performance.now() };
    setPathPlaying(true);
    const timer = window.setTimeout(() => {
      pathAnimRef.current = null;
      setPathPlaying(false);
    }, PATH_FLOW_MS);
    return () => window.clearTimeout(timer);
  }, [pathPlayKey]);
  const { scene, sel, tool } = useMemo(() => {
    const scene = new DocScene();
    const sel = new SelectionModel();
    const tool = new ToolMachine(
      doc,
      scene,
      sel,
      () => sheetRef.current,
      () => setTick((t) => t + 1),
    );
    return { scene, sel, tool };
  }, [doc]);

  useEffect(() => {
    tool.onEditComponent = onEditComponent;
    tool.onOpenSubcircuit = onOpenSubcircuit;
    tool.onCanvasMenu = onCanvasMenu;
    return () => {
      tool.onEditComponent = undefined;
      tool.onOpenSubcircuit = undefined;
      tool.onCanvasMenu = undefined;
    };
  }, [tool, onEditComponent, onOpenSubcircuit, onCanvasMenu]);

  // Shift+click a clock ticks the sim once (UI_OVERHAUL §47): load on demand
  // like the transport's Ctrl+J, then step.
  useEffect(() => {
    tool.onTick = () => {
      if (sim === undefined) return;
      void (async () => {
        if (!sim.store.loaded && !(await sim.load(doc))) return;
        await sim.stepTick();
      })();
    };
    return () => {
      tool.onTick = undefined;
    };
  }, [tool, sim, doc]);

  // A push button is MOMENTARY (UI decision): while held, poke its `out` pin
  // high; on release, low. The poke targets the sheet's document-order index
  // (the wire CompId the engine uses).
  useEffect(() => {
    tool.onButton = (compId, down) => {
      if (sim === undefined) return;
      // An instance view is read-only: the engine's interactive root is the
      // real root sheet, so this sheet's document-order index would address an
      // unrelated component. Inline value editing has the same guard.
      if (instancePath !== "") {
        onNotify?.("Push buttons are read-only in an instance view");
        return;
      }
      // A poke is only meaningful while the clock is paused (the play loop steps
      // whole cycles); pressing while running would inject at an arbitrary point.
      if (sim.store.status?.running ?? false) {
        onNotify?.("Pause the clock (Ctrl+K) to press a button");
        return;
      }
      void (async () => {
        if (!(await sim.resync(doc))) return;
        const idx = doc.circuit(sheetRef.current).components.findIndex((c) => c.id === compId);
        if (idx < 0) return;
        await sim.poke(idx, "out", { v: down ? "1" : "0", x: "", z: "" });
      })().catch((err: unknown) => onNotify?.(String(err)));
    };
    return () => {
      tool.onButton = undefined;
    };
  }, [tool, sim, doc, onNotify, instancePath]);

  // Center the camera once per document (never re-center on edits).
  const initialBounds = useMemo(() => {
    scene.sync(doc, 0);
    return scene.bounds;
  }, [doc, scene]);

  // Frame the selected critical path when its row is clicked (Timing tab). The
  // canvas owns the camera, so hand it a world rect + a replay key instead of
  // poking at internal state.
  const pathFocus = useMemo(() => {
    if (pathPlayKey <= 0 || pathIds === null || pathIds.length === 0) return null;
    const circuit = doc.circuit(sheetIdx);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const id of pathIds) {
      const comp = circuit.components.find((c) => c.id === id);
      if (comp === undefined) continue;
      const { rect } = compLayout(comp, doc.circuits);
      minX = Math.min(minX, rect.x);
      minY = Math.min(minY, rect.y);
      maxX = Math.max(maxX, rect.x + rect.w);
      maxY = Math.max(maxY, rect.y + rect.h);
    }
    if (!Number.isFinite(minX)) return null;
    return {
      rect: { x: minX - 2, y: minY - 2, w: maxX - minX + 4, h: maxY - minY + 4 },
      key: pathPlayKey,
    };
  }, [doc, sheetIdx, pathIds, pathPlayKey]);

  const bump = useCallback(() => setTick((t) => t + 1), []);
  const cursorRef = useRef<Vec2 | null>(null);

  /** Frame a world rect (with air) so a located wire/part is actually on screen. */
  const focusRectOn = useCallback((rect: Rect | null) => {
    if (rect === null) return;
    const pad = 3;
    locateKey.current += 1;
    setLocateFocus({
      rect: { x: rect.x - pad, y: rect.y - pad, w: rect.w + 2 * pad, h: rect.h + 2 * pad },
      key: locateKey.current,
    });
    // Do not let a one-off locate mask a later Timing-path reveal: the camera
    // has already moved, so the override can expire.
    if (locateTimer.current !== null) window.clearTimeout(locateTimer.current);
    locateTimer.current = window.setTimeout(() => {
      locateTimer.current = null;
      setLocateFocus(null);
    }, 2200);
  }, []);

  const rectOfWire = useCallback(
    (wireIdx: number): Rect | null => {
      const wire = doc.circuit(sheetRef.current).wires[wireIdx];
      if (wire === undefined || wire.points.length === 0) return null;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [x, y] of wire.points) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
      return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    },
    [doc],
  );

  const rectOfComponents = useCallback(
    (ids: readonly string[]): Rect | null => {
      const circuit = doc.circuit(sheetRef.current);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const id of ids) {
        const comp = circuit.components.find((c) => c.id === id);
        if (comp === undefined) continue;
        const { rect } = compLayout(comp, doc.circuits);
        minX = Math.min(minX, rect.x);
        minY = Math.min(minY, rect.y);
        maxX = Math.max(maxX, rect.x + rect.w);
        maxY = Math.max(maxY, rect.y + rect.h);
      }
      return Number.isFinite(minX) ? { x: minX, y: minY, w: maxX - minX, h: maxY - minY } : null;
    },
    [doc],
  );

  // Sim frames bump the canvas (the store mutates in place; version signals).
  const simVersion = useSyncExternalStore(
    sim?.store.subscribe ?? (() => () => {}),
    sim ? () => sim.store.getVersion() : () => 0,
  );

  // Sheet switch: repaint the new circuit and drop the old sheet's
  // selection (its ids are meaningless here) and pulse bookkeeping.
  useEffect(() => {
    sel.clear();
    lastPulseChanges.current = null;
    if (spotlightTimer.current !== null) {
      window.clearTimeout(spotlightTimer.current);
      spotlightTimer.current = null;
    }
    if (locateTimer.current !== null) {
      window.clearTimeout(locateTimer.current);
      locateTimer.current = null;
    }
    if (pinSpotlightTimer.current !== null) {
      window.clearTimeout(pinSpotlightTimer.current);
      pinSpotlightTimer.current = null;
    }
    setSpotlight(null); // a wire index means nothing on another sheet
    setPinSpotlight(null);
    setLocateFocus(null);
    setTick((t) => t + 1);
  }, [sheetIdx, sel]);

  const draw = useCallback<CanvasHostProps["draw"]>(
    (renderer, camera, view, theme, tMs) => {
      scene.sync(doc, sheetRef.current);
      const hasWarning = scene.hasWarning();
      if (hasWarning !== warningRef.current) {
        warningRef.current = hasWarning;
        setWarningLive(hasWarning);
      }
      let simOverlay: SimOverlay | undefined;
      // Values belong to an *instance*, never to a class: draw the overlay on
      // the root sheet, or on a subcircuit sheet opened as a specific instance
      // (non-empty `instancePath`). A bare definition sheet has none — which is
      // exactly why it used to read "no sim loaded" everywhere.
      const viewInstance = instancePath;
      // The viewed sheet is the one whose values these are — including a
      // subcircuit DEFINITION sheet that is being simulated standalone (it is
      // the engine's root, so its nets are the root net map). Compare against
      // the engine's actual root so the frame where a sheet switch has not
      // loaded yet does not paint one circuit's nets on another.
      const viewCircuit = doc.circuit(sheetRef.current);
      const realRoot = doc.circuits[simulationRoot(doc.circuits)];
      const engineRootName = sim?.currentRoot() ?? realRoot?.name ?? viewCircuit.name;
      const isSimulatedRoot = viewInstance !== "" || viewCircuit.name === engineRootName;
      const showOverlay = sim !== undefined && sim.store.loaded && isSimulatedRoot;
      if (showOverlay) {
        const store = sim.store!;
        const wireMap =
          viewInstance === ""
            ? store.wireToNet
            : (store.wireToNetByInstance.get(viewInstance) ?? null);
        const highlight = sim.haltHighlight();
        // Pulse spawn: once per flushed frame at low speed (manual steps
        // always qualify — that's the teaching view); gated by the
        // Settings → Canvas toggle.
        const st = store.status;
        // Pulses ride the root sheet's wire map only (net ids are global, the
        // wire map here is not), so an instance view draws none.
        const pulseOk =
          viewInstance === "" &&
          pulsesOn &&
          (!(st?.running ?? false) || (st?.eff_hz ?? 0) <= PULSE_MAX_EFF_HZ);
        if (pulseOk && store.lastChanged !== lastPulseChanges.current) {
          lastPulseChanges.current = store.lastChanged;
          if (store.lastChanged.length > 0) {
            pulses.spawn(store.lastChanged, tMs);
            setPulsesLive(true);
          }
        }
        const activePulses = pulses.active(tMs);
        if (activePulses === null && pulsesLive) setPulsesLive(false);
        // Named components' value nets (contract v1.2), keyed by document id,
        // and the engine's pin map translated from comp indices to ids. Both
        // change only when the load or the view changes, so cache them across
        // frames (the source maps are new objects on each load).
        const rawPinMap = store.pinToNetByInstance.get(viewInstance) ?? null;
        const cached = overlayMapsRef.current;
        let namedValueNets: Map<string, number>;
        let pinMap: Map<string, number>;
        if (
          cached !== null &&
          cached.circuit === viewCircuit &&
          cached.instance === viewInstance &&
          cached.rawPinMap === rawPinMap &&
          cached.named === store.named
        ) {
          namedValueNets = cached.namedValueNets;
          pinMap = cached.pinMap;
        } else {
          namedValueNets = new Map<string, number>();
          for (const n of store.named) {
            if (n.value_net === undefined || n.circuit !== viewCircuit.name) continue;
            const comp = viewCircuit.components[n.comp_id];
            if (comp === undefined || comp.name === undefined) continue;
            const wanted = viewInstance === "" ? comp.name : `${viewInstance}/${comp.name}`;
            if (n.name === wanted) namedValueNets.set(comp.id, n.value_net);
          }
          // The engine keys pins by document-order index; the canvas knows the
          // component ids, so translate once per load/view.
          pinMap = new Map<string, number>();
          if (rawPinMap !== null) {
            for (const [key, net] of rawPinMap) {
              const sep = key.indexOf(":");
              const comp = viewCircuit.components[Number(key.slice(0, sep))];
              if (comp !== undefined) pinMap.set(`${comp.id}${key.slice(sep)}`, net);
            }
          }
          overlayMapsRef.current = {
            circuit: viewCircuit,
            instance: viewInstance,
            rawPinMap,
            named: store.named,
            pinMap,
            namedValueNets,
          };
        }
        // Flow playhead for the selected critical path (Timing tab). Purely
        // wall-clock: three passes across the route in ~2.6 s.
        const anim = pathAnimRef.current;
        const pathFlow =
          anim === null || pathIds === null || pathIds.length < 2
            ? null
            : (((((tMs - anim.start) / PATH_FLOW_MS) * PATH_FLOW_PASSES) % 1) + 1) % 1;
        simOverlay = {
          cycle: store.cycle,
          valueForWire: (i) => {
            const net = wireMap?.get(i);
            return net === undefined ? undefined : store.netValues.get(net);
          },
          valueForPin: (compId, pin) => {
            const net = pinMap?.get(`${compId}:${pin}`);
            return net === undefined ? undefined : store.netValues.get(net);
          },
          valueForNamed: (id) => {
            const net = namedValueNets.get(id);
            return net === undefined ? undefined : store.netValues.get(net);
          },
          poked: (id) => sim?.poked(id),
          editingValue: sim?.inlineEdit() ?? null,
          // Halt/path markers carry ROOT-sheet ids today; only show
          // them on the root, so an instance view is never mis-annotated.
          haltCompId:
            viewInstance === "" && highlight !== null
              ? (viewCircuit.components[highlight]?.id ?? null)
              : null,
          path: viewInstance === "" ? (pathIds ?? null) : null,
          pathFlow: viewInstance === "" ? pathFlow : null,
          pulses:
            viewInstance === ""
              ? activePulses?.flatMap((p) =>
                  (store.netToWires?.get(p.net) ?? []).map((wireIdx) => ({
                    wireIdx,
                    phase: p.phase,
                  })),
                )
              : null,
        };
      }
      scene.draw(
        renderer,
        theme,
        camera,
        view,
        sel,
        {
          ...tool.overlay(),
          now: pulsesOn || spotlight !== null ? tMs : undefined,
          spotlightWire: spotlight,
          revealGeneratedWires: revealTunnelWiring,
          pinSpotlight,
          wirePatterns,
        },
        simOverlay,
        gridOn,
        showValues,
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- simVersion invalidates the mutate-in-place sim store
    [
      doc,
      scene,
      sel,
      tool,
      sim,
      simVersion,
      pathIds,
      pulses,
      pulsesLive,
      pulsesOn,
      gridOn,
      wirePatterns,
      showValues,
      instancePath,
      spotlight,
      revealTunnelWiring,
      pinSpotlight,
    ],
  );

  const report = useCallback(() => {
    // Reading the warning list must not depend on the next paint: the status
    // bar can report a freshly edited circuit immediately (sync is revision-
    // gated, so this is cheap during a drag).
    scene.sync(doc, sheetRef.current);
    onStatus?.({
      cursor: cursorRef.current,
      selection: sel.size,
      selectedComponents: [...sel.components],
      selectedWires: [...sel.wires],
      revision: doc.revision,
      dirty: doc.dirty,
      placing: tool.placingType,
      placingKey: tool.placingKey,
      pasting: tool.pastingCount,
      wiring: tool.isWiring,
      warnings: scene.warningsOnSheet(),
      busy: tool.isBusy,
      canUndo: doc.canUndo,
      canRedo: doc.canRedo,
      undoLabel: doc.peekUndoLabel(),
      redoLabel: doc.peekRedoLabel(),
    });
  }, [doc, sel, tool, scene, onStatus]);

  // report status on every tool/doc change
  useEffect(() => {
    report();
  }, [tick, report]);

  // keyboard map
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Ignore keys aimed at a text field or while a dialog is open. Buttons
      // are NOT excluded: after picking a palette item the button keeps focus,
      // and R/Delete/arrows must still drive the canvas (widgets that own an
      // arrow key stop it from propagating instead — §22).
      const target = e.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      // Hidden full views and dialogs must not route keys into the canvas.
      // Selects/radio groups own their own arrow/Enter/Escape handling, and the
      // status bar owns clickable chips: none of them should delete or rotate a
      // part behind the focused widget.
      if (document.querySelector(".help-overlay, .wave-view, .history-view") !== null) return;
      if (
        target !== null &&
        target.closest(
          "[aria-haspopup], [role='listbox'], [role='radiogroup'], [role='menu'], [role='menubar'], .app-statusbar",
        ) !== null
      ) {
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      let handled = true;
      if (mod && !e.shiftKey && e.key.toLowerCase() === "z") doc.undo();
      else if (
        (mod && e.key.toLowerCase() === "y") ||
        (mod && e.shiftKey && e.key.toLowerCase() === "z")
      )
        doc.redo();
      else if (mod && e.key.toLowerCase() === "c") tool.copy();
      else if (mod && e.key.toLowerCase() === "x") tool.cut();
      else if (mod && e.key.toLowerCase() === "v") tool.paste();
      else if (mod && e.key.toLowerCase() === "a") tool.selectAll();
      else if (e.key === "Enter" && tool.isWiring) tool.finishFree();
      else if (e.key === "Enter" && tool.isPasting) tool.finishPaste();
      else if (e.key === "Escape") tool.cancel();
      else if (e.key === "Delete" || e.key === "Backspace") tool.deleteSelection();
      else if (e.key.toLowerCase() === "r" && !mod) tool.rotateSelection();
      // Arrows point the selection / placement ghost AT that direction:
      // right → East, left → West, up → North, down → South (UI_OVERHAUL §22).
      else if (e.key === "ArrowRight" && !mod) tool.faceSelection("E");
      else if (e.key === "ArrowLeft" && !mod) tool.faceSelection("W");
      else if (e.key === "ArrowUp" && !mod) tool.faceSelection("N");
      else if (e.key === "ArrowDown" && !mod) tool.faceSelection("S");
      else if (e.key.toLowerCase() === "x" && !mod) tool.flipRoute();
      else handled = false;
      if (handled) {
        e.preventDefault();
        bump();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [doc, tool, bump]);

  useImperativeHandle(
    ref,
    (): EditorHandle => ({
      startPlacing: (type, sticky = false, attrs, rot, name) => {
        tool.startPlacing(type, sticky, attrs, rot, name);
        bump();
      },
      refresh: () => {
        // Repaint AND re-report synchronously: out-of-band doc mutations
        // (inspector commits) must land in the SAME batch they were made in,
        // so the Inspector reflects them without a one-frame flicker. A routing
        // gesture captured the old pin geometry, so abandon it.
        tool.documentEdited();
        bump();
        report();
      },
      placeAt: (type, world, attrs) => {
        const key = `place:${nextPlaceSeq()}`;
        const placed = doc.addComponent(
          sheetRef.current,
          {
            type,
            pos: [Math.round(world.x), Math.round(world.y)],
            rot: "E",
            ...(attrs !== undefined && { attrs }),
          },
          key,
        );
        tool.autoConnectPlaced(placed, key);
        bump();
      },
      cancel: () => {
        tool.cancel();
        bump();
      },
      undo: () => {
        doc.undo();
        tool.documentEdited();
        bump();
      },
      redo: () => {
        doc.redo();
        tool.documentEdited();
        bump();
      },
      rotate: (ccw = false) => {
        tool.rotateSelection(ccw);
        bump();
      },
      deleteSelection: () => {
        tool.deleteSelection();
        bump();
      },
      copy: () => {
        tool.copy();
        bump();
      },
      cut: () => {
        tool.cut();
        bump();
      },
      paste: () => {
        tool.paste();
        bump();
      },
      selectAll: () => {
        tool.selectAll();
        bump();
      },
      clearMidpoints: () => {
        tool.clearMidpoints();
        bump();
      },
      select: (components, focus = true) => {
        sel.set(components, []);
        if (focus) focusRectOn(rectOfComponents(components));
        bump();
        report();
      },
      selectWire: (wireIdx) => {
        sel.set([], [wireIdx]);
        focusRectOn(rectOfWire(wireIdx));
        setSpotlight(wireIdx);
        if (spotlightTimer.current !== null) window.clearTimeout(spotlightTimer.current);
        spotlightTimer.current = window.setTimeout(() => {
          spotlightTimer.current = null;
          setSpotlight(null);
        }, 1800);
        bump();
        report();
      },
      highlightPin: (compId, pin) => {
        sel.set([compId], []);
        focusRectOn(rectOfComponents([compId]));
        setPinSpotlight({ compId, pin });
        if (pinSpotlightTimer.current !== null) window.clearTimeout(pinSpotlightTimer.current);
        pinSpotlightTimer.current = window.setTimeout(() => {
          pinSpotlightTimer.current = null;
          setPinSpotlight(null);
        }, 1800);
        bump();
        report();
      },
    }),
    [doc, tool, sel, bump, report, focusRectOn, rectOfComponents, rectOfWire],
  );

  const pathFlowLive = pathPlaying && pathIds !== null && pathIds.length > 1;

  return (
    <CanvasHost
      draw={draw}
      revision={tick + simVersion}
      animate={pulsesLive || pathFlowLive || spotlight !== null || (pulsesOn && warningLive)}
      showPerf={showPerf}
      classicNav={classicNav}
      invertTouchpad={invertTouchpad}
      invertZoom={invertZoom}
      themeName={themeName}
      sceneBounds={initialBounds}
      focusRect={locateFocus ?? pathFocus}
      onPointerDown={(w, info) => tool.down(w, info)}
      onPointerMove={(w) => tool.move(w)}
      onPointerUp={(w, info) => tool.up(info, w)}
      onDoubleClick={(w) => tool.doubleClick(w)}
      onHover={(w) => {
        cursorRef.current = w;
        tool.hover(w);
        report();
      }}
      cursor={tool.cursor}
      onShiftPress={(w) => tool.tickClockAt(w)}
      onDropWorld={(w, e) => {
        const type = e.dataTransfer.getData("text/x-csx-type");
        if (type !== "") {
          const rawAttrs = e.dataTransfer.getData("text/x-csx-attrs");
          let attrs: Record<string, unknown> | undefined;
          if (rawAttrs !== "") {
            try {
              attrs = JSON.parse(rawAttrs) as Record<string, unknown>;
            } catch {
              attrs = undefined; // malformed payload — place attr-less
            }
          }
          // drop lands with the body CENTERED on the cursor
          const rotRaw = e.dataTransfer.getData("text/x-csx-rot");
          const rot =
            rotRaw === "N" || rotRaw === "E" || rotRaw === "S" || rotRaw === "W" ? rotRaw : "E";
          const { w: bw, h: bh } = compSize({ type, attrs }, doc.circuits);
          const name = e.dataTransfer.getData("text/x-csx-name");
          // A drop is a placement like any other: same one-undo step, same default clock
          // and reset wiring (`editor/clockDefaults.ts` explains the convention).
          const key = `place:${nextPlaceSeq()}`;
          const placed = doc.addComponent(
            sheetRef.current,
            {
              type,
              pos: [Math.round(w.x - bw / 2), Math.round(w.y - bh / 2)],
              rot,
              ...(attrs !== undefined && { attrs }),
              ...(name !== "" && { name }),
            },
            key,
          );
          applyClockDefaults(doc, sheetRef.current, placed, key);
          tool.autoConnectPlaced(placed, key);
          bump();
        }
      }}
    />
  );
});
