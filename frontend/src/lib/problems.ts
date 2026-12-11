import type { LoadError } from "../ipc/types";

/**
 * Stable identity for a problem across sources. Live load errors and a Check
 * Circuit run describe the same fault with the same fields, so the status chip
 * and panel can show it once; two different faults that happen to share a
 * message stay separate when their location differs.
 */
export function problemKey(e: LoadError): string {
  return `${e.circuit}|${e.kind}|${e.comp_id ?? ""}|${e.wire_idx ?? ""}|${e.message}`;
}

/** Dedupe problems in first-seen order (live state wins over a stale check). */
export function dedupeProblems(errors: readonly LoadError[]): LoadError[] {
  const byKey = new Map<string, LoadError>();
  for (const e of errors) {
    const key = problemKey(e);
    if (!byKey.has(key)) byKey.set(key, e);
  }
  return [...byKey.values()];
}
