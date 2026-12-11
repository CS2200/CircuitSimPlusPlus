import { useEffect, useRef, useState } from "react";
import { useModalDialog } from "./useModalDialog";
import { APP_VERSION, checkForUpdate, dismiss, GITHUB_REPO, type UpdateInfo } from "../update";

/**
 * Update nudge dialog + About card (DESIGN.md §9, FRONTEND.md U8).
 *
 * UpdateNudge: appears once at startup when a newer GitHub release exists;
 * dismissible for that version ("don't show again" persists per version),
 * never forced, never auto-installs.
 *
 * AboutCard: version + the first-launch warning, opened from the header.
 */

export function UpdateNudge({ enabled = true }: { enabled?: boolean }) {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  useModalDialog(cardRef, {
    active: info !== null,
    onEscape: () => setInfo(null),
  });

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void checkForUpdate().then((u) => {
      if (!cancelled) setInfo(u);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  if (info === null) return null;
  return (
    <div className="help-overlay">
      <div
        ref={cardRef}
        className="help-card update-nudge"
        role="dialog"
        aria-label="Update available"
      >
        <h2>A newer CircuitSim++ is out</h2>
        <p>
          You're on <strong>{APP_VERSION}</strong>; the latest release is{" "}
          <strong>{info.latest}</strong>.
        </p>
        <p className="help-dismiss">Upgrading keeps you compatible with the autograder.</p>
        <div className="prop-actions">
          <a className="update-link" href={info.url} target="_blank" rel="noreferrer">
            Download {info.latest}
          </a>
          <button
            className="secondary"
            onClick={() => {
              dismiss(info.latest);
              setInfo(null);
            }}
          >
            Don't show again for {info.latest}
          </button>
          <button className="secondary" onClick={() => setInfo(null)}>
            Later
          </button>
        </div>
      </div>
    </div>
  );
}

export function AboutCard({ onClose }: { onClose: () => void }) {
  const cardRef = useRef<HTMLDivElement>(null);
  useModalDialog(cardRef, { onEscape: onClose });
  return (
    <div
      className="help-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="About CircuitSim++"
      onClick={onClose}
    >
      <div ref={cardRef} className="help-card" onClick={(e) => e.stopPropagation()}>
        <h2>CircuitSim++</h2>
        <p>
          Version <strong>{APP_VERSION}</strong> — the CS 2200 circuit simulator.
        </p>
        <p>
          Release builds aren't <strong>notarized</strong> — macOS is self-signed, Windows and Linux
          are unsigned — so your operating system may warn the first time you launch it. That
          warning is expected and safe to dismiss; since you are reading this, you have already got
          past it.
        </p>
        <p>
          If you ever need a fresh copy, download it from the{" "}
          <a
            className="update-link"
            href={`https://github.com/${GITHUB_REPO}/releases`}
            target="_blank"
            rel="noreferrer"
          >
            CircuitSim++ download page
          </a>
          .
        </p>
        <p className="help-dismiss">click anywhere or press Esc to dismiss</p>
      </div>
    </div>
  );
}
