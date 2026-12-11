# IPC Contract — `csim-core` ↔ Tauri shell ↔ React frontend

**Status:** Implemented through **v1.9** (v1.1 human-ratified 2026-10-06; v1.2 signed off
2026-10-18; later changelog entries are marked proposed where they still need sign-off).
Normative. Mirrors `docs/tasks/README.md` §3; implemented in Rust by `crates/core/src/api.rs`
and in TypeScript by `frontend/src/ipc/types.ts`. Changes require human sign-off and a
DESIGN.md note.

**Changelog v1.8 → v1.9 (proposed 2026-12-09, needs sign-off):** `sim_step_back` rewinds the
interactive engine by one full cycle to a recent cycle boundary. It is additive: no fields,
events, or semantics change. The session keeps at most 32 recent cycle-boundary checkpoints
(engine clones, ~32 MB total); history is skipped entirely when one engine state would clone more
than ~2 MB (a very large memory image), so a design at that scale simply has no step-back. A
successful rewind emits a `full: true` `net_diffs` batch, a `status`, and a `timing_update`; at
cycle 0, or when history is unavailable, it is a harmless no-op that still reports status. The
rewound state includes memory contents, register/queue state, in-flight propagation, and installed
watches. Humane default: `Back` / `Ctrl+Shift+J`, pausing first. Rust: `Sim::step_back`.

**Changelog v1.7 → v1.8 (proposed 2026-12-07, needs sign-off):** `LoadResult.pin_map` adds one
entry per pin (`{ net, instance, circuit, comp_id, pin }`), including open pins that no wire
touches, so the canvas can preview every terminal's live value; `LoadResult.warnings` carries
non-fatal migration/digest notices. `timing_update.paths` replaces `timing_update.top_paths`. Each entry
is one whole observed critical path `{ delay_ns, segments: TimingPath[] }`, longest settle first.
`TimingPath` is unchanged, but it is now a per-circuit **run** inside a path: a path that crosses
a subcircuit boundary still arrives as consecutive runs, and the wrapper keeps their boundaries
explicit (the old flat list could not distinguish two paths that happened to settle at the same
delay). The engine keeps the 50 longest distinct paths of a run; the UI shows the top 10 and
reveals the rest on request. Consumers that only need the longest path read
`paths[0].segments`. A cycle-closing `sim_step_tick`/`sim_step_cycles` also emits
`timing_update` (not only `run_until`/pause), so single-stepping fills the table.

**Changelog v1.6 → v1.7:** `load_circuit` gains optional `root` (a circuit name).
`null`/absent keeps the document root (`main`, else the first circuit); a name
makes that circuit the **interactive** engine root, so a subcircuit definition
sheet can be simulated on its own and its input pins poked as root inputs — the
old CircuitSim behaviour. Autograding never sends `root`. Rust:
`Sim::set_simulation_root` + `netlist::build_with_root`.

**Changelog v1.5 → v1.6 (proposed 2026-11-11, needs sign-off):** `sim_set_watch` installs
caller-defined **stop conditions**; `step_tick`/`step_cycles`/`run_until`/`play` then stop early
when one holds and report `sim_halted` with `reason: "stop"` — a _pause_, not a fault, so the next
command carries on from exactly there (like `breakpoint`). A `Watch` is
`{ when: "stable", name, cycles }` | `{ when: "changes", name, count }` |
`{ when: "reaches", name, value }` | `{ when: "is", name, value }`; `name` is a
watch-addressable register/probe (the `probe('…')` registry) and `value` a §4 literal. An empty
array clears them; a bad name/literal is reported as an `error` halt. Mirrors `Sim::set_watch`
(`api.rs`). The editor's "Run until…" dialog offers **probes only** — a stop condition is a test
point, not an implementation register — while the engine still accepts either recorded name.

**Changelog v1.4 → v1.5 (proposed 2026-10-26, needs sign-off):** `load_circuit` with **both**
`path` and `bytes` loads the bytes as the document that lives at `path`: autoload paths resolve
(and stay sandboxed) next to `path`, and the file itself is not read. Additive — `path` alone and
`bytes` alone are unchanged (before, `path` silently won when both were given). The editor needs
it to re-sync a file-backed document from its current text: re-reading the file picked up a stale
copy that autosave had not rewritten yet, so a fixed load error stayed on screen. Rust:
`Sim::load_circuit_bytes_at` (defaults to `load_circuit_bytes`).

**Changelog v1.1 → v1.2:** `NamedComponent.value_net?` — the engine net carrying a named
component's watchable value, so a UI readout works even when that pin is unwired (the engine
nets every pin; `net_map` only covers wires); `NetChange.contended?` — the net's `X` is a
genuine short circuit (two enabled drivers disagreeing) rather than an `X` that flowed in, so
the UI can warn precisely.

**Changelog v1.0 → v1.1:** `NetChange.at?` (engine event timestamps); `NetDiffs.full`
(initial full-state batch exception); structured `TimingPath[]` in
`timing_update` (replaces the bare count + bare id lists); `NamedComponent.circuit`;
CompId redefined as document-order within the referenced circuit (net_map stays
root-circuit-only for v1); halt attribution tightened for subcircuits; tick semantics pinned.

