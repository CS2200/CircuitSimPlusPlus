import { Fragment, useMemo, useState } from "react";

import { simulationRoot, type CircuitDocument } from "../model/document";
import { pathChain } from "../model/timing";
import type { TimingUpdate } from "../ipc/types";

/** Rows shown before the "Show all" expander. */
const TOP_ROWS = 10;

/**
 * The DTA critical-path table (right-dock "Timing" tab).
 *
 * The engine records the longest distinct observed paths of a run (contract
 * v1.8). This lists them longest-first with their component chains. Clicking a
 * row selects it, jumps back to the circuit it lives on and replays the flow
 * animation on the canvas — the table is the map, the canvas is the lesson.
 */
export default function TimingPanel({
  doc,
  timing,
  stale = false,
  selected = null,
  onSelectPath,
}: {
  doc: CircuitDocument;
  /** The last observed report, or null before the first run. */
  timing: TimingUpdate | null;
  /** True when the report is from before the most recent load/reset. */
  stale?: boolean;
  /** Index of the selected path, or null. */
  selected?: number | null;
  onSelectPath: (index: number) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const paths = useMemo(() => timing?.paths ?? [], [timing]);
  const visible = showAll ? paths : paths.slice(0, TOP_ROWS);
  const rootName = doc.circuits[simulationRoot(doc.circuits)]?.name ?? "";
  const chains = useMemo(() => paths.map((p) => pathChain(doc, p)), [doc, paths]);

  if (timing === null || paths.length === 0) {
    const ran = timing !== null;
    return (
      <div className="timing-panel">
        <div className="timing-head">
          <span className="timing-title">Critical paths</span>
        </div>
        <div className="timing-empty">
          <p>
            {ran
              ? stale
                ? "The previous run recorded no paths."
                : "The last run recorded no paths."
              : "No paths observed yet."}
          </p>
          <p className="timing-empty-hint">
            {ran
              ? "No causal chain was recorded — every part may be ideal, the circuit may have no clocked parts, or the settle came from a poked input."
              : "Run the circuit — Play, Tick, or Run until — and the longest settling chains of that run appear here, longest first."}
          </p>
        </div>
        {timing !== null && (
          <div className="timing-stats">
            <span>
              <span className="timing-stat-label">T_obs</span> {timing.t_obs} ns
            </span>
            <span>
              <span className="timing-stat-label">est. total</span> {timing.est_time} ns
            </span>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="timing-panel">
      <div className="timing-head">
        <span className="timing-title">Critical paths</span>
        <span className="timing-count">
          {paths.length} path{paths.length === 1 ? "" : "s"}
        </span>
      </div>
      <p className="timing-sub">
        Longest observed settle first
        {stale ? " (from the previous run — run again to refresh)" : ""}. Click one to jump to its
        circuit and replay the flow.
      </p>
      <div className="timing-stats">
        <span>
          <span className="timing-stat-label">T_obs</span> {timing.t_obs} ns
        </span>
        <span>
          <span className="timing-stat-label">est. total</span> {timing.est_time} ns
        </span>
      </div>

      <ol className="timing-list" aria-label="Longest observed critical paths">
        {visible.map((path, index) => {
          const chain = chains[index] ?? [];
          const active = selected === index;
          const width = Math.max(4, (path.delay_ns / (paths[0]?.delay_ns || 1)) * 100);
          return (
            <li key={`${path.delay_ns}:${index}`}>
              <button
                type="button"
                className={`timing-row${active ? " selected" : ""}`}
                aria-pressed={active}
                onClick={() => onSelectPath(index)}
                title={`Delay ${path.delay_ns} ns — ${chain.map((c) => c.name).join(" → ")}`}
              >
                <span className="timing-row-meta">
                  <span className="timing-rank">#{index + 1}</span>
                  <span className="timing-delay">{path.delay_ns} ns</span>
                  <span className="timing-len">
                    {chain.length} part{chain.length === 1 ? "" : "s"}
                  </span>
                </span>
                <span className="timing-bar" aria-hidden="true">
                  <span style={{ width: `${width}%` }} />
                </span>
                <span className="timing-chain">
                  {chain.length === 0 ? (
                    <span className="timing-chain-empty">(no components recorded)</span>
                  ) : (
                    chain.map((c, i) => (
                      <Fragment key={`${c.circuit}:${c.id}:${i}`}>
                        {i > 0 && (
                          <span className="timing-arrow" aria-hidden="true">
                            →
                          </span>
                        )}
                        <span
                          className="timing-chip"
                          title={`${c.circuit} / ${c.name}`}
                          data-circuit={c.circuit}
                        >
                          {c.circuit === rootName ? c.name : `${c.circuit}/${c.name}`}
                        </span>
                      </Fragment>
                    ))
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      {paths.length > TOP_ROWS && (
        <button
          type="button"
          className="timing-more"
          aria-expanded={showAll}
          onClick={() => setShowAll((v) => !v)}
        >
          {showAll ? `Show top ${TOP_ROWS}` : `Show all ${paths.length} paths`}
        </button>
      )}
    </div>
  );
}
