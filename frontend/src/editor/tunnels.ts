/**
 * Tunnel grouping (format v13).
 *
 * A `wiring.tunnel` is a two-pin short. Its `local` pin is user copper; its
 * `net` pin is generated group infrastructure. Generated wires are inferred
 * structurally: anything touching a `net` pin, or connected to that subgraph,
 * is generated. There is no wire marker.
 */
import type { CsxCircuit, CsxComponent, CsxEndpoint, CsxWire } from "../model/csx";
import { isJoinEndpoint, isPinEndpoint } from "../model/csx";

export type PinPos = (comp: CsxComponent, pin: string) => { pos: [number, number] } | null;

/** Trim and upper-case a user-entered tunnel label. Empty means ungrouped. */
export function normalizeTunnelLabel(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toUpperCase() : "";
}

export function tunnelLabel(comp: Pick<CsxComponent, "type" | "attrs">): string {
  if (comp.type !== "wiring.tunnel") return "";
  return normalizeTunnelLabel(comp.attrs?.label);
}

export function isTunnel(comp: Pick<CsxComponent, "type">): boolean {
  return comp.type === "wiring.tunnel";
}

export function tunnelPorts(circuit: CsxCircuit, label: string): CsxComponent[] {
  if (label === "") return [];
  return circuit.components.filter((c) => tunnelLabel(c) === label);
}

/** Every non-empty tunnel label in a circuit, in component order. */
export function tunnelLabels(circuit: CsxCircuit): string[] {
  const out: string[] = [];
  for (const comp of circuit.components) {
    const label = tunnelLabel(comp);
    if (label !== "" && !out.includes(label)) out.push(label);
  }
  return out;
}

function isTunnelPort(circuit: CsxCircuit, compId: string, label?: string): boolean {
  const comp = circuit.components.find((c) => c.id === compId);
  if (comp === undefined || comp.type !== "wiring.tunnel") return false;
  return label === undefined || tunnelLabel(comp) === label;
}

/**
 * Wires that are generated infrastructure for `label`: the seed is every wire
 * touching a member's `net` pin, then the closure over wire→join links in both
 * directions (hub parents and joined children).
 */
export function generatedWireSet(circuit: CsxCircuit, label: string): Set<number> {
  const out = new Set<number>();
  if (label === "") return out;
  circuit.wires.forEach((wire, i) => {
    for (const ep of [wire.a, wire.b]) {
      if (isPinEndpoint(ep) && ep.pin === "net" && isTunnelPort(circuit, ep.comp, label)) {
        out.add(i);
        break;
      }
    }
  });
  let grew = true;
  while (grew) {
    grew = false;
    circuit.wires.forEach((wire, i) => {
      const joined = [wire.a, wire.b].find(isJoinEndpoint);
      if (joined !== undefined && isJoinEndpoint(joined) && out.has(joined.join.wire)) {
        if (!out.has(i)) {
          out.add(i);
          grew = true;
        }
      }
      for (const ep of [wire.a, wire.b]) {
        if (!isJoinEndpoint(ep) || !out.has(i) || out.has(ep.join.wire)) continue;
        out.add(ep.join.wire);
        grew = true;
      }
    });
  }
  return out;
}

/** Remove wires and every dependent join, remapping survivors' join targets. */
function removeWiresAndCascade(wires: readonly CsxWire[], roots: ReadonlySet<number>): CsxWire[] {
  const removed = new Set(roots);
  let grew = true;
  while (grew) {
    grew = false;
    wires.forEach((w, i) => {
      if (removed.has(i)) return;
      if ([w.a, w.b].some((e) => isJoinEndpoint(e) && removed.has(e.join.wire))) {
        removed.add(i);
        grew = true;
      }
    });
  }
  const remap = new Map<number, number>();
  let n = 0;
  wires.forEach((_, i) => {
    if (!removed.has(i)) remap.set(i, n++);
  });
  const out: CsxWire[] = [];
  wires.forEach((w, i) => {
    if (removed.has(i)) return;
    const map = (e: CsxEndpoint): CsxEndpoint => {
      if (!isJoinEndpoint(e)) return e;
      const wire = remap.get(e.join.wire);
      return wire === undefined ? e : { join: { wire, segment: e.join.segment } };
    };
    out.push({ ...w, a: map(w.a), b: map(w.b) });
  });
  return out;
}

