import type { LoadError, SimHalted } from "../ipc/types";

/** Halt reasons that are pauses, not faults: they must not raise an error chip. */
const PAUSE_REASONS: ReadonlySet<SimHalted["reason"]> = new Set([
  "breakpoint",
  "floating-read",
  "stop",
]);

export interface RuntimeProblemInput {
  halted: SimHalted | null;
  /** Root-sheet component index the engine named for the halt, if any. */
  haltCompId: number | null;
  cycle: number;
  /** Nets the engine reports as genuinely contended this cycle. */
  contendedNets: Iterable<number>;
  /** Net → wire map from the load (used to point a short at a wire). */
  netToWires: ReadonlyMap<number, readonly number[]> | null;
  /** The engine's interactive root sheet name. */
  rootName: string;
}

/**
 * Problems the running engine reports: a fatal halt and every currently
 * contended net. Pauses (`breakpoint`, `floating-read`, `stop`) are deliberately
 * excluded — they mean "continue from here", not "the design is broken".
 */
export function runtimeProblems(input: RuntimeProblemInput): LoadError[] {
  const out: LoadError[] = [];
  const { halted, haltCompId, cycle, contendedNets, netToWires, rootName } = input;
  if (halted !== null && !PAUSE_REASONS.has(halted.reason)) {
    const message = halted.details.replace(/^comp \d+ pin "[^"]*":\s*/, "");
    out.push({
      kind: "other",
      message: `Halted at cycle ${halted.cycle} — ${halted.reason}: ${message}`,
      circuit: rootName,
      ...(haltCompId !== null && { comp_id: haltCompId }),
    });
  }
  for (const net of contendedNets) {
    const wire = netToWires?.get(net)?.[0];
    out.push({
      kind: "other",
      message: `Short circuit at cycle ${cycle} — net ${net} is driven both 1 (high) and 0 (low)`,
      circuit: rootName,
      ...(wire !== undefined && { wire_idx: wire }),
    });
  }
  return out;
}
