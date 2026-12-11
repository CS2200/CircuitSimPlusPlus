import { useMemo, type RefObject } from "react";
import {
  baseName,
  forgetSavedFileHandle,
  hasSavedFileHandle,
  isRealFilePath,
  isTauri,
  openCircuitFile,
  pickSavePath,
  renameCircuitFile,
  saveImageFile,
  saveTextFile,
  siblingPath,
} from "./files";
import type { SaveState } from "./components/SaveIndicator";
import type { CloseChoice } from "./components/ClosePrompt";
import type { EditorHandle } from "./components/EditorCanvas";
import type { SimController } from "./sim/controller";
import { CircuitDocument } from "./model/document";
import type { CsxDocument } from "./model/csx";
import { newDocKey } from "./model/recovery";
import { saveToastText } from "./lib/saveMessage";

/** The pre-repair copy a destructive load left on disk, awaiting a choice. */
export interface PendingRepairs {
  messages: string[];
  originalText: string;
  path: string | null;
}

/** A close request waiting on the "Save your work?" answer. */
export interface CloseAsk {
  name: string;
  resolve: (choice: CloseChoice) => void;
}

export interface DocumentFileDeps {
  doc: CircuitDocument;
  docRef: RefObject<CircuitDocument>;
  sim: SimController;
  toast: (message: string) => void;
  filePathRef: RefObject<string | null>;
  setFilePathNow: (path: string | null) => void;
  adoptDoc: (doc: CircuitDocument, path: string | null) => void;
  confirmDiscard: () => Promise<boolean>;
  discardRecovery: () => Promise<void>;
  recordWriteStat: (path: string) => Promise<void>;
  takeVersion: (coalesceMs: number) => Promise<void>;
  maybeWarnLargeHistory: (path: string) => void;
  setPendingRepairs: (pending: PendingRepairs | null) => void;
  pendingRepairsRef: RefObject<PendingRepairs | null>;
  setSaveState: (state: SaveState) => void;
  editorRef: RefObject<EditorHandle | null>;
  setCloseAsk: (ask: CloseAsk | null) => void;
  setHistoryOpen: (open: boolean) => void;
  setHistorySelectedId: (id: string | null) => void;
  setWaveOpen: (open: boolean) => void;
  undoLabelRef: RefObject<string | null>;
  diskConflictRef: RefObject<boolean>;
  docKeyRef: RefObject<string>;
  initDoc: (doc: CircuitDocument) => CircuitDocument;
  realPathOf: (path: string | null) => string | null;
  /** Finalize/silence autosave before a resolved close (no late recovery write). */
  stopAutosave?: () => Promise<void>;
  /** Share the autosave write gate so conflict checks and stat updates do not interleave. */
  serializeWrite: <T>(fn: () => Promise<T>) => Promise<T>;
}

/**
 * New/Open/Save/Save-As/rename/export/close-guard for the open document. Kept
 * out of `App.tsx`: the routines all share the same refs (path, recovery key,
 * last write, editor handle), and this is the one place that may write bytes.
 */
