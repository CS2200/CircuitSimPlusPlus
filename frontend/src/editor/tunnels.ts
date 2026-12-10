/**
 * Tunnel grouping (format v13).
 *
 * A `wiring.tunnel` is a two-pin short. Its `local` pin is user copper; its
 * `net` pin is generated group infrastructure. Generated wires are inferred
 * structurally: anything touching a `net` pin, or connected to that subgraph,
 * is generated. There is no wire marker.
 */
import type { CsxCircuit, CsxComponent, CsxEndpoint, CsxWire, Rotation } from "../model/csx";
import { isFreeEndpoint, isJoinEndpoint, isPinEndpoint } from "../model/csx";
import { deriveNets } from "../model/nets";
import { compLayout } from "./layout";

export type PinPos = (
  comp: CsxComponent,
  pin: string,
) => { pos: [number, number]; facing?: Rotation } | null;

export interface TunnelProblem {
  label: string;
  /** Every port the problem belongs to (the Inspector shows it on each). */
  compIds: string[];
  message: string;
  /** Width mismatch: the width the group should have (the majority width). */
  expected?: number;
  /** Width mismatch: the ports that disagree with `expected`. */
  offending?: string[];
  /** Width mismatch: every port in the group and its declared width. */
  widths?: {
    compId: string;
    bits: number;
    /** The first pin beyond the port's local lead whose width differs, if any. */
    localBits?: number;
    /** That pin's `comp.pin`, e.g. "c320.b". */
    connectedTo?: string;
    /** Every pin reachable on the local side (through joins), with its width. */
    localPins?: { compId: string; pin: string; bits: number }[];
  }[];
}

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

export interface TunnelLead {
  /** The group label, or "" for an ungrouped port. */
  label: string;
  portId: string;
}

/**
 * The tunnel port whose `local` pin `wireIdx` attaches to, if any. A tunnel's
 * local lead is structural: its colour belongs to the group, not to one wire.
 */
