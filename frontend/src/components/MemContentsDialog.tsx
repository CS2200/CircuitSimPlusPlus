import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type UIEvent,
} from "react";
import { hexWidthFor } from "../lib/rleHex";
import { MemoryImage } from "../lib/memoryImage";
import { wireValueWord } from "../lib/value";
import type { WireValue } from "../ipc/types";

/**
 * Memory contents editor (UI_OVERHAUL §11/§14): a hex GRID over the whole
 * memory, all addresses on one scrolling page (UI_OVERHAUL §58). Click a cell
 * and the values you paste (or type) fill in from that address — no separate
 * paste box — with `count-value` runs accepted. Applying writes the canonical
 * rle-hex image to `attrs.contents` (docs/format-v2.md §7); the dialog edits the
 * circuit's embedded image, not the running engine.
 *
 * The grid is VIRTUALIZED by row. A 64K-word instruction memory would otherwise
 * mount 65,536 `<input>`s when the dialog opens (and unmount them on Apply),
 * freezing the whole app for seconds. Only the rows in (and just around) the
 * scroll viewport are rendered; spacer rows preserve the scroll height.
 */

const COLS = 16;

/**
 * Starting row height in px. The actual height is measured after mount (the
 * border-collapse layout makes it slightly more than the CSS 22px), because
 * the virtual window and spacer heights must match the rows they replace.
 */
const DEFAULT_ROW_HEIGHT = 22;

/** Extra rows rendered above/below the viewport so scrolling stays seamless. */
const OVERSCAN_ROWS = 4;

/** Spreadsheet-style arrow navigation (address offsets). */
const ARROW_DELTA: Readonly<Record<string, number | undefined>> = {
  ArrowUp: -COLS,
  ArrowDown: COLS,
  ArrowLeft: -1,
  ArrowRight: 1,
};

/** Off-screen row block: occupies its height without mounting cells. */
function SpacerRow({ height }: { height: number }) {
  return (
    <tr aria-hidden="true" className="mem-spacer-row" style={{ height }}>
      <td colSpan={COLS + 1} />
    </tr>
  );
}

