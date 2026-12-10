import { useEffect, useRef, useState } from "react";

/**
 * A single-line text prompt in the app's own dialog style (UI_OVERHAUL §99).
 * Replaces `window.prompt`, which is unstyled, blocks the page, and reads like
 * a browser error. Enter submits, Escape or clicking outside cancels.
 */
export default function TextPromptDialog({
  title,
  label,
  initial = "",
  confirmLabel = "OK",
  onConfirm,
  onCancel,
}: {
  title: string;
  label: string;
  initial?: string;
  confirmLabel?: string;
  onConfirm: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  return (
    <div
      className="help-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onCancel}
    >
      <form
        className="settings-card confirm-card prompt-card"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          onConfirm(value);
        }}
      >
        <div className="settings-head">
          <h2>{title}</h2>
        </div>
        <label className="prompt-field">
          <span className="settings-hint">{label}</span>
          <input
            ref={inputRef}
            className="prompt-input"
            value={value}
            spellCheck={false}
            onChange={(e) => setValue(e.target.value)}
          />
        </label>
        <div className="settings-foot confirm-foot">
          <button type="button" className="secondary" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit">{confirmLabel}</button>
        </div>
      </form>
    </div>
  );
}
