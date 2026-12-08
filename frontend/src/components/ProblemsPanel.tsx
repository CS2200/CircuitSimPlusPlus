import { useEffect } from "react";
import type { LoadError } from "../ipc/types";
import type { CircuitDocument } from "../model/document";
import { loadErrorWhere } from "../lib/loadErrorWhere";
import { safeTunnelWidthTarget, tunnelProblems } from "../editor/tunnels";

/**
 * “Check circuit” results (the editor's Problems panel). The load banner shows
 * at most three errors and only after a load; this lists the complete set on
 * demand, without disturbing the running simulation, and every row can jump to
 * its sheet/part/wire.
 */
export default function ProblemsPanel({
  open,
  doc,
  errors,
  checking,
  onClose,
  onRecheck,
  onLocate,
  onFixSafeTunnels,
}: {
  open: boolean;
  doc: CircuitDocument;
  errors: readonly LoadError[];
  checking: boolean;
  onClose: () => void;
  onRecheck: () => void;
  onLocate: (err: LoadError) => void;
  /** Apply the unanimous local width to every safe tunnel group. */
  onFixSafeTunnels?: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  if (!open) return null;
  const safeTunnelFixes = doc.circuits.reduce(
    (n, circuit) =>
      n +
      tunnelProblems(circuit, doc.circuits).filter(
        (problem) => safeTunnelWidthTarget(problem) !== null,
      ).length,
    0,
  );
  return (
    <div
      className="help-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Circuit problems"
      onClick={onClose}
    >
      <div className="settings-card" onClick={(e) => e.stopPropagation()}>
        <div className="settings-head">
          <h2>Circuit problems</h2>
          <span className="settings-hint">
            {checking
              ? "Checking…"
              : errors.length === 0
                ? "No problems found."
                : `${errors.length} problem${errors.length === 1 ? "" : "s"} — Go opens the sheet and highlights the part or wire.`}
          </span>
        </div>
        <section className="settings-section">
          {checking ? (
            <p className="settings-hint">Validating the current document…</p>
          ) : errors.length === 0 ? (
            <p className="settings-hint">
              The engine accepts this document. Save or run it whenever you are ready.
            </p>
          ) : (
            <ul className="recovery-list">
              {errors.map((err, i) => {
                const where = loadErrorWhere(doc, err);
                return (
                  <li key={i} className="recovery-row">
                    <span className="recovery-meta">
                      <strong>{err.message}</strong>
                      <span className="settings-hint">
                        {err.circuit !== "" ? `on “${err.circuit}”` : "document"}
                        {where !== null ? ` · ${where}` : ""}
                      </span>
                    </span>
                    <span className="recovery-actions">
                      <button onClick={() => onLocate(err)}>Go</button>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
        <div className="settings-foot">
          {onFixSafeTunnels !== undefined && safeTunnelFixes > 0 && (
            <button onClick={onFixSafeTunnels}>
              Fix {safeTunnelFixes} safe tunnel width{safeTunnelFixes === 1 ? "" : "s"}
            </button>
          )}
          <button onClick={onRecheck} disabled={checking}>
            Recheck
          </button>
          <button className="secondary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