export function tunnelLeadOf(circuit: CsxCircuit, wireIdx: number): TunnelLead | null {
  const wire = circuit.wires[wireIdx];
  if (wire === undefined) return null;
  for (const ep of [wire.a, wire.b]) {
    if (!isPinEndpoint(ep) || ep.pin !== "local") continue;
    const comp = circuit.components.find((c) => c.id === ep.comp);
    if (comp?.type === "wiring.tunnel") return { label: tunnelLabel(comp), portId: comp.id };
  }
  return null;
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

/** Any wire endpoint attached to `compId.pin`? */
function wireTouchesPin(circuit: CsxCircuit, compId: string, pin: string): boolean {
  return circuit.wires.some((w) =>
    [w.a, w.b].some((e) => isPinEndpoint(e) && e.comp === compId && e.pin === pin),
  );
}

/** Does the port's local lead reach a real circuit connection (not just a free end)? */
function localPinConnected(circuit: CsxCircuit, compId: string): boolean {
  return circuit.wires.some((w) => {
    const ends = [w.a, w.b];
    const local = ends.findIndex((e) => isPinEndpoint(e) && e.comp === compId && e.pin === "local");
    if (local < 0) return false;
    const other = w[local === 0 ? "b" : "a"];
    return isPinEndpoint(other) || isJoinEndpoint(other);
  });
}

/** How many of the group's `net` pins are reachable through wires/joins. */
function connectedNetPins(circuit: CsxCircuit, ports: readonly CsxComponent[]): number {
  const wanted = new Set(ports.map((p) => `${p.id}:net`));
  const seenWires = new Set<number>();
  const seenPins = new Set<string>();
  const queue: number[] = [];
  circuit.wires.forEach((w, i) => {
    for (const ep of [w.a, w.b]) {
      if (isPinEndpoint(ep) && wanted.has(`${ep.comp}:${ep.pin}`)) {
        queue.push(i);
        seenPins.add(`${ep.comp}:${ep.pin}`);
        break;
      }
    }
  });
  while (queue.length > 0) {
    const i = queue.pop()!;
    if (seenWires.has(i)) continue;
    seenWires.add(i);
    const wire = circuit.wires[i];
    if (wire === undefined) continue;
    for (const ep of [wire.a, wire.b]) {
      if (isPinEndpoint(ep) && wanted.has(`${ep.comp}:${ep.pin}`)) {
        seenPins.add(`${ep.comp}:${ep.pin}`);
      } else if (isJoinEndpoint(ep)) {
        queue.push(ep.join.wire);
      }
    }
    // A wire joined BY another affected wire is reachable too.
    circuit.wires.forEach((child, j) => {
      if (seenWires.has(j)) return;
      if ([child.a, child.b].some((ep) => isJoinEndpoint(ep) && ep.join.wire === i)) {
        queue.push(j);
      }
    });
  }
  return seenPins.size;
}

/** child wires that join each parent wire; built once per `tunnelProblems`. */
function childrenByParent(circuit: CsxCircuit): Map<number, number[]> {
  const children = new Map<number, number[]>();
  circuit.wires.forEach((wire, i) => {
    for (const ep of [wire.a, wire.b]) {
      if (!isJoinEndpoint(ep)) continue;
      const list = children.get(ep.join.wire) ?? [];
      list.push(i);
      children.set(ep.join.wire, list);
    }
  });
  return children;
}

/**
 * Every real pin reachable from a tunnel port's local pin through wires and
 * junctions. We stop at another tunnel's NET pin: that side is generated group
 * infrastructure, not the student's local connection. A direct pin, a join
 * chain and a branch are all covered.
 */
function localSidePins(
  circuit: CsxCircuit,
  portId: string,
  circuits: readonly CsxCircuit[],
  children: ReadonlyMap<number, number[]>,
): { compId: string; pin: string; bits: number }[] {
  const start = circuit.wires.findIndex((w) =>
    [w.a, w.b].some((e) => isPinEndpoint(e) && e.comp === portId && e.pin === "local"),
  );
  if (start < 0) return [];
  const seen = new Set<number>([start]);
  const queue = [start];
  const pins = new Map<string, { compId: string; pin: string; bits: number }>();
  while (queue.length > 0) {
    const i = queue.pop()!;
    const wire = circuit.wires[i];
    if (wire === undefined) continue;
    for (const ep of [wire.a, wire.b]) {
      if (isPinEndpoint(ep)) {
        if (ep.comp === portId) continue; // the port's own local/net pins
        const comp = circuit.components.find((c) => c.id === ep.comp);
        if (comp === undefined) continue;
        if (comp.type === "wiring.tunnel" && ep.pin === "net") continue;
        const pin = compLayout(comp, circuits).pins.find((p) => p.name === ep.pin);
        if (pin === undefined) continue;
        const key = `${ep.comp}.${ep.pin}`;
        pins.set(key, {
          compId: ep.comp,
          pin: ep.pin,
          bits: Math.max(1, pin.bitsize ?? 1),
        });
      } else if (isJoinEndpoint(ep) && !seen.has(ep.join.wire)) {
        seen.add(ep.join.wire);
        queue.push(ep.join.wire);
      }
    }
    for (const child of children.get(i) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
    }
  }
  return [...pins.values()];
}

/**
 * A width that is safe to apply to the whole group: every local lead agrees on
 * it. Mixed local widths (the LC-5200 WB_REGWRITE case) return null because the
 * student must decide which side is wrong.
 */
export function safeTunnelWidthTarget(problem: TunnelProblem): number | null {
  if (problem.expected === undefined || problem.widths === undefined) return null;
  const local = [...new Set(problem.widths.flatMap((w) => (w.localPins ?? []).map((p) => p.bits)))];
  return local.length === 1 ? local[0] : null;
}

/** Editor-invalid tunnel-group states. Load-valid; the canvas blinks them. */
export function tunnelProblems(
  circuit: CsxCircuit,
  circuits: readonly CsxCircuit[] = [circuit],
): TunnelProblem[] {
  const problems: TunnelProblem[] = [];
  const groups = new Map<string, CsxComponent[]>();
  for (const comp of circuit.components) {
    if (comp.type !== "wiring.tunnel") continue;
    const label = tunnelLabel(comp);
    if (label === "") {
      problems.push({
        label,
        compIds: [comp.id],
        message: "Tunnel has no label — it is not connected to any group.",
      });
      if (wireTouchesPin(circuit, comp.id, "net")) {
        problems.push({
          label,
          compIds: [comp.id],
          message: "An ungrouped tunnel must not have wiring on its net pin.",
        });
      }
      if (!localPinConnected(circuit, comp.id)) {
        problems.push({
          label,
          compIds: [comp.id],
          message: "Tunnel is not wired to the circuit on its local pin.",
        });
      }
      continue;
    }
    const list = groups.get(label) ?? [];
    list.push(comp);
    groups.set(label, list);
  }

  const children = childrenByParent(circuit);
  for (const [label, ports] of groups) {
    const compIds = ports.map((p) => p.id);
    if (ports.length < 2) {
      problems.push({
        label,
        compIds,
        message: `Tunnel group ${label} is unpaired — it needs at least two ports.`,
      });
    }
    const base = ports.map((p) => {
      const bits = p.attrs?.bitsize;
      return {
        compId: p.id,
        bits: typeof bits === "number" && Number.isFinite(bits) ? Math.max(1, bits) : 1,
      };
    });
    const declared = [...new Set(base.map((w) => w.bits))].sort((a, b) => a - b);
    // "The rest of the group" is the majority DECLARED width (the tunnel's own
    // bitsize); on a tie the first port the student placed is the reference.
    const counts = new Map<number, number>();
    for (const w of base) counts.set(w.bits, (counts.get(w.bits) ?? 0) + 1);
    let expected = base[0]?.bits ?? 1;
    let best = counts.get(expected) ?? 0;
    for (const [bits, count] of counts) {
      if (count > best) {
        best = count;
        expected = bits;
      }
    }
    const portWidths = base.map((w) => {
      const localPins = localSidePins(circuit, w.compId, circuits, children);
      const firstBad = localPins.find((p) => p.bits !== expected);
      return {
        ...w,
        ...(firstBad !== undefined && {
          localBits: firstBad.bits,
          connectedTo: `${firstBad.compId}.${firstBad.pin}`,
        }),
        ...(localPins.length > 0 && { localPins }),
      };
    });
    const anyLocalMismatch = portWidths.some((w) => w.localPins?.some((p) => p.bits !== expected));
    if (declared.length > 1 || anyLocalMismatch) {
      // A port is offending when its declaration or any pin it actually reaches
      // through the local lead disagrees with the group's expected width.
      const offendingPorts = portWidths.filter(
        (w) => w.bits !== expected || w.localPins?.some((p) => p.bits !== expected),
      );
      const offending = offendingPorts.map((w) => w.compId);
      const details = offendingPorts.flatMap((w) => {
        const bad = (w.localPins ?? []).filter((p) => p.bits !== expected);
        if (bad.length === 0) return [`${w.compId} is ${w.bits}-bit`];
        return bad.map((p) => `${w.compId} connects to ${p.compId}.${p.pin} (${p.bits}-bit)`);
      });
      const list = declared.map((w) => `${w}-bit`).join(" and ");
      problems.push({
        label,
        compIds,
        message:
          `Width mismatch — tunnel group ${label} expects ${expected}-bit` +
          (declared.length > 1 ? ` (declared: ${list})` : "") +
          `. ${details.join("; ")}. Make the tunnel and the parts it connects to agree.`,
        expected,
        offending,
        widths: portWidths,
      });
    }
    for (const port of ports) {
      if (!localPinConnected(circuit, port.id)) {
        problems.push({
          label,
          compIds: [port.id],
          message: `Tunnel port ${port.id} is not wired to the circuit on its local pin.`,
        });
      }
    }
    if (ports.length > 1 && connectedNetPins(circuit, ports) < ports.length) {
      problems.push({
        label,
        compIds,
        message: `Tunnel group ${label} is not connected on its net side.`,
      });
    }
    for (const wi of generatedWireSet(circuit, label)) {
      const wire = circuit.wires[wi];
      if (wire === undefined) continue;
      for (const ep of [wire.a, wire.b]) {
        if (!isPinEndpoint(ep)) continue;
        const comp = circuit.components.find((c) => c.id === ep.comp);
        if (comp === undefined) continue;
        if (comp.type !== "wiring.tunnel") {
          problems.push({
            label,
            compIds,
            message: `Tunnel group ${label}'s generated net touches ordinary pin ${ep.comp}.${ep.pin}.`,
          });
        } else if (ep.pin === "local") {
          problems.push({
            label,
            compIds,
            message: `Tunnel group ${label}'s generated net touches a local pin.`,
          });
        } else if (tunnelLabel(comp) !== label) {
          problems.push({
            label,
            compIds,
            message: `Tunnel group ${label}'s generated net touches another tunnel group.`,
          });
        }
      }
    }
  }
  const merged = new Map<string, TunnelProblem>();
  for (const problem of problems) {
    const key = `${problem.label}|${problem.message}`;
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, { ...problem, compIds: [...problem.compIds] });
    } else {
      for (const id of problem.compIds) {
        if (!existing.compIds.includes(id)) existing.compIds.push(id);
      }
    }
  }
  return [...merged.values()];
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
  return pin === "net" ? [x, y + 1] : [x + 3, y + 1];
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

