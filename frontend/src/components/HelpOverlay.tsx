import { useRef } from "react";
import { useModalDialog } from "./useModalDialog";

/** Sections of the `?` shortcuts panel (UI_OVERHAUL §45). */
const HELP_SECTIONS: readonly { title: string; rows: readonly [string, string][] }[] = [
  {
    title: "Wiring",
    rows: [
      ["Click a pin", "start a wire (each click plants a bend)"],
      ["X (while wiring)", "flip the corner direction"],
      ["Drag a wire bend", "move that corner point"],
      ["Drag a wire segment", "slide it from its middle"],
      ["Drop on a wire", "finish with a junction (dot)"],
      ["Release in empty space", "hang the wire (free end)"],
      ["Enter (while wiring)", "finish with a hanging end"],
      ["Drag from a wire", "start a wire from a junction"],
      ["Shift+click wire", "show the value on that wire"],
    ],
  },
  {
    title: "Wire states & warnings",
    rows: [
      ["Gray", "0 / low"],
      ["Green", "1 / high"],
      ["Blue", "Z / floating (nothing driving the net)"],
      ["Red", "X / contention (two drivers fighting), or a blocking error"],
      ["Yellow", "warning — dangling input or tunnel problem"],
      ["Neutral grey", "an unused wire with no pin on its net"],
      ["Thick wire", "multi-bit bus; thickness follows the pin width"],
      ["Pulsing halo + badge", "width mismatch — the circuit cannot load until fixed"],
      ["Colorblind patterns", "Settings → Canvas: low dotted, Z dashed, X dash-dot"],
    ],
  },
  {
    title: "Selecting & editing",
    rows: [
      ["Click component / wire", "select (Shift toggles)"],
      ["Drag component", "move the selection (wires follow)"],
      ["↻ above a selection", "rotate it (same as R)"],
      ["Drag empty space", "box select (Ctrl/Shift adds)"],
      ["Inspector (right dock)", "edit the selection — applies live"],
      ["Right-click a subcircuit", "jump to its definition tab"],
      ["Right-click the canvas", "act on the part / wire under the pointer"],
      ["Del / Backspace", "delete the selection"],
    ],
  },
  {
    title: "Keyboard",
    rows: [
      ["R", "rotate selection / ghost (clockwise)"],
      ["← ↑ → ↓", "point the selection / ghost (W / N / E / S)"],
      ["Ctrl+C / Ctrl+X / Ctrl+V", "copy / cut / paste (follows the pointer)"],
      ["Ctrl+A", "select all"],
      ["Shift+click palette", "place many (Esc to stop)"],
      ["Esc / right-click", "cancel wiring / placement"],
      ["/", "search the palette"],
      ["?", "this panel"],
    ],
  },
  {
    title: "Files",
    rows: [
      ["Ctrl+O", "open a .csx circuit"],
      ["Ctrl+S / Ctrl+Shift+S", "save / save as"],
      ["Ctrl+Z", "undo"],
      ["Ctrl+Y / Ctrl+Shift+Z", "redo"],
      ["Ctrl+Alt+H", "version history"],
      ["Ctrl+Alt+W", "waveform viewer"],
    ],
  },
  {
    title: "Simulation",
    rows: [
      ["Ctrl+J", "step one tick"],
      ["Ctrl+Shift+J", "step back one cycle (rewind the engine)"],
      ["Ctrl+K", "run (until halt) / pause"],
      ["Ctrl+Shift+K", "run until a condition holds"],
      ["Ctrl+R", "reset (autoload re-applies)"],
      ["Ctrl+Alt+W", "waveform viewer (trace the run)"],
      ["Ctrl+Alt+P", "critical-path table (DTA)"],
    ],
  },
  {
    title: "Pan & zoom",
    rows: [
      ["Scroll / two-finger swipe", "pan with classic controls (zoom at cursor when off)"],
      ["Ctrl+scroll / pinch", "zoom at cursor"],
      ["Right-drag / Shift+drag", "pan (a click still cancels / selects)"],
      ["Middle-drag / Space+drag", "pan"],
      ["Panel edges", "drag to resize the palette / dock"],
    ],
  },
];

/** The `?` keyboard/mouse reference, as a focus-trapped modal. */
export default function HelpOverlay({ open, onClose }: { open: boolean; onClose: () => void }) {
  const cardRef = useRef<HTMLDivElement>(null);
  useModalDialog(cardRef, { active: open, onEscape: onClose });
  if (!open) return null;
  return (
    <div
      className="help-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard & mouse"
      onClick={onClose}
    >
      <div ref={cardRef} className="help-card help-shortcuts" onClick={(e) => e.stopPropagation()}>
        <div className="help-head">
          <h2>Keyboard &amp; mouse</h2>
          <button className="help-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="help-sections">
          {HELP_SECTIONS.map((s) => (
            <section className="help-section" key={s.title}>
              <h3>{s.title}</h3>
              {s.rows.map(([k, v]) => (
                <div className="help-row" key={k}>
                  <span className="help-key">{k}</span>
                  <span className="help-desc">{v}</span>
                </div>
              ))}
            </section>
          ))}
        </div>
        <p className="help-dismiss">Esc or click outside to dismiss</p>
      </div>
    </div>
  );
}
