import { useEffect, useState, useSyncExternalStore } from "react";
import type { SimController } from "../sim/controller";
import type { CircuitDocument } from "../model/document";
import type { HaltReason, LoadError, Watch } from "../ipc/types";
import { mergeTunnelLoadErrors } from "../lib/tunnelDiagnostics";
import RunUntilDialog from "./RunUntilDialog";
import {
  CircuitIcon,
  CloseIcon,
  PauseIcon,
  PlayIcon,
  ResetIcon,
  StepIcon,
  UndoIcon,
  WaveIcon,
} from "./icons";

/**
 * Slider notches at the "nice" clock values (slider exponents, where
 * hz = 10^(exp/10)): 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000 Hz. Decades get
 * a taller mark (UI_OVERHAUL §19).
 */
const SPEED_NOTCHES = [0, 3, 7, 10, 13, 17, 20, 23, 27, 30];
const DECADE_EXPS = new Set([0, 10, 20, 30]);

/**
 * Simulation transport bar (FRONTEND.md U5; restyled UI_OVERHAUL §94): play /
 * pause, step one tick, reset, run-to-cycle-N, the speed slider (log scale),
 * and the cycle / effective-Hz telemetry. Load errors and halts surface as a
 * banner under the header.
 *
 * Commands auto-load the current document into the core, and reload it when
 * the editor changed since the last load (the engine holds its own snapshot,
 * so edits are invisible to it until a command re-syncs).
 */
/** Transport/view state the bar shares with the Simulation and View menus. */
export interface SimBarTransport {
  /** Critical-path highlight toggle state (U7). */
  pathOn: boolean;
  onTogglePath: () => void;
  /** Speed slider exponent (hz = 10^(exp/10)); lifted to App so the
   *  Simulation menu's speed presets share the same state. */
  hzExp: number;
  onHzExp: (exp: number) => void;
  /** The waveform viewer is showing (§96: its toggle lives here, beside Play). */
  waveOpen?: boolean;
  onToggleWave?: () => void;
}

/** Jump targets / reporting for the errors shown in the banner. */
export interface SimBarProblems {
  /** Jump to the part a load error names (§100); absent = no Fix buttons. */
  onLocateError?: (err: LoadError) => void;
  /** Human "where" for an error (part/pin + grid position), from the document. */
  errorWhere?: (err: LoadError) => string | null;
  /** Click a fatal halt: open the root sheet and select the part it names. */
  onLocateHalt?: () => void;
  /** Click a short: select a wire carrying one of the contended nets. */
  onLocateShort?: () => void;
  /** Mirror transport-command failures into the App's unified problem list. */
  onCommandError?: (message: string | null) => void;
}

/** Repairs/drops the editor loader had to make on open/reload. */
export interface SimBarRepairs {
  items: readonly string[] | null;
  /** Write the repaired document (the student chose the cleaned copy). */
  onSave?: () => void;
  /** Put the pre-repair document back in the editor; the file stays untouched. */
  onKeepOriginal?: () => void;
}

