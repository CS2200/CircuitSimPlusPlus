import type { LoadError } from "../ipc/types";
import type { CircuitDocument } from "../model/document";
import type { CsxEndpoint } from "../model/csx";
import { isFreeEndpoint, isJoinEndpoint, isPinEndpoint } from "../model/csx";

/** A grid coordinate, without a trailing `.0`. */
function coord(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function pointText(p: readonly [number, number] | undefined): string | null {
  return p === undefined ? null : `(${coord(p[0])}, ${coord(p[1])})`;
}

function endText(ep: CsxEndpoint, at: readonly [number, number] | undefined): string | null {
  const where = pointText(at);
  if (isPinEndpoint(ep)) {
    return where === null ? `${ep.comp}.${ep.pin}` : `${ep.comp}.${ep.pin} at ${where}`;
  }
  if (isFreeEndpoint(ep)) {
    return where === null ? "a loose end" : `a loose end at ${where}`;
  }
  if (isJoinEndpoint(ep)) {
    const onto = `onto wire ${ep.join.wire} segment ${ep.join.segment}`;
    return where === null ? `a wire junction ${onto}` : `a wire junction ${onto} at ${where}`;
  }
  return null;
}

/**
 * A human “where” for a load error: the component and its position, or the two
 * ends of the offending wire (pin names and grid coordinates). The banner shows
 * this beside the message so “wire 5” never has to stand alone.
 */
export function loadErrorWhere(doc: CircuitDocument, err: LoadError): string | null {
  const ci = err.circuit === "" ? 0 : doc.circuitIdxByName(err.circuit);
  if (ci < 0) return null;
  const circuit = doc.circuit(ci);

  const indexed = err.comp_id !== undefined ? circuit.components[err.comp_id] : undefined;
  if (indexed !== undefined) {
    return `component ${indexed.id} at (${coord(indexed.pos[0])}, ${coord(indexed.pos[1])})`;
  }

  const named = /component '([^']+)'/.exec(err.message)?.[1];
  if (named !== undefined) {
    const comp = circuit.components.find((c) => c.id === named);
    if (comp !== undefined) {
      return `component ${comp.id} at (${coord(comp.pos[0])}, ${coord(comp.pos[1])})`;
    }
  }

  if (err.wire_idx !== undefined) {
    const wire = circuit.wires[err.wire_idx];
    if (wire !== undefined) {
      const first = wire.points[0];
      const last = wire.points[wire.points.length - 1];
      const a = endText(wire.a, first);
      const b = endText(wire.b, last);
      if (a !== null && b !== null) return `${a} ↔ ${b}`;
      return a ?? b;
    }
  }
  return null;
}