Transport: Tauri **commands** (frontend → Rust) and Tauri **events** (Rust → frontend).
`crates/app` is a thin adapter over `csim_core::api`; the shell owns no semantics.

## 1. Value encoding (4-state)

A bus value is `{ "v": "1fa3", "x": "0000", "z": "0000" }` — hex masks, MSB-first:

- bit set in `v` → logic **1**
- bit set in `x` → **X** (contention: two enabled drivers disagree, DESIGN.md §4.1)
- bit set in `z` → **Z** (floating: no enabled driver)

`x` and `z` are never both set for the same bit. Empty string = all-zero mask.

## 2. Commands (frontend → Rust)

| Command                    | Args                                                   | Returns                                                                                                                                                                                                                                                                                                                              |
| -------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `load_circuit`             | `{ path?: string, bytes?: Uint8Array, root?: string }` | `LoadResult` — **v1.5:** with both, `bytes` is the document and `path` only where it lives (autoloads resolve there; the file is not read). **v1.7:** `root` chooses the interactive simulated circuit (a subcircuit sheet); absent = the document root                                                                              |
| `save_circuit`             | `{ path: string, document: unknown }`                  | `SaveResult` — **writes even when the document fails validation**, dropping the offending component/wire (and any wire that depended on it) and returning each removal as a warning in `errors` (`ok: true`), plus `document` (the exact sealed document written) so the editor can adopt it. Only a document that cannot be parsed at all is refused (`ok: false`, nothing written). Losing a mid-edit draft is worse than saving one, a component/wire-level error no longer makes the file permanently unloadable, and the previous clean state remains in version history. |
| `validate_circuit`         | `{ document: unknown }`                                | `LoadError[]` — validate the live document **without loading it** (no engine reset, no loss of sim state). Includes netlist-level errors such as width mismatches after the structural checks pass. |
| `sim_play`                 | `{ hz: number }`                                       | —                                                                                                                                                                                                                                                                                                                                    |
| `sim_pause`                | `{}`                                                   | —                                                                                                                                                                                                                                                                                                                                    |
| `sim_step_tick`            | `{}`                                                   | — one **tick**: one clock phase, posedge or negedge (`docs/derived-clock.md` §2)                                                                                                                                                                                                                                                     |
| `sim_step_cycles`          | `{ n: number }`                                        | —                                                                                                                                                                                                                                                                                                                                    |
| `sim_step_back`            | `{}`                                                   | — **v1.9:** rewind one full cycle to the previous checkpoint (memories, registers, pending propagation, watches included); `full: true` `net_diffs` + `status` + `timing_update`; no-op at cycle 0 / when history is unavailable                                                                                                                                                        |
| `sim_run_until`            | `{ cycle: number }`                                    | —                                                                                                                                                                                                                                                                                                                                    |
| `sim_reset`                | `{}`                                                   | — fresh power-on state; every memory's autoload image re-applies (DESIGN.md §5.2 / G6); answered with a `full: true` `net_diffs` batch                                                                                                                                                                                               |
| `poke`                     | `{ comp_id: CompId, pin: string, value: WireValue }`   | — (a `mem.register` sets its stored value, a `wiring.pin` drives an input, an `io.button` presses/releases; anything else is a no-op). An interactive poke **settles the current cycle** — its effect propagates to the output cone before the next clock edge — rather than waiting for the next tick.                              |
| `mem_read`                 | `{ name: string, addr: number, len: number }`          | `WireValue[]`                                                                                                                                                                                                                                                                                                                        |
| `mem_write`                | `{ name: string, addr: number, values: WireValue[] }`  | —                                                                                                                                                                                                                                                                                                                                    |
| `snapshot`                 | `{ path: string }`                                     | —                                                                                                                                                                                                                                                                                                                                    |
| `sim_set_pause_on_unknown` | `{ pause: bool }`                                      | ask (or do not ask) when the sim reads a net nothing drives                                                                                                                                                                                                                                                                          |
| `sim_set_watch`            | `{ watch: Watch[] }`                                   | install stop conditions (**v1.6**); an empty array clears them                                                                                                                                                                                                                                                                       |
| `resume`                   | `{ path: string }`                                     | —                                                                                                                                                                                                                                                                                                                                    |

