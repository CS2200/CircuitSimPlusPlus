import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { LoadError } from "./ipc/types";
import type { CircuitDocument } from "./model/document";
import type { SimController } from "./sim/controller";
import { mergeTunnelLoadErrors } from "./lib/tunnelDiagnostics";

/**
 * The "Check Circuit" result state (UI_OVERHAUL §100). A result belongs to the
 * document revision that produced it: an edit invalidates it immediately, and a
 * slow validation that finishes after an edit or a file swap is discarded so
 * the badge can never point at the wrong part indices.
 */
export function useCircuitProblems({
  doc,
  docRef,
  sim,
  toast,
}: {
  doc: CircuitDocument;
  /** The live document ref, to detect a file swap while a check is in flight. */
  docRef: RefObject<CircuitDocument>;
  sim: SimController;
  toast: (message: string) => void;
}): {
  open: boolean;
  setOpen: (open: boolean) => void;
  problems: readonly LoadError[];
  checking: boolean;
  check: () => Promise<void>;
  /** Forget the current result (a different document was adopted). */
  reset: () => void;
} {
  const [open, setOpen] = useState(false);
  const [problems, setProblems] = useState<LoadError[]>([]);
  const [checking, setChecking] = useState(false);
  /** Document revision whose validation produced `problems`. */
  const revision = useRef<number | null>(null);
  /** Newest request; an older overlapping request must not stop the spinner. */
  const sequence = useRef(0);

  useEffect(() => {
    if (revision.current !== null && revision.current !== doc.revision) {
      revision.current = null;
      setProblems([]);
    }
  }, [doc.revision]);

  const reset = useCallback(() => {
    revision.current = null;
    setProblems([]);
    setOpen(false);
  }, []);

  const check = useCallback(async () => {
    setOpen(true);
    setChecking(true);
    const seq = ++sequence.current;
    const targetDoc = doc;
    const targetRevision = doc.revision;
    try {
      const engineErrors = await sim.validate(doc);
      // An edit or a file swap makes this result a snapshot of a document that
      // no longer exists; discard it rather than publishing stale errors.
      if (docRef.current !== targetDoc || targetDoc.revision !== targetRevision) return;
      // Tunnel rows replace the core's first-pin bitsize error; unrelated core
      // errors still remain. Tunnel-group structure is an editor concern, so it
      // belongs in the same panel.
      revision.current = targetRevision;
      setProblems(mergeTunnelLoadErrors(engineErrors, doc));
    } catch (err) {
      if (docRef.current !== targetDoc || targetDoc.revision !== targetRevision) return;
      revision.current = null;
      toast(`Check failed: ${err instanceof Error ? err.message : String(err)}`);
      setProblems([]);
    } finally {
      if (sequence.current === seq) setChecking(false);
    }
  }, [doc, docRef, sim, toast]);

  return { open, setOpen, problems, checking, check, reset };
}
