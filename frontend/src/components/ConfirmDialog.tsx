import { useRef } from "react";
import { useModalDialog } from "./useModalDialog";

/**
 * A yes/no question in the app's own dialog style (UI_OVERHAUL §99) — used where
 * an action destroys something, like deleting a circuit. Replaces
 * `window.confirm`, which is unstyled, blocks the page, and reads like an error.
 *
 * Escape and clicking outside cancel. A destructive dialog focuses **Cancel**
 * so a stray Enter cannot confirm it; a non-destructive one focuses Confirm.
 */
export default function ConfirmDialog({
  title,
  body,
  confirmLabel,
  danger = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  /** The confirm button is styled as destructive. */
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  useModalDialog(cardRef, {
    onEscape: onCancel,
    initialFocusRef: danger ? cancelRef : confirmRef,
  });

  return (
    <div
      className="help-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onCancel}
    >
      <div
        ref={cardRef}
        className="settings-card confirm-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-head">
          <h2>{title}</h2>
        </div>
        <p className="settings-hint confirm-body">{body}</p>
        <div className="settings-foot confirm-foot">
          <button ref={cancelRef} className="secondary" onClick={onCancel}>
            Cancel
          </button>
          <button ref={confirmRef} className={danger ? "danger" : undefined} onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
