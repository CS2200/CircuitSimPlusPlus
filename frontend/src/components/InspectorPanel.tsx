import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import type { CircuitDocument } from "../model/document";
import type { CsxCircuit, CsxComponent, Rotation } from "../model/csx";
import type { SimController } from "../sim/controller";
import type { WireValue } from "../ipc/types";
import {
  editableAttrs,
  compPins,
  negateList,
  parseNegateList,
  subcircuitSizeLimits,
  typeDisplayName,
  type AttrField,
} from "../editor/catalog";
import {
  evenSplit,
  formatSplitBits,
  parseSplitBits,
  sortSplits,
  splitBusBits,
  splitCoverage,
  splitEntries,
  trimSplits,
  type SplitCoverage,
  type SplitEntry,
} from "../editor/splits";
import { wireInfo } from "../model/wireInfo";
import { encodeRleHex, hexWidthFor, parseRleHex, wordsFromPasted } from "../lib/rleHex";
import { pickHexFile, relativeToCircuit } from "../files";
import MemContentsDialog from "./MemContentsDialog";
import NumberPicker from "./NumberPicker";
import { componentDelayText, wireDelayText } from "../editor/delayTable";
import Select from "./Select";
import { formatRadixValue, parseRadixValue } from "../lib/radix";
import CompIcon, { PaletteGroupIcon } from "./CompIcon";
import CircuitTree from "./CircuitTree";
import {
  normalizeTunnelLabel,
  safeTunnelWidthTarget,
  tunnelLabel,
  tunnelLeadOf,
  tunnelPorts,
  tunnelProblems,
} from "../editor/tunnels";
import { WIRE_COLOR_PRESETS, isReservedWireColor } from "../render/wireColors";
import { wireValueWord } from "../lib/value";

/**
 * Inspector panel (frontend/UI_OVERHAUL.md §3): the component editor,
 * docked on the right and driven by the canvas selection. Replaces the
 * double-click modal (PropertiesDialog) — edits apply live:
 *
 *  - selects / checkboxes / rotation: committed immediately;
 *  - text + numbers: committed on Enter/blur (numbers also commit when the
 *    typed/spun value is in range, so steppers feel immediate);
 *  - every commit is one undoable op, and consecutive commits on the same
 *    field coalesce (a typing burst = one undo step).
 *
 * Reducing pin sets (gate inputs, mux selBits) still prunes wires to the
 * vanished pins — that is document semantics, unchanged.
 */

/** Component kinds the autograder addresses by name (docs/autograder.md §7). */
const ADDRESSABLE = new Set(["mem.ram", "mem.rom", "mem.register", "wiring.probe"]);

/** Stable no-op subscription for the optional sim prop. */
const NEVER_SUBSCRIBE = (): (() => void) => () => {};

/**
 * Loading a memory's whole image just to show its Inspector word count is
 * fine at course sizes; a million-word memory would move megabytes through
 * the IPC bridge on every reset, so its status stays a label (the hex editor
 * still loads the full image when the user explicitly opens it).
 */
const ENGINE_MEMORY_PREVIEW_WORDS = 65_536;

type Patch = {
  rot?: CsxComponent["rot"];
  name?: string;
  namePos?: CsxComponent["namePos"] | null;
  attrs?: Record<string, unknown>;
};

/**
 * Drawn length of a wire's polyline in grid units (wire delay is per-path,
 * docs/delay-table.md).
 */
function pathLength(points: readonly [number, number][]): number {
  let len = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const [ax, ay] = points[i];
    const [bx, by] = points[i + 1];
    len += Math.hypot(bx - ax, by - ay);
  }
  return len;
}