interface PlainTerminal {
  at: [number, number];
  pin?: { comp: string; pin: string };
}

function endpointPoint(
  circuit: CsxCircuit,
  wire: CsxWire,
  end: number,
  geom: PinPos | undefined,
): [number, number] {
  const ep = end === 0 ? wire.a : wire.b;
  const p = end === 0 ? wire.points[0] : wire.points[wire.points.length - 1];
  if (p !== undefined) return p;
  if (isFreeEndpoint(ep)) return ep.free;
  if (isPinEndpoint(ep)) {
    const comp = circuit.components.find((c) => c.id === ep.comp);
    if (comp !== undefined) {
      const at = geom?.(comp, ep.pin)?.pos;
      if (at !== undefined) return at;
      return [comp.pos[0], comp.pos[1]];
    }
  }
  return [0, 0];
}

/**
 * **Turn Tunnel Group Plain**: remove every port in one group and rebuild the
 * group's whole affected copper component as ordinary wires.
 *
 * The affected component is the group's generated wiring plus every local lead
 * and every wire joined to them, in either direction. All pin/free terminals
 * that were on that component are then connected in a plain star anchored at a
 * real pin. That is always representable under the no-join–join rule, and it
 * preserves the electrical net the tunnel group created. Geometry may change.
 */
export function turnTunnelGroupPlain(
  circuit: CsxCircuit,
  label: string,
  geom: PinPos | undefined,
): CsxCircuit {
  const normalized = normalizeTunnelLabel(label);
  const ports = tunnelPorts(circuit, normalized);
  if (ports.length === 0) return circuit;
  const portIds = new Set(ports.map((p) => p.id));

  const affected = new Set<number>(generatedWireSet(circuit, normalized));
  circuit.wires.forEach((wire, i) => {
    for (const ep of [wire.a, wire.b]) {
      if (isPinEndpoint(ep) && portIds.has(ep.comp)) affected.add(i);
    }
  });
  let grew = true;
  while (grew) {
    grew = false;
    circuit.wires.forEach((wire, i) => {
      if (affected.has(i)) {
        for (const ep of [wire.a, wire.b]) {
          if (!isJoinEndpoint(ep) || affected.has(ep.join.wire)) continue;
          affected.add(ep.join.wire);
          grew = true;
        }
      } else {
        for (const ep of [wire.a, wire.b]) {
          if (!isJoinEndpoint(ep) || !affected.has(ep.join.wire)) continue;
          affected.add(i);
          grew = true;
          break;
        }
      }
    });
  }

  const terminals = new Map<string, PlainTerminal>();
  for (const i of affected) {
    const wire = circuit.wires[i];
    if (wire === undefined) continue;
    ([0, 1] as const).forEach((end) => {
      const ep = end === 0 ? wire.a : wire.b;
      const at = endpointPoint(circuit, wire, end, geom);
      if (isPinEndpoint(ep)) {
        if (portIds.has(ep.comp)) return;
        const key = `p:${ep.comp}:${ep.pin}`;
        if (!terminals.has(key)) terminals.set(key, { at, pin: { comp: ep.comp, pin: ep.pin } });
      } else if (isFreeEndpoint(ep)) {
        const key = `f:${Math.round(at[0] * 1000)}:${Math.round(at[1] * 1000)}`;
        if (!terminals.has(key)) terminals.set(key, { at });
      }
    });
  }

  const color =
    (typeof ports[0]?.attrs?.color === "string" && ports[0].attrs.color !== ""
      ? ports[0].attrs.color
      : undefined) ??
    (() => {
      for (const i of affected) {
        const c = circuit.wires[i]?.color;
        if (c !== undefined) return c;
      }
      return undefined;
    })();

  const remaining = removeWiresAndCascade(circuit.wires, affected);
  const components = circuit.components.filter((c) => !portIds.has(c.id));
  const pins = [...terminals.values()].filter((t) => t.pin !== undefined);
  // Prefer a real part's pin over another tunnel port's pin as the star's root.
  const root =
    pins.find((t) => {
      const comp = circuit.components.find((c) => c.id === t.pin!.comp);
      return comp !== undefined && comp.type !== "wiring.tunnel";
    }) ?? pins[0];
  if (root === undefined || root.pin === undefined) {
    return { ...circuit, components, wires: remaining };
  }
  const wires = [...remaining];
  for (const terminal of terminals.values()) {
    if (
      terminal.pin !== undefined &&
      terminal.pin.comp === root.pin.comp &&
      terminal.pin.pin === root.pin.pin
    ) {
      continue;
    }
    wires.push({
      a: { comp: root.pin.comp, pin: root.pin.pin },
      b:
        terminal.pin !== undefined
          ? { comp: terminal.pin.comp, pin: terminal.pin.pin }
          : { free: terminal.at },
      points: safePath(root.at, terminal.at),
      ...(color !== undefined && { color }),
    });
  }
  return { ...circuit, components, wires };
}

