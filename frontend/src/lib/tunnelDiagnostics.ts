import type { LoadError } from "../ipc/types";
import type { CircuitDocument } from "../model/document";
import { tunnelProblems } from "../editor/tunnels";

interface Collected {
  errors: LoadError[];
  /** Offending port ids and the pins they reach, for matching core messages. */
  labels: Set<string>;
}

function collect(doc: CircuitDocument): Collected {
  const errors: LoadError[] = [];
  const labels = new Set<string>();
  for (const circuit of doc.circuits) {
    for (const problem of tunnelProblems(circuit, doc.circuits)) {
      const target = problem.offending?.[0] ?? problem.compIds[0];
      const idx = circuit.components.findIndex((c) => c.id === target);
      errors.push({
        kind: problem.offending !== undefined ? "bitsize-mismatch" : "other",
        message: problem.message,
        circuit: circuit.name,
        ...(idx >= 0 && { comp_id: idx }),
      });
      if (problem.offending === undefined) continue;
      for (const id of problem.offending) {
        labels.add(id);
        const port = problem.widths?.find((w) => w.compId === id);
        if (port?.connectedTo !== undefined) labels.add(port.connectedTo);
      }
    }
  }
  return { errors, labels };
}

/**
 * Turn the editor's tunnel-group diagnostics into banner/Problems-panel rows.
 * A width mismatch uses the offending port so Fix lands on the connection that
 * actually disagrees; other tunnel problems name the port/group they belong to.
 */
export function tunnelLoadErrors(doc: CircuitDocument): LoadError[] {
  return collect(doc).errors;
}

/**
 * The core's bitsize error names the first pin on the merged net (often a gate
 * deep inside a subcircuit). A tunnel width problem names the actual port that
 * disagrees. When the core message mentions one of those ports — or the pin it
 * reaches — the tunnel row replaces it so the banner does not send the student
 * to the wrong place.
 */
export function explainedByTunnelWidth(err: LoadError, doc: CircuitDocument): boolean {
  if (err.kind !== "bitsize-mismatch") return false;
  const { labels } = collect(doc);
  return [...labels].some((label) => err.message.includes(label));
}

/** Tunnel rows first, with explained core bitsize rows removed. */
export function mergeTunnelLoadErrors(
  errors: readonly LoadError[],
  doc: CircuitDocument,
): LoadError[] {
  const { errors: tunnel, labels } = collect(doc);
  if (tunnel.length === 0) return [...errors];
  return [
    ...tunnel,
    ...errors.filter(
      (e) =>
        !(e.kind === "bitsize-mismatch" && [...labels].some((label) => e.message.includes(label))),
    ),
  ];
}