export default function MemContentsDialog({
  depth,
  bitsize,
  autoload,
  initial,
  initialWords = null,
  onApply,
  onClose,
}: {
  /** Memory depth in words (format-v2 §4). */
  depth: number;
  /** Word width in bits. */
  bitsize: number;
  /** Current `attrs.autoload` file reference ("" when none). */
  autoload: string;
  /** Current `attrs.contents` (rle-hex) or null. */
  initial: string | null;
  /**
   * The engine's CURRENT image (a file autoload applies at load/reset and only
   * the engine can read it). When supplied it is the truth shown here; absent
   * or null falls back to the document's embedded `contents`.
   */
  initialWords?: readonly WireValue[] | null;
  /**
   * Apply the canonical image (null = no contents). `clearAutoload` asks to
   * drop the autoload reference as well — this dialog is the *only* place a
   * memory is cleared (`Clear all`), so it clears all of it.
   */
  onApply: (contents: string | null, clearAutoload: boolean) => void;
  onClose: () => void;
}) {
  const width = hexWidthFor(bitsize);
  const rows = Math.max(1, Math.ceil(Math.max(depth, 1) / COLS));

  /**
   * The mutable working image. `imageVersion` exists only to re-render after an
   * in-place edit; the typed arrays themselves are the state.
   */
  const [image] = useState<MemoryImage>(() => {
    // An engine-loaded autoload image wins: it is what Reset actually put in
    // the RAM, and the document may legitimately carry no embedded contents.
    if (initialWords !== null && initialWords !== undefined && initialWords.length > 0) {
      const loaded = MemoryImage.empty(Math.max(depth, 1), bitsize);
      for (let addr = 0; addr < initialWords.length; addr++) {
        loaded.set(addr, wireValueWord(initialWords[addr]!));
      }
      return loaded;
    }
    try {
      return MemoryImage.parse(initial, Math.max(depth, 1), bitsize);
    } catch {
      return MemoryImage.empty(Math.max(depth, 1), bitsize);
    }
  });
  const [, setImageVersion] = useState(0);
  /** The words already copied in; avoids re-applying the same engine image. */
  const adoptedWords = useRef<readonly WireValue[] | null>(initialWords ?? null);
  /** Once the user edits, a later engine refresh must not clobber their work. */
  const edited = useRef(false);

  // A reset can finish while this dialog is open. Adopt the freshly restored
  // autoload image as long as the user has not started editing; the Inspector
  // keeps `initialWords` current from the engine's memory epoch.
  useEffect(() => {
    if (initialWords === null || initialWords === undefined) return;
    if (initialWords === adoptedWords.current || edited.current) return;
    adoptedWords.current = initialWords;
    image.clear();
    for (let addr = 0; addr < initialWords.length; addr++) {
      image.set(addr, wireValueWord(initialWords[addr]!));
    }
    setImageVersion((v) => v + 1);
  }, [initialWords, image]);
  const [sel, setSel] = useState(0);
  const [gotoText, setGotoText] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** Set by `Clear all`: Apply drops the autoload file too. */
  const [clearAutoload, setClearAutoload] = useState(false);
  // Cell 0 starts focused/selected so a paste works without a first click. A
  // request carries a seq, so re-targeting the same cell re-runs the focus
  // effect — which reads it without having to setState (the compiler forbids
  // setState in an effect).
  const [focusReq, setFocusReq] = useState<{ addr: number; seq: number }>({ addr: 0, seq: 0 });
  /** Scroll position and viewport height drive the virtual row window. */
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(360);
  const [rowHeight, setRowHeight] = useState(DEFAULT_ROW_HEIGHT);
  const focusedRequest = useRef(-1);
  const gridRef = useRef<HTMLDivElement>(null);

  /**
   * Scroll the requested cell into view (when it is outside the rendered
   * window) and ask the focus effect to move the caret there. Called by paste
   * and arrow navigation, which can land far from the current viewport.
   */
  const focusCell = useCallback(
    (addr: number) => {
      const wrap = gridRef.current;
      if (wrap !== null) {
        const rowTop = Math.floor(addr / COLS) * rowHeight;
        const rowBottom = rowTop + rowHeight;
        let next = wrap.scrollTop;
        if (rowTop < next) next = rowTop;
        else if (rowBottom > next + wrap.clientHeight) next = rowBottom - wrap.clientHeight;
        if (next !== wrap.scrollTop) {
          wrap.scrollTop = next;
          setScrollTop(next);
        }
      }
      setFocusReq((r) => ({ addr, seq: r.seq + 1 }));
    },
    [rowHeight],
  );

  // Track the scroll viewport so the window of rendered rows covers it.
  useLayoutEffect(() => {
    const wrap = gridRef.current;
    if (wrap === null) return;
    const measure = () => setViewportHeight(wrap.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, []);

  // Only the visible rows exist in the DOM; `firstRow`/`lastRow` are retried
  // when scrolling brings the requested cell into the window.
  const firstRow = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN_ROWS);
  const lastRow = Math.min(
    rows,
    Math.ceil((scrollTop + viewportHeight) / rowHeight) + OVERSCAN_ROWS,
  );

  // Measure a real data row: the collapsed borders make it a fraction taller
  // than the CSS height. Spacer rows must carry the SAME height, or the
  // rendered window drifts away from the scrollbar on a long memory.
  useLayoutEffect(() => {
    const row = gridRef.current?.querySelector<HTMLTableRowElement>(
      "tbody tr:not(.mem-spacer-row)",
    );
    const measured = row?.getBoundingClientRect().height ?? 0;
    if (measured > 0 && Math.abs(measured - rowHeight) > 0.001) setRowHeight(measured);
  }, [rowHeight, firstRow, lastRow]);

  // Move the caret to the requested cell (its focus also scrolls the grid to it).
  useLayoutEffect(() => {
    if (focusedRequest.current === focusReq.seq) return;
    const input = gridRef.current?.querySelector<HTMLInputElement>(
      `[data-addr="${focusReq.addr}"]`,
    );
    if (input === null || input === undefined) return; // not rendered yet
    input.focus();
    input.select();
    focusedRequest.current = focusReq.seq;
  }, [focusReq, firstRow, lastRow]);

  // Escape closes without applying, like every other dialog (UI_OVERHAUL §94) —
  // captured, so the editor's own Escape (cancel placement) does not also fire.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const cellText = (addr: number): string => {
    const v = image.wordAt(addr);
    return v === undefined ? "" : (v >>> 0).toString(16).padStart(width, "0");
  };

  /** Type into one cell: hex only, kept to the memory's width, empty clears. */
  const setCell = (addr: number, raw: string): void => {
    edited.current = true;
    const digits = raw.replace(/[^0-9a-fA-F]/g, "").slice(-width);
    setError(null);
    image.set(addr, digits === "" ? undefined : Number.parseInt(digits, 16));
    setImageVersion((v) => v + 1);
  };

  /** Paste into the grid, filling from the selected cell onward. */
  const onPaste = (e: ClipboardEvent): void => {
    e.preventDefault();
    const start = Math.min(sel, Math.max(0, depth - 1));
    const { total, take, error: err } = image.paste(e.clipboardData.getData("text"), start);
    if (err !== null) {
      setError(err);
      return;
    }
    if (total === 0) return;
    edited.current = true;
    setImageVersion((v) => v + 1);
    setError(
      take < total
        ? `Only ${depth - start} word${depth - start === 1 ? "" : "s"} fit before the end of the memory`
        : null,
    );
    const landed = Math.min(start + take, depth - 1);
    setSel(landed);
    focusCell(landed);
  };

  /** Arrow keys walk the grid like a spreadsheet. */
  const onKeyDown = (e: KeyboardEvent): void => {
    const delta = ARROW_DELTA[e.key];
    if (delta === undefined) return;
    e.preventDefault();
    const target = sel + delta;
    if (target < 0 || target >= depth) return;
    setSel(target);
    focusCell(target);
  };

  const apply = (): void => {
    if (error !== null) return;
    onApply(image.encode(width), clearAutoload);
    onClose();
  };

  /** Jump the grid/caret to a hex address (the gutter and cells read in hex). */
  const goToAddress = (): void => {
    const text = gotoText.trim().replace(/^0x/i, "");
    if (!/^[0-9a-f]{1,6}$/i.test(text)) {
      setError("Go to address: enter a hex address, for example 1f0");
      return;
    }
    const addr = Number.parseInt(text, 16);
    if (!Number.isFinite(addr) || addr < 0 || addr >= depth) {
      setError(`Go to address: enter a value from 0 to ${(depth - 1).toString(16)} (hex)`);
      return;
    }
    setError(null);
    setSel(addr);
    focusCell(addr);
  };

  const selLabel = `0x${sel.toString(16).toUpperCase().padStart(width, "0")}`;

  return (
    <div
      className="help-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Memory contents"
      onClick={onClose}
      onPaste={onPaste}
    >
      <div className="help-card mem-dialog" onClick={(e) => e.stopPropagation()}>
        <h2>
          Memory contents{" "}
          <span className="prop-type">
            {depth} × {bitsize}b
          </span>
        </h2>
        {error !== null && <p className="mem-error">{error}</p>}
        <p className="settings-hint">
          {image.definedCount.toLocaleString()} of {depth.toLocaleString()} words set · cell{" "}
          {selLabel}
          {clearAutoload && autoload !== "" ? ` · Apply also clears ${autoload}` : ""}
        </p>
        {autoload !== "" && !clearAutoload && (
          <p className="settings-hint mem-autoload-note">
            ⚠ This memory also autoloads <code>{autoload}</code> on Reset. The grid above is the
            fallback image; <strong>Clear all</strong> replaces the autoload too.
          </p>
        )}

        <div
          className="mem-table-wrap"
          ref={gridRef}
          onKeyDown={onKeyDown}
          onScroll={(e: UIEvent<HTMLDivElement>) => setScrollTop(e.currentTarget.scrollTop)}
        >
          <table className="mem-grid mem-table">
            <tbody>
              {firstRow > 0 && <SpacerRow height={firstRow * rowHeight} />}
              {Array.from({ length: Math.max(0, lastRow - firstRow) }, (_, i) => {
                const row = firstRow + i;
                return (
                  <tr key={row}>
                    <td className="mem-rowaddr">{(row * COLS).toString(16).padStart(6, "0")}</td>
                    {Array.from({ length: COLS }, (_, col) => {
                      const addr = row * COLS + col;
                      if (addr >= depth) return <td className="mem-cell" key={col} />;
                      return (
                        <td className="mem-cell" key={col}>
                          <input
                            className="mem-cell-input"
                            data-addr={addr}
                            value={cellText(addr)}
                            // Width comes from CSS (fills the cell); minWidth
                            // keeps a column at least as wide as its word.
                            style={{ minWidth: `${Math.max(3, width + 1)}ch` }}
                            spellCheck={false}
                            autoComplete="off"
                            aria-label={`word ${addr}`}
                            onFocus={() => setSel(addr)}
                            onChange={(e) => setCell(addr, e.target.value)}
                          />
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {lastRow < rows && <SpacerRow height={(rows - lastRow) * rowHeight} />}
            </tbody>
          </table>
        </div>

        <div className="mem-dialog-foot">
          <button
            className="secondary"
            onClick={() => {
              edited.current = true;
              image.clear();
              setImageVersion((v) => v + 1);
              setError(null);
              setClearAutoload(true);
            }}
          >
            Clear all
          </button>
          <form
            className="mem-goto"
            onSubmit={(e) => {
              e.preventDefault();
              goToAddress();
            }}
          >
            <input
              className="mem-goto-input"
              aria-label="Go to address (hex)"
              placeholder="Go to address (hex)"
              value={gotoText}
              onChange={(e) => setGotoText(e.target.value)}
              spellCheck={false}
              autoComplete="off"
            />
            <button className="secondary" type="submit">
              Go
            </button>
          </form>
          <span className="mem-dialog-spacer" />
          <button className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button onClick={apply} disabled={error !== null}>
            Apply
          </button>
        </div>
      </div>
    </div>
  );
}