export function useDocumentFiles({
  doc,
  docRef,
  sim,
  toast,
  filePathRef,
  setFilePathNow,
  adoptDoc,
  confirmDiscard,
  discardRecovery,
  recordWriteStat,
  takeVersion,
  maybeWarnLargeHistory,
  setPendingRepairs,
  pendingRepairsRef,
  setSaveState,
  editorRef,
  setCloseAsk,
  setHistoryOpen,
  setHistorySelectedId,
  setWaveOpen,
  undoLabelRef,
  diskConflictRef,
  docKeyRef,
  initDoc,
  realPathOf,
  stopAutosave,
  serializeWrite,
}: DocumentFileDeps) {
  return useMemo(() => {
    const onNew = async (): Promise<void> => {
      if (!(await confirmDiscard())) return;
      void discardRecovery();
      sim.unload();
      setHistoryOpen(false);
      setHistorySelectedId(null);
      setWaveOpen(false);
      adoptDoc(initDoc(CircuitDocument.create("untitled")), null);
      // A fresh document is a fresh session: without a new key it would inherit
      // the previous unnamed document's recovery copy and version history.
      docKeyRef.current = newDocKey();
      forgetSavedFileHandle(); // a new document must not overwrite the last file (§38)
      diskConflictRef.current = false;
      setSaveState({ kind: "new" });
      toast("New circuit");
    };

    const onOpen = async (): Promise<void> => {
      if (!(await confirmDiscard())) return;
      let opened;
      try {
        opened = await openCircuitFile();
      } catch (err) {
        toast(`Open failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (opened === null) return; // cancelled
      let d: CircuitDocument;
      try {
        d = initDoc(CircuitDocument.fromJson(opened.text));
      } catch (err) {
        toast(`Open failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      setHistoryOpen(false);
      setHistorySelectedId(null);
      setWaveOpen(false);
      adoptDoc(d, opened.path ?? opened.name);
      const repaired = opened.repaired || d.repairedOnLoad;
      if (repaired) {
        d.markDirty();
        editorRef.current?.refresh();
        setSaveState({ kind: "dirty" });
        const messages =
          opened.repairs.length > 0
            ? opened.repairs
            : d.repairedOnLoad
              ? ["a wire was joined to itself; its loose end was left unconnected"]
              : [];
        // Do NOT autosave a destructive repair: the student chooses whether the
        // cleaned copy replaces the file, or whether the original stays untouched.
        setPendingRepairs({
          messages,
          originalText: opened.originalText,
          path: opened.path ?? null,
        });
      } else {
        setPendingRepairs(null);
        setSaveState({ kind: "clean" });
      }
      await discardRecovery();
      // A different file is a different session: reset the key so an opened
      // (path-less) document does not share the previous document's history or
      // recovery. Path-backed documents key by path anyway.
      docKeyRef.current = newDocKey();
      forgetSavedFileHandle(); // opened a different file (§38)
      diskConflictRef.current = false;
      // Engine side: send the TEXT the editor loader just sanitized, with the
      // path only as the autoload base (contract v1.5, DESIGN.md §5.2). Reading
      // the raw file again would hand the engine the invalid element the editor
      // just repaired. Failures land in the sim banner via the store.
      const load = opened.path !== null ? sim.loadEditedAt(d, opened.path) : sim.load(d);
      if (opened.path !== null) await recordWriteStat(opened.path);
      void load.then((ok) => {
        if (ok) toast(`Opened ${opened.name}`);
      });
    };

    const doSave = async (path: string): Promise<void> => {
      if (path.trim() === "") return; // no target (cancelled dialog) — never a "save"
      try {
        await serializeWrite(async () => {
          // The revision that this write will serialize. Edits can land while the
          // command is in flight; only this revision is safe to mark clean.
          const revision = doc.revision;
          const res = await sim.save(doc, path, false, undoLabelRef.current ?? "Save");
          if (!res.ok) {
            toast(`Save failed: ${res.errors[0]?.message ?? "unknown error"}`);
            return;
          }
          // An explicit save accepts the repaired document.
          setPendingRepairs(null);
          pendingRepairsRef.current = null;
          // The bytes on disk do not include anything newer than `revision`. Leave
          // the document dirty (and keep its recovery copy) when an edit raced the
          // write; a later save/autosave will persist the newer state.
          const stillOpen = docRef.current === doc;
          const current = stillOpen && doc.markCleanIfUnchanged(revision);
          // A save may have repaired or dropped elements. Adopt the exact document
          // that reached the disk, so the canvas and the file agree and the engine
          // can clear the load-error banner. Only do this when the write is still
          // current — a newer edit must keep the in-memory state.
          if (stillOpen && current && res.document !== undefined && res.errors.length > 0) {
            const adopted = doc.adoptSavedData(res.document as CsxDocument);
            if (adopted) {
              editorRef.current?.select([]); // wire indexes may have shifted
              editorRef.current?.refresh();
              void sim.resync(doc);
            }
          }
          if (stillOpen) {
            setFilePathNow(path);
            editorRef.current?.refresh(); // re-report the dirty flag
            setSaveState(current ? { kind: "saved", at: Date.now() } : { kind: "dirty" });
            diskConflictRef.current = false;
            if (current) {
              await discardRecovery(); // the file on disk is now the truth
              void takeVersion(0); // an explicit save is always its own version
            }
            // Record the write even if newer edits exist: the file's on-disk stat is
            // ours, which is what the external-change guard must compare to.
            await recordWriteStat(path);
            maybeWarnLargeHistory(path);
            // The engine writes even when the document fails validation — losing a
            // draft is worse than saving one — and reports the problems as warnings,
            // so this says "saved" and names them (the previous clean state is still
            // in Version history).
            toast(saveToastText(baseName(path), res.errors.length));
          }
        });
      } catch (err) {
        toast(`Save failed: ${String(err)}`);
      }
    };

    /**
     * The Repairs panel's "Keep original" action: put the pre-repair document back
     * in the editor. The file on disk was never overwritten (autosave was paused
     * while repairs were pending), so this restores exactly what the student
     * opened and lets them fix it by hand. The engine will report the original
     * errors again in the load banner, which is the point.
     */
    const keepOriginalRepairs = async (): Promise<void> => {
      const pending = pendingRepairsRef.current;
      if (pending === null) return;
      let original: CircuitDocument;
      try {
        original = initDoc(CircuitDocument.fromJson(pending.originalText));
      } catch (err) {
        toast(
          `Could not restore the original: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
      adoptDoc(original, pending.path);
      setPendingRepairs(null);
      setSaveState({ kind: "clean" });
      void (pending.path !== null ? sim.loadEditedAt(original, pending.path) : sim.load(original));
      await discardRecovery();
    };

    /**
     * Browser save (§38): with a file already chosen this writes straight to it,
     * so Ctrl+S behaves like a real save instead of re-asking for a name. Only
     * "Save As" (or the first save) opens the picker.
     */
    const saveInBrowser = async (suggested: string, forcePicker: boolean): Promise<boolean> => {
      const revision = doc.revision;
      const saved = await saveTextFile(suggested, doc.toJson(), { forcePicker });
      if (!saved) return false; // cancelled — nothing was written
      setPendingRepairs(null); // an explicit save accepts the cleaned document
      pendingRepairsRef.current = null;
      // Like a shell save, a write that finished after a newer edit must not clear
      // the dirty flag or throw away the recovery copy.
      const stillOpen = docRef.current === doc;
      const current = stillOpen && doc.markCleanIfUnchanged(revision);
      if (stillOpen) {
        setFilePathNow(doc.name);
        editorRef.current?.refresh();
        setSaveState(current ? { kind: "saved", at: Date.now() } : { kind: "dirty" });
        if (current) {
          await discardRecovery();
          void takeVersion(0);
        }
        toast(`Saved ${suggested}`);
      }
      return true;
    };

    /**
     * The one save entry point. The Tauri shell writes to the known path; the
     * browser writes to the file it already has a handle for. Either way only the
     * FIRST save (or `forcePicker`) asks where. Resolves true when bytes were
     * written AND still describe the live document — a cancelled dialog, a failed
     * write, or an edit that raced the write all resolve false, which is what the
     * close guard needs to know before letting the window go.
     */
    const saveNow = async (forcePicker: boolean): Promise<boolean> => {
      const target = doc;
      const suggested = `${doc.name}.csx`;
      try {
        if (!isTauri()) {
          const saved = await saveInBrowser(suggested, forcePicker || !hasSavedFileHandle());
          return saved && docRef.current === target && !docRef.current.dirty;
        }
        const known = filePathRef.current;
        let path = known;
        if (forcePicker || !isRealFilePath(known)) {
          path = await pickSavePath(suggested, isRealFilePath(known) ? known : null);
          if (path === null) return false; // cancelled
        }
        if (path === null) return false;
        await doSave(path);
        return docRef.current === target && !docRef.current.dirty;
      } catch (err) {
        toast(`Save failed: ${String(err)}`);
        return false;
      }
    };

    const onSaveAs = (): void => {
      void saveNow(true);
    };

    const onSave = (): void => {
      void saveNow(false);
    };

    /**
     * Export what the canvas is showing (UI_OVERHAUL §66). The renderer owns the
     * pixels, so the canvas element is asked for a PNG and the file plumbing
     * delivers it — a real file in the shell, a download in the browser. The name
     * gets a `-view` suffix so it can sit beside the `.csx` it came from.
     */
    const exportCanvasPng = async (): Promise<void> => {
      const canvas = document.querySelector<HTMLCanvasElement>("canvas.circuit-canvas");
      if (canvas === null) return;
      try {
        const ok = await saveImageFile(`${doc.name}-view`, canvas.toDataURL("image/png"));
        if (ok) toast(`Exported ${doc.name}-view.png`);
      } catch (err) {
        toast(`Export failed: ${String(err)}`);
      }
    };

    /**
     * The close guard (2026-10-19). A *clean* close must never need recovery after
     * the fact, so an unsaved document is resolved before the window goes: Save
     * (a Save As when it has never been named), Don't save, or Cancel. Resolves
     * true when the window may close.
     */
    const guardClose = async (): Promise<boolean> => {
      if (!docRef.current.dirty) return true; // nothing at risk
      const choice = await new Promise<CloseChoice>((resolve) =>
        setCloseAsk({ name: docRef.current.name, resolve }),
      );
      setCloseAsk(null);
      if (choice === "cancel") return false;
      // A save that was cancelled or failed leaves the document dirty: stay, and
      // keep the recovery copy — the work is still at risk.
      if (choice === "save" && !(await saveNow(false))) return false;
      // Any resolved decision ends the recovery copy's purpose: it exists for
      // sessions that ended without one (a crash).
      await discardRecovery();
      return true;
    };

    /**
     * Commit the inline title edit (§39). In the shell a file that already exists
     * is renamed in place — its version history moves with it — and the new name
     * is written into the document. A document with no file yet (or the browser,
     * which cannot rename) names itself through a save instead.
     */
    const renameFile = (name: string): void => {
      const clean = name.trim();
      if (clean === "") return;
      const commitName = () => {
        doc.rename(clean);
        editorRef.current?.refresh();
      };
      const realPath = realPathOf(filePathRef.current);
      if (isTauri()) {
        if (realPath === null) {
          void pickSavePath(`${clean}.csx`, null)
            .then((path) => {
              if (path === null) return; // cancelled: keep the old name
              commitName();
              void doSave(path);
            })
            .catch((err) =>
              toast(`Save failed: ${err instanceof Error ? err.message : String(err)}`),
            );
          return;
        }
        void renameCircuitFile(realPath, siblingPath(realPath, `${clean}.csx`))
          .then(async (next) => {
            // Only after the filesystem rename succeeds: a refused rename must
            // leave the document name unchanged (no half-renamed state).
            commitName();
            setFilePathNow(next);
            diskConflictRef.current = false;
            await recordWriteStat(next);
            void doSave(next); // the file's own `name` field follows
            return next;
          })
          .then((next) => toast(`Renamed to ${baseName(next)}`))
          .catch((err) =>
            toast(`Rename failed: ${err instanceof Error ? err.message : String(err)}`),
          );
        return;
      }
      // A browser cannot rename a file, so the new name is written into the file
      // it already holds a handle for; only a first save asks where.
      commitName();
      void saveInBrowser(`${clean}.csx`, false).catch((err) =>
        toast(`Save failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    };

    return {
      onNew,
      onOpen,
      saveNow,
      onSaveAs,
      onSave,
      exportCanvasPng,
      guardClose,
      keepOriginalRepairs,
      renameFile,
    };
  }, [
    doc,
    docRef,
    sim,
    toast,
    filePathRef,
    setFilePathNow,
    adoptDoc,
    confirmDiscard,
    discardRecovery,
    recordWriteStat,
    takeVersion,
    maybeWarnLargeHistory,
    setPendingRepairs,
    pendingRepairsRef,
    setSaveState,
    editorRef,
    setCloseAsk,
    setHistoryOpen,
    setHistorySelectedId,
    setWaveOpen,
    undoLabelRef,
    diskConflictRef,
    docKeyRef,
    initDoc,
    realPathOf,
    stopAutosave,
    serializeWrite,
  ]);
}
