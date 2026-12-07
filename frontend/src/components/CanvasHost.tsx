import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { Camera } from "../render/camera";
import { Canvas2DRenderer } from "../render/canvas2d";
import type { Rect, Vec2 } from "../render/geom";
import type { Viewport } from "../render/renderer";
import { FALLBACK_THEME, resolveTheme, type Theme } from "../render/theme";
import { gridStepFor } from "../editor/docScene";
import { isTauri } from "../lib/env";
import { MinusIcon, PlusIcon } from "./icons";

/**
 * CanvasHost — the shared plumbing for every full-canvas view (editor,
 * stress harness): one <canvas>, a pan/zoom camera, a dpr-aware resize
 * observer, an on-demand rAF render loop (dirty-flag; `animate` forces
 * every frame), a 2 Hz perf overlay, and pointer plumbing that translates
 * DOM events into WORLD coordinates for the scene's tool handlers.
 *
 * Pan (UI_OVERHAUL.md §1): middle-drag, Space+left-drag, right-drag, and
 * Shift+left-drag. The two "click-or-pan" buttons (right, Shift+left) are
 * disambiguated by a small movement threshold: a press that never moves is
 * delivered to the scene as a click (synthesized down(+up) for Shift+left,
 * down for right), a press that moves pans the camera instead — so
 * right-click cancel / subcircuit-jump / context-menu and Shift+click keep
 * their meaning.
 * Zoom: Ctrl/⌘+wheel, pinch (Safari gesture events and Chromium's ctrl+wheel
 * pinch), anchored at the cursor. With `classicNav` (the default) a plain
 * wheel/two-finger scroll pans both axes, matching legacy CircuitSim; without
 * it the wheel always zooms.
 *
 * React never re-renders on the 60 FPS path — camera/viewport/sim-adjacent
 * state lives in refs; `revision` is the external "model changed" signal.
 */

export interface PointerInfo {
  button: number;
  buttons: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  /**
   * The pointer's VIEWPORT position (UI_OVERHAUL §75) — screen coordinates, not
   * the world point beside it, so an HTML overlay (the canvas context menu) can
   * sit where the press happened without a second copy of the camera transform.
   */
  clientX: number;
  clientY: number;
}

export interface CanvasHostProps {
  /** Draw one frame (cull → layer-batch → renderer). Must be cheap to swap: kept in a ref. */
  draw: (
    renderer: Canvas2DRenderer,
    camera: Camera,
    view: Viewport,
    theme: Theme,
    tMs: number,
  ) => void;
  /** Redraw every frame (animations); otherwise redraw on dirty only. */
  animate?: boolean;
  /** Show the frame-rate overlay in the corner (Settings → Canvas). */
  showPerf?: boolean;
  /**
   * Classic navigation (Settings → Canvas, on by default): a plain wheel or
   * two-finger scroll pans, and only pinch/Ctrl+wheel zooms. Off: the wheel
   * always zooms.
   */
  classicNav?: boolean;
  /** Flip both pan axes for a trackpad whose scroll direction feels backwards. */
  invertTouchpad?: boolean;
  /** Flip the pinch / Ctrl+scroll zoom direction. */
  invertZoom?: boolean;
  /** External dirty signal — bump when the underlying model changed. */
  revision?: number;
  themeName?: string;
  /** World-space bounds used to center the camera initially and for the bench sweep. */
  sceneBounds?: Rect;
  /**
   * Frame this world rect (a critical-path reveal). `key` makes a repeat click
   * re-frame even when the rect is unchanged.
   */
  focusRect?: { rect: Rect; key: number } | null;
  /** Install the DEV `__circuitBench(frames)` hook (scripted camera sweep + render timing). */
  bench?: boolean;
  onPointerDown?: (world: Vec2, info: PointerInfo) => void;
  onPointerMove?: (world: Vec2, info: PointerInfo) => void;
  onPointerUp?: (world: Vec2, info: PointerInfo) => void;
  onDoubleClick?: (world: Vec2, info: PointerInfo) => void;
  /** Pointer moved with no buttons pressed (ghost tracking, cursor readout). */
  onHover?: (world: Vec2) => void;
  /**
   * CSS cursor to show over the canvas (UI_OVERHAUL §55) — e.g. `crosshair`
   * over a pin, `move` over a wire handle. Undefined keeps the pan cursor.
   */
  cursor?: string;
  /**
   * Shift+left press, before the pan gesture claims it: return true to consume
   * it (used by the clock's tick-on-shift-click, UI_OVERHAUL §50).
   */
  onShiftPress?: (world: Vec2) => boolean;
  /** HTML5 drop (palette drag-in), translated to world coords. */
  onDropWorld?: (world: Vec2, e: React.DragEvent) => void;
  /** Extra content in the perf overlay. */
  overlayExtra?: ReactNode;
}