export default function InspectorPanel({
  doc,
  compId,
  selectedCompIds = [],
  selectionCount,
  circuitIdx = 0,
  circuits = [],
  sheetCircuits = [],
  wireIdx = null,
  criticalPathNs = null,
  filePath = null,
  sim,
  instancePath = "",
  onEdit,
  onNotify,
  onOpenCircuit,
  onLocatePin,
  onSelectComponents,
  onPrompt,
  focusField = null,
  onFocusHandled,
}: {
  doc: CircuitDocument;
  /** The single selected component, or null when there is no single selection. */
  compId: string | null;
  /** Every selected component id (drives same-type multi-edit). */
  selectedCompIds?: readonly string[];
  /** Total selected components (drives the multi-select empty state). */
  selectionCount: number;
  /** Sheet the component lives on (subcircuits are separate sheets). */
  circuitIdx?: number;
  /** All circuit names — the subcircuit target picker needs them. */
  circuits?: readonly string[];
  /** The document's circuits — pin geometry for subcircuit instances. */
  sheetCircuits?: readonly CsxCircuit[];
  /** The single selected wire (index in the current sheet), or null. */
  wireIdx?: number | null;
  /** Observed settle time of the critical path this part sits on (ns), else null. */
  criticalPathNs?: number | null;
  /** Current circuit file path (autoload paths resolve next to it). */
  filePath?: string | null;
  /** Live sim session: a memory with an autoload file previews the loaded image. */
  sim?: SimController;
  /** Instance path of the open subcircuit sheet ("" for the root/definition). */
  instancePath?: string;
  /** Called after any document mutation (canvas repaint + status refresh). */
  onEdit: () => void;
  /** User-facing messages (toasts). */
  onNotify?: (message: string) => void;
  /** Open a subcircuit definition sheet (the panel's way into an instance, §80). */
  onOpenCircuit?: (name: string) => void;
  /** Flash the pin at the other end of a tunnel connection. */
  onLocatePin?: (compId: string, pin: string) => void;
  /** Select components after a structural edit (e.g. new tunnel ports). */
  onSelectComponents?: (ids: readonly string[]) => void;
  /** Ask for one line of text in the app's own dialog; null on cancel. */
  onPrompt?: (
    title: string,
    label: string,
    initial?: string,
    confirmLabel?: string,
  ) => Promise<string | null>;
  /** Attr key to focus on the next render (double-click a constant, §53). */
  focusField?: string | null;
  onFocusHandled?: () => void;
}) {
  const circuit = doc.circuits[circuitIdx];
  const comp =
    compId === null || circuit === undefined
      ? undefined
      : circuit.components.find((x) => x.id === compId);
  const selectedComponents =
    circuit === undefined
      ? []
      : selectedCompIds
          .map((id) => circuit.components.find((x) => x.id === id))
          .filter((x): x is CsxComponent => x !== undefined);
  const multiType =
    selectedComponents.length > 1 &&
    selectedComponents.every((c) => c.type === selectedComponents[0].type)
      ? selectedComponents[0].type
      : null;

  /** The app's own single-line prompt, with a browser fallback for standalone use. */
  const promptText = async (
    title: string,
    label: string,
    initial: string,
    confirmLabel: string,
  ): Promise<string | null> =>
    onPrompt !== undefined
      ? await onPrompt(title, label, initial, confirmLabel)
      : window.prompt(label, initial);

  // Focused-field draft text; committed on blur/Enter, dropped on selection
  // change. The reset keeps drafts that belong to the CURRENT component: the
  // effect can land a tick after a selection change, and clearing blindly
  // would clobber text typed immediately after clicking the new component
  // (the race that broke the e2e pin-rename flow). Stale drafts from other
  // components are always ignored by the `draft.key` checks anyway.
  const [draft, setDraft] = useState<{ key: string; text: string } | null>(null);
  /** The Name field, so the load-error banner's Fix can land in it (§100). */
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusField !== "name") return;
    nameRef.current?.focus();
    nameRef.current?.select();
    onFocusHandled?.();
  }, [focusField, compId, onFocusHandled]);
  const [memOpen, setMemOpen] = useState(false);
  // Per-selection state (this draft, memOpen) resets because App remounts the
  // panel with a selection-scoped `key` — no reset effect/state needed.

  // ---- memory images (UI_OVERHAUL §11): two loading methods ----
  // Declared above the wire/multi/empty early returns because the engine
  // preview hooks below must run on every render (Rules of Hooks).
  const isMemory = comp?.type === "mem.ram" || comp?.type === "mem.rom";
  const memBits = typeof comp?.attrs?.bitsize === "number" ? comp.attrs.bitsize : 1;
  const memDepth = typeof comp?.attrs?.depth === "number" ? comp.attrs.depth : 256;
  const autoload = typeof comp?.attrs?.autoload === "string" ? comp.attrs.autoload : "";
  /** Engine-side memory name (hierarchical inside an instance view). */
  const memoryName =
    isMemory && (comp?.name ?? "") !== ""
      ? instancePath === ""
        ? comp!.name!
        : `${instancePath}/${comp!.name!}`
      : "";
  const docRevision = doc.revision;

  // The engine's memory epoch changes on load/reset/mem_write — not on every
  // tick, so previewing an autoloaded image does not make playback expensive.
  const memoryEpoch = useSyncExternalStore(
    sim?.store.subscribe ?? NEVER_SUBSCRIBE,
    () => sim?.store.getMemoryEpoch() ?? 0,
  );
  /** The image is keyed to the memory it came from, so stale words never paint. */
  const memoryKey = `${memoryName}|${autoload}|${memDepth}|${memoryEpoch}`;
  const [engineImage, setEngineImage] = useState<{ key: string; words: WireValue[] } | null>(null);
  const engineWords = engineImage?.key === memoryKey ? engineImage.words : null;
  useEffect(() => {
    if (
      !isMemory ||
      sim === undefined ||
      !sim.store.loaded ||
      sim.isStale(doc) ||
      autoload === "" ||
      memoryName === "" ||
      memDepth > ENGINE_MEMORY_PREVIEW_WORDS
    ) {
      return;
    }
    const key = memoryKey;
    let cancelled = false;
    sim
      .memRead(memoryName, 0, memDepth)
      .then((words) => {
        if (!cancelled) setEngineImage({ key, words });
      })
      .catch(() => {
        // The document image remains the fallback; nothing to show.
      });
    return () => {
      cancelled = true;
    };
  }, [isMemory, sim, memoryKey, autoload, memoryName, memDepth, doc, docRevision]);
  const engineWordsSet =
    engineWords === null
      ? null
      : engineWords.reduce((n, word) => n + (wireValueWord(word) === undefined ? 0 : 1), 0);

  // Memory-image summary (words set in `attrs.contents`) — parsed only for
  // reasonably sized images; the Inspector re-renders on hover.
  const contentsImage =
    comp !== undefined && (comp.type === "mem.ram" || comp.type === "mem.rom")
      ? typeof comp.attrs?.contents === "string"
        ? comp.attrs.contents
        : undefined
      : undefined;
  const contentsWords = useMemo(() => {
    if (contentsImage === undefined) return 0;
    if (contentsImage.length > 8192) return -1; // large: skip the parse
    try {
      return parseRleHex(contentsImage).length;
    } catch {
      return -1;
    }
    // The React Compiler cannot preserve this memo (the panel still has patterns
    // it cannot compile); keep it — parsing RLE on every hover render is exactly
    // the cost this memo exists to avoid.
    // eslint-disable-next-line react-hooks/preserve-manual-memoization
  }, [contentsImage]);

  /**
   * The Contents row tells the truth about what the memory currently HOLDS:
   * the engine's loaded autoload image once it applies, else the embedded
   * document image, else a plain "loads on Reset" note.
   */
  const memoryContentsText =
    autoload !== "" && engineWordsSet !== null
      ? `${engineWordsSet} word${engineWordsSet === 1 ? "" : "s"} loaded`
      : autoload !== "" && memDepth > ENGINE_MEMORY_PREVIEW_WORDS
        ? "large image (loads on Reset)"
        : autoload !== "" && contentsWords === 0
          ? "loads on Reset"
          : contentsWords < 0
            ? "large image"
            : `${contentsWords} word${contentsWords === 1 ? "" : "s"}` +
              (autoload !== "" ? " + autoload" : "");

  const wire =
    comp === undefined && wireIdx !== null && circuit !== undefined
      ? { idx: wireIdx, info: wireInfo(circuit, wireIdx, (c) => compPins(c, sheetCircuits)) }
      : null;
  const wireColor =
    wire !== null && circuit !== undefined ? (circuit.wires[wire.idx]?.color ?? null) : null;
  /** The wire's drawn path length in grid units — its delay is per-path. */
  const wireLength =
    wire !== null && circuit !== undefined ? pathLength(circuit.wires[wire.idx]?.points ?? []) : 0;
  /** A tunnel's local lead is structural: its colour belongs to the group. */
  const tunnelLead =
    wire !== null && circuit !== undefined ? tunnelLeadOf(circuit, wire.idx) : null;
  const tunnelLeadPort =
    tunnelLead !== null && circuit !== undefined
      ? circuit.components.find((c) => c.id === tunnelLead.portId)
      : undefined;
  const tunnelLeadColor =
    typeof tunnelLeadPort?.attrs?.color === "string" && tunnelLeadPort.attrs.color !== ""
      ? tunnelLeadPort.attrs.color
      : null;
  const tunnelColor =
    comp !== undefined &&
    comp.type === "wiring.tunnel" &&
    typeof comp.attrs?.color === "string" &&
    comp.attrs.color !== ""
      ? comp.attrs.color
      : null;

  if (comp === undefined && wire !== null) {
    const groupColor = tunnelLead !== null && tunnelLead.label !== "" ? tunnelLeadColor : wireColor;
    const setColor = (color: string | null) => {
      if (tunnelLead !== null && tunnelLead.label !== "") {
        doc.setTunnelGroupColor(circuitIdx, tunnelLead.label, color);
      } else {
        doc.setWireColor(circuitIdx, wire.idx, color);
      }
      onEdit();
    };
    const convertToTunnels = async () => {
      if (circuit === undefined) return;
      const current = circuit.wires[wire.idx]?.name ?? "";
      const raw = await promptText("Convert to Tunnels", "Tunnel group name", current, "Convert");
      if (raw === null) return;
      const label = normalizeTunnelLabel(raw);
      if (label === "") {
        onNotify?.("A tunnel group needs a non-empty name.");
        return;
      }
      if (tunnelPorts(circuit, label).length > 0) {
        onNotify?.(`A tunnel group named ${label} already exists — choose another name.`);
        return;
      }
      const ids = doc.convertWireToTunnel(circuitIdx, wire.idx, label, wire.info.bitsize);
      if (ids.length === 0) {
        onNotify?.("This wire's net already contains a tunnel, or has nothing to convert.");
        return;
      }
      onEdit();
      // Select one port, not the whole group: the single-port Inspector is where
      // "Rename all in group" and "Turn group plain" live.
      onSelectComponents?.(ids.slice(0, 1));
    };
    // A wire has no width of its own: it is inferred from the parts it joins
    // (its thickness already shows that). We only flag a genuine disagreement.
    return (
      <div className="inspector">
        <div className="inspector-head">
          <span className="inspector-glyph" aria-hidden="true">
            <PaletteGroupIcon group="Wiring" height={18} />
          </span>
          <span className="inspector-id">Wire</span>
          <span className="inspector-type">#{wire.idx}</span>
        </div>
        {/* Wire names are retired in v13: a tunnel is a `wiring.tunnel` port. */}
        {/* Wire delay is per PATH (docs/delay-table.md): the drawn length times
         * the table's per-unit fraction — the design number, like a part's. */}
        {wireLength > 0 && (
          <div className="inspector-row">
            <span>Delay</span>
            <span className="inspector-file">{wireDelayText(wireLength)}</span>
          </div>
        )}
        {wire.info.widths.length > 1 && (
          <p className="inspector-note">
            ⚠ Width mismatch — this wire joins pins of different widths (
            {wire.info.widths.join(", ")} bits). A wire's width comes from the parts it connects;
            resize them so their widths agree.
          </p>
        )}
        <div className="inspector-row">
          <span>Color</span>
          <div className="wire-colors">
            <button
              className={`wire-swatch default${groupColor === null ? " active" : ""}`}
              aria-label="Default color"
              title="Default (state colors)"
              onClick={() => setColor(null)}
            />
            {WIRE_COLOR_PRESETS.map((c) => (
              <button
                key={c}
                className={`wire-swatch${groupColor === c ? " active" : ""}`}
                style={{ background: c }}
                aria-label={`Wire color ${c}`}
                title={c}
                onClick={() => setColor(c)}
              />
            ))}
          </div>
        </div>
        {tunnelLead !== null && tunnelLead.label !== "" && (
          <p className="inspector-note" data-note="tunnel-lead-color">
            This lead belongs to tunnel group <strong>{tunnelLead.label}</strong> — its colour
            applies to the whole group.
          </p>
        )}
        {groupColor !== null && isReservedWireColor(groupColor) && (
          <p className="inspector-note" data-note="wire-color-reserved">
            ⚠ This colour is reserved for wire states and diagnostics, so it flashes. Pick an
            identity colour above to keep this wire’s own colour steady.
          </p>
        )}
        <div className="inspector-buttons inspector-buttons-full">
          <button
            className="secondary"
            title="Replace this net's copper with a named tunnel group — one port per connection"
            onClick={() => void convertToTunnels()}
          >
            Convert to Tunnels
          </button>
        </div>
      </div>
    );
  }

  if (multiType !== null) {
    const first = selectedComponents[0];
    const multiKey = `multi:${circuitIdx}:${selectedComponents.map((c) => c.id).join(",")}`;
    const fields = editableAttrs(multiType);
    const sharedAttrs: Record<string, unknown> = {};
    const mixedKeys = new Set<string>();
    for (const field of fields) {
      const values = selectedComponents.map((c) => (c.attrs ?? {})[field.key]);
      if (values.every((v) => JSON.stringify(v) === JSON.stringify(values[0]))) {
        if (values[0] !== undefined) sharedAttrs[field.key] = values[0];
      } else {
        mixedKeys.add(field.key);
      }
    }
    const synthetic: CsxComponent = {
      id: "$multi",
      type: multiType,
      pos: [0, 0],
      attrs: sharedAttrs,
    };
    const sameRot = selectedComponents.every((c) => (c.rot ?? "E") === (first.rot ?? "E"));
    const applyAttr = (key: string, value: unknown) => {
      for (const c of selectedComponents) {
        const attrs = { ...(c.attrs ?? {}) };
        if (value === null || value === undefined) delete attrs[key];
        else attrs[key] = value;
        doc.updateComponent(circuitIdx, c.id, { attrs }, multiKey);
      }
      onEdit();
    };
    const applyAttrs = (patch: Record<string, unknown>) => {
      for (const c of selectedComponents) {
        doc.updateComponent(
          circuitIdx,
          c.id,
          { attrs: withoutNulls({ ...(c.attrs ?? {}), ...patch }) },
          multiKey,
        );
      }
      onEdit();
    };
    const applyRot = (rot: Rotation) => {
      for (const c of selectedComponents) {
        doc.updateComponent(circuitIdx, c.id, { rot }, multiKey);
      }
      onEdit();
    };
    return (
      <div className="inspector">
        <div className="inspector-head">
          <span className="inspector-glyph" aria-hidden="true">
            <CompIcon type={multiType} attrs={sharedAttrs} height={18} />
          </span>
          <span className="inspector-id">{typeDisplayName(multiType)}</span>
          <span className="inspector-type">{selectedComponents.length} selected</span>
        </div>
        <p className="inspector-note" data-note="multi-edit">
          Editing a field applies it to all {selectedComponents.length} selected parts. Fields with
          different values are blank and dimmed.
        </p>
        {multiType !== "misc.text" && (
          <div className="inspector-row">
            <span>Rotation</span>
            <Select
              label="Rotation"
              value={sameRot ? (first.rot ?? "E") : ""}
              options={[
                ...(sameRot ? [] : [{ value: "", label: "Mixed" }]),
                { value: "E", label: "East" },
                { value: "S", label: "South" },
                { value: "W", label: "West" },
                { value: "N", label: "North" },
              ]}
              onChange={(rot) => {
                if (rot !== "") applyRot(rot as Rotation);
              }}
            />
          </div>
        )}
        {fields.map((f) => (
          <Fragment key={f.key}>
            <div
              className={mixedKeys.has(f.key) ? "inspector-mixed" : undefined}
              data-mixed={mixedKeys.has(f.key) ? "true" : undefined}
              title={
                mixedKeys.has(f.key)
                  ? "Different values across the selection; editing applies the new value to all."
                  : undefined
              }
            >
              <FieldRow
                field={f}
                comp={synthetic}
                draft={draft}
                onDraft={setDraft}
                onCommitAttr={(key, value) => applyAttr(key, value)}
                onCommitAttrs={applyAttrs}
                focusKey={null}
                onFocusHandled={onFocusHandled}
              />
            </div>
            {f.hint !== undefined && <p className="settings-hint inspector-hint">{f.hint}</p>}
          </Fragment>
        ))}
      </div>
    );
  }

  if (comp === undefined) {
    // The empty dock is the circuit **navigator**: the hierarchy rooted at the
    // simulation root is always true of the document and needs no selection.
    // (A multi-selection keeps its "pick one" nudge instead.)
    const activeCircuit = doc.circuits[circuitIdx]?.name ?? doc.circuits[0]?.name ?? "";
    return (
      <div className="inspector">
        <div className="inspector-head">
          <span className="inspector-glyph" aria-hidden="true">
            <PaletteGroupIcon group="Subcircuits" height={18} />
          </span>
          <span className="inspector-id">Circuits</span>
        </div>
        {selectionCount > 1 ? (
          <div className="inspector-empty">
            <p className="inspector-empty-title">{selectionCount} parts selected</p>
            <p className="inspector-empty-text">
              Select exactly one part to edit its properties here.
            </p>
          </div>
        ) : (
          <div className="inspector-tree">
            <p className="settings-hint">
              Every circuit, nested from the simulation root. Click one to open its sheet.
            </p>
            <CircuitTree
              circuits={doc.circuits}
              activeName={activeCircuit}
              onOpen={(name) => onOpenCircuit?.(name)}
            />
            <p className="inspector-tree-help">
              <kbd>Click</kbd> a pin to start a wire · <kbd>R</kbd> rotates · <kbd>?</kbd> shortcuts
            </p>
          </div>
        )}
      </div>
    );
  }

  const commit = (patch: Patch, field: string) => {
    doc.updateComponent(circuitIdx, comp.id, patch, `edit:${circuitIdx}:${comp.id}:${field}`);
    onEdit();
  };
  const commitName = (name: string) => {
    if (name !== (comp.name ?? "")) commit({ name }, "name");
  };
  const commitRot = (rot: CsxComponent["rot"]) => {
    if (rot !== (comp.rot ?? "E")) commit({ rot }, "rot");
  };
  /** Per-part name-label side (§28/§31): Above (N) is the default and is
   * stored as "absent" so a default part writes nothing. */
  const commitNamePos = (side: Rotation) => {
    if (side === (comp.namePos ?? "N")) return;
    commit({ namePos: side === "N" ? null : side }, "namePos");
  };
  const commitAttr = (key: string, value: unknown) => {
    // A tunnel group is one width. Editing any port's bitsize applies to the
    // whole group in one undo step, so the Inspector cannot create the mismatch
    // the canvas then has to warn about.
    if (
      comp.type === "wiring.tunnel" &&
      key === "bitsize" &&
      typeof value === "number" &&
      Number.isFinite(value) &&
      tunnelLabel(comp) !== ""
    ) {
      const label = tunnelLabel(comp);
      const changed = doc.setTunnelGroupBitsize(circuitIdx, label, value);
      if (changed) onEdit();
      return;
    }
    if ((comp.attrs ?? {})[key] === value) return;
    if (value === null && !(key in (comp.attrs ?? {}))) return; // already absent
    commit({ attrs: withoutNulls({ ...(comp.attrs ?? {}), [key]: value }) }, `attr:${key}`);
  };
  /**
   * Several attributes in ONE commit. Two `commitAttr` calls back to back would
   * each spread the same (stale) `comp.attrs`, so the second silently reverts
   * the first — e.g. "clear contents and the autoload file" undid itself.
   */
  const commitAttrs = (patch: Record<string, unknown>) => {
    const current = comp.attrs ?? {};
    // A re-pick of the cell that is already selected must not touch the file.
    if (Object.entries(patch).every(([key, value]) => current[key] === value)) return;
    commit(
      { attrs: withoutNulls({ ...current, ...patch }) },
      `attr:${Object.keys(patch).sort().join("+")}`,
    );
  };

  // Subcircuit instances pick their target from the file's circuits, not
  // free text (a typo would only surface as an engine load error).
  const subLimits =
    comp.type === "subcircuit" ? subcircuitSizeLimits(comp.attrs ?? {}, sheetCircuits) : null;
  const fields: AttrField[] = editableAttrs(comp.type).map((f): AttrField => {
    if (comp.type === "subcircuit" && f.key === "circuit") {
      return {
        key: "circuit",
        label: "Circuit",
        kind: "select" as const,
        options: circuits.map((c) => ({ value: c, label: c })),
      };
    }
    // The size sliders start at the smallest box the target's pins allow and
    // rest at the size it derives (§98) — both depend on the target circuit.
    if (subLimits !== null && f.kind === "slider" && (f.key === "width" || f.key === "height")) {
      const w = f.key === "width";
      return {
        ...f,
        min: w ? subLimits.minW : subLimits.minH,
        dflt: w ? subLimits.autoW : subLimits.autoH,
        max: subLimits.max,
      };
    }
    return f;
  });

  const tunnelIssues =
    comp.type === "wiring.tunnel"
      ? tunnelProblems(doc.circuit(circuitIdx), doc.circuits).filter((p) =>
          p.compIds.includes(comp.id),
        )
      : [];
  const tunnelWidthIssue = tunnelIssues.find(
    (p) => p.expected !== undefined && p.widths !== undefined,
  );
  // If every connected local pin agrees (e.g. all 32-bit), the useful fix is to
  // move the tunnel group to THAT width. With mixed local widths, fall back to
  // the group's declared majority and let the student fix the odd part.
  const tunnelTarget =
    tunnelWidthIssue !== undefined ? safeTunnelWidthTarget(tunnelWidthIssue) : null;
  const selectedPortWidths = tunnelWidthIssue?.widths?.find((w) => w.compId === comp.id);
  const mismatchedLocalPins = (selectedPortWidths?.localPins ?? []).filter(
    (p) => tunnelWidthIssue?.expected !== undefined && p.bits !== tunnelWidthIssue.expected,
  );

  const unnamed =
    ADDRESSABLE.has(comp.type) && comp.type !== "wiring.probe" && (comp.name ?? "") === "";
  /** The waveform traces named probes; an unnamed one is a deliberate (temporary) state. */
  const unnamedProbe = comp.type === "wiring.probe" && (comp.name ?? "") === "";
  /**
   * A `wiring.pin` MUST be named — a sheet's named pins are its subcircuit
   * interface, and `format/validate.rs` fails the WHOLE load on a blank one. So
   * this is a blocker, not the autograder nudge above.
   */
  const unnamedPin = comp.type === "wiring.pin" && (comp.name ?? "") === "";
  const nameKey = `${comp.id}:name`;
  /**
   * The editor's clock/reset convention (`editor/clockDefaults.ts`): a placed part wires
   * itself to a pin named `CLK` / `RST`, and any capitalisation of those words is accepted
   * when *finding* one. A different spelling is not an error — a wire's name is a label,
   * not a joining rule — but it will not be found, so this says so once.
   */
  const typed = (comp.name ?? "").trim();
  const clockAlias =
    comp.type === "wiring.pin" && /^(clk|clock|rst|reset)$/i.test(typed)
      ? /^(clk|clock)$/i.test(typed)
        ? { want: "CLK", is: typed }
        : { want: "RST", is: typed }
      : null;
  const clockAliasHint =
    clockAlias !== null && clockAlias.is !== clockAlias.want
      ? `Convention: ${clockAlias.want}. “${clockAlias.is}” still works — the name is a ` +
        `label — but the editor wires a placed part's clock and reset to the upper-case ` +
        `form, so this pin will not be found by default.`
      : null;

  // ---- memory images (UI_OVERHAUL §11): two loading methods ----

  /** Embed an image (browser mode / file outside the circuit folder). */
  const applyImage = (text: string, why: string) => {
    const { words, error } = wordsFromPasted(text, memBits, Math.max(memDepth, 1));
    if (error !== null) {
      onNotify?.(`Memory image: ${error}`);
      return;
    }
    commitAttr("contents", words.length === 0 ? null : encodeRleHex(words, hexWidthFor(memBits)));
    onNotify?.(`Embedded ${words.length} word${words.length === 1 ? "" : "s"} from ${why}`);
  };

  const chooseAutoload = async () => {
    let picked;
    try {
      picked = await pickHexFile();
    } catch (err) {
      onNotify?.(`File pick failed: ${String(err)}`);
      return;
    }
    if (picked === null) return;
    const rel =
      picked.path !== null && filePath !== null ? relativeToCircuit(filePath, picked.path) : null;
    if (rel !== null) {
      commitAttr("autoload", rel);
      onNotify?.(`Autoload: ${rel}`);
      return;
    }
    // No usable path (browser mode, unsaved file, or outside the circuit
    // folder): embed the image in the file so it works everywhere.
    applyImage(picked.text, `${picked.name} (embedded)`);
  };

  /**
   * Open the hex editor. An autoload file is engine-only, so the document's
   * `contents` can be blank while the running memory is fully loaded (the
   * "autoload works, but the UI shows zeros" report). When the engine is
   * current, read its image and show that; otherwise the embedded image is
   * still the right fallback.
   */
  const openMemoryEditor = async () => {
    if (
      isMemory &&
      sim !== undefined &&
      sim.store.loaded &&
      !sim.isStale(doc) &&
      autoload !== "" &&
      memoryName !== ""
    ) {
      try {
        setEngineImage({
          key: memoryKey,
          words: await sim.memRead(memoryName, 0, memDepth),
        });
      } catch {
        // Keep the document image as the fallback.
      }
    }
    setMemOpen(true);
  };

  return (
    <div className="inspector">
      <div className="inspector-head">
        {/* The part's own glyph, then the plain, full component name —
         * "Multiplexer", not `plexers.mux` (UI_OVERHAUL §57); the id stays as
         * quiet metadata. */}
        <span className="inspector-glyph" aria-hidden="true">
          <CompIcon type={comp.type} attrs={comp.attrs ?? {}} height={18} />
        </span>
        <span className="inspector-id">{typeDisplayName(comp.type)}</span>
        <span className="inspector-type">{comp.id}</span>
      </div>

      {/* The part's own cost from the published delay table (docs/delay-table.md;
       * the values are read at build time, not copied). This is the DESIGN number
       * — what the timing report's `paths` observed on a run is a different
       * (measured) quantity, shown by the transport. */}
      {componentDelayText(comp.type) !== null && (
        <div className="inspector-row">
          <span>Delay</span>
          <span className="inspector-file">
            {componentDelayText(comp.type)}
            {criticalPathNs !== null ? ` · observed ${criticalPathNs} ns on the critical path` : ""}
          </span>
        </div>
      )}

      {/* A text annotation is just its text: no Name / Rotation / Label-side
       * rows — only the Text / Color / Font fields (UI_OVERHAUL §40/§42). A
       * tunnel has one identity field (its group label), so the component
       * Name and label-side rows would be redundant. */}
      {comp.type !== "misc.text" && comp.type !== "wiring.tunnel" && (
        <label className="inspector-row">
          <span>Name</span>
          <input
            ref={nameRef}
            value={draft?.key === nameKey ? draft.text : (comp.name ?? "")}
            placeholder="(unnamed)"
            onChange={(e) => setDraft({ key: nameKey, text: e.target.value })}
            onBlur={() => {
              if (draft?.key === nameKey) {
                commitName(draft.text);
                setDraft(null);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
          />
        </label>
      )}

      {unnamedPin && (
        <p className="inspector-note" data-note="unnamed-pin">
          ⚠ Name this pin — a sheet&apos;s named pins are its subcircuit interface, and an unnamed
          pin stops the file from loading (format-v2 §5).
        </p>
      )}

      {unnamedProbe && (
        <p className="inspector-note" data-note="unnamed-probe">
          ⚠ Name this probe so the waveform can trace it — unnamed probes are not shown.
        </p>
      )}

      {clockAliasHint !== null && (
        <p className="inspector-note" data-note="clock-alias">
          ⓘ {clockAliasHint}
          {comp.name !== undefined && comp.name !== clockAlias?.want && (
            <>
              {" "}
              <button
                type="button"
                className="inspector-link"
                onClick={() => commit({ name: clockAlias?.want }, "name")}
              >
                Rename to {clockAlias?.want}
              </button>
            </>
          )}
        </p>
      )}

      {comp.type !== "misc.text" && (
        <div className="inspector-row">
          <span>Rotation</span>
          <Select
            label="Rotation"
            value={comp.rot ?? "E"}
            options={[
              { value: "E", label: "East" },
              { value: "S", label: "South" },
              { value: "W", label: "West" },
              { value: "N", label: "North" },
            ]}
            onChange={(rot) => commitRot(rot as CsxComponent["rot"])}
          />
        </div>
      )}

      {comp.type !== "misc.text" && comp.type !== "wiring.tunnel" && (
        <div className="inspector-row">
          <span>Label side</span>
          <Select
            label="Label side"
            value={comp.namePos ?? "N"}
            options={[
              { value: "N", label: "Above" },
              { value: "S", label: "Below" },
              { value: "W", label: "Left" },
              { value: "E", label: "Right" },
            ]}
            onChange={(side) => commitNamePos(side as Rotation)}
          />
        </div>
      )}

      {fields.map((f) => (
        <Fragment key={f.key}>
          <FieldRow
            field={f}
            comp={comp}
            draft={draft}
            onDraft={setDraft}
            onCommitAttr={commitAttr}
            onCommitAttrs={commitAttrs}
            focusKey={focusField}
            onFocusHandled={onFocusHandled}
          />
          {f.hint !== undefined && <p className="settings-hint inspector-hint">{f.hint}</p>}
        </Fragment>
      ))}

      {tunnelIssues.map((problem) => (
        <p
          key={problem.message}
          className="inspector-note"
          data-note={problem.expected !== undefined ? "tunnel-width" : "tunnel-invalid"}
        >
          ⚠ {problem.message}
        </p>
      ))}
      {mismatchedLocalPins.length > 0 && onLocatePin !== undefined && (
        <div className="inspector-buttons inspector-buttons-full">
          {mismatchedLocalPins.map((pin) => (
            <button
              key={`${pin.compId}:${pin.pin}`}
              className="secondary"
              title="Highlight the pin at the other end of this connection"
              onClick={() => onLocatePin(pin.compId, pin.pin)}
            >
              Show {pin.compId}.{pin.pin} ({pin.bits}-bit)
            </button>
          ))}
        </div>
      )}
      {tunnelWidthIssue?.expected !== undefined && tunnelWidthIssue.widths !== undefined && (
        <button
          className="secondary"
          title="Set every port in this tunnel group to one width (one undo step)"
          onClick={() => {
            const target = tunnelTarget ?? tunnelWidthIssue.expected!;
            const key = `tunnel-width:${circuitIdx}:${tunnelWidthIssue.label}`;
            for (const w of tunnelWidthIssue.widths!) {
              const port = doc.circuit(circuitIdx).components.find((c) => c.id === w.compId);
              if (port === undefined || port.attrs?.bitsize === target) continue;
              doc.updateComponent(
                circuitIdx,
                port.id,
                { attrs: { ...(port.attrs ?? {}), bitsize: target } },
                key,
              );
            }
            onEdit();
          }}
        >
          Make every tunnel port {tunnelTarget ?? tunnelWidthIssue.expected}-bit
        </button>
      )}

      {comp.type === "wiring.tunnel" && tunnelLabel(comp) !== "" && (
        <>
          <div className="inspector-row">
            <span>Color</span>
            <div className="wire-colors">
              <button
                className={`wire-swatch default${tunnelColor === null ? " active" : ""}`}
                aria-label="Default color"
                title="Default (state colors)"
                onClick={() => {
                  doc.setTunnelGroupColor(circuitIdx, tunnelLabel(comp), null);
                  onEdit();
                }}
              />
              {WIRE_COLOR_PRESETS.map((c) => (
                <button
                  key={c}
                  className={`wire-swatch${tunnelColor === c ? " active" : ""}`}
                  style={{ background: c }}
                  aria-label={`Wire color ${c}`}
                  title={c}
                  onClick={() => {
                    doc.setTunnelGroupColor(circuitIdx, tunnelLabel(comp), c);
                    onEdit();
                  }}
                />
              ))}
            </div>
          </div>
          {tunnelColor !== null && isReservedWireColor(tunnelColor) && (
            <p className="inspector-note" data-note="wire-color-reserved">
              ⚠ This colour is reserved for wire states and diagnostics, so it flashes. Pick an
              identity colour above to keep this group’s colour steady.
            </p>
          )}
          <div className="inspector-buttons inspector-buttons-full">
            <button
              className="secondary"
              title="Rename every port in this tunnel group"
              onClick={() => {
                const current = tunnelLabel(comp);
                void (async () => {
                  const next = await promptText(
                    "Rename tunnel group",
                    "Group name",
                    current,
                    "Rename",
                  );
                  if (next === null) return;
                  doc.renameTunnelGroup(circuitIdx, current, next);
                  onEdit();
                })();
              }}
            >
              Rename all in group…
            </button>
            <button
              className="secondary"
              title="Select every port in this group so they can be moved together"
              onClick={() =>
                onSelectComponents?.(
                  tunnelPorts(doc.circuit(circuitIdx), tunnelLabel(comp)).map((p) => p.id),
                )
              }
            >
              Select all ports
            </button>
            <button
              className="secondary"
              title="Remove this tunnel group and keep its copper as ordinary wires"
              onClick={() => {
                doc.turnTunnelGroupPlain(circuitIdx, tunnelLabel(comp));
                onEdit();
              }}
            >
              Turn group plain
            </button>
          </div>
          <p className="inspector-note" data-note="tunnel-move-hint">
            The net-side route is generated. Drag a port to move that end, or turn the group plain
            to route its copper.
          </p>
        </>
      )}

      {isMemory && (
        <>
          <div className="inspector-sep" />
          <div className="inspector-subhead">Memory image</div>
          <div className="inspector-row">
            <span>Autoload</span>
            <span
              className="inspector-file"
              title={autoload === "" ? "no autoload file" : autoload}
            >
              {autoload === "" ? "None" : autoload}
            </span>
          </div>
          <div className="inspector-row">
            <span>Contents</span>
            <span className="inspector-file inspector-mem-contents">{memoryContentsText}</span>
          </div>
          {/* One compact action line (UI_OVERHAUL §58). */}
          <div className="inspector-buttons">
            <button className="secondary" onClick={() => void chooseAutoload()}>
              Choose file…
            </button>
            {/* Clearing lives inside the editor (`Clear all`), so there is one
                clear control, not two that look alike but do different things. */}
            <button className="secondary" onClick={() => void openMemoryEditor()}>
              Edit hex…
            </button>
          </div>
        </>
      )}

      {/* A subcircuit instance is a PLACE (UI_OVERHAUL §80): this is the panel's
       *  version of double-clicking the box on the sheet — one more door to the
       *  same definition, for whoever is looking at the panel instead. */}
      {comp?.type === "subcircuit" && (
        <div className="inspector-buttons inspector-buttons-full">
          <button
            className="secondary"
            disabled={typeof comp.attrs?.circuit !== "string" || comp.attrs.circuit === ""}
            onClick={() => {
              const target = comp.attrs?.circuit;
              if (typeof target === "string" && target !== "") onOpenCircuit?.(target);
            }}
          >
            Edit definition
          </button>
        </div>
      )}

      {memOpen && isMemory && (
        <MemContentsDialog
          depth={memDepth}
          bitsize={memBits}
          autoload={autoload}
          initial={contentsImage ?? null}
          initialWords={engineWords}
          onApply={(image, clearAutoload) => {
            commitAttrs(clearAutoload ? { contents: image, autoload: null } : { contents: image });
            onEdit();
          }}
          onClose={() => setMemOpen(false)}
        />
      )}

      {unnamed && (
        <p className="inspector-note">
          ⚠ Not autograder-addressable — give it a name (docs/autograder.md §7).
        </p>
      )}
    </div>
  );
}

/**
 * `null` means "clear this attr" (Auto on a size, Clear on a memory image), so it
 * is dropped rather than written into the file as `"width": null` (§98).
 */
function withoutNulls(attrs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) if (v !== null) out[k] = v;
  return out;
}

/** One splitter row in the editor's local state (UI_OVERHAUL §41). The pin name
 * is an invisible wire identity; `text` is the range spelling being edited. */
interface SplitRow {
  name: string;
  text: string;
}

function splitsToRows(value: unknown): SplitRow[] {
  return sortSplits(splitEntries(value)).map((entry) => ({
    name: entry.name,
    text: formatSplitBits(entry.bits),
  }));
}

/** A fresh internal pin name no existing row uses. */
function nextSplitName(rows: readonly SplitRow[]): string {
  const taken = new Set(rows.map((r) => r.name));
  for (let i = 0; ; i++) if (!taken.has(`b${i}`)) return `b${i}`;
}

/** Names for `count` rows, reusing the first existing names so wires stay put. */
function rowNames(count: number, rows: readonly SplitRow[]): string[] {
  const taken = new Set<string>();
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    let name = rows[i]?.name ?? "";
    if (name === "" || taken.has(name)) {
      let n = 0;
      while (taken.has(`b${n}`) || rows.some((r) => r.name === `b${n}`)) n++;
      name = `b${n}`;
    }
    taken.add(name);
    names.push(name);
  }
  return names;
}

