/**
 * Presentation helpers for DTA critical paths (contract v1.8).
 *
 * The engine reports a path as consecutive per-circuit runs, endpoint side
 * first (the driver is found by walking net causes backwards). A reader wants
 * the opposite: electricity flows from the launching part to the endpoint, so
 * everything here reverses both the run order and each run's component order.
 */

import type { ObservedPath, TimingPath } from "../ipc/types";
import { typeDisplayName } from "../editor/catalog";
import type { CircuitDocument } from "./document";

/** One component in a display chain, in source→sink order. */
export interface TimingChainItem {
  circuit: string;
  /** Document-order component index within `circuit`. */
  compId: number;
  /** The component's document id (string), for selection/highlighting. */
  id: string;
  /** Human name: the part's label, or its type when unnamed. */
  name: string;
}

/** A readable name for a component in a path. */
function displayName(doc: CircuitDocument, circuitIdx: number, compId: number): string {
  const comp = doc.circuit(circuitIdx).components[compId];
  if (comp === undefined) return "?";
  const label = comp.name?.trim();
  if (label !== undefined && label !== "") return label;
  if (comp.type === "subcircuit") {
    const inner = typeof comp.attrs?.circuit === "string" ? comp.attrs.circuit : "";
    return inner === "" ? "subcircuit" : `${inner} instance`;
  }
  return typeDisplayName(comp.type);
}

/** The path's runs, source→sink; each run's components also source→sink. */
function orderedSegments(path: ObservedPath): TimingPath[] {
  return path.segments
    .slice()
    .reverse()
    .map((segment) => ({ ...segment, comps: segment.comps.slice().reverse() }));
}

/**
 * The document ids of this path's components on one circuit, in flow order.
 * Null when the path has no run on that circuit (the same filter the canvas
 * highlight has always applied).
 */
export function pathSegmentIds(
  doc: CircuitDocument,
  circuitIdx: number,
  path: ObservedPath,
): string[] | null {
  const circuit = doc.circuit(circuitIdx);
  const ids: string[] = [];
  for (const segment of orderedSegments(path)) {
    if (segment.circuit !== circuit.name) continue;
    for (const compId of segment.comps) {
      const comp = circuit.components[compId];
      if (comp !== undefined) ids.push(comp.id);
    }
  }
  return ids.length === 0 ? null : ids;
}

/** The whole path as names in flow order, with its circuit for each part. */
export function pathChain(doc: CircuitDocument, path: ObservedPath): TimingChainItem[] {
  const chain: TimingChainItem[] = [];
  for (const segment of orderedSegments(path)) {
    const circuitIdx = doc.circuitIdxByName(segment.circuit);
    if (circuitIdx < 0) continue;
    const circuit = doc.circuit(circuitIdx);
    for (const compId of segment.comps) {
      const comp = circuit.components[compId];
      if (comp === undefined) continue;
      chain.push({
        circuit: segment.circuit,
        compId,
        id: comp.id,
        name: displayName(doc, circuitIdx, compId),
      });
    }
  }
  return chain;
}

/** `r1 → not → and`, the table's one-line form. */
export function pathChainText(doc: CircuitDocument, path: ObservedPath): string {
  const names = pathChain(doc, path).map((c) => c.name);
  return names.length === 0 ? "—" : names.join(" → ");
}

/** Whether a path touches the given circuit at all. */
export function pathTouches(path: ObservedPath, circuit: string): boolean {
  return path.segments.some((s) => s.circuit === circuit && s.comps.length > 0);
}