export default function SimBar({
  ctl,
  doc,
  onReset,
  transport,
  problems,
  repairs,
}: {
  ctl: SimController;
  doc: CircuitDocument;
  /** Reset = engine reset + autoload re-applies (DESIGN.md §5.2). */
  onReset: () => Promise<void>;
  transport: SimBarTransport;
  problems: SimBarProblems;
  repairs?: SimBarRepairs;
}) {
  const { pathOn, onTogglePath, hzExp, onHzExp, waveOpen = false, onToggleWave } = transport;
  const { onLocateError, errorWhere, onLocateHalt, onLocateShort, onCommandError } = problems;
  const repairItems = repairs?.items ?? null;
  const onSaveRepairs = repairs?.onSave;
  const onKeepOriginalRepairs = repairs?.onKeepOriginal;
  useSyncExternalStore(ctl.store.subscribe, ctl.store.getVersion.bind(ctl.store));
  const s = ctl.store;
  // The core's bitsize error names the first pin on a merged net; the tunnel
  // diagnostic names the port that actually disagrees. Prefer the tunnel row.
  const loadErrors =
    s.loadErrors.length > 0 ? mergeTunnelLoadErrors(s.loadErrors, doc) : s.loadErrors;
  const [runTo, setRunTo] = useState("");
  const [cmdError, setCmdError] = useState<string | null>(null);
  const [watchOpen, setWatchOpen] = useState(false);
  /** Last-used "run until…" conditions, so reopening the dialog shows them. */
  const [watches, setWatches] = useState<Watch[]>([]);
  const hz = Math.round(10 ** (hzExp / 10));
  const running = s.status?.running ?? false;
  /** Paused at a breakpoint — a stop, but not a failure (docs/ipc.md §3). */
  // A breakpoint, a floating read, and a caller watch are all *pauses* (contract v1.4/v1.6):
  // the run carries on when play is pressed again, so the bar offers that rather than looking stuck.
  const paused =
    s.halted?.reason === "breakpoint" ||
    s.halted?.reason === "floating-read" ||
    s.halted?.reason === "stop";

  const guard = (p: Promise<void>) =>
    p.catch((e: unknown) => {
      const message = String(e);
      setCmdError(message);
      onCommandError?.(message);
    });

  const withLoadedDoc = async (cmd: () => Promise<void>) => {
    setCmdError(null);
    onCommandError?.(null);
    // Reloads when nothing is loaded *or* the editor changed since the last
    // load, so edits are never simulated against a stale snapshot.
    const ok = await ctl.resync(doc);
    if (!ok) return;
    await guard(cmd());
  };

  /**
   * "Run until…" (contract v1.6): install the conditions, then run. `resync`
   * first — a watch name is validated against the loaded design — and a bad
   * name/literal surfaces as an `error` halt in the banner, not a throw.
   */
  const runUntil = (watch: Watch[]) => {
    setWatches(watch);
    setWatchOpen(false);
    void withLoadedDoc(async () => {
      await ctl.setWatch(watch);
      await ctl.play(hz);
    });
  };

  /**
   * One tick, force-stopping a running clock first. While playing, the play
   * thread owns the timeline, so a bare step would be a no-op — Ctrl+J after
   * Ctrl+K must stop the clock and then take its tick.
   */
  const stepOneTick = async () => {
    if (ctl.store.status?.running ?? false) await guard(ctl.pause());
    await withLoadedDoc(() => ctl.stepTick());
  };

  /** Rewind one cycle; pauses first, like a step, so undo is deterministic. */
  const stepBackCycle = async () => {
    if (ctl.store.status?.running ?? false) await guard(ctl.pause());
    await withLoadedDoc(() => ctl.stepBack());
  };

  // Sim keyboard map (UX decision): Ctrl+J step one tick, Ctrl+R reset,
  // Ctrl+K run (until halt) / pause. Handled here so they work regardless
  // of canvas focus; text fields are left alone.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      )
        return;
      if (document.querySelector(".help-overlay") !== null) return;
      const key = e.key.toLowerCase();
      if (key === "j") {
        e.preventDefault();
        if (e.shiftKey) void stepBackCycle();
        else void stepOneTick();
      } else if (key === "r") {
        e.preventDefault(); // not the browser reload
        void onReset();
      } else if (key === "k") {
        e.preventDefault();
        if (e.shiftKey)
          setWatchOpen(true); // Ctrl+Shift+K → "Run until…"
        else if (ctl.store.status?.running ?? false) void guard(ctl.pause());
        else void withLoadedDoc(() => ctl.play(hz));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctl, doc, hz, onReset]);

  /**
   * What the banner is saying, as one string: dismissing it (×) hides THAT
   * message only — a different problem, or the same one coming back after a
   * fix, shows again (UI_OVERHAUL §99).
   */
  const bannerKey = JSON.stringify([
    s.halted?.cycle,
    s.halted?.reason,
    s.halted?.details,
    loadErrors[0]?.message,
    loadErrors.length,
    cmdError,
    s.contendedNets.size,
    repairItems?.length ?? 0,
  ]);
  const [dismissedBanner, setDismissedBanner] = useState<string | null>(null);
  // A pending repair is a decision, so it always shows; ordinary notices can be
  // dismissed until the problem changes.
  const hasRepairs = repairItems !== null && repairItems.length > 0;
  const bannerUp =
    hasRepairs ||
    ((s.halted !== null ||
      loadErrors.length > 0 ||
      cmdError !== null ||
      s.contendedNets.size > 0) &&
      dismissedBanner !== bannerKey);

  return (
    <>
      <div className={`simbar${running ? " running" : ""}`}>
        <div className="sim-group sim-transport">
          <button
            className="sim-play"
            aria-label={running ? "Pause" : "Run"}
            aria-pressed={running}
            title={running ? "Pause (Ctrl+K)" : "Run until a halt or a breakpoint (Ctrl+K)"}
            onClick={() => (running ? guard(ctl.pause()) : withLoadedDoc(() => ctl.play(hz)))}
          >
            {running ? <PauseIcon /> : <PlayIcon />}
          </button>
          {/* The accessible name stays the bare verb the keyboard help uses. */}
          <button
            className="sim-btn"
            aria-label="tick"
            title="Step one tick — half a clock cycle; stops the clock if running (Ctrl+J)"
            onClick={() => void stepOneTick()}
          >
            <StepIcon />
            <span className="sim-btn-label">Tick</span>
          </button>
          <button
            className="sim-btn"
            aria-label="step back"
            title="Step back one cycle — inspect the state just before a fault (Ctrl+Shift+J)"
            onClick={() => void stepBackCycle()}
          >
            <UndoIcon />
            <span className="sim-btn-label">Back</span>
          </button>
          <button
            className="sim-btn"
            title="Reset: fresh engine state; memory autoload files re-apply (Ctrl+R)"
            onClick={() => void onReset()}
          >
            <ResetIcon />
            <span className="sim-btn-label">Reset</span>
          </button>
        </div>
        <div className="sim-group sim-runto">
          <input
            type="number"
            min={0}
            placeholder="cycle #"
            aria-label="Run to cycle"
            value={runTo}
            onChange={(e) => setRunTo(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && runTo !== "") {
                void withLoadedDoc(() => ctl.runUntil(Number(runTo)));
              }
            }}
          />
          <button
            className="sim-btn"
            disabled={runTo === ""}
            title="Run until the simulation reaches this cycle"
            onClick={() => withLoadedDoc(() => ctl.runUntil(Number(runTo)))}
          >
            Run to
          </button>
          <button
            className="sim-btn"
            title="Run until a condition on a named probe holds (Ctrl+Shift+K)"
            onClick={() => setWatchOpen(true)}
          >
            Run until…
          </button>
        </div>
        <label className="sim-group sim-speed" title={`Clock speed: ${hz.toLocaleString()} Hz`}>
          <span className="sim-speed-slider">
            <input
              type="range"
              min={0}
              max={30}
              step={1}
              value={hzExp}
              aria-label="Clock speed"
              onChange={(e) => {
                const exp = Number(e.target.value);
                onHzExp(exp);
                if (running) void guard(ctl.play(Math.round(10 ** (exp / 10))));
              }}
            />
            {/* The notch strip is inset by the thumb radius and the slider's
             *  thumb is a fixed 12px, so a notch at fraction f sits exactly
             *  where the thumb centre lands (UI_OVERHAUL §19). */}
            <span className="sim-notches">
              {SPEED_NOTCHES.map((exp) => (
                <span
                  key={exp}
                  className={`sim-notch${DECADE_EXPS.has(exp) ? " major" : ""}`}
                  style={{ left: `${((exp / 30) * 100).toFixed(3)}%` }}
                  title={`${Math.round(10 ** (exp / 10)).toLocaleString()} Hz`}
                />
              ))}
            </span>
          </span>
          <span className="sim-speed-value">{hz.toLocaleString()} Hz</span>
        </label>
        <span
          className={`sim-status${running ? " live" : ""}`}
          title={running ? "Running — the clock is advancing" : "Paused — the current cycle"}
        >
          <span className="sim-status-dot" aria-hidden="true" />
          {s.loaded ? (
            <>
              cycle {s.cycle}
              {running && s.status !== null && ` · ${s.status.eff_hz.toLocaleString()} Hz eff.`}
            </>
          ) : (
            "not loaded — any command loads the circuit"
          )}
        </span>
        {onToggleWave !== undefined && (
          // The trace is what a run PRODUCES, so its door sits with the run
          // controls, labelled — it used to be an unlabelled icon in the
          // header's top-right corner that nobody found (§96).
          <button
            className={`sim-wave${waveOpen ? " active" : ""}`}
            aria-label={waveOpen ? "Back to the circuit" : "Waveform viewer"}
            aria-pressed={waveOpen}
            title={
              waveOpen
                ? "Back to the circuit (Ctrl+Alt+W)"
                : "Waveform viewer — trace signals over time (Ctrl+Alt+W)"
            }
            onClick={onToggleWave}
          >
            {waveOpen ? <CircuitIcon /> : <WaveIcon />}
            <span className="sim-btn-label">{waveOpen ? "Circuit" : "Waveform"}</span>
          </button>
        )}
        {s.timing !== null && (
          <button
            className={`sim-tobs${pathOn ? " active" : ""}`}
            aria-pressed={pathOn}
            title="Observed critical path (DTA) — click to highlight it; Ctrl+Alt+P for the path table"
            onClick={onTogglePath}
          >
            T_obs {s.timing.t_obs} ns
          </button>
        )}
      </div>
      {/* Polite, not assertive: a short's message includes the cycle and can
          change every tick, so an alert role would re-announce it continuously. */}
      {bannerUp && (
        <div
          className={`sim-banner${paused ? " breakpoint" : ""}${hasRepairs ? " repairs" : ""}`}
          role="status"
          aria-live="polite"
        >
          {/* A pending repair is a decision, not a notice: no dismiss button
              until the student saves the cleaned copy or keeps the original. */}
          {repairItems === null && (
            <button
              type="button"
              className="sim-banner-close"
              aria-label="Dismiss"
              title="Dismiss — it comes back if the problem changes"
              onClick={() => {
                setDismissedBanner(bannerKey);
                setCmdError(null);
                onCommandError?.(null);
              }}
            >
              <CloseIcon />
            </button>
          )}
          {repairItems !== null && repairItems.length > 0 && (
            <div className="sim-load-errors sim-repairs">
              <span>
                🔧 Repaired {repairItems.length} item{repairItems.length === 1 ? "" : "s"} on load —
                the file on disk is untouched until you choose:
              </span>
              <ul>
                {repairItems.map((message, i) => (
                  <li key={i}>{message}</li>
                ))}
              </ul>
              {(onSaveRepairs !== undefined || onKeepOriginalRepairs !== undefined) && (
                <span className="sim-repairs-actions">
                  {onSaveRepairs !== undefined && (
                    <button type="button" className="sim-err-fix" onClick={onSaveRepairs}>
                      Save repaired file
                    </button>
                  )}
                  {onKeepOriginalRepairs !== undefined && (
                    <button type="button" className="sim-err-fix" onClick={onKeepOriginalRepairs}>
                      Keep file as-is
                    </button>
                  )}
                </span>
              )}
            </div>
          )}
          {s.halted !== null &&
            (paused ? (
              // A breakpoint, a floating read, and a caller watch are not failures
              // (docs/ipc.md §3): the run stopped where it was asked to and the transport
              // stays armed, so the banner says what to do next rather than what went wrong.
              <span className="sim-breakpoint">
                ⏸ {pauseLabel(s.halted.reason)} at cycle {s.halted.cycle} —{" "}
                {haltMessage(s.halted.details)}. Step or run to continue.
              </span>
            ) : onLocateHalt !== undefined ? (
              <button
                type="button"
                className="sim-banner-link"
                onClick={onLocateHalt}
                title="Go to the part this halt names"
              >
                ⛔ Halted at cycle {s.halted.cycle} — {s.halted.reason}: {s.halted.details}
              </button>
            ) : (
              <span>
                ⛔ Halted at cycle {s.halted.cycle} — {s.halted.reason}: {s.halted.details}
              </span>
            ))}
          {loadErrors.length > 0 && (
            // Every problem, WHERE it is, and a way there (§100): the bare first
            // message gave no sheet, so a problem on another sheet looked like
            // one that refused to clear after the visible one was fixed.
            <div className="sim-load-errors">
              <span>
                ⛔ Load failed ({loadErrors.length} {loadErrors.length === 1 ? "error" : "errors"})
                — it clears by itself once fixed:
              </span>
              <ul>
                {loadErrors.slice(0, 3).map((e, i) => {
                  const where = errorWhere?.(e) ?? null;
                  return (
                    <li key={i}>
                      {onLocateError !== undefined && locatable(e) ? (
                        <button
                          type="button"
                          className="sim-err-msg sim-err-link"
                          onClick={() => onLocateError(e)}
                          title="Go to the part or wire this is about"
                        >
                          {e.message}
                        </button>
                      ) : (
                        <span className="sim-err-msg">{e.message}</span>
                      )}
                      {e.circuit !== "" && <span className="sim-err-where"> on “{e.circuit}”</span>}
                      {where !== null && <span className="sim-err-where"> — {where}</span>}
                      {onLocateError !== undefined && locatable(e) && (
                        <button
                          type="button"
                          className="sim-err-fix"
                          onClick={() => onLocateError(e)}
                          title="Go to the part or wire this is about"
                        >
                          Fix
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
              {loadErrors.length > 3 && <span>…and {loadErrors.length - 3} more</span>}
            </div>
          )}
          {cmdError !== null && <span>⛔ {cmdError}</span>}
          {s.contendedNets.size > 0 &&
            (onLocateShort !== undefined ? (
              <button
                type="button"
                className="sim-short sim-banner-link"
                data-short-nets={s.contendedNets.size}
                onClick={onLocateShort}
                title="Go to a wire on the shorted net"
              >
                ⚠ You&apos;ve got a short — {s.contendedNets.size} net
                {s.contendedNets.size === 1 ? "" : "s"} driven both 1 (high) and 0 (low) at once, so
                the value there is unknown (X). Two enabled drivers are fighting: the wire is
                highlighted in red.
              </button>
            ) : (
              <span className="sim-short" data-short-nets={s.contendedNets.size}>
                ⚠ You&apos;ve got a short — {s.contendedNets.size} net
                {s.contendedNets.size === 1 ? "" : "s"} driven both 1 (high) and 0 (low) at once, so
                the value there is unknown (X). Two enabled drivers are fighting: the wire is
                highlighted in red.
              </span>
            ))}
        </div>
      )}
      {watchOpen && (
        <RunUntilDialog
          named={s.named}
          initial={watches}
          onRun={runUntil}
          onClose={() => setWatchOpen(false)}
        />
      )}
    </>
  );
}

/** A load error the editor can point at: it names a component, by id or index. */
function locatable(e: LoadError): boolean {
  return e.wire_idx !== undefined || e.comp_id !== undefined || /component '[^']+'/.test(e.message);
}

/**
 * A halt's message without the contract's `comp <id> pin "<pin>": ` prefix
 * (docs/ipc.md §5). The banner is a sentence, and the part it names is already
 * ringed on the canvas — the one place the id belongs is the console.
 */
function haltMessage(details: string): string {
  return details.replace(/^comp \d+ pin "[^"]*":\s*/, "");
}

/** A short noun for a non-fatal pause, by reason (docs/ipc.md §3). */
function pauseLabel(reason: HaltReason): string {
  switch (reason) {
    case "breakpoint":
      return "Breakpoint";
    case "floating-read":
      return "Paused on an unknown value";
    case "stop":
      return "Stop condition met";
    default:
      return "Paused";
  }
}