function rowsToSplits(rows: readonly SplitRow[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const row of rows) {
    const name = row.name.trim();
    if (name !== "") out[name] = parseSplitBits(row.text).bits;
  }
  return out;
}

/**
 * One human line for a mapping the engine rejects, or null when it is legal.
 * Unmapped bus bits are allowed (the splitter may tap a subset of a bus); a bit
 * outside the declared width, a bit carried by two pins, or a split with no
 * bits is not.
 */
function coverageProblem(coverage: SplitCoverage, entries: readonly SplitEntry[]): string | null {
  const parts: string[] = [];
  const short = (bits: readonly number[]): string =>
    bits.length > 8 ? `${bits.slice(0, 8).join(", ")}…` : bits.join(", ");
  if (entries.some((e) => e.bits.length === 0)) {
    parts.push("each split must carry at least one bit");
  }
  if (coverage.outside.length > 0) {
    parts.push(`bits ${short(coverage.outside)} outside the ${coverage.busBits}-bit bus`);
  }
  if (coverage.duplicates.length > 0) {
    parts.push(`bits ${short(coverage.duplicates)} mapped more than once`);
  }
  return parts.length === 0 ? null : `Invalid mapping — ${parts.join("; ")}.`;
}

/**
 * Structured splitter editor (UI_OVERHAUL §41).
 *
 * The pin NAMES are wire identities, not labels, so they are hidden. Rows are
 * ordered by the bus bits they carry, and each row's field accepts a
 * comma-separated range spelling (`0-3`, `7-4` — the direction is meaningful)
 * that auto-formats back to ranges on commit. The bus width is the explicit
 * `busBits` attr: a mapping may leave bits unmapped, and the bus may be wider
 * than the highest mapped bit. The two numbers at the very top are that width
 * and the number of outputs; shrinking the width trims bits that no longer fit,
 * while changing the outputs redistributes the bits evenly. Text commits on
 * blur/Enter, so a half-typed range never prunes wires mid-keystroke.
 */
