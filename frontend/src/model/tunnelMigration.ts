/**
 * v12 → v13 tunnel migration.
 *
 * v12 stored a tunnel as a wire `name`. v13 makes a tunnel a real two-pin
 * `wiring.tunnel` component whose `local` pin is user copper and whose `net`
 * pin is generated group wiring. This mirrors the Rust migration
 * (`crates/core/src/format/tunnel_migration.rs`) closely enough that a file
 * loaded in the browser and one loaded by the engine make the same graph.
 *
 * Candidate groups are `(electrical net, upper-cased old label)`. Each group is
 * converted as a whole; isolated old nets that shared a label are suffix-split
 * (`WIRE`, `WIRE0`, …). A group with a free end or too few attachments stays
 * plain copper.
 */
import type { CsxCircuit, CsxComponent, CsxDocument, CsxEndpoint, CsxWire } from "./csx";
import { compPins } from "../editor/catalog";

interface Point {
  x: number;
  y: number;
}

interface Group {
  first: number;
  wires: number[];
  base: string;
  fallback: boolean;
  label?: string;
  width: number;
  color?: string;
}

type LocalAttach =
  | { kind: "pin"; comp: string; pin: string; at: Point }
  | { kind: "join"; parentWire: number; segment: number; at: Point }
  | { kind: "direct" };

interface PortPlan {
  group: number;
  pos: [number, number];
  local: Point;
  net: Point;
  color?: string;
  attach: LocalAttach;
}

interface Plan {
  ports: PortPlan[];
  tapEndpoint: Map<string, number>;
  crossLinks: { a: number; b: number; color?: string }[];
}

class UnionFind {
  private readonly parent: number[] = [];

  add(): number {
    const id = this.parent.length;
    this.parent.push(id);
    return id;
  }