/** Remove a group's generated wiring, remapping every surviving join. */
export function stripTunnelGroupWires(circuit: CsxCircuit, label: string): CsxCircuit {
  const generated = generatedWireSet(circuit, label);
  if (generated.size === 0) return circuit;
  return { ...circuit, wires: removeWiresAndCascade(circuit.wires, generated) };
}

function fallbackPinPos(comp: CsxComponent, pin: string): [number, number] {
  const [x, y] = comp.pos;
  return pin === "net" ? [x + 2, y + 1] : [x, y + 1];
}

/** A non-degenerate two-point path: a detour when both ends coincide. */
function safePath(a: [number, number], b: [number, number]): [number, number][] {
  if (a[0] !== b[0] || a[1] !== b[1]) return [a, b];
  return [a, [a[0] + 1, a[1]], b];
}

function netPosition(comp: CsxComponent, geom: PinPos | undefined): [number, number] {
  return geom?.(comp, "net")?.pos ?? fallbackPinPos(comp, "net");
}

/** Rebuild one group's generated net-side wiring. */
export function regenerateTunnelGroup(
  circuit: CsxCircuit,
  label: string,
  geom: PinPos | undefined,
): CsxCircuit {
  const normalized = normalizeTunnelLabel(label);
  const stripped = stripTunnelGroupWires({ ...circuit }, normalized);
  const ports = tunnelPorts(stripped, normalized);
  if (ports.length < 2) return stripped;
  const wires = [...stripped.wires];
  const at = ports.map((p) => netPosition(p, geom));
  const colorOf = (comp: CsxComponent): string | undefined => {
    const color = comp.attrs?.color;
    return typeof color === "string" && color !== "" ? color : undefined;
  };
  const wire = (
    a: CsxEndpoint,
    b: CsxEndpoint,
    points: [number, number][],
    color: string | undefined,
  ): CsxWire => ({
    a,
    b,
    points,
    ...(color !== undefined && { color }),
  });
  if (ports.length === 2) {
    wires.push(
      wire(
        { comp: ports[0].id, pin: "net" },
        { comp: ports[1].id, pin: "net" },
        safePath(at[0], at[1]),
        colorOf(ports[0]),
      ),
    );
    return { ...stripped, wires };
  }
  // A pin-anchored backbone. A free-free wire cannot be a join parent in the
  // netlist, so the hub is between the first two ports; the rest join it.
  const hub = wires.length;
  wires.push(
    wire(
      { comp: ports[0].id, pin: "net" },
      { comp: ports[1].id, pin: "net" },
      safePath(at[0], at[1]),
      colorOf(ports[0]),
    ),
  );
  const mid: [number, number] = [(at[0][0] + at[1][0]) / 2, (at[0][1] + at[1][1]) / 2];
  for (let i = 2; i < ports.length; i++) {
    wires.push(
      wire(
        { comp: ports[i].id, pin: "net" },
        { join: { wire: hub, segment: 0 } },
        safePath(at[i], mid),
        colorOf(ports[i]),
      ),
    );
  }
  return { ...stripped, wires };
}

/** Rebuild every non-empty group in a circuit (after a move/delete/relabel). */
export function regenerateAllTunnelGroups(
  circuit: CsxCircuit,
  geom: PinPos | undefined,
): CsxCircuit {
  let next = circuit;
  for (const label of tunnelLabels(circuit)) {
    next = regenerateTunnelGroup(next, label, geom);
  }
  return next;
}
