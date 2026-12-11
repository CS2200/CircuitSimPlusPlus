# Changelog

All notable changes to CircuitSim++ are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

The section for a version becomes that GitHub Release's notes (plus a short
install footer); `node scripts/changelog.mjs` extracts it and
`node scripts/build.mjs changelog` checks that the version being released has a
section. Write entries by hand when the work lands — do not let the git log
stand in for a changelog.

## [Unreleased]

## [0.6.1] - 2026-12-11

A hardening and polish release: a full code-review pass over the engine, history
container, editor and app shell, plus a small set of wiring and teaching additions.

### Added

- **Comparator operands read A and B.** The two input pins are labelled beside
  the body (and follow the part's rotation), so the comparison order is clear
  next to the existing `<`, `=` and `>` output labels.
- **Pins preview their live state.** Once a simulation is loaded, every terminal
  takes the colour its wire would show — a green-tinged grey for a definite 0,
  green for 1, red/blue for X/Z, and the bus hue for a known multi-bit value.
  The engine now reports every pin's net, so an open output shows its value
  before any wire touches it. Parts with no simulation keep their family
  colours, so the canvas stays calm while editing.
- **Rotate a selection as a block.** Selecting several joined parts and pressing
  R now turns the whole selection about its centre — positions, body facings and
  internal wires move together like rotating the sheet — instead of spinning
  each symbol in place and re-routing around it.
- **Start a wire on empty grid.** Clicking empty canvas begins a wire from that
  whole-grid point; dragging still box-selects, and click-click/drag routing work
  as before.
- **A resistor part.** The Wiring group has a two-terminal `wiring.resistor`.
  A floating side is pulled to whatever the other side is driven to; the part
  never fights an active driver, so two driven sides leave it driving nothing.
- **Copper can be deliberately unused.** A wire with free space at both ends —
  and only that wire — is drawn in the neutral disconnected grey. A definite 0
  stays a signal, in a grey warmed slightly toward green.
- **All errors share one status-bar badge and one problems view.** The bottom
  bar shows `⛔ N errors` beside the warning count, covering live load errors,
  fatal runtime halts (with their cycle), shorted nets, command failures, and
  the last Check Circuit result. Clicking it opens the Circuit problems panel,
  where messages in both the panel and the popup banner are jump targets that
  open the sheet and select the part, pin, or wire the problem names.
- **Convert a wire's net to a named tunnel group.** Select a wire, choose
  **Convert to Tunnels**, and name the net. Every pin (and dangling end) on that
  electrical net gets a tunnel port with a short local lead, the plain copper is
  removed, and the group's hidden net side is rebuilt — so the connection
  survives while the route becomes a label. The conversion is one undo step and
  refuses a name that is already in use, so it cannot merge two unrelated nets by
  accident.

- **Step the simulator back one cycle.** The transport now has a **Back** button
  (`Ctrl+Shift+J`) that rewinds the engine to the previous cycle boundary and
  repaints every net, so you can find a fault, step back, and inspect the state
  just before it instead of restarting the run. A rewind restores memories,
  register contents, in-flight propagation, and the installed stop conditions,
  then resuming continues from exactly that boundary. The session keeps the last
  32 cycle boundaries (about 32 MB); designs whose state is larger than ~2 MB at
  clone time deliberately get no history rather than copying a huge memory image
  every cycle. Back pauses first, like a single step.

- **The warning and wire-state story is visible in the app.** The `?` panel
  now has a Wire states & warnings section (low/high/Z/X, yellow warnings, bus
  weight, and the width-mismatch halo), and the status bar carries a yellow
  warning count. Clicking it opens the full warnings list with Go actions and a
  safe width fix when the intended bus width is unambiguous. A colorblind
  pattern mode (View or Settings → Canvas) makes low dotted, Z dashed, and X
  dash-dot. The memory editor also says when an autoload file will override the
  fallback image on Reset, and has a Go-to-address jump for large memories.

### Removed

- **A bare open wire end is no longer a warning.** A floating wire can be
  intentional; only tunnels still report a disconnected local lead, an unpaired
  group, or a width mismatch.
- **The comparator's Signed option lost its noisy CircuitSim CE hint.** The
  checkbox still switches between 2's-complement and unsigned comparison, but no
  longer explains that with a reference to the old app's comparison type.
- **Custom wire and tunnel colours.** Wires no longer carry a user-chosen
  stroke colour, and a tunnel port no longer carries one either. Wires always
  use the state colours (low/high/Z/X) and the single bus identity colour.
  Old files that still contain `wire.color` or a tunnel's `attrs.color` load
  normally; the retired fields are dropped on save. History frames keep a
  read-only legacy bit so pre-retirement containers still decode, but new
  frames never write it.

### Fixed

- **Autosave no longer mistakes its own writes for an external edit.** The
  external-change guard compared the file's size/mtime against the app's last
  record, but that record was updated after the write without being awaited
  (and manual saves, autosaves, and history rewrites could interleave). A save
  could therefore look like a foreign change and pause autosave with the “file
  changed on disk” warning even though nothing external touched it. All file
  writes now share one serialized gate and the stat update is part of the write.
- **A short through a pinless trunk is a short.** The engine now treats every
  wire as its own electrical node; a junction onto a floating trunk that has no
  pin of its own used to resolve to nothing, so two supply leads branching onto
  it stayed separate nets. VCC joined to GND through such a trunk now reports
  contention (X/short).
- **All of an unused net is grey, not just one wire.** The "nothing here" colour
  follows the whole pinless net, so a free trunk and its joined branch pieces
  share the neutral grey.
- **Low and high no longer read as the same green.** A definite 0 keeps its
  green-tinged grey, while a driven 1 leans toward a brighter emerald/mint, so
  "on" is clearly a different hue rather than just a greener grey.
- **Clicking empty space with a selection deselects.** The "start a wire on an
  empty grid point" gesture applies only when nothing is selected.
- **Segment picking stops at branch intersections.** When a wire junctions onto
  another wire, the meeting point becomes a vertex on the parent immediately;
  older files get the same geometry on open. The second click can then select
  the piece on either side of the branch. This is geometry-only, so it needs no
  format-version bump; retired `wire.color`/tunnel-colour fields are already
  dropped on load/save.
- **Wires stay on the whole grid.** New free ends and dragged bends snap to
  whole units, route lanes round outward to the lattice, and half-step points in
  an older file are rounded on load (pin endpoints still land exactly on pins).
- **VCC and GND stand the conventional way up.** VCC's port is on the bottom and
  GND's on the top by default, with integral 2×3 bodies, so their pins and the
  wires that meet them line up instead of exposing half-step geometry.
- **A joined free end loses its stale X.** Once a new wire junctions onto a
  dangling end, the open-end marker is removed; merely touching another wire
  does not count as a join.
- **The short warning says what happened.** It now reports a net driven both
  1 (high) and 0 (low), naming the short rather than only saying "unknown".
- **Coincident pins keep their live colour.** When a driven pin sits under an
  unconnected one, the stacked marker now inherits the live state instead of
  covering it with a default family colour.
- **A rotated comparator keeps its `<`, `=` and `>` labels beside their pins.**
  The relation glyphs follow the outputs onto whichever edge the part faces
  instead of staying on the unrotated right edge (where a west-facing part put
  them on the input side, and north/south stacked all three in one spot).
- **A memory autoload file now shows up in the Inspector.** After a reset (or a
  load), the Contents row and hex editor read the engine's restored image
  instead of the document's usually-empty `contents`; the editor keeps waiting
  for the reset to finish so it cannot show a stale/blank image. This also
  covers memories whose autoload lives inside a subcircuit instance.
- **Dragging a part settles its wires on release, not on every step.** A live
  drag moves only the part; the attached copper follows once when the gesture
  ends, and only then do coincident pins/wires auto-connect. Dragging a
  splitter or mux no longer re-routes/reconnects its whole fan-out mid-drag.
- **Deleting a component leaves its wires floating.** The pins turn into free
  ends at the same coordinates instead of taking their copper with them, so a
  piece can be removed and rewired without redrawing the routes around it. A
  wire the user explicitly selected is still deleted normally, and the old
  zero-length pin-to-pin shorts disappear once one of their pins is gone.
- **Cut/paste survives renumbering and re-routes.** External junction targets
  are re-found by geometry instead of trusting a wire index that a cut/delete
  may have shifted; copied branches are re-seated after a pasted parent is
  re-routed (for example a register's clock lead); and references to parts
  deleted while the clipboard sat are dropped safely. Editing a part in the
  Inspector mid-wire now re-anchors (or cancels) the route instead of finishing
  it at a pin that moved away.
- **Placement and auto-connect use the current copper, not a stale wire index.**
  Creating a clocked part regenerates clock/reset tunnel wiring; the follow-up
  auto-connect now re-reads the scene first, so a new RAM/register cannot join
  whichever wire inherited the old index. Drag-release and paste also re-seat
  junction dependents after a tunnel lead or parent wire moves.
- **Warnings are yellow; blocking faults stay red.** Dangling inputs, open
  wire ends, and the non-offending context around a tunnel width mismatch now
  use a dedicated warning yellow (UI banners too). A wire-width mismatch is a
  blocking netlist error, so its badge/flash stays red, as do contention/X,
  invalid tunnels, and load failures. Timing setup/hold markers keep their
  distinct amber.

### Changed

- **Join-to-join wires are valid bridges.** A wire may now connect two parent
  wires directly; the editor, validator, and netlist agree. Previously the
  editor could build one that the engine refused to open.
- **Junction geometry is order-independent.** A branch joining a wire that
  comes later in the file (or a chain of joins) is re-seated correctly after a
  move or rotation, instead of being left on stale coordinates. Structural
  junction vertices are no longer mistaken for user bends when deleting or
  dragging a segment.
- **Push buttons are read-only in an instance view, and full-screen views no
  longer leak keys to the hidden canvas.** Pressing Delete/rotate while the
  waveform or version-history view is open can no longer edit the circuit
  behind it.
- **Reset to defaults resets every Settings control**, and stored numeric
  preferences are bounded so a corrupt value cannot freeze the pulse animation,
  blank the clock-speed choice, or place an absurd part width.
- **Restoring a version or a recovery keeps the file path**, so relative memory
  autoloads still resolve next to the original file.
- **Step Back at cycle 0 is a true no-op** that preserves the power-on restore
  point, and a failed open clears the previously loaded circuit instead of
  leaving the engine simulating the wrong file.
- **A file the editor cannot repair now fails the open** instead of appearing
  editable and then failing in the engine; a save also reports netlist-width
  problems as warnings.
- **Damaged history files recover to their actual latest state**, keep block
  extensions and keyframes through compaction, and old containers with retired
  tunnel colours or lowercase labels open cleanly. A crafted history file
  returns an error instead of panicking.
- **A failed autosave retries itself.** A transient write error no longer
  leaves a dirty document parked until the next edit or blur: the scheduler
  retries after a delay while the document is still dirty.
- **Id-like names survive the history codec.** A component named `c5`, a circuit
  named `c1`, a tunnel label `c12`, or an explicit `c007` no longer collides with
  numeric component-id encoding; old frames still decode.
- **Waveform batches use one time base.** A batch that mixes timed and untimed
  changes is treated as whole-cycle timing, so one missing `at` can no longer
  skew every x position in that cycle.
- **Status text is readable and calmer.** Warning/error chips use text-tuned
  colours, the problem banner announces politely (a short updates every tick),
  long toasts stay up longer, and the duplicate banner rule is gone.
- **Help and About are focus-trapped dialogs**, and the dead Watch/Memory
  Inspector components and their CSS are removed.
- **A self-joined undrawn wire no longer jumps to the origin**: the editor uses
  the other endpoint (or the part's position) as the loose end's coordinate.

- **Wire names are editor-read-only history.** The v13 model no longer creates
  names (tunnels are ports); an older file's names are migrated to tunnels, and
  a stray name in a v13 file is dropped on open exactly as the strict loader
  does, so the editor cannot save a document the engine refuses.
- **Dialogs behave like dialogs.** Settings, Problems, Run until, the close and
  text prompts, recovery, confirm and the update nudge move focus inside,
  keep Tab contained, close on Escape and return focus to what opened them.
- **The canvas no longer re-renders on sub-tenth pointer motion**, and the
  waveform's default rows/breakpoints are only rebuilt while that view is open.
- **The commit gate checks the contract itself.** `scripts/check-contract.mjs`
  verifies IPC field parity across `api.rs`/`types.ts`/`ipc.md`, the format
  version, package versions, changelog links and the shared Playwright pin.
  Rust is pinned to 1.100.0 in `rust-toolchain.toml` and CI.
- **The app shell is split into tested pieces.** `App.tsx` no longer owns
  settings persistence, the problem list, version-history state, file
  New/Open/Save/rename/close handling, or the menu tree: `useSettings`,
  `useCircuitProblems`, `useVersionHistory`, `useDocumentFiles`,
  `buildMenus`, `StatusBar`, `TunnelDiagnostics`, `HelpOverlay`, and the
  grouped `SimBar` / Settings props keep each concern (and its tests) in one
  place.

## [0.6.0] - 2026-12-08

A recoverability and teaching release: damaged files open instead of locking
students out, the editor shows where a problem is, and the simulation explains
itself better.

### Added

- **Version history lives in the `.csx` itself.** Saves append a binary,
  checksummed history container. The History drawer browses and restores states,
  verifies or compacts a file, and its preview honours the current navigation
  preferences. An old JSON file is imported as state 0.
- **A Repairs panel for load-time repairs.** Opening a file the loader had to fix
  now lists every repaired or dropped component/wire. The student can save the
  cleaned copy or keep the original file untouched; autosave is paused until
  they choose.
- **Circuit ▸ Check Circuit…** validates the live document without resetting the
  simulation, lists every structural and netlist-level problem (including tunnel
  group problems), and can jump to each one.
- **View ▸ Show tunnel wiring** reveals the generated net-side routes on demand.
- **Observed timing paths** list the longest paths and replay the route when a
  row is clicked.
- **Paste follows the pointer** and drops on release.

### Changed

- **Subcircuit definition sheets simulate standalone.** Their input pins are
  pokeable root inputs (the old CircuitSim behaviour); an instance view keeps
  the real root, and the chosen root is carried through load/resync/save.
- **Load errors are student-facing.** Wire messages no longer expose endpoint
  `a`/`b`; the banner names the sheet, part/pin and grid position, and Fix moves
  the camera to the wire or part and flashes it (with an edge arrow when it is
  off-screen).
- **Saving a damaged draft is always possible.** The editor saves through the
  core, repairs or drops the offending component/wire, writes a loadable file,
  and adopts the written document so the canvas matches disk. The autograder and
  CLI deliberately keep the strict loader.
- **The waveform traces named probes only**, including in the history preview
  and after run-until, and the UI copy around probes, watches and selection
  matches that rule.

### Fixed

- **v12 → v13 tunnel migration remaps forward joins through earlier removals**,
  so a migrated file cannot acquire a self-joining wire.
- **Self-joining wires are salvaged to a free end on load**, and new self-joins
  are rejected by the model and the tunnel-lead drop path.
- **Save/load races** no longer mark newer edits clean or overwrite a file that
  changed on disk; saves are serialized with the engine state.
- **Tunnel width diagnostics land on the offending port.** A group whose
  declared widths are consistent but whose local leads reach different-width
  pins now flashes the port(s) that disagree, marks the rest of the group
  yellow, shows the same width-mismatch popup, names the connected pin in the
  Inspector, and lists the exact port in Check Circuit. The diagnosis follows
  join chains, the Inspector can resize a whole group in one step, Check
  Circuit can bulk-fix groups whose local leads agree, and “Show other end”
  highlights the connected pin. The View ▸ Show tunnel wiring toggle is
  remembered.
- **A pasted/cut copy reconnects coincident pins on drop**, exactly like a part
  placed from the palette.
- **Subcircuit halts, watches, timing and reset** resolve against the active
  simulated root rather than always the root sheet.
- **History preview, run-until and probes** keep their navigation preferences,
  tick-play, and named-probe semantics.
- **Whole-app UX audit**: save labels and guards, in-app confirmations, no
  half-renames, new/dirty document states, and close prompts.

## [0.5.0] - 2026-12-05

A wiring and navigation release: tunnels are first-class ports, connections grow
themselves when pins meet, the waveform traces named probes only, and trackpad
scrolling/pinch now behave like legacy CircuitSim.

### Changed

- **Classic trackpad navigation, on by default.** A plain wheel or two-finger
  scroll now pans the canvas in both directions (Shift+wheel pans sideways),
  while Ctrl/⌘+scroll or a pinch zooms at the pointer — the legacy CircuitSim
  behaviour the trackpad users expected. **Settings → Canvas → Enable classic
  controls** turns it off for wheel-always-zooms; **Invert touchpad** flips the
  pan axes and **Invert zoom direction** flips pinch/Ctrl+scroll. Pinch no longer
  page-zooms the whole UI: the webview's own zoom is disabled and the wheel
  gesture is claimed by the app. On Linux, where WebKitGTK handles the pinch in
  its UI process, the shell disables that gesture and forwards it to the canvas.
  The shortcut panel and the empty-sheet hint describe the gestures.
- **The waveform traces named probes only.** A trace row is now a deliberate
  test point, not whatever happened to be selected: every named probe in the run
  appears automatically, including probes inside subcircuit instances (shown
  with their hierarchical name, e.g. `u1/p`). Registers, RAM/ROM, clocks, wires
  and arbitrary parts no longer create rows; use the Watch panel for named
  registers/memories or place a probe on the signal. The **Add selection**,
  **Show in waveform** context-menu and Inspector actions are gone, along with
  the manual row list that vanished when the viewer closed — opening the viewer
  again always shows the same probes. The viewer's footer and empty state explain
  that placing and naming a probe adds a row.

### Fixed

- **Dragging a panel divider no longer highlights the page.** The press is
  cancelled and the document suppresses text selection for the whole drag (with
  a `-webkit-user-select` fallback for Safari/WebKitGTK), so resizing the
  palette or dock cannot drag a selection across the canvas. Any existing
  selection is cleared when the drag starts.
- **Palette tiles that share a component type highlight independently.** INPUT
  and OUTPUT are both `wiring.pin`, so the active-tile check matched the type
  and lit both. A tile now matches the full placement seed (type + seeded attrs
  - name), so only the chosen tile is active; the same fix keeps subcircuit
    instances from all lighting up together.
- **Unnamed probes warn without blinking.** A probe can be deliberately
  unnamed/temporary, so an unnamed probe gets a steady amber outline and an
  Inspector note saying the waveform cannot trace it; the autograder
  addressability warning is not shown for probes. Naming it clears both.
- **CLK/RST control tags hang outside the part.** Auto-created control ports used
  a fixed offset that put their tags on top of a register/RAM (and often over
  each other). A tag now points back at its control pin from outside the body,
  directly below/above or beside it; the source-side tag also sits immediately
  outside its source pin with a short orthogonal lead instead of a long diagonal
  wire. The default clock/reset source leaves clearance below the part.
- **Coincident joined pins show a collar.** Auto-connect creates a real wire,
  but when two pins are at the same point the output disc covers the input and
  the zero-length copper is invisible. A ring around the pin now marks
  coincident terminals that are actually on one derived net (so merely
  overlapping, unwired pins are not marked); pin direction colours are
  unchanged, and 3+ terminals get a second ring.
- **Dropping a part on a pin connects it.** Placing/dropping or moving a
  non-tunnel part so one of its pins lands exactly on another pin — or on a
  wire — now grows the lead automatically: a constant/input on a gate input, two
  splitter banks lined up pin-for-pin (one lead per coincident pair), a register
  output on a wire. Tunnels keep their rule (placement floats; moving onto a pin
  connects). The leads and the move/placement are one undo step.
- **Palette drag previews stay small.** WebKit could rasterize a dragged tile's
  SVG at its intrinsic size, which showed the TUNNEL as a giant tag while
  dragging it out of the palette. Every palette tile now gives the browser an
  explicit 28 px drag image built from the same icon.
- **Every component pin is on a whole grid unit.** Component origins are
  integers, so a half/fractional pin could never be reached exactly by a tunnel
  (or any part). Gates now use an even height with integer input rows; muxes,
  decoders, splitters and subcircuit ports use integer rows; the controlled
  buffer, transistor, shifter and LED were resized so their centred pins land on
  integers instead of 1.5/0.5. Constant/probe bodies round up to whole units
  (a wide constant used to put `out` at 4.9/7.8). Proportions are kept close to
  the old symbols; a few parts are one row taller/wider, so existing layouts may
  need a nudge. Positions stay integers and existing files re-anchor stale wire
  ends on load (`normalizePinEnds`); no file-format change is required.
- **A tunnel tag can touch its pin.** With every pin integral, the tag point can
  sit exactly on an output/input. A coincident pin-to-pin lead is a two-point
  wire at that one coordinate (a structural short: the netlist unions its ends,
  the canvas draws no copper, and the tag/pin itself is the contact); the
  local-pin marker is hidden, and a short non-coincident lead uses the tag's
  neutral outline colour. The old red "X" stem is gone.
- **Toasts stop piling up.** Repeated saves (Ctrl+S) stacked `Saved …`
  notifications until they covered the right edge of the window. The stack now
  keeps the newest five and drops the oldest as new ones arrive.
- **The memory editor opens instantly on large memories.** “Edit hex…” mounted
  an input for every word and unmounted them all on Apply, freezing the app for
  seconds on a 64K-word instruction memory. The grid is now virtualized: only
  the visible rows (plus a small overscan) are mounted.
- **Memory sizing stops at the engine's limit.** The Address Bits picker no
  longer offers 21–32 bits, which wrote a `depth` the loader rejects and
  substituted with 256 words; the picker now caps at 20 bits (1,048,576 words)
  and the resize path clamps defensively.
- **A slow save can no longer mark newer edits as saved.** If you kept editing
  while a write was in flight, the save used to clear the dirty flag and discard
  the recovery copy for content the file did not contain. It now marks clean
  only when the written revision is still current; otherwise the document stays
  dirty, its recovery copy stays, and the close guard keeps the window open.
- **Large memory images no longer expand into millions of JS objects.** The
  contents editor and canvas preview now use a typed-array image (4 MB words +
  1 MB defined mask at the maximum depth) instead of an array and a Map; paste
  and apply work on it directly, previews are cached, and recovery/history skip
  the redundant JSON stringify/parse round-trip.
- **Copy/paste keeps control nets and selected tunnels.** Copying a part now
  carries its common control wires — register `en`/`clk`/`rst`, RAM
  `clk`/`rst`/`we` — to the same existing nets without copying the far
  components. Other ports' wires still come along only when selected, and a
  selected tunnel port keeps its group label; its generated net-side link is
  rebuilt in the destination.
- **Pasting a subcircuit keeps its port names.** `wiring.pin` components no
  longer get fresh `in0`/`out0` names unconditionally; a name is preserved
  unless it already exists in the destination, in which case it gets a unique
  suffix. Copies between subcircuit sheets keep their interface and tunnel
  labels.
- **Wire branching and the reset source are easier to manipulate.** A single
  press-drag on any wire now starts a branch, even after the wire is selected;
  double-press-drag slides the segment. The momentary reset and button parts can
  be dragged to a new spot instead of only pulsing in place.
- **North/south splitters draw their bus rail correctly.** The rail and taps now
  follow the splitter's rotation instead of staying in the east-west drawing, so
  a rotated splitter no longer looks like a row of disconnected pins.

### Changed

- **Tunnels are first-class ports (format v13).** Wire `name` is retired: a v12
  named wire migrates to a `wiring.tunnel` pair, isolated same-name nets are
  suffix-split rather than merged, and unpaired/free-ended cases stay plain
  copper. The Wiring palette gains **TUNNEL** at its top; its `local` side is
  user copper, its `net` side is generated group wiring, and the generated
  links are hidden unless the group is explicitly selected (hovering a port
  does not reveal the hub). The 1/0 fixed sources are
  labeled **VCC**/**GND** in the palette and on the body. The port draws as
  CircuitSim's larger pennant/tag label, its hidden `net` pin is never a manual
  target or marker, its local side follows the component rotation, and the
  Inspector shows only the group **Label** (no redundant component Name).
  Placing a tunnel does not auto-create a wire from the click, and the tag's
  point anchors at the clicked grid intersection instead of the body centre.
  Moving an unwired tunnel onto a pin or wire and releasing it creates the
  local lead (in the same undo step as the move), so drag-to-connect works
  without making placement itself auto-wire. Moving a tunnel that already has
  a lead retargets that lead, and even a short sub-grid-cell nudge counts as
  a move. The target is read from the release point as well as the tag point.
  A tunnel's short local lead is drawn above the parts and pin markers, because
  gate outputs sit on half-grid rows and the lead was otherwise hidden under the
  target's body — it looked exactly like "not connected". The visible pennant is
  part of the drag hit area, so inputs and outputs on every gate behave the same.
  Every unlabelled/unpaired tunnel
  blinks, not just the first, and invalid
  groups explain themselves in the Inspector; **Rename All in Group** and
  **Turn
  Tunnel Group Plain** are one click away. Selecting several parts of one type
  now gives a shared Inspector that edits the common properties across the
  whole selection; mixed values are dimmed. Clock/reset defaults now create
  tunnel groups instead of named wires. `docs/format-v2.md` is the normative
  v13 schema.

## [0.4.2] - 2026-11-13

A small polish release: the macOS window now wears the app's own header, the
palette is grouped by what each part is for, and two hovering/indicator
annoyances are gone.

### Added

- **The macOS window uses the app's own header instead of a stock title bar.**
  The traffic lights overlay the first row, which insets to clear them, and the
  header bars are now window drag regions. Windows and Linux are unchanged.

### Changed

- **The component palette is regrouped.** The one-item Misc tab is gone: its
  Text annotation and the Probe now live in Debugging, and the Clock and Reset
  sources moved from Wiring to I/O (they are the CPU's external inputs). No
  component types or file formats changed.

### Fixed

- **The save indicator's dot no longer pulses in a steady state.** It blinked
  forever once a recovery copy was on disk ("Autosaved locally…") and while
  autosave was off with unsaved changes. Only an in-flight write pulses now;
  the amber colour still marks a pending state.
- **The top-bar menus no longer flicker shut.** Reaching from a menu button
  into its popup, or sweeping across the bar while clipping its lower edge,
  could close the menu right as you went to click. The seams between the
  buttons and their popups are bridged and leaving the bar closes it after a
  short grace window.

## [0.4.1] - 2026-11-12

A mostly-fix cycle: the splitter gained a real editor and an explicit bus
width, and the macOS build now carries a stable signing identity.

### Added

- **Range-based splitter editor.** Map bus bits with ranges (`0-3`, `7-4`),
  read the live coverage summary, and leave bits unmapped. Rows are 0-based
  and ordered by the bus bits they carry; the editor manages the internal pin
  names. (c8a870d, f6fac84)
- **Format v12: explicit splitter bus width.** A `busBits` attribute lets a
  splitter tap only some bits of a wider bus instead of inferring the width
  from the mapping. v11 files migrate automatically, keeping their width.
  (0c19b96)
- A splitter can leave bus bits unmapped — the engine rejects only a bit mapped
  to two pins, not a bit that is simply absent. (203414e)
- Hovering a canvas warning now explains it: a dangling pin, a width
  mismatch, or a hanging wire end. (4ff489b)
- The desktop shell logs its startup (version/platform, and each step's
  ok/FAIL), so a blank window or a failed launch is diagnosable from a
  terminal. (907ecdb, 8fc6450)

### Fixed

- **macOS release builds are signed with a stable self-signed certificate.**
  The repeated "Files and Folders" prompt is a TCC grant tied to the app's
  code-signing identity; signing keeps that identity stable across rebuilds.
  The app is still not notarized. (a90a5cc)
- The generated signing certificate is exported in a form macOS
  `security import` accepts, and the key directory is private (`0700`).
  (74d1605, 1102ce0)
- Tauri's `bundle.macOS.infoPlist` now points at `crates/app/Info.plist`; the
  earlier inline object failed config validation and aborted every desktop
  build. (d910822)
- Rotating a `wiring.pin` no longer flips its input/output direction — rotation
  is visual only, and direction is an explicit Inspector checkbox. (93911f7)
- Copying a register now reconnects its default CLK/RST to the destination's
  existing clock/reset, in the same undo step; a custom source is left
  dangling rather than silently re-routed. (fb58a5f)
- Default clock and reset sources are placed in separate free slots and routed
  with clearance, so they no longer overlap each other or cross the part.
  (2dd57fb)
- A width-mismatched wire now draws a steady badge explaining the mismatch,
  instead of only blinking. (a397f8b)
- The splitter's "Bus bits"/"Outputs" fields use the shared field styling and
  rows are labelled `Split N:`. (27aa77b)
- Dark is the shipped default theme (OLED's true-black canvas can hide wire
  strokes); an existing OLED choice migrates once. Canvas colours are
  normalized so a `rgb()`/`color()` serialization cannot make idle wires draw
  in the canvas colour. (ce7d1cf)
- The update nudge's "Download" link and the About card's download link now
  open the system browser in the packaged app, and Esc closes the About card.
  (54538c4)

### Documentation

- Documented the macOS signing setup, the two mirror secrets, and how to back
  up or rotate the certificate. (2e2efd7, f76dbc8)
- Closed the autograder documentation gaps (`csim nets`, `pause_on_unknown`,
  `pause_on_breakpoints`) and refreshed the editor UX backlog. (395be55,
  7aaa9fa)

## [0.4.0] - 2026-11-11

### Added

- "Run until…": caller-defined stop conditions for a simulation run (IPC
  contract v1.6), with an in-app dialog explaining the conditions. (47d1059,
  1bf9d74)
- Gate inputs can be negated by clicking a bubble, and negation can be edited
  as an index list. (cde5d67, 807f3a4)
- The bit-extender offers a "one" extension mode. (56e716b)
- Gates are always drawn extended, so the input lead area is constant.
  (9c60cec)
- Format v11: per-wire midpoints and flip, a connection lattice, and a wiring
  harness. (a861a03)

### Fixed

- `io.led` is a fixed 1-bit indicator. (372d648)
- A breakpoint fires only while its `en` pin is a driven 1. (1a79786)
- A jittery click keeps the wire; a click on a body connects. (e200fad)
- A gate input bubble is drawn outside the body, at the port. (51f9851)

## [0.3.1] - 2026-11-05

### Fixed

- IME/e2e geometry and snapshots for the 4-wide gate, and the tunnel-tag
  cursor. (dcb6fb9)

## [0.3.0] - 2026-11-05

### Added

- Format v8: a reader notice and a content signature.
- Dangling-wire handling, segment dragging, and testable pins.

### Changed

- **Breaking:** MIPS is the one graded delay table; the 74LS table is retired
  (format v9).
- Windows ships NSIS only (no MSI).

### Fixed

- Dependency and e2e cleanups; removed orphaned committed images.

## [0.2.1] - 2026-11-02

### Added

- The static autograder CLI (`csim`) is attached to releases.

## [0.2.0] - 2026-11-02

### Added

- CI hardened for long-term use: pinned runners, Node 24, and a universal
  macOS build.
- Cargo and npm dependency refreshes, including React 19, Vite 8, and
  `thiserror` 2.

### Fixed

- The UI awaits a recovery discard before the close/save promise resolves.

## [0.1.0] - 2026-11-02

### Added

- First public release: the deterministic Rust simulation core, the headless
  `csim` autograder CLI, and the Tauri + React desktop app.
- CI builds macOS + Windows + Linux bundles on a public github.com mirror and
  publishes one GitHub Release, which the in-app update nudge reads.

[Unreleased]: https://github.com/CS2200/CircuitSimPlusPlus/compare/v0.6.1...HEAD
[0.6.1]: https://github.com/CS2200/CircuitSimPlusPlus/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/CS2200/CircuitSimPlusPlus/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/CS2200/CircuitSimPlusPlus/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/CS2200/CircuitSimPlusPlus/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/CS2200/CircuitSimPlusPlus/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/CS2200/CircuitSimPlusPlus/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/CS2200/CircuitSimPlusPlus/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/CS2200/CircuitSimPlusPlus/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/CS2200/CircuitSimPlusPlus/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/CS2200/CircuitSimPlusPlus/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/CS2200/CircuitSimPlusPlus/releases/tag/v0.1.0
