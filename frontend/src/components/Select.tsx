import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/**
 * App dropdown (UI_OVERHAUL §28/§29): a button plus an option list styled like
 * the menu-bar popups. The list is **portaled to the body** and positioned with
 * `position: fixed`, so it OVERLAYS the surrounding UI instead of pushing it
 * down, and it is never clipped by the scrolling panel that owns the button
 * (the Inspector dock and the settings pane both scroll). It flips above the
 * button when there is not enough room below.
 */
export default function Select<T extends string | number>({
  value,
  options,
  label,
  onChange,
  disabled = false,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  /** Accessible name (also how tests target it). */
  label: string;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  /** Focus the selected option once per opening, not again on scroll/resize. */
  const focusedOpenRef = useRef(false);
  const [pos, setPos] = useState<{
    left: number;
    minWidth: number;
    maxWidth: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
    /**
     * Portal container. Inside `.app` (which carries data-theme/data-accent),
     * NOT the body: a body-level portal would miss the `[data-accent]` override
     * and fall back to the theme's default accent colour. Resolved from the
     * button in `place` rather than during render (which the compiler forbids).
     */
    portal: HTMLElement;
  } | null>(null);
  const current = options.find((o) => o.value === value);

  const place = useCallback(() => {
    const btn = btnRef.current;
    const r = btn?.getBoundingClientRect();
    if (btn == null || r === undefined) return;
    const gap = 4;
    // Prefer below; flip above only when the space below is tight and there
    // is more room above.
    const below = window.innerHeight - r.bottom >= 180 || r.top < 180;
    setPos({
      left: r.left,
      minWidth: r.width,
      maxWidth: window.innerWidth - r.left - 8,
      top: below ? r.bottom + gap : undefined,
      bottom: below ? undefined : window.innerHeight - r.top + gap,
      maxHeight: (below ? window.innerHeight - r.bottom : r.top) - gap - 8,
      portal: btn.closest(".app") ?? document.body,
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    place();
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (btnRef.current?.contains(t) === true || popRef.current?.contains(t) === true) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, place]);

  // Move focus into the open list (the selected option), and let arrow keys /
  // Home / End walk the options. Buttons activate on Enter/Space natively.
  useEffect(() => {
    if (!open) {
      focusedOpenRef.current = false;
      return;
    }
    if (pos === null) return;
    const pop = popRef.current;
    if (pop === null) return;
    const items = (): HTMLButtonElement[] => [
      ...pop.querySelectorAll<HTMLButtonElement>("[role='option']"),
    ];
    if (!focusedOpenRef.current) {
      focusedOpenRef.current = true;
      const selected = items().find((item) => item.getAttribute("aria-selected") === "true");
      (selected ?? items()[0])?.focus();
    }
    const onKey = (e: KeyboardEvent) => {
      const list = items();
      if (list.length === 0) return;
      const at = list.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const step = e.key === "ArrowDown" ? 1 : -1;
        const next =
          at < 0 ? (step > 0 ? 0 : list.length - 1) : (at + step + list.length) % list.length;
        list[next]?.focus();
      } else if (e.key === "Home" || e.key === "End") {
        e.preventDefault();
        e.stopPropagation();
        list[e.key === "Home" ? 0 : list.length - 1]?.focus();
      }
    };
    pop.addEventListener("keydown", onKey);
    return () => pop.removeEventListener("keydown", onKey);
  }, [open, pos]);

  return (
    <div className="select">
      <button
        ref={btnRef}
        type="button"
        className="select-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className="select-value">{current?.label ?? ""}</span>
        <span className="select-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open &&
        pos !== null &&
        createPortal(
          <div
            ref={popRef}
            className="select-pop"
            role="listbox"
            aria-label={label}
            style={{
              left: pos.left,
              minWidth: pos.minWidth,
              maxWidth: pos.maxWidth,
              top: pos.top,
              bottom: pos.bottom,
              maxHeight: pos.maxHeight,
            }}
          >
            {options.map((o) => (
              <button
                key={String(o.value)}
                type="button"
                role="option"
                aria-selected={o.value === value}
                className={`select-item${o.value === value ? " active" : ""}`}
                onClick={() => {
                  onChange(o.value);
                  setOpen(false);
                  btnRef.current?.focus();
                }}
              >
                {o.label}
              </button>
            ))}
          </div>,
          pos.portal,
        )}
    </div>
  );
}
