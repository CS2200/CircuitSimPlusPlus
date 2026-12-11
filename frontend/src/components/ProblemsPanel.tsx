import { useMemo, useRef } from "react";
import { useModalDialog } from "./useModalDialog";
import type { LoadError } from "../ipc/types";
import type { CircuitDocument } from "../model/document";
import { loadErrorWhere } from "../lib/loadErrorWhere";
import { safeTunnelWidthTarget, tunnelProblems } from "../editor/tunnels";
import { safeWidthFix, type SceneWarning } from "../editor/docScene";

/**
 * Unified Circuit problems panel: live canvas warnings plus the complete error
 * set — load/validation results, fatal runtime halts (with cycle), shorts and
 * command failures. It opens from either status-bar badge or Circuit ▸ Check
 * Circuit; checking validates the live document without disturbing the run.
 * Rows/messages jump to the sheet and part/pin/wire they name when possible.
 */
export default function ProblemsPanel({
  open,
  doc,
  errors,
  warnings = [],
  loadWarnings = [],
  sheetName,
  checking,
  onClose,
  onRecheck,
  onLocate,
  onLocateWarning,
  onFixWidthWarning,
  onFixSafeTunnels,
}: {
  open: boolean;
  doc: CircuitDocument;
  errors: readonly LoadError[];
  /** Live canvas diagnostics (only the open sheet; no load needed). */
  warnings?: readonly SceneWarning[];
  /** Non-fatal engine load notices (migration fallback, digest mismatch). */
  loadWarnings?: readonly LoadError[];
  /** Human sheet name for the warning rows. */
  sheetName?: string;
  checking: boolean;
  onClose: () => void;
  onRecheck: () => void;
  onLocate: (err: LoadError) => void;
  onLocateWarning?: (warning: SceneWarning) => void;
  /** Repair a width mismatch whose intended width is unambiguous. */
  onFixWidthWarning?: (warning: SceneWarning) => void;
  /** Apply the unanimous local width to every safe tunnel group. */
  onFixSafeTunnels?: () => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  useModalDialog(cardRef, { active: open, onEscape: onClose });
  const safeTunnelFixCount = useMemo(
    () =>
      doc.circuits.reduce(
        (n, circuit) =>
          n +
          tunnelProblems(circuit, doc.circuits).filter(
            (problem) => safeTunnelWidthTarget(problem) !== null,
          ).length,
        0,
      ),
    // `doc` mutates in place; the revision is what makes an edit observable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [doc, doc.revision],
  );

  if (!open) return null;
  const warningCount = warnings.length + loadWarnings.length;
  const total = errors.length + warningCount;
  const safeTunnelFixes = safeTunnelFixCount;
  return (
    <div
      className="help-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Circuit problems"
      onClick={onClose}
    >
      <div ref={cardRef} className="settings-card" onClick={(e) => e.stopPropagation()}>
        <div className="settings-head">
          <h2>Circuit problems</h2>
          <span className="settings-hint">
            {checking
              ? "Checking…"
              : total === 0
                ? "No problems found."
                : `${total} item${total === 1 ? "" : "s"} — click a message or Go to open its sheet and highlight the part or wire.`}
          </span>
        </div>
        <section className="settings-section">
          {warningCount > 0 && (
            <>
              <h3 className="problems-subhead">Warnings</h3>
              <ul className="recovery-list">
                {warnings.map((warning, i) => {
                  const fix = onFixWidthWarning === undefined ? null : safeWidthFix(warning);
                  return (
                    <li key={`w${i}`} className="recovery-row problem-warning">
                      <span className="recovery-meta">
                        {onLocateWarning !== undefined ? (
                          <button
                            type="button"
                            className="problem-link"
                            onClick={() => onLocateWarning(warning)}
                            title="Go to this warning"
                          >
                            ⚠ {warning.message}
                          </button>
                        ) : (
                          <strong>⚠ {warning.message}</strong>
                        )}
                        <span className="settings-hint">
                          warning
                          {sheetName !== undefined ? ` · on “${sheetName}”` : ""}
                        </span>
                      </span>
                      <span className="recovery-actions">
                        {fix !== null && (
                          <button
                            className="secondary"
                            title={`Set ${fix.pins
                              .map((p) => `${p.compId}.${p.pin}`)
                              .join(", ")} to ${fix.width} bits`}
                            onClick={() => onFixWidthWarning?.(warning)}
                          >
                            Fix to {fix.width}-bit
                          </button>
                        )}
                        {onLocateWarning !== undefined && (
                          <button onClick={() => onLocateWarning(warning)}>Go</button>
                        )}
                      </span>
                    </li>
                  );
                })}
                {loadWarnings.map((warning, i) => {
                  const where = loadErrorWhere(doc, warning);
                  const canLocate =
                    warning.wire_idx !== undefined ||
                    warning.comp_id !== undefined ||
                    /component '[^']+'/.test(warning.message);
                  return (
                    <li key={`lw${i}`} className="recovery-row problem-warning">
                      <span className="recovery-meta">
                        {canLocate ? (
                          <button
                            type="button"
                            className="problem-link"
                            onClick={() => onLocate(warning)}
                            title="Go to this notice"
                          >
                            ⚠ {warning.message}
                          </button>
                        ) : (
                          <strong>⚠ {warning.message}</strong>
                        )}
                        <span className="settings-hint">
                          load notice
                          {warning.circuit !== "" ? ` · on “${warning.circuit}”` : ""}
                          {where !== null ? ` · ${where}` : ""}
                        </span>
                      </span>
                      {canLocate && (
                        <span className="recovery-actions">
                          <button onClick={() => onLocate(warning)}>Go</button>
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {checking ? (
            <p className="settings-hint">Validating the current document…</p>
          ) : errors.length === 0 ? (
            <p className="settings-hint">
              {warningCount > 0
                ? "The engine accepts this document; the warnings above are still worth fixing."
                : "The engine accepts this document. Save or run it whenever you are ready."}
            </p>
          ) : (
            <>
              <h3 className="problems-subhead">Errors</h3>
              <ul className="recovery-list">
                {errors.map((err, i) => {
                  const where = loadErrorWhere(doc, err);
                  const canLocate =
                    err.wire_idx !== undefined ||
                    err.comp_id !== undefined ||
                    /component '[^']+'/.test(err.message);
                  return (
                    <li key={i} className="recovery-row">
                      <span className="recovery-meta">
                        {canLocate ? (
                          <button
                            type="button"
                            className="problem-link"
                            onClick={() => onLocate(err)}
                            title="Go to this error"
                          >
                            {err.message}
                          </button>
                        ) : (
                          <strong>{err.message}</strong>
                        )}
                        <span className="settings-hint">
                          {err.circuit !== "" ? `on “${err.circuit}”` : "document"}
                          {where !== null ? ` · ${where}` : ""}
                        </span>
                      </span>
                      {canLocate && (
                        <span className="recovery-actions">
                          <button onClick={() => onLocate(err)}>Go</button>
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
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
