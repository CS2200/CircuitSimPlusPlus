import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { baseName } from "./files";
import { CircuitDocument } from "./model/document";
import {
  historyStore,
  type HistoryTarget,
  type HistoryUsage,
  type VersionMeta,
} from "./model/versionStore";
import { diffDocuments, highlightIds } from "./model/versionDiff";
import { relativeAge } from "./lib/time";
import type { SaveState } from "./components/SaveIndicator";
import type { SimController } from "./sim/controller";

/**
 * Version history for the open document (File ▸ Version history, §34/§38):
 * the drawer's list/preview state, restore/rename/verify/compact, and the
 * diff highlight. The storage backend is chosen by `historyStore()` — a real
 * `.csx` container in the app, the in-memory store in browser/dev.
 */
export function useVersionHistory({
  doc,
  sim,
  adoptDoc,
  setSaveState,
  toast,
  historyTarget,
  filePathRef,
  recordWriteStat,
  askConfirm,
  settingsOpen,
  setWaveOpen,
  initDoc,
  realPathOf,
  compactWarnedRef,
  serializeWrite,
}: {
  doc: CircuitDocument;
  sim: SimController;
  adoptDoc: (doc: CircuitDocument, path: string | null) => void;
  setSaveState: (state: SaveState) => void;
  toast: (message: string) => void;
  historyTarget: () => HistoryTarget;
  filePathRef: RefObject<string | null>;
  recordWriteStat: (path: string) => Promise<void>;
  askConfirm: (title: string, body: string, confirmLabel: string) => Promise<boolean>;
  settingsOpen: boolean;
  setWaveOpen: (open: boolean) => void;
  initDoc: (doc: CircuitDocument) => CircuitDocument;
  realPathOf: (path: string | null) => string | null;
  /** Cleared when a compaction succeeds, so the warning can fire again later. */
  compactWarnedRef: RefObject<string | null>;
  /** Share the autosave write gate so history rewrites cannot look external. */
  serializeWrite: <T>(fn: () => Promise<T>) => Promise<T>;
}) {
  const [versions, setVersions] = useState<VersionMeta[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historySelectedId, setHistorySelectedId] = useState<string | null>(null);
  const [historyPreview, setHistoryPreview] = useState<string | null>(null);
  const [historyUsage, setHistoryUsage] = useState<HistoryUsage | null>(null);

  /** Reload the dialog's list + usage (also used after every action). */
  const refreshHistory = useCallback(async () => {
    try {
      const [list, usage] = await Promise.all([
        historyStore().list(historyTarget()),
        historyStore().usage(),
      ]);
      setVersions(list);
      setHistoryUsage(usage);
      setHistorySelectedId((cur) =>
        cur !== null && list.some((v) => v.id === cur) ? cur : (list[0]?.id ?? null),
      );
    } catch {
      toast("Version history is unavailable");
    }
  }, [historyTarget, toast]);

  const openHistory = useCallback(async () => {
    // The two full views are exclusive: history over a hidden canvas is fine,
    // history *behind* a waveform is not a state anyone wants to return to.
    setWaveOpen(false);
    setHistoryOpen(true);
    await refreshHistory();
  }, [refreshHistory, setWaveOpen]);

  /** Close the drawer and drop the preview (the canvas returns to the live doc). */
  const closeHistory = useCallback(() => {
    setHistoryOpen(false);
    setHistorySelectedId(null);
  }, []);

  /** The version the drawer has selected. */
  const selectedVersion = useMemo(
    () => versions.find((v) => v.id === historySelectedId) ?? null,
    [versions, historySelectedId],
  );

  /** "5 min ago · Added the ALU" for the preview banner. */
  const previewLabel = useMemo(() => {
    if (selectedVersion === null) return "an older version";
    const when = relativeAge(selectedVersion.at_ms);
    return selectedVersion.label !== "" ? `${when} · ${selectedVersion.label}` : when;
  }, [selectedVersion]);

  /** How the previewed version differs from the open document (§38). */
  const versionDiff = useMemo(() => {
    if (!historyOpen || historyPreview === null) return null;
    try {
      return diffDocuments(doc, CircuitDocument.fromJson(historyPreview));
    } catch {
      return null;
    }
  }, [historyOpen, historyPreview, doc]);

  // §76: the parts this version adds or changes — the preview outlines them on
  // the canvas. Removals show only in the list (the part is not in the version).
  const diffHighlight = useMemo(
    () => (versionDiff === null ? [] : highlightIds(versionDiff)),
    [versionDiff],
  );

  // The preview follows the selection (read on demand — versions can be large).
  useEffect(() => {
    if (!historyOpen || historySelectedId === null) return;
    let cancelled = false;
    void historyStore()
      .read(historyTarget(), historySelectedId)
      .then((text) => {
        if (!cancelled) setHistoryPreview(text);
      })
      .catch(() => {
        if (!cancelled) setHistoryPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [historyOpen, historySelectedId, historyTarget]);

  // Settings shows the footprint; refresh it whenever that dialog opens.
  useEffect(() => {
    if (!settingsOpen) return;
    void historyStore()
      .usage()
      .then(setHistoryUsage)
      .catch(() => undefined);
  }, [settingsOpen]);

  /** Restore a version: it becomes the new head; history is never rewritten. */
  const restoreVersion = useCallback(
    async (id: string) => {
      const target = historyTarget();
      const text = await historyStore()
        .read(target, id)
        .catch(() => null);
      if (text === null) {
        toast("That version is no longer available");
        void refreshHistory();
        return;
      }
      let restored: CircuitDocument;
      try {
        restored = initDoc(CircuitDocument.fromJson(text));
      } catch (err) {
        toast(`Could not restore: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      const version = versions.find((v) => v.id === id);
      const label =
        version?.label !== undefined && version.label !== "" ? version.label : "version";
      if (target.path === null) {
        try {
          await historyStore().snapshot(
            target,
            JSON.parse(text) as unknown,
            `Restored ${label}`,
            Date.now(),
            0,
          );
        } catch {
          /* best-effort */
        }
      }
      // Comes back dirty: the snapshot is unsaved work until the next save.
      restored.markDirty();
      setSaveState({ kind: "dirty" });
      const restoredPath = realPathOf(filePathRef.current);
      adoptDoc(restored, restoredPath);
      // A file-backed restore still resolves relative memory autoloads from the
      // document's directory; `load` would use the process CWD instead.
      void (restoredPath !== null ? sim.loadEditedAt(restored, restoredPath) : sim.load(restored));
      setHistoryOpen(false);
      setHistorySelectedId(null);
      toast(`Restored ${label}`);
    },
    [
      adoptDoc,
      filePathRef,
      historyTarget,
      initDoc,
      realPathOf,
      refreshHistory,
      setSaveState,
      sim,
      toast,
      versions,
    ],
  );

  /** Rename a version in place (the drawer's click-the-name edit, §38). */
  const renameVersion = useCallback(
    (id: string, label: string) => {
      const target = historyTarget();
      void serializeWrite(async () => {
        const ok = await historyStore().name(target, id, label);
        if (!ok) {
          toast("That version is no longer available");
          return;
        }
        if (target.path !== null) await recordWriteStat(target.path);
        await refreshHistory();
      }).catch((err) => toast(`Could not rename: ${String(err)}`));
    },
    [historyTarget, recordWriteStat, refreshHistory, serializeWrite, toast],
  );

  const verifyHistory = useCallback(async () => {
    const path = realPathOf(filePathRef.current);
    if (path === null) {
      toast("Verify needs a saved file — use File ▸ Save first");
      return;
    }
    try {
      const report = await invoke<{
        ok: boolean;
        states: number;
        events: number;
        blocks: number;
        errors: string[];
        recovered_from_truncation: boolean;
      }>("history_verify", { path });
      toast(
        report.ok
          ? `History verified: ${report.states} states, ${report.events} events${report.recovered_from_truncation ? " (recovered tail)" : ""}`
          : `History problem: ${report.errors[0] ?? "unknown error"}`,
      );
    } catch (err) {
      toast(`Could not verify history: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [filePathRef, realPathOf, toast]);

  const compactHistory = useCallback(async () => {
    const path = realPathOf(filePathRef.current);
    if (path === null) {
      toast("Compaction needs a saved file — use File ▸ Save first");
      return;
    }
    try {
      const backup = await serializeWrite(async () => {
        const result = await invoke<string>("history_compact", { path });
        compactWarnedRef.current = null;
        await recordWriteStat(path);
        return result;
      });
      toast(`History compacted (backup: ${baseName(backup)})`);
      await refreshHistory();
    } catch (err) {
      toast(`Could not compact history: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [compactWarnedRef, filePathRef, realPathOf, recordWriteStat, refreshHistory, toast]);

  const clearHistory = useCallback(async () => {
    if (
      !(await askConfirm(
        "Clear this file's version history?",
        "The circuit is unchanged. For a saved file, old states stay in the .csx but are hidden; for an unsaved document, its scratch history is removed.",
        "Clear history",
      ))
    ) {
      return;
    }
    const target = historyTarget();
    const cleared = await serializeWrite(async () => {
      const ok = await historyStore()
        .clear(target)
        .catch(() => false);
      if (ok && target.path !== null) await recordWriteStat(target.path);
      return ok;
    });
    await refreshHistory();
    toast(
      cleared
        ? target.path !== null
          ? "Version history hidden (old states stay in the .csx)"
          : "Scratch version history cleared"
        : "Version history is already empty",
    );
  }, [askConfirm, historyTarget, recordWriteStat, refreshHistory, serializeWrite, toast]);

  return {
    versions,
    historyOpen,
    setHistoryOpen,
    historySelectedId,
    setHistorySelectedId,
    historyPreview,
    historyUsage,
    selectedVersion,
    previewLabel,
    versionDiff,
    diffHighlight,
    refreshHistory,
    openHistory,
    closeHistory,
    restoreVersion,
    renameVersion,
    verifyHistory,
    compactHistory,
    clearHistory,
  };
}