  find(x: number): number {
    let cur = x;
    while (this.parent[cur] !== cur) {
      const next = this.parent[cur];
      this.parent[cur] = this.parent[next];
      cur = next;
    }
    return cur;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

const edgeKey = (wi: number, end: number): string => `${wi}|${end}`;
const pointKey = (p: Point): string => `${Math.round(p.x * 1000)}|${Math.round(p.y * 1000)}`;

function wireEndpoint(wire: CsxWire, end: number): Point {
  const p = end === 0 ? wire.points[0] : wire.points[wire.points.length - 1];
  if (p !== undefined) return { x: p[0], y: p[1] };
  const ep = end === 0 ? wire.a : wire.b;
  if ("free" in ep) return { x: ep.free[0], y: ep.free[1] };
  return { x: 0, y: 0 };
}

function setWireEndpointPoint(wire: CsxWire, end: number, at: Point): void {
  if (wire.points.length === 0) return;
  const i = end === 0 ? 0 : wire.points.length - 1;
  wire.points[i] = [at.x, at.y];
}

function segmentMidpoint(
  wires: readonly CsxWire[],
  wi: number,
  segment: number,
): Point | undefined {
  const w = wires[wi];
  if (w === undefined) return undefined;
  if (w.points.length >= 2) {
    const a = w.points[segment];
    const b = w.points[segment + 1];
    if (a === undefined || b === undefined) return undefined;
    return { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 };
  }
  const a = wireEndpoint(w, 0);
  const b = wireEndpoint(w, 1);
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function portPos(at: Point, offsetX: number): [number, number] {
  return [Math.round(at.x) + offsetX, Math.round(at.y) - 1];
}

function localPin(pos: [number, number]): Point {
  return { x: pos[0] + 3, y: pos[1] + 1 };
}

function netPin(pos: [number, number]): Point {
  return { x: pos[0], y: pos[1] + 1 };
}

/** Convert every v12 named wire in `data` to v13 tunnel ports. */
export function migrateNamedWiresToTunnels(data: CsxDocument): void {
  const circuits = data.circuits ?? [];
  for (const circuit of circuits) {
    if (circuit.wires.some((w) => typeof w.name === "string" && w.name.trim() !== "")) {
      migrateCircuit(circuit, circuits);
    }
  }
}

function migrateCircuit(circuit: CsxCircuit, circuits: readonly CsxCircuit[]): void {
  const oldComponents = circuit.components;
  const oldWires = circuit.wires;

  // ---- Connectivity per old circuit: one node per pin and per wire.
  const uf = new UnionFind();
  const pinNodes = new Map<string, number>();
  const pinWidths = new Map<number, number>();
  oldComponents.forEach((comp, ci) => {
    for (const pin of compPins(comp, circuits)) {
      const node = uf.add();
      pinNodes.set(`${ci}:${pin.name}`, node);
      pinWidths.set(node, pin.bitsize ?? 1);
    }
  });
  const wireNodes = oldWires.map(() => uf.add());
  oldWires.forEach((wire, i) => {
    for (const ep of [wire.a, wire.b]) {
      let node: number | undefined;
      if ("comp" in ep) {
        const ci = oldComponents.findIndex((c) => c.id === ep.comp);
        if (ci >= 0) node = pinNodes.get(`${ci}:${ep.pin}`);
      } else if ("join" in ep) {
        node = wireNodes[ep.join.wire];
      }
      if (node !== undefined) uf.union(wireNodes[i], node);
    }
  });
  const netWidths = new Map<number, number>();
  for (const [node, width] of pinWidths) {
    const root = uf.find(node);
    netWidths.set(root, Math.max(netWidths.get(root) ?? 1, width));
  }
  const wireNet = wireNodes.map((n) => uf.find(n));

  // ---- Candidate groups: (net, upper-cased label).
  const groups: Group[] = [];
  const byKey = new Map<string, number>();
  oldWires.forEach((wire, i) => {
    if (typeof wire.name !== "string") return;
    const base = wire.name.trim().toUpperCase();
    if (base === "") return;
    const key = `${wireNet[i]}|${base}`;
    let gi = byKey.get(key);
    if (gi === undefined) {
      gi = groups.length;
      byKey.set(key, gi);
      groups.push({
        first: i,
        wires: [],
        base,
        fallback: false,
        width: netWidths.get(wireNet[i]) ?? 1,
        color: wire.color,
      });
    }
    const g = groups[gi];
    if (g.wires.length === 0) g.color = wire.color;
    g.wires.push(i);
  });
  if (groups.length === 0) {
    for (const w of oldWires) delete w.name;
    return;
  }
  groups.sort((a, b) => a.first - b.first);
  const groupOfWire: (number | undefined)[] = oldWires.map(() => undefined);
  groups.forEach((g, gi) => {
    for (const wi of g.wires) groupOfWire[wi] = gi;
  });

  // A group with a free endpoint, or fewer than two distinct raw attachment
  // points, is converted as plain copper instead.
  for (const g of groups) {
    const attachments = new Set<string>();
    let free = false;
    for (const wi of g.wires) {
      const wire = oldWires[wi];
      [wire.a, wire.b].forEach((ep, end) => {
        if ("comp" in ep) {
          attachments.add(`p:${ep.comp}:${ep.pin}`);
        } else if ("join" in ep) {
          const parent = ep.join.wire;
          if (groupOfWire[parent] === groupOfWire[wi]) return;
          const key = pointKey(wireEndpoint(wire, end));
          attachments.add(`j:${parent}:${ep.join.segment}:${key}`);
        } else {
          free = true;
        }
      });
    }
    g.fallback = free || attachments.size < 2;
  }

  let plan: Plan;
  for (;;) {
    assignLabels(groups);
    const removed = groupOfWire.map((g) => g !== undefined && !groups[g].fallback);
    plan = planPorts(oldComponents, oldWires, groups, groupOfWire, removed);
    let changed = false;
    groups.forEach((g, gi) => {
      if (!g.fallback && plan.ports.filter((p) => p.group === gi).length < 2) {
        g.fallback = true;
        changed = true;
      }
    });
    if (!changed) break;
  }
  const removed = groupOfWire.map((g) => g !== undefined && !groups[g].fallback);

  // ---- Build components: old ones plus one tunnel port per plan entry.
  const usedIds = new Set(oldComponents.map((c) => c.id));
  const portIds: string[] = [];
  let nextId = 0;
  for (let i = 0; i < plan.ports.length; i++) {
    for (;;) {
      const id = `tn${nextId++}`;
      if (!usedIds.has(id) && !portIds.includes(id)) {
        portIds.push(id);
        break;
      }
    }
  }
  const components: CsxComponent[] = [...oldComponents];
  plan.ports.forEach((port, pi) => {
    const attrs: Record<string, unknown> = {
      label: groups[port.group].label ?? "",
      bitsize: groups[port.group].width,
    };
    if (port.color !== undefined) attrs.color = port.color;
    components.push({
      id: portIds[pi],
      type: "wiring.tunnel",
      pos: port.pos,
      attrs,
    });
  });

  // ---- Kept old wires, with joins remapped and taps turned into port pins.
  const newWires: CsxWire[] = [];
  // Pre-compute every kept wire's new index before remapping joins: a join may
  // point forward to a later old wire, so lazy assignment would leave a stale
  // index after earlier removals shifted the table.
  const keptNewIdx: (number | undefined)[] = oldWires.map(() => undefined);
  let nextKept = 0;
  oldWires.forEach((_, i) => {
    if (removed[i]) return;
    keptNewIdx[i] = nextKept++;
  });
  oldWires.forEach((wire, i) => {
    if (removed[i]) return;
    const w: CsxWire = JSON.parse(JSON.stringify(wire)) as CsxWire;
    delete w.name;
    const taps: { end: number; pi: number }[] = [];
    ([0, 1] as const).forEach((end) => {
      const ep = end === 0 ? w.a : w.b;
      if (!("join" in ep)) return;
      const parent = ep.join.wire;
      if (removed[parent] === true) {
        const pi = plan.tapEndpoint.get(edgeKey(i, end));
        if (pi !== undefined) {
          const nextEp: CsxEndpoint = { comp: portIds[pi], pin: "local" };
          if (end === 0) w.a = nextEp;
          else w.b = nextEp;
          taps.push({ end, pi });
        }
      } else {
        const mapped = keptNewIdx[parent];
        if (mapped !== undefined) ep.join.wire = mapped;
      }
    });
    for (const { end, pi } of taps) setWireEndpointPoint(w, end, plan.ports[pi].local);
    newWires.push(w);
  });

  // ---- Local leads from ports to their original pin or kept parent.
  plan.ports.forEach((port, pi) => {
    let a: CsxEndpoint;
    let b: CsxEndpoint;
    let at: Point;
    if (port.attach.kind === "pin") {
      a = { comp: portIds[pi], pin: "local" };
      b = { comp: port.attach.comp, pin: port.attach.pin };
      at = port.attach.at;
    } else if (port.attach.kind === "join") {
      const parent = keptNewIdx[port.attach.parentWire];
      if (parent === undefined) return;
      a = { comp: portIds[pi], pin: "local" };
      b = { join: { wire: parent, segment: port.attach.segment } };
      at = port.attach.at;
    } else {
      return;
    }
    newWires.push({
      a,
      b,
      points: [
        [port.local.x, port.local.y],
        [at.x, at.y],
      ],
      ...(port.color !== undefined && { color: port.color }),
    });
  });

  // ---- Plain links between ports that belonged to two converted groups.
  for (const link of plan.crossLinks) {
    const pa = plan.ports[link.a];
    const pb = plan.ports[link.b];
    newWires.push({
      a: { comp: portIds[link.a], pin: "local" },
      b: { comp: portIds[link.b], pin: "local" },
      points: [
        [pa.local.x, pa.local.y],
        [pb.local.x, pb.local.y],
      ],
      ...(link.color !== undefined && { color: link.color }),
    });
  }

  // ---- Generated net-side network per converted group.
  groups.forEach((g, gi) => {
    if (g.fallback) return;
    const ports = plan.ports
      .map((p, i) => ({ p, i }))
      .filter(({ p }) => p.group === gi)
      .map(({ i }) => i);
    if (ports.length < 2) return;
    if (ports.length === 2) {
      const [a, b] = ports;
      const pa = plan.ports[a];
      const pb = plan.ports[b];
      newWires.push({
        a: { comp: portIds[a], pin: "net" },
        b: { comp: portIds[b], pin: "net" },
        points: [
          [pa.net.x, pa.net.y],
          [pb.net.x, pb.net.y],
        ],
        ...(pa.color !== undefined && { color: pa.color }),
      });
      return;
    }
    // Pin-anchored backbone: a free-free wire cannot be a join parent in the
    // netlist, so the hub is a real wire between two ports and the rest join it.
    const [a, b] = ports;
    const pa = plan.ports[a];
    const pb = plan.ports[b];
    const hub = newWires.length;
    newWires.push({
      a: { comp: portIds[a], pin: "net" },
      b: { comp: portIds[b], pin: "net" },
      points: [
        [pa.net.x, pa.net.y],
        [pb.net.x, pb.net.y],
      ],
      ...(pa.color !== undefined && { color: pa.color }),
    });
    const joinAt = { x: (pa.net.x + pb.net.x) / 2, y: (pa.net.y + pb.net.y) / 2 };
    for (const pi of ports.slice(2)) {
      const port = plan.ports[pi];
      newWires.push({
        a: { comp: portIds[pi], pin: "net" },
        b: { join: { wire: hub, segment: 0 } },
        points: [
          [port.net.x, port.net.y],
          [joinAt.x, joinAt.y],
        ],
        ...(port.color !== undefined && { color: port.color }),
      });
    }
  });

  // A v13 document never carries a wire name, including on plain fallbacks.
  for (const w of newWires) delete w.name;

  circuit.components = components;
  circuit.wires = newWires;
}

function assignLabels(groups: Group[]): void {
  const reserved = new Set(groups.filter((g) => !g.fallback).map((g) => g.base));
  const assigned = new Set<string>();
  const order = groups
    .map((g, i) => ({ g, i }))
    .filter(({ g }) => !g.fallback)
    .sort((x, y) => x.g.first - y.g.first || x.g.base.localeCompare(y.g.base));
  for (const { i } of order) delete groups[i].label;
  for (const { g, i } of order) {
    let label = g.base;
    if (assigned.has(label)) {
      let n = 0;
      for (;;) {
        const candidate = `${g.base}${n}`;
        if (!reserved.has(candidate) && !assigned.has(candidate)) {
          label = candidate;
          break;
        }
        n++;
      }
    }
    assigned.add(label);
    groups[i].label = label;
  }
}

function planPorts(
  oldComponents: readonly CsxComponent[],
  oldWires: readonly CsxWire[],
  groups: readonly Group[],
  groupOfWire: readonly (number | undefined)[],
  removed: readonly boolean[],
): Plan {
  const plan: Plan = { ports: [], tapEndpoint: new Map(), crossLinks: [] };
  const pinPorts = new Map<string, number>();
  const joinPorts = new Map<string, number>();
  const tapPorts = new Map<string, number>();
  const crossPorts = new Map<string, number>();

  const addPort = (
    group: number,
    at: Point,
    offsetX: number,
    color: string | undefined,
    attach: LocalAttach,
    pos?: [number, number],
  ): number => {
    const p = pos ?? portPos(at, offsetX);
    const pi = plan.ports.length;
    plan.ports.push({
      group,
      pos: p,
      local: localPin(p),
      net: netPin(p),
      ...(color !== undefined && { color }),
      attach,
    });
    return pi;
  };

  groups.forEach((g, gi) => {
    if (g.fallback) return;
    for (const wi of g.wires) {
      const wire = oldWires[wi];
      [wire.a, wire.b].forEach((ep, end) => {
        const at = wireEndpoint(wire, end);
        if ("comp" in ep) {
          const ci = oldComponents.findIndex((c) => c.id === ep.comp);
          if (ci < 0) return;
          const key = `${gi}|${ci}|${ep.pin}`;
          if (pinPorts.has(key)) return;
          const pi = addPort(gi, at, -2, wire.color, {
            kind: "pin",
            comp: ep.comp,
            pin: ep.pin,
            at,
          });
          pinPorts.set(key, pi);
        } else if ("join" in ep) {
          const parent = ep.join.wire;
          if (groupOfWire[parent] === gi) return;
          const keyBase = `${parent}|${ep.join.segment}|${pointKey(at)}`;
          if (removed[parent] === true) {
            const pg = groupOfWire[parent];
            if (pg === undefined) return;
            let child = crossPorts.get(`${keyBase}|${gi}`);
            if (child === undefined) {
              child = addPort(gi, at, -3, wire.color, { kind: "direct" });
              crossPorts.set(`${keyBase}|${gi}`, child);
            }
            let parentPort = crossPorts.get(`${keyBase}|${pg}`);
            if (parentPort === undefined) {
              parentPort = addPort(pg, at, -1, groups[pg].color, { kind: "direct" });
              crossPorts.set(`${keyBase}|${pg}`, parentPort);
            }
            if (
              child !== parentPort &&
              !plan.crossLinks.some(
                (l) =>
                  (l.a === child && l.b === parentPort) || (l.a === parentPort && l.b === child),
              )
            ) {
              plan.crossLinks.push({
                a: child,
                b: parentPort,
                ...(wire.color !== undefined && { color: wire.color }),
              });
            }
          } else {
            const key = `${gi}|${keyBase}`;
            if (joinPorts.has(key)) return;
            const mid = segmentMidpoint(oldWires, parent, ep.join.segment) ?? at;
            const pi = addPort(gi, mid, -2, wire.color, {
              kind: "join",
              parentWire: parent,
              segment: ep.join.segment,
              at: mid,
            });
            joinPorts.set(key, pi);
          }
        }
      });
    }
  });

  // Kept wires that join a converted group wire become tap ports.
  oldWires.forEach((wire, wi) => {
    if (removed[wi] === true) return;
    ([0, 1] as const).forEach((end) => {
      const ep = end === 0 ? wire.a : wire.b;
      if (!("join" in ep)) return;
      const parent = ep.join.wire;
      if (removed[parent] !== true) return;
      const gi = groupOfWire[parent];
      if (gi === undefined) return;
      const at = wireEndpoint(wire, end);
      const key = `${parent}|${ep.join.segment}|${pointKey(at)}`;
      let pi = tapPorts.get(key);
      if (pi === undefined) {
        pi = addPort(gi, at, -3, wire.color, { kind: "direct" });
        tapPorts.set(key, pi);
      }
      plan.tapEndpoint.set(edgeKey(wi, end), pi);
    });
  });

  return plan;
}