/** Outward step for a port placed beside a pin or free end (grid units). */
const PORT_GAP = 2;

/** Which way a compass direction points, in screen coordinates (y-down). */
const FACING_STEP: Record<Rotation, [number, number]> = {
  E: [1, 0],
  S: [0, 1],
  W: [-1, 0],
  N: [0, -1],
};

/** The tag direction that points back at a pin facing `dir` (body outside). */
const OPPOSITE: Record<Rotation, Rotation> = { E: "W", S: "N", W: "E", N: "S" };

/** Where a tunnel's `pos` must sit so its rotated `local` pin lands on `at`. */
function portPosForLocal(at: [number, number], rot: Rotation): [number, number] {
  const probe: CsxComponent = { id: "$tunnel", type: "wiring.tunnel", pos: [0, 0], rot };
  const local = compLayout(probe).pins.find((p) => p.name === "local");
  if (local === undefined) return [at[0] - 3, at[1] - 1];
  return [at[0] - local.x, at[1] - local.y];
}

/** Allocate a tunnel-port id that cannot collide with an existing component. */
function freeTunnelId(used: Set<string>): string {
  let n = 0;
  while (used.has(`tn${n}`)) n++;
  const id = `tn${n}`;
  used.add(id);
  return id;
}

export interface WireToTunnelResult {
  circuit: CsxCircuit;
  /** The new ports, in connection order (for selecting them after the edit). */
  portIds: string[];
}