function SplitsField({
  value,
  busBits: busBitsAttr,
  label,
  onCommit,
}: {
  value: unknown;
  busBits: unknown;
  label: string;
  onCommit: (v: { busBits: number; splits: Record<string, number[]> }) => void;
}) {
  const [rows, setRows] = useState<SplitRow[]>(() => splitsToRows(value));
  const serialized = JSON.stringify(value ?? null);
  // Re-seed the editable rows when the committed value changes — adjust during
  // render rather than in an effect (compiler: no setState in effects).
  const [rowsFor, setRowsFor] = useState(serialized);
  if (rowsFor !== serialized) {
    setRowsFor(serialized);
    setRows(splitsToRows(JSON.parse(serialized)));
  }
  // Top fields keep their own draft while typing; they commit on Enter/blur.
  const [busDraft, setBusDraft] = useState<string | null>(null);
  const [outDraft, setOutDraft] = useState<string | null>(null);

  const parsed = rows.map((r) => parseSplitBits(r.text));
  const entries: SplitEntry[] = rows.map((r, i) => ({ name: r.name, bits: parsed[i].bits }));
  const busBits = splitBusBits(busBitsAttr, value);
  const coverage = splitCoverage(entries, busBits);
  const outputs = rows.length;
  const parseError = parsed.map((p) => p.error).find((e) => e !== null) ?? null;
  const coverageError = coverageProblem(coverage, entries);

  /** Valid when every split carries at least one bit, no bit is carried twice,
   * and every mapped bit fits in `width`. Unmapped bits are allowed. */
  const mappingIsValid = (next: readonly SplitEntry[], width: number): boolean => {
    if (next.length === 0 || next.some((e) => e.bits.length === 0)) return false;
    const c = splitCoverage(next, width);
    return c.duplicates.length === 0 && c.outside.length === 0;
  };
  const commitRows = (next: SplitRow[], width = busBits): void => {
    setRows(next);
    // Invalid edits stay in the row (so the user can fix them) but are not
    // written to the document: the engine would reject the file.
    const entriesNext = next.map((r) => ({ name: r.name, bits: parseSplitBits(r.text).bits }));
    if (mappingIsValid(entriesNext, width)) {
      onCommit({ busBits: width, splits: rowsToSplits(next) });
    }
  };
  const commitEntries = (next: readonly SplitEntry[], width = busBits): void => {
    commitRows(
      next.map((e) => ({ name: e.name, text: formatSplitBits(e.bits) })),
      width,
    );
  };

  /** Removing a split merges its bits into the previous row, so they do not
   * silently become unmapped (or shorten the bus). */
  const removeRow = (index: number): void => {
    if (rows.length <= 1) return;
    const removed = rows[index];
    if (removed === undefined) return;
    const next = rows.filter((_, j) => j !== index);
    const target = next[Math.max(0, index - 1)];
    if (target !== undefined) {
      const merged = [...parseSplitBits(target.text).bits, ...parseSplitBits(removed.text).bits];
      next[Math.max(0, index - 1)] = { ...target, text: formatSplitBits(merged) };
    }
    commitRows(next);
  };

  const commitBus = (raw: string): void => {
    setBusDraft(null);
    const n = Math.round(Number(raw));
    if (raw.trim() === "" || !Number.isFinite(n)) return;
    const clamped = Math.max(1, Math.min(32, n));
    if (clamped === busBits) return;
    // Shrinking drops bits that no longer fit; widening leaves the new bits
    // unmapped, which is the point of the explicit width.
    commitEntries(trimSplits(entries, clamped), clamped);
  };
  const commitOutputs = (raw: string): void => {
    setOutDraft(null);
    const n = Math.round(Number(raw));
    if (raw.trim() === "" || !Number.isFinite(n)) return;
    const clamped = Math.max(1, Math.min(32, n));
    if (clamped === outputs) return;
    const slice = evenSplit(busBits, clamped);
    const names = rowNames(slice.length, rows);
    commitEntries(
      slice.map((bits, i) => ({ name: names[i], bits })),
      busBits,
    );
  };

  /** Add a row carrying the next uncovered run, or one bit past the end. */
  const addRow = (): void => {
    const covered = new Set(entries.flatMap((e) => e.bits));
    let bit = 0;
    while (covered.has(bit)) bit++;
    if (bit >= busBits) {
      // Everything is mapped: widen the bus by one bit for the new split.
      if (busBits >= 32) return;
      commitRows([...rows, { name: nextSplitName(rows), text: String(busBits) }], busBits + 1);
      return;
    }
    const run: number[] = [];
    while (bit < busBits && !covered.has(bit)) {
      run.push(bit);
      bit++;
    }
    commitRows([...rows, { name: nextSplitName(rows), text: formatSplitBits(run) }]);
  };

  return (
    <div className="inspector-field">
      <span className="inspector-field-label">{label}</span>
      <div className="split-totals">
        <label className="split-total">
          <span>Bus bits</span>
          <input
            type="number"
            min={1}
            max={32}
            value={busDraft ?? String(busBits)}
            aria-label="Bus bits"
            onChange={(e) => setBusDraft(e.target.value)}
            onBlur={() => {
              if (busDraft !== null) commitBus(busDraft);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
          />
        </label>
        <label className="split-total">
          <span>Outputs</span>
          <input
            type="number"
            min={1}
            max={32}
            value={outDraft ?? String(outputs)}
            aria-label="Outputs"
            onChange={(e) => setOutDraft(e.target.value)}
            onBlur={() => {
              if (outDraft !== null) commitOutputs(outDraft);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
          />
        </label>
      </div>
      <div className="split-rows">
        {rows.map((r, i) => (
          <div className="split-row" key={r.name}>
            <span className="split-index" title={`Split ${i}`}>
              Split {i}:
            </span>
            <input
              className="split-bits"
              value={r.text}
              placeholder="0-3"
              spellCheck={false}
              // The full range text may be wider than the field; the title
              // makes the whole mapping readable on hover (the input also
              // scrolls natively with the caret/arrow keys).
              title={r.text}
              aria-label={`Split ${i} bits`}
              onChange={(e) =>
                setRows(rows.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))
              }
              onBlur={() => commitRows(rows)}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              }}
            />
            <button
              className="secondary split-remove"
              aria-label={`Remove split ${i}`}
              disabled={rows.length <= 1}
              onClick={() => removeRow(i)}
            >
              ×
            </button>
          </div>
        ))}
      </div>
      <div className="inspector-buttons inspector-buttons-full">
        <button className="secondary" onClick={addRow}>
          Add split
        </button>
      </div>
      <p className="settings-hint inspector-hint">
        {busBits} bit{busBits === 1 ? "" : "s"} · {outputs} output{outputs === 1 ? "" : "s"}
        {coverage.missing.length > 0 ? (
          <span className="split-unmapped"> · {coverage.missing.length} unmapped</span>
        ) : null}
      </p>
      {(parseError !== null || coverageError !== null) && (
        <p className="inspector-note" data-note="split-error">
          ⚠ {parseError ?? coverageError}
        </p>
      )}
    </div>
  );
}

function FieldRow({
  field,
  comp,
  draft,
  onDraft,
  onCommitAttr,
  onCommitAttrs,
  focusKey = null,
  onFocusHandled,
}: {
  field: AttrField;
  comp: CsxComponent;
  draft: { key: string; text: string } | null;
  onDraft: (d: { key: string; text: string } | null) => void;
  onCommitAttr: (key: string, value: unknown) => void;
  /** Several attrs at once (a pick that also resizes), never a stale spread. */
  onCommitAttrs: (patch: Record<string, unknown>) => void;
  /** Focus this row's input when it matches (UI_OVERHAUL §53). */
  focusKey?: string | null;
  onFocusHandled?: () => void;
}) {
  const key = `${comp.id}:attr:${field.key}`;
  const value = (comp.attrs ?? {})[field.key];
  const inputRef = useRef<HTMLInputElement>(null);

  // Double-clicking a constant lands here: jump straight into its value input.
  useEffect(() => {
    if (focusKey !== field.key) return;
    inputRef.current?.focus();
    inputRef.current?.select();
    onFocusHandled?.();
  }, [focusKey, field.key, onFocusHandled]);

  if (field.kind === "slider" && field.typed === true) {
    // A size (§98): a track over the useful range, a number box for any legal
    // value, and — when the attr may be absent — Auto to derive it again.
    const set = typeof value === "number";
    const n = set ? Math.max(field.min, Math.min(field.max, value)) : field.dflt;
    const trackMax = Math.max(field.trackMax ?? field.max, n, field.min + 1);
    const pct = ((Math.min(n, trackMax) - field.min) / (trackMax - field.min)) * 100;
    const text = draft?.key === key ? draft.text : String(n);
    const commitTyped = (raw: string) => {
      const v = Math.round(Number(raw));
      if (raw.trim() !== "" && Number.isFinite(v)) {
        const clamped = Math.max(field.min, Math.min(field.max, v));
        if (clamped !== value) onCommitAttr(field.key, clamped);
      }
      onDraft(null);
    };
    return (
      <div className="inspector-field">
        <span className="inspector-field-label inspector-size-head">
          {field.label}
          {field.auto === true && (
            <button
              type="button"
              className={`inspector-auto${set ? "" : " active"}`}
              aria-pressed={!set}
              title={
                set
                  ? "Go back to the size the pins give it"
                  : "Following the pins — drag or type to set a size"
              }
              onClick={() => {
                if (set) onCommitAttr(field.key, null);
              }}
            >
              Auto
            </button>
          )}
        </span>
        <div className="inspector-slider inspector-size">
          <input
            type="range"
            min={field.min}
            max={trackMax}
            value={Math.min(n, trackMax)}
            aria-label={field.label}
            style={{ "--fill": `${pct}%` } as CSSProperties}
            onChange={(e) => onCommitAttr(field.key, Number(e.target.value))}
          />
          <input
            className="inspector-size-input"
            type="number"
            min={field.min}
            max={field.max}
            value={text}
            aria-label={`${field.label} (grid units)`}
            onChange={(e) => onDraft({ key, text: e.target.value })}
            onBlur={() => {
              if (draft?.key === key) commitTyped(draft.text);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                // Step from the shown value, so ↑ on "Auto 8" sets 9.
                e.preventDefault();
                const next = n + (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 4 : 1);
                onCommitAttr(field.key, Math.max(field.min, Math.min(field.max, next)));
                onDraft(null);
              }
            }}
          />
        </div>
      </div>
    );
  }

  if (field.kind === "slider") {
    const n = typeof value === "number" ? value : field.dflt;
    const span = field.max - field.min;
    const pct = span <= 0 ? 0 : ((n - field.min) / span) * 100;
    return (
      <div className="inspector-row">
        <span>{field.label}</span>
        <div className="inspector-slider">
          <input
            type="range"
            min={field.min}
            max={field.max}
            value={n}
            aria-label={field.label}
            style={{ "--fill": `${pct}%` } as CSSProperties}
            onChange={(e) => onCommitAttr(field.key, Number(e.target.value))}
          />
          <span className="inspector-slider-value">{n}</span>
        </div>
      </div>
    );
  }

  if (field.kind === "number") {
    const n = typeof value === "number" ? value : undefined;
    const text = draft?.key === key ? draft.text : n === undefined ? "" : String(n);
    return (
      <label className="inspector-row">
        <span>{field.label}</span>
        <input
          type="number"
          min={field.min}
          max={field.max}
          value={text}
          placeholder={field.placeholder}
          onChange={(e) => {
            const raw = e.target.value;
            onDraft({ key, text: raw });
            const v = Number(raw);
            // In-range values commit immediately (steppers feel live);
            // out-of-range drafts wait for blur and are then discarded —
            // typing "16" into a 2..8 field never prunes wires en route.
            if (raw !== "" && Number.isFinite(v) && v >= field.min && v <= field.max) {
              const rounded = Math.round(v);
              if (rounded !== n) onCommitAttr(field.key, rounded);
              onDraft(null);
            }
          }}
          onBlur={() => {
            if (draft?.key === key) onDraft(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
        />
      </label>
    );
  }

  if (field.kind === "picker") {
    const n =
      typeof value === "number"
        ? value
        : (field.derive?.(comp.attrs ?? {}) ?? field.dflt ?? field.min ?? 1);
    return (
      <div className="inspector-field">
        <span className="inspector-field-label">{field.label}</span>
        <NumberPicker
          value={n}
          min={field.min ?? 1}
          max={field.max ?? 32}
          label={field.label}
          onPick={(v) => onCommitAttrs(field.attrsFor?.(v, comp.attrs ?? {}) ?? { [field.key]: v })}
        />
      </div>
    );
  }

  if (field.kind === "splits") {
    return (
      <SplitsField
        value={value}
        busBits={comp.attrs?.busBits}
        label={field.label}
        onCommit={(v) => onCommitAttrs(v)}
      />
    );
  }

  if (field.kind === "negate") {
    // A gate's input bubbles (`negate`) as a comma/space-separated list of input
    // indices — a field, not one checkbox per input (format-v2 §4). Parsed and
    // canonicalized on blur/Enter; empty clears the attr.
    const inputs = Math.max(2, typeof comp.attrs?.inputs === "number" ? comp.attrs.inputs : 2);
    const stored = negateList(value);
    const text = draft?.key === key ? draft.text : stored.join(", ");
    return (
      <label className="inspector-row">
        <span>{field.label}</span>
        <input
          value={text}
          placeholder={field.placeholder}
          spellCheck={false}
          aria-label={field.label}
          onChange={(e) => onDraft({ key, text: e.target.value })}
          onBlur={() => {
            if (draft?.key !== key) return;
            const next = parseNegateList(draft.text, inputs);
            const same = next.length === stored.length && next.every((v, i) => v === stored[i]);
            if (!same) onCommitAttr(field.key, next.length > 0 ? next : null);
            onDraft(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
        />
      </label>
    );
  }

  if (field.kind === "select") {
    return (
      <div className="inspector-row">
        <span>{field.label}</span>
        <Select
          label={field.label}
          value={typeof value === "string" ? value : (field.options[0]?.value ?? "")}
          options={field.options}
          onChange={(v) => onCommitAttr(field.key, v)}
        />
      </div>
    );
  }

  if (field.kind === "color") {
    // A native swatch; empty (theme default) shows the app's text colour.
    const current = typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : "#e6e6f0";
    return (
      <label className="inspector-row">
        <span>{field.label}</span>
        <input
          type="color"
          value={current}
          onChange={(e) => onCommitAttr(field.key, e.target.value)}
        />
      </label>
    );
  }

  if (field.kind === "radix") {
    // A segmented base chooser (UI_OVERHAUL §55) — three buttons, one active.
    const current = typeof value === "string" ? value : (field.options[0]?.value ?? "hex");
    return (
      <div className="inspector-field">
        <span className="inspector-field-label">{field.label}</span>
        <div className="radix-buttons" role="radiogroup" aria-label={field.label}>
          {field.options.map((o) => (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={o.value === current}
              className={`radix-button${o.value === current ? " active" : ""}`}
              onClick={() => onCommitAttr(field.key, o.value)}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (field.kind === "radix-value") {
    // The constant's value, read and typed in its selected base (§55).
    const radix = typeof comp.attrs?.radix === "string" ? comp.attrs.radix : "hex";
    const bits = typeof comp.attrs?.bitsize === "number" ? comp.attrs.bitsize : 1;
    const hex = typeof value === "string" ? value : "0";
    const shown = draft?.key === key ? draft.text : formatRadixValue(hex, radix, bits);
    return (
      <label className="inspector-row">
        <span>{field.label}</span>
        <input
          ref={inputRef}
          value={shown}
          onChange={(e) => onDraft({ key, text: e.target.value })}
          onBlur={() => {
            if (draft?.key === key) {
              const parsed = parseRadixValue(draft.text, radix, bits);
              if (parsed !== null && parsed !== hex) onCommitAttr(field.key, parsed);
              onDraft(null);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
        />
      </label>
    );
  }

  if (field.kind === "boolean") {
    return (
      <label className="inspector-row">
        <span>{field.label}</span>
        <input
          type="checkbox"
          checked={value === undefined ? (field.dflt ?? false) : value === true}
          onChange={(e) =>
            onCommitAttr(
              field.key,
              field.nullWhenFalse ? (e.target.checked ? true : null) : e.target.checked,
            )
          }
        />
      </label>
    );
  }

  // text
  const text = draft?.key === key ? draft.text : typeof value === "string" ? value : "";
  return (
    <label className="inspector-row">
      <span>{field.label}</span>
      <input
        ref={inputRef}
        value={text}
        onChange={(e) => onDraft({ key, text: e.target.value })}
        onBlur={() => {
          if (draft?.key === key) {
            onCommitAttr(field.key, draft.text);
            onDraft(null);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
      />
    </label>
  );
}