interface BenchState {
  i: number;
  frames: number;
  bounds: Rect;
  renderTimes: number[];
  stamps: number[];
  resolve: (r: BenchResult) => void;
}

export interface BenchResult {
  frames: number;
  wallMs: number;
  rafFps: number;
  avgRenderMs: number;
  p95RenderMs: number;
  maxRenderMs: number;
}

interface FrameSample {
  t: number;
  ms: number;
}

interface CircuitBenchWindow extends Window {
  __circuitBench?: (frames?: number) => Promise<BenchResult>;
}

const BASE_SCALE = 16;
const FRAME_SAMPLE_CAP = 240;

/** Screen-px movement before a right / Shift+left press becomes a pan. */
const PAN_THRESHOLD_PX = 4;

/** Normalize a wheel axis to CSS pixels (trackpads are already pixels). */
function wheelPixels(
  e: WheelEvent,
  axis: "x" | "y",
  view: { width: number; height: number },
): number {
  const raw = axis === "x" ? e.deltaX : e.deltaY;
  // 1 = DOM_DELTA_LINE, 2 = DOM_DELTA_PAGE. A line is a typical 16 px row.
  if (e.deltaMode === 1) return raw * 16;
  if (e.deltaMode === 2) return raw * (axis === "x" ? view.width : view.height);
  return raw;
}

/** A press held back until it's known to be a click, not a pan. */
interface PendingPan {
  x: number;
  y: number;
  /** The mouse button of the press (2 = right, 0 = left). */
  button: number;
}

/** Native Linux pinch event from `crates/app/src/pinch.rs`. */
interface NativePinch {
  phase: "begin" | "change" | "end";
  scale: number;
  x?: number;
  y?: number;
}