`LoadResult` = `{ ok, errors: LoadError[], warnings: LoadError[], net_map: NetMapEntry[], pin_map: PinMapEntry[], named: NamedComponent[] }`.
`warnings` carries non-fatal notices from a successful load (tunnel migration fallback,
digest mismatch); it is empty on failure.
`PinMapEntry` = `{ net, instance, circuit, comp_id, pin }` — **v1.8:** every pin's net, including
open pins that no wire touches, so the canvas can preview a live value before the pin is wired.
`comp_id` is the document-order index within `circuit`, and `instance` uses the same path as
`NetMapEntry`.
`NetMapEntry` = `{ net, instance, circuit, wires }` — **v1.4:** one entry per
_(instance path, circuit, net)_. `wires` index into `circuit`'s own `wires` array, and `instance`
is the instance path (`""` at the root, `"c0"` / `"c0/c3"` when nested). The pair is the key: the
same circuit-relative wire index means a different `net` in each instance, which is what lets the
UI show a subcircuit sheet opened _as a specific instance_. (Through v1.3 the map was
root-circuit-only and carried neither field.)
`NamedComponent` = `{ name, kind: ram|rom|register|probe, circuit, comp_id, value_net? }` —
**v1.2:** `value_net` is the engine net carrying the component's watchable value (register `q`,
RAM `dout`, ROM `out`, probe `in`). The engine nets **every pin**, so it is present even when
that pin is unwired — a register with `q` open still reads its stored value. Omitted only by a
core that cannot resolve it (the mock derives nets from wires).
`LoadError` = `{ kind, message, circuit, comp_id?, wire_idx? }` — load collects **all** errors;
the engine never panics and never partially loads (DESIGN.md §5.2).

## 3. Events (Rust → frontend)

| Event           | Payload                                                     | Semantics                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `net_diffs`     | `{ cycle, full, changes: [{ net, val, at?, contended? }] }` | Only changed nets, never full state (DESIGN.md §7.2) — **one exception (v1.1):** the single initial batch after load/resume has `full: true` and contains ALL nets (the UI's initial paint); every later batch is changed-nets-only with `full: false`. `at` = ns since run start. **v1.2:** `contended` is present and `true` when that net's `X` is a genuine short circuit (two enabled drivers disagreeing — DESIGN.md §4.1); absent for an `X` that merely flowed in. The UI applies ≤ 1 batch per animation frame and may drop intermediates — never queue a backlog. **Consumers that need history tap the batches before that merge** (`DiffPump`'s `onRaw`): the waveform viewer (UI_OVERHAUL §89) records from there, so the ≤ 1-batch-per-frame rule stays a _painting_ rule and costs the trace nothing. No new event, command or field. |
| `sim_status`    | `SimStatus = { running, cycle, eff_hz }`                                | On play/pause and ~1 Hz while running.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sim_halted`    | `SimHalted = { cycle, reason, details }`                                | `reason ∈ breakpoint \| floating-read \| contention \| oscillation \| cycle-limit \| stop \| error`; `details` names the component/pin for highlighting (shape pinned in §5). **`breakpoint`, `floating-read`, and `stop` are the reasons that are not sticky:** every other halt means the design is broken (or out of budget) and the engine refuses to run until a load/reset, while these are _pauses_ — the next `sim_step_*`/`sim_run_until` continues from exactly there (`docs/format-v2.md` §9; contract v1.2/v1.4/v1.6). The UI can therefore leave the transport armed instead of showing a fatal error.                                                                                                                                                                                                                                  |
| `timing_update` | `TimingUpdate = { t_obs, est_time, paths }`                               | DTA results (DESIGN.md §4.4), after `sim_run_until`, `sim_step_*`, or pause (a manual tick that closes a cycle reports too, so single-stepping fills the path table). **v1.8:** `paths: ObservedPath[]`, longest settle first, where `ObservedPath = { delay_ns, segments: TimingPath[] }` and `TimingPath = { circuit, comps: [comp_id], delay_ns }`. Each `TimingPath` is one consecutive per-circuit run (endpoint side first); `paths[0]` is the longest. The engine retains up to 50 distinct paths; the UI lists the top 10 and can reveal all.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## 4. Net identifiers

`NetId`s are assigned by the engine at load and are valid for one loaded session. The frontend
learns net ids two ways: the net ↔ wire mapping from `LoadResult.net_map`, and each named
component's `value_net` (v1.2) for its value pin — which exists even when that pin is unwired.
Nets are **never** exposed in files (DESIGN.md §5.1: nets are derived, wires are the stored
truth).

## 5. Conventions

- **`CompId` = document-order component array index** (format-v2 §5): the component's position
  in the **referenced circuit's** `components` array — never a post-flatten engine index.
  Messages that can reference non-root circuits carry an explicit `circuit` field
  (`TimingPath`, `NamedComponent`); `LoadError.comp_id` is document-order
  within `LoadError.circuit`. **v1.4:** `LoadResult.net_map` carries an explicit `circuit` and
  `instance` per entry, so every instance's wires resolve to their own nets (see §2).
- **`sim_halted.details` shape:** for component-attributable halts (floating-read, contention,
  oscillation, stop, breakpoint), `details` starts with `comp <CompId> pin "<name>": <message>` so
  the UI can ring the offending component on the canvas. The CompId is the **root-sheet**
  document-order id: when the culprit is inside a subcircuit, the engine reports the enclosing
  subcircuit INSTANCE's root-sheet id (v1 UI highlights the root sheet only). Free-form text
  remains legal for non-component halts (cycle-limit, error).
