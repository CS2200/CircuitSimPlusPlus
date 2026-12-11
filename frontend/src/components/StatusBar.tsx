import type { CSSProperties } from "react";
import type { EditorStatus } from "./EditorCanvas";

/** `title` text for a count chip: the first six items, then a remainder line. */
function summaryTitle(items: readonly string[]): string {
  const head = items
    .slice(0, 6)
    .map((m) => `• ${m}`)
    .join("\n");
  return items.length > 6 ? `${head}\n… and ${items.length - 6} more` : head;
}

/**
 * The status bar: sheet/instance scope, live editing hints, the warning and
 * error chips (both open the unified problems panel), the pointer readout, and
 * the shortcuts hint. Kept out of `App.tsx` so the bar's presentation is one
 * component with explicit inputs rather than a tail of a 3k-line file.
 */
export default function StatusBar({
  scope,
  inInstance,
  instancePath,
  sheetName,
  status,
  warningMessages,
  errorMessages,
  onReview,
}: {
  /** Scope hue for the active subcircuit sheet, or null at the top level. */
  scope: number | null;
  inInstance: boolean;
  instancePath: string;
  sheetName: string | undefined;
  status: EditorStatus | null;
  warningMessages: readonly string[];
  errorMessages: readonly string[];
  /** Open the problems panel (and run a fresh Check Circuit). */
  onReview: () => void;
}) {
  return (
    <footer className="app-statusbar">
      {(scope !== null || inInstance) && (
        <span
          className={`statusbar-scope${inInstance ? " statusbar-scope--instance" : ""}`}
          style={{ "--scope-hue": String(scope ?? 0) } as CSSProperties}
        >
          {inInstance
            ? `inside INSTANCE ${instancePath} of ${sheetName} — showing this instance's live values`
            : `in ${sheetName} — instances follow this definition`}
        </span>
      )}
      {status?.placing && (
        <span>placing {status.placing} — click to drop, R rotate, Esc cancel</span>
      )}
      {status?.pasting != null && (
        <span>
          pasting {status.pasting} part{status.pasting === 1 ? "" : "s"} — move to position, click
          or Enter to drop, Esc cancel
        </span>
      )}
      {status?.wiring && (
        <span>wiring — click a pin to finish, click to plant a bend, Esc cancel</span>
      )}
      {status !== null && status.selection > 0 && <span>{status.selection} selected</span>}
      {warningMessages.length > 0 && (
        <button
          type="button"
          className="statusbar-warnings"
          aria-label={`Review ${warningMessages.length} warning${
            warningMessages.length === 1 ? "" : "s"
          }`}
          title={summaryTitle(warningMessages)}
          onClick={onReview}
        >
          ⚠ {warningMessages.length} warning{warningMessages.length === 1 ? "" : "s"}
        </button>
      )}
      {errorMessages.length > 0 && (
        <button
          type="button"
          className="statusbar-errors"
          data-error-count={errorMessages.length}
          aria-label={`Review ${errorMessages.length} error${errorMessages.length === 1 ? "" : "s"}`}
          title={summaryTitle(errorMessages)}
          onClick={onReview}
        >
          ⛔ {errorMessages.length} error{errorMessages.length === 1 ? "" : "s"}
        </button>
      )}
      {status?.cursor && (
        <span className="statusbar-coords" title="Pointer position, in grid units">
          {status.cursor.x.toFixed(1)}, {status.cursor.y.toFixed(1)}
        </span>
      )}
      <span className="statusbar-hint">
        press <kbd>?</kbd> for shortcuts
      </span>
    </footer>
  );
}