export default function CanvasHost({
  draw,
  animate = false,
  showPerf = false,
  classicNav = true,
  invertTouchpad = false,
  invertZoom = false,
  revision = 0,
  themeName = "dark",
  sceneBounds,
  focusRect = null,
  bench = false,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onDoubleClick,
  onHover,
  cursor,
  onShiftPress,
  onDropWorld,
  overlayExtra,
}: CanvasHostProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cameraRef = useRef(new Camera(0, 0, BASE_SCALE));
  /**
   * Bottom zoom slider: the camera's scale mirrored into React (so the handle
   * follows wheel zooming as well as dragging it). The camera itself stays a
   * mutable ref — the 60 FPS path never re-renders — and only a zoom change
   * touches state.
   */
  const [zoom, setZoom] = useState(BASE_SCALE);
  const viewportRef = useRef<Viewport>({ width: 1, height: 1, dpr: 1 });
  const themeRef = useRef<Theme | null>(null);
  const dirtyRef = useRef(true);
  const drawRef = useRef(draw);
  // Keep the animation loop's `draw` current without touching the ref during
  // render (the loop reads it outside React's render phase).
  useLayoutEffect(() => {
    drawRef.current = draw;
  });
  const panRef = useRef<{ x: number; y: number } | null>(null);
  const pendingRef = useRef<PendingPan | null>(null);
  const spaceRef = useRef(false);
  const framesRef = useRef<FrameSample[]>([]);
  const benchRef = useRef<BenchState | null>(null);
  const lastRenderMsRef = useRef<number | null>(null);
  const [fpsText, setFpsText] = useState<string>("idle");
  const alignTimerRef = useRef<number | null>(null);
  const seenSizeRef = useRef(false);

  /**
   * Snap the camera so the canvas's top-left corner lies on a grid line
   * (UI_OVERHAUL §41). Skipped when the nudge would be more than ~8 px, so a
   * pan/zoom at high magnification never lurches; parts stay on the grid either
   * way (they share the camera transform).
   */
  const alignToGrid = useCallback((): void => {
    const cam = cameraRef.current;
    const beforeX = cam.x;
    const beforeY = cam.y;
    cam.alignToGrid(viewportRef.current, gridStepFor(cam.scale));
    if (Math.hypot(cam.x - beforeX, cam.y - beforeY) * cam.scale > 8) {
      cam.x = beforeX;
      cam.y = beforeY;
      return;
    }
    dirtyRef.current = true;
  }, []);

  /**
   * Set the camera scale from the zoom control (slider, ± buttons, the
   * percentage reset): clamped to the camera's limits, grid-aligned, mirrored
   * into React so the control reads back what it set.
   */
  const setScale = useCallback(
    (scale: number): void => {
      const next = Math.min(Camera.MAX_SCALE, Math.max(Camera.MIN_SCALE, scale));
      cameraRef.current.scale = next;
      alignToGrid();
      setZoom(next);
      dirtyRef.current = true;
    },
    [alignToGrid],
  );

  /** Align once the wheel settles (zooming changes the edge's grid phase). */
  const scheduleAlign = useCallback((): void => {
    if (alignTimerRef.current !== null) window.clearTimeout(alignTimerRef.current);
    alignTimerRef.current = window.setTimeout(() => {
      alignTimerRef.current = null;
      alignToGrid();
    }, 160);
  }, [alignToGrid]);

  // Center the camera on the scene bounds.
  useEffect(() => {
    if (sceneBounds === undefined) return;
    const cam = cameraRef.current;
    cam.x = sceneBounds.x + sceneBounds.w / 2;
    cam.y = sceneBounds.y + sceneBounds.h / 2;
    cam.scale = BASE_SCALE;
    alignToGrid();
    setZoom(cam.scale);
    dirtyRef.current = true;
  }, [sceneBounds, alignToGrid]);

  // Frame a revealed critical path (Timing tab). Fit it with a little air, but
  // never zoom in so far that a two-part path fills the screen.
  useEffect(() => {
    if (focusRect === null) return;
    const view = viewportRef.current;
    if (view.width <= 0 || view.height <= 0) return;
    const cam = cameraRef.current;
    const rect = focusRect.rect;
    const pad = 6;
    const fit = Math.min(view.width / (rect.w + pad), view.height / (rect.h + pad), 32);
    cam.scale = Math.min(Camera.MAX_SCALE, Math.max(Camera.MIN_SCALE, fit));
    cam.x = rect.x + rect.w / 2;
    cam.y = rect.y + rect.h / 2;
    alignToGrid();
    setZoom(cam.scale);
    dirtyRef.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key is the replay signal
  }, [focusRect?.key]);

  // Theme resolution.
  useEffect(() => {
    if (containerRef.current !== null) themeRef.current = resolveTheme(containerRef.current);
    dirtyRef.current = true;
  }, [themeName]);

  // External dirty signal.
  useEffect(() => {
    dirtyRef.current = true;
  }, [revision]);

  // A new `draw` closure means the render inputs changed (a View/Settings toggle
  // such as "Show grid", "Show live values", …): repaint even while the canvas is
  // otherwise idle (UI_OVERHAUL §42).
  useEffect(() => {
    dirtyRef.current = true;
  }, [draw]);

  // Size tracking.
  useEffect(() => {
    const el = containerRef.current;
    const canvas = canvasRef.current;
    if (el === null || canvas === null) return;
    const ro = new ResizeObserver(() => {
      // Use the FRACTIONAL layout size (getBoundingClientRect) and the ACTUAL
      // backing/CSS ratio. `clientWidth` rounds to an integer and
      // `devicePixelRatio` is nominal, so on fractional DPRs (Windows 125%/150%)
      // the transform scaled the drawing off the real CSS box — the grid landed
      // a fraction of a pixel away from the chrome that shares its edge
      // (UI_OVERHAUL §37).
      const rect = el.getBoundingClientRect();
      const w = Math.max(1, rect.width);
      const h = Math.max(1, rect.height);
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      viewportRef.current = { width: w, height: h, dpr: canvas.width / w };
      // Align immediately on the first sizing (so the initial view is flush),
      // but debounce later resizes — aligning mid-drag would jitter the content
      // as the dock is resized (UI_OVERHAUL §41).
      if (!seenSizeRef.current) {
        seenSizeRef.current = true;
        alignToGrid();
      } else {
        scheduleAlign();
      }
      dirtyRef.current = true;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [alignToGrid, scheduleAlign]);

  // Render loop.
  useEffect(() => {
    const ctx = canvasRef.current?.getContext("2d", { alpha: false });
    if (ctx == null) return;
    const renderer = new Canvas2DRenderer(ctx);
    let raf = 0;
    const frame = (tMs: number) => {
      raf = requestAnimationFrame(frame);
      const benchState = benchRef.current;
      if (benchState !== null) {
        applyBenchCamera(benchState, cameraRef.current);
        dirtyRef.current = true;
      }
      if (!dirtyRef.current && !animate) return;
      dirtyRef.current = false;

      const theme = themeRef.current ?? FALLBACK_THEME;
      const start = performance.now();
      renderer.beginFrame({
        camera: cameraRef.current,
        viewport: viewportRef.current,
        background: theme.bg,
      });
      drawRef.current(renderer, cameraRef.current, viewportRef.current, theme, tMs);
      renderer.endFrame();
      const renderMs = performance.now() - start;
      lastRenderMsRef.current = renderMs;

      const samples = framesRef.current;
      samples.push({ t: tMs, ms: renderMs });
      if (samples.length > FRAME_SAMPLE_CAP) samples.shift();

      if (benchState !== null) {
        benchState.stamps.push(tMs);
        benchState.renderTimes.push(renderMs);
        benchState.i++;
        if (benchState.i >= benchState.frames) {
          benchRef.current = null;
          benchState.resolve(benchResult(benchState));
        }
      }
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [animate]);

  // Keep the browser/webview from page-zooming under a pinch (Ctrl/⌘+wheel)
  // or Safari's gesture events — the canvas owns that gesture. This is on the
  // window (capture) so it still works when the pointer is over a pointer-events
  // overlay, not just the canvas itself.
  useEffect(() => {
    const stopPageZoom = (e: WheelEvent): void => {
      if (e.ctrlKey || e.metaKey) e.preventDefault();
    };
    const stopGestureZoom = (e: Event): void => {
      e.preventDefault();
    };
    window.addEventListener("wheel", stopPageZoom, { passive: false, capture: true });
    window.addEventListener("gesturestart", stopGestureZoom, {
      passive: false,
      capture: true,
    });
    window.addEventListener("gesturechange", stopGestureZoom, {
      passive: false,
      capture: true,
    });
    window.addEventListener("gestureend", stopGestureZoom, { passive: false, capture: true });
    return () => {
      window.removeEventListener("wheel", stopPageZoom, { capture: true });
      window.removeEventListener("gesturestart", stopGestureZoom, { capture: true });
      window.removeEventListener("gesturechange", stopGestureZoom, { capture: true });
      window.removeEventListener("gestureend", stopGestureZoom, { capture: true });
    };
  }, []);

  // Wheel: pan in classic mode, zoom on Ctrl/⌘+wheel (or a plain wheel when
  // classic navigation is off). Browsers report a trackpad pinch as wheel +
  // ctrlKey, so pinch keeps zooming without any extra gesture code.
  useEffect(() => {
    const host = containerRef.current;
    if (host === null) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const view = viewportRef.current;
      const direction = invertZoom ? -1 : 1;
      if (e.ctrlKey || e.metaKey || !classicNav) {
        const rect = host.getBoundingClientRect();
        cameraRef.current.zoomAt(
          { x: e.clientX - rect.left, y: e.clientY - rect.top },
          Math.exp(-wheelPixels(e, "y", view) * 0.0015 * direction),
          view,
        );
        setZoom(cameraRef.current.scale);
        scheduleAlign();
        dirtyRef.current = true;
        return;
      }
      // Two-finger swipe / mouse wheel: pan both axes. A mouse wheel often has
      // only deltaY, so Shift turns it into horizontal panning.
      const horizontal = e.shiftKey && e.deltaX === 0;
      const pan = invertTouchpad ? -1 : 1;
      const dx = wheelPixels(e, horizontal ? "y" : "x", view) * pan;
      const dy = (horizontal ? 0 : wheelPixels(e, "y", view)) * pan;
      cameraRef.current.panByScreen(dx, dy);
      scheduleAlign();
      dirtyRef.current = true;
    };
    host.addEventListener("wheel", onWheel, { passive: false });
    return () => host.removeEventListener("wheel", onWheel);
  }, [classicNav, invertTouchpad, invertZoom, scheduleAlign]);

  // Safari/WKWebView pinch gestures (Chromium routes pinch through ctrl+wheel
  // above). `scale` is cumulative across the gesture, so zoom by the ratio.
  useEffect(() => {
    const host = containerRef.current;
    if (host === null) return;
    let lastScale = 1;
    const centre = (e: Event): { x: number; y: number } => {
      const rect = host.getBoundingClientRect();
      const g = e as Event & { clientX?: number; clientY?: number };
      return {
        x: (g.clientX ?? rect.width / 2) - rect.left,
        y: (g.clientY ?? rect.height / 2) - rect.top,
      };
    };
    const onStart = (e: Event) => {
      e.preventDefault();
      lastScale = 1;
    };
    const onChange = (e: Event) => {
      e.preventDefault();
      const scale = (e as Event & { scale?: number }).scale;
      if (scale === undefined || !Number.isFinite(scale) || scale <= 0) return;
      const factor = scale / lastScale;
      lastScale = scale;
      cameraRef.current.zoomAt(centre(e), invertZoom ? 1 / factor : factor, viewportRef.current);
      setZoom(cameraRef.current.scale);
      scheduleAlign();
      dirtyRef.current = true;
    };
    const onEnd = (e: Event) => {
      e.preventDefault();
      lastScale = 1;
    };
    host.addEventListener("gesturestart", onStart, { passive: false });
    host.addEventListener("gesturechange", onChange, { passive: false });
    host.addEventListener("gestureend", onEnd, { passive: false });
    return () => {
      host.removeEventListener("gesturestart", onStart);
      host.removeEventListener("gesturechange", onChange);
      host.removeEventListener("gestureend", onEnd);
    };
  }, [invertZoom, scheduleAlign]);

  // Native Linux pinch (`crates/app/src/pinch.rs`). WebKitGTK owns the
  // touchpad gesture in its UI process, so it never reaches JS as a cancelable
  // wheel event: the shell disables WebKit's page zoom and forwards the
  // cumulative scale here instead.
  useEffect(() => {
    if (!isTauri()) return;
    let lastScale = 1;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen<NativePinch>("canvas_pinch", (event) => {
      const p = event.payload;
      if (p.phase === "begin") {
        lastScale = 1;
        return;
      }
      if (p.phase === "end") {
        lastScale = 1;
        return;
      }
      if (!Number.isFinite(p.scale) || p.scale <= 0) return;
      const host = containerRef.current;
      if (host === null) return;
      const rect = host.getBoundingClientRect();
      const hasPoint = p.x !== undefined && p.y !== undefined;
      if (
        hasPoint &&
        (p.x! < rect.left ||
          p.x! > rect.right ||
          p.y! < rect.top ||
          p.y! > rect.bottom ||
          document.elementFromPoint(p.x!, p.y!)?.closest(".canvas-host") !== host)
      ) {
        return;
      }
      const factor = p.scale / lastScale;
      lastScale = p.scale;
      cameraRef.current.zoomAt(
        hasPoint
          ? { x: p.x! - rect.left, y: p.y! - rect.top }
          : { x: rect.width / 2, y: rect.height / 2 },
        invertZoom ? 1 / factor : factor,
        viewportRef.current,
      );
      setZoom(cameraRef.current.scale);
      scheduleAlign();
      dirtyRef.current = true;
    }).then((u) => {
      if (disposed) u();
      else unlisten = u;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [invertZoom, scheduleAlign]);

  // Space held = pan mode (with left button).
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.code === "Space" && (e.target === document.body || e.target === canvasRef.current)) {
        spaceRef.current = true;
        e.preventDefault();
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space") spaceRef.current = false;
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, []);

  // Perf overlay at 2 Hz.
  useEffect(() => {
    const id = setInterval(() => {
      const now = performance.now();
      const recent = framesRef.current.filter((f) => f.t >= now - 1000);
      if (recent.length > 1) {
        const fps = (1000 * (recent.length - 1)) / (recent[recent.length - 1].t - recent[0].t);
        const ms = recent.reduce((acc, f) => acc + f.ms, 0) / recent.length;
        setFpsText(`${fps.toFixed(0)} fps · ${ms.toFixed(2)} ms/frame`);
      } else {
        setFpsText("idle");
      }
    }, 500);
    return () => clearInterval(id);
  }, []);

  // DEV bench hook.
  useEffect(() => {
    if (!import.meta.env.DEV || !bench || sceneBounds === undefined) return;
    const w = window as unknown as CircuitBenchWindow;
    w.__circuitBench = (frames = 600) =>
      new Promise<BenchResult>((resolve) => {
        benchRef.current = {
          i: 0,
          frames,
          bounds: sceneBounds,
          renderTimes: [],
          stamps: [],
          resolve,
        };
      });
    return () => {
      delete w.__circuitBench;
    };
  }, [bench, sceneBounds]);

  // DEV camera hook (e2e world→screen mapping).
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const w = window as unknown as {
      __circuitCamera?: () => { x: number; y: number; scale: number };
    };
    w.__circuitCamera = () => {
      const c = cameraRef.current;
      return { x: c.x, y: c.y, scale: c.scale };
    };
    return () => {
      delete w.__circuitCamera;
    };
  }, []);

  /** Minimal mouse-ish shape both PointerEvent and MouseEvent satisfy. */
  interface CanvasMouse {
    clientX: number;
    clientY: number;
    button: number;
    buttons: number;
    shiftKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
  }

  const worldOf = (e: CanvasMouse): Vec2 => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return cameraRef.current.screenToWorld(
      { x: e.clientX - rect.left, y: e.clientY - rect.top },
      viewportRef.current,
    );
  };

  const infoOf = (e: CanvasMouse): PointerInfo => ({
    button: e.button,
    buttons: e.buttons,
    shiftKey: e.shiftKey,
    ctrlKey: e.ctrlKey,
    altKey: e.altKey,
    clientX: e.clientX,
    clientY: e.clientY,
  });

  return (
    <div
      ref={containerRef}
      className="canvas-host"
      onDragOver={(e) => {
        if (onDropWorld !== undefined) e.preventDefault();
      }}
      onDrop={(e) => {
        if (onDropWorld === undefined) return;
        e.preventDefault();
        const rect = canvasRef.current!.getBoundingClientRect();
        onDropWorld(
          cameraRef.current.screenToWorld(
            { x: e.clientX - rect.left, y: e.clientY - rect.top },
            viewportRef.current,
          ),
          e,
        );
      }}
    >
      <canvas
        ref={canvasRef}
        className="circuit-canvas"
        style={cursor !== undefined ? { cursor } : undefined}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          if (e.button === 1 || (e.button === 0 && spaceRef.current)) {
            panRef.current = { x: e.clientX, y: e.clientY };
            return;
          }
          // Shift+press consumed by a part (a clock tick, §50): no pan starts.
          if (
            e.button === 0 &&
            e.shiftKey &&
            !e.ctrlKey &&
            !e.metaKey &&
            onShiftPress?.(worldOf(e)) === true
          ) {
            return;
          }
          // Right-drag and Shift+left-drag PAN (UI_OVERHAUL §1): hold the
          // press back until we know it isn't a drag. Released without
          // movement, the scene gets a synthesized click, so right-click
          // cancel / subcircuit jump and Shift+click keep working.
          if (e.button === 2 || (e.button === 0 && e.shiftKey && !e.ctrlKey && !e.metaKey)) {
            pendingRef.current = { x: e.clientX, y: e.clientY, button: e.button };
            return;
          }
          onPointerDown?.(worldOf(e), infoOf(e));
        }}
        onPointerMove={(e) => {
          const pan = panRef.current;
          if (pan !== null) {
            cameraRef.current.panByScreen(e.clientX - pan.x, e.clientY - pan.y);
            pan.x = e.clientX;
            pan.y = e.clientY;
            dirtyRef.current = true;
            return;
          }
          const pending = pendingRef.current;
          if (pending !== null) {
            const dx = e.clientX - pending.x;
            const dy = e.clientY - pending.y;
            if (Math.hypot(dx, dy) >= PAN_THRESHOLD_PX) {
              // Pan by the full press delta so content tracks the cursor
              // from the press point (the threshold only gates intent).
              pendingRef.current = null;
              cameraRef.current.panByScreen(dx, dy);
              panRef.current = { x: e.clientX, y: e.clientY };
              dirtyRef.current = true;
            }
            return;
          }
          const world = worldOf(e);
          if (e.buttons === 0) onHover?.(world);
          else onPointerMove?.(world, infoOf(e));
        }}
        onPointerUp={(e) => {
          e.currentTarget.releasePointerCapture(e.pointerId);
          if (panRef.current !== null) {
            panRef.current = null;
            alignToGrid();
            return;
          }
          const pending = pendingRef.current;
          if (pending !== null) {
            // Never moved: this was a click, not a pan. Deliver it whole
            // (left: down+up; right: down only — up is a no-op for it).
            pendingRef.current = null;
            const world = worldOf(e);
            const info = { ...infoOf(e), button: pending.button };
            onPointerDown?.(world, info);
            if (pending.button === 0) onPointerUp?.(world, info);
            return;
          }
          onPointerUp?.(worldOf(e), infoOf(e));
        }}
        onPointerCancel={() => {
          pendingRef.current = null;
          panRef.current = null;
        }}
        onDoubleClick={(e) => {
          onDoubleClick?.(worldOf(e), infoOf(e));
        }}
      />
      {!bench && (
        <div className="canvas-zoom">
          {/* The ± buttons and the percentage are named by `title` only (not
           *  aria-label), so "Zoom" stays the slider's name alone. */}
          <button
            type="button"
            className="zoom-btn"
            title="Zoom out"
            onClick={() => setScale(zoom / 2 ** 0.5)}
          >
            <MinusIcon />
          </button>
          {/* Log₂ of the camera scale, so the range covers exactly the camera's
           *  limits (2..128 px per grid unit) with the default 16 in the
           *  middle — a linear slider would squash every useful zoom into its
           *  first tenth (P2). */}
          <input
            type="range"
            min={1}
            max={7}
            step={0.05}
            value={Math.log2(zoom)}
            aria-label="Zoom"
            onChange={(e) => setScale(2 ** Number(e.target.value))}
          />
          <button
            type="button"
            className="zoom-btn"
            title="Zoom in"
            onClick={() => setScale(zoom * 2 ** 0.5)}
          >
            <PlusIcon />
          </button>
          <button
            type="button"
            className="zoom-value"
            title="Back to 100%"
            onClick={() => setScale(BASE_SCALE)}
          >
            {Math.round((zoom / BASE_SCALE) * 100)}%
          </button>
        </div>
      )}
      {showPerf && (
        <div className="canvas-overlay">
          {fpsText}
          {overlayExtra}
        </div>
      )}
    </div>
  );
}

/** Scripted camera for the benchmark: sweep the bounds with a zoom wobble. */
function applyBenchCamera(bench: BenchState, cam: Camera): void {
  const k = bench.i / bench.frames;
  const b = bench.bounds;
  cam.x = b.x + b.w * k;
  cam.y = b.y + b.h / 2 + Math.sin(k * Math.PI * 4) * b.h * 0.3;
  cam.scale = 4 + 18 * (0.5 - 0.5 * Math.cos(k * Math.PI * 6));
}

function benchResult(bench: BenchState): BenchResult {
  const wallMs = bench.stamps[bench.stamps.length - 1] - bench.stamps[0];
  const sorted = [...bench.renderTimes].sort((a, b) => a - b);
  const avg = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  return {
    frames: bench.frames,
    wallMs,
    rafFps: (1000 * (bench.frames - 1)) / wallMs,
    avgRenderMs: avg,
    p95RenderMs: sorted[Math.floor(sorted.length * 0.95)],
    maxRenderMs: sorted[sorted.length - 1],
  };
}