/**
 * **Convert to Tunnels**: replace the electrical net containing `wireIdx` with
 * one named tunnel group. Every pin/free end on the net gets a port (with a
 * short local lead), the net's plain copper is removed, and the group's
 * generated net side is rebuilt. All of the selected wire's connections
 * therefore survive as tunnel connections.
 *
 * Returns `null` when the wire has no net, its net already contains a tunnel,
 * it has fewer than two terminals, the label is empty, or that label is
 * already in use in this circuit (joining two unrelated nets by accident is
 * not something a conversion should do silently).
 */
export function wireNetToTunnel(
  circuit: CsxCircuit,
  wireIdx: number,
  rawLabel: string,
  bits: number,
  geom: PinPos | undefined,
): WireToTunnelResult | null {
  const label = normalizeTunnelLabel(rawLabel);
  if (label === "") return null;
  if (tunnelPorts(circuit, label).length > 0) return null;
  const selected = circuit.wires[wireIdx];
  if (selected === undefined) return null;

  const nets = deriveNets(circuit);
  const netId = nets.wireToNet.get(wireIdx);
  if (netId === undefined) return null;
  const net = nets.nets[netId];
  if (net === undefined) return null;

  // A net that already has a tunnel is not a plain wire: converting it would
  // wrap (or merge) tunnel groups, which is a different edit.
  const hasTunnel = net.pins.some((key) => {
    const sep = key.lastIndexOf(":");
    const compId = key.slice(0, sep);
    return circuit.components.some((c) => c.id === compId && c.type === "wiring.tunnel");
  });
  if (hasTunnel) return null;

  type Terminal =
    | { kind: "pin"; compId: string; pin: string; at: [number, number]; facing?: Rotation }
    | { kind: "free"; at: [number, number] };
  const terminals: Terminal[] = [];
  const seen = new Set<string>();

  for (const key of net.pins) {
    const sep = key.lastIndexOf(":");
    const compId = key.slice(0, sep);
    const pin = key.slice(sep + 1);
    const comp = circuit.components.find((c) => c.id === compId);
    if (comp === undefined) continue;
    const k = `p:${compId}:${pin}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const at = geom?.(comp, pin);
    terminals.push({
      kind: "pin",
      compId,
      pin,
      at: at?.pos ?? comp.pos,
      facing: at?.facing,
    });
  }
  for (const wi of net.wires) {
    const w = circuit.wires[wi];
    if (w === undefined) continue;
    for (const ep of [w.a, w.b]) {
      if (!isFreeEndpoint(ep)) continue;
      const k = `f:${Math.round(ep.free[0] * 1000)}:${Math.round(ep.free[1] * 1000)}`;
      if (seen.has(k)) continue;
      seen.add(k);
      terminals.push({ kind: "free", at: [ep.free[0], ep.free[1]] });
    }
  }
  // A group of one port is unpaired, and there is nothing to connect: this is
  // not a useful tunnel conversion.
  if (terminals.length < 2) return null;

  const color =
    selected.color ??
    net.wires.map((i) => circuit.wires[i]?.color).find((c): c is string => c !== undefined);
  const width = Math.max(1, Math.round(bits));
  const used = new Set(circuit.components.map((c) => c.id));
  const ports: CsxComponent[] = [];
  const leads: CsxWire[] = [];
  const portIds: string[] = [];

  for (const terminal of terminals) {
    const facing: Rotation = terminal.kind === "pin" ? (terminal.facing ?? "E") : "E";
    const [dx, dy] = FACING_STEP[facing];
    const local: [number, number] = [
      terminal.at[0] + dx * PORT_GAP,
      terminal.at[1] + dy * PORT_GAP,
    ];
    const rot = OPPOSITE[facing];
    const id = freeTunnelId(used);
    const attrs: Record<string, unknown> = { label, bitsize: width };
    if (color !== undefined) attrs.color = color;
    ports.push({ id, type: "wiring.tunnel", pos: portPosForLocal(local, rot), rot, attrs });
    portIds.push(id);
    leads.push({
      a: { comp: id, pin: "local" },
      b:
        terminal.kind === "pin"
          ? { comp: terminal.compId, pin: terminal.pin }
          : { free: terminal.at },
      points: [local, [terminal.at[0], terminal.at[1]]],
      ...(color !== undefined && { color }),
    });
  }

  const wires = [...removeWiresAndCascade(circuit.wires, new Set(net.wires)), ...leads];
  const next = regenerateTunnelGroup(
    { ...circuit, components: [...circuit.components, ...ports], wires },
    label,
    geom,
  );
  return { circuit: next, portIds };
}
