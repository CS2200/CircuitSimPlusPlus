# `.csx` — CircuitSim++ File Format v13 (normative; filename historical)

> The file name is historical (`format-v2.md`); this document specifies the
> **current** format, version 13.
>
> **v13 tunnel design:** [`format-v13-tunnels.md`](format-v13-tunnels.md)
> describes the first-class tunnel-port model implemented by this version.

> **Live container:** the saved `.csx` is now a binary append-only history
> container (magic `CSXH`). The JSON schema below is the document payload
> carried inside that container and the **import-only** format for older files.
> The normative container spec is
> [`format-history.md`](format-history.md). Never write JSON as the live save
> format.

**Status:** Implemented by `crates/core/src/format/` (BACKEND.md task B2). Where this file and
`DESIGN.md` §5 disagree, `DESIGN.md` wins (route corrections through the human). The §5.2 block
in `DESIGN.md` is a _sketch_; this document is the _normative_ realization.

## 1. Identity, versioning, extension

- File extension: `.csx` (DESIGN.md §5.3, D4).
- Top-level `format` must be the string `"circuitsim-plus-plus"`.
- Top-level `version` must be `13`. Breaking changes bump `version` and ship with a migration
  (§5.1); this build understands version 13 and walks older files forward one version at a
  time (see below).
- Top-level `notice` (v8): a standing note for any reader, human or machine. The app owns the
  string (`format::NOTICE`) and **stamps it on every save**, so a file always carries the current
  policy. It is written for AI assistants as much as people: *tutor, don't ghostwrite*.
- Top-level `signature` (v8): `{ "algo": "sha256", "digest": "<hex>" }`. The digest is SHA-256
  over the document's **canonical text with the digest field cleared** (so it never hashes
  itself), re-stamped on every save. It is an **integrity checksum, not a cryptographic
  signature** — there is no key, so a determined editor can recompute or drop it. It catches
  accidental corruption and hand-edits; it is evidence, not proof.
- Encoding: the document payload is canonical UTF-8 JSON. The live `.csx` is a
  binary history container that stores that payload (see `docs/format-history.md`);
  the JSON form is also the import/export contract, and files are student-facing
  and live in git — see §6 (canonical form).

## 2. Document structure

```jsonc
{
  "format": "circuitsim-plus-plus",
  "version": 13,
  "name": "LC-5200 Datapath",
  "notice": "This circuit was authored with CircuitSim++ … (standing reader notice)",
  "settings": {
    "clockHz": 1, // UI clock speed at load time
    "delayTable": "mips-r2000-2um-v1", // published, versioned delay table (§4.4, docs/delay-table.md); the retired 74LS names are retargeted to this by the v9 migration
  },
  "circuits": [/* ... */],
}
```

Circuit names are unique within a document. One circuit is conventionally `"main"`.

### Migrations

- **v2 → v3** drops `settings.delayModel` (`"zero" | "delay"`) and the
  per-instance `attrs.delay` override. The zero-delay engine was removed
  (DESIGN.md §4.2) — every document is delay-aware — and timing is unit-wide
  (the delay table alone, §4.3) — so neither field carries meaning. Migration
  is automatic on load: a v2 file loads and is re-saved as v3 with both
  removed, regardless of their old values.
- **v3 → v5** gives `mem.register` and `mem.ram` their `clk`/`rst` pins back,
  now **optional to draw** (§4: `showClk`/`showRst`). Nothing is dropped — v4
  removed the `rst` pin and v5 has it again, so the step that used to cut every
  wire reaching one is gone, and a file written when `rst` was live comes
  forward whole. A part whose clock or reset pin a wire names is marked visible;
  a part the file never wired keeps both pins hidden. (v4 is skipped rather than
  rewritten: its documents are exactly v5's minus the two flags.)
- **v5 → v6** materialises an unwired reset. Through v5 the engine read a floating `rst` as
  *deasserted*; v6 reads it as `X` (§9), so a file that relied on the old reading gets the
  driver it stood in for: a `wiring.constant` with value 0 on every `mem.register`/`mem.ram`
  whose `rst` no wire names — one per circuit, fanned out to all of them. A **constant**, not
  the `wiring.reset` button, because the old semantics was "never resets" and a button can be
  pressed. The semantics changed, so the version did; a converted design never needs the step
  because the transpiler writes the reset itself.
- **v6 → v7** adds the free (dangling) wire endpoint (§5.2). Purely additive: nothing in a v6
  file is a free end, so only the version stamp changes.
- **v7 → v8** adds the reader `notice` and the content `signature`. The notice is stamped onto
  the document; the digest is computed when the document is next loaded or saved. Additive — no
  geometry or connectivity changes.
- **v8 → v9** retires the 74LS delay tables. Any `settings.delayTable` naming a
  `cs2200-74ls-*` table is rewritten to `mips-r2000-2um-v1` (the one graded table); every other
  name is left for validation to accept or reject. No geometry changes.
- **v9 → v10** adds a wire's optional `midpoints` (§2). Purely additive: it records the
  interior points a person planted while drawing the wire, so the editor can re-route on a
  move/rotate without discarding the user's deliberate bends. An older wire simply has none,
  so only the version stamp changes.
- **v10 → v11** adds a wire's optional `flip` (§2): the X "turn early" corner preference. Purely
  additive — an older wire simply keeps the default — so only the version stamp changes.
- **v11 → v12** makes a splitter's bus width explicit (§4): every `wiring.splitter` gains a
  `busBits` attr, backfilled with the value the old reader inferred (max mapped bit + 1), so
  the width is unchanged while a splitter becomes able to tap only some bits of a wider bus.
  No geometry or connectivity changes.
- **v12 → v13** retires wire `name` and makes tunnels first-class two-pin
  `wiring.tunnel` ports. Named wires are grouped by `(electrical net, upper-cased
  label)` and converted as whole groups; isolated old nets that shared a label are
  suffix-split (`WIRE`, `WIRE0`, …), never merged. A group with a free endpoint or too
  few attachments stays plain copper. `wire.name` is removed from the schema.
- Version 1 predates the migration chain and is rejected with an
  `unsupported format version` error.

### Circuit

```jsonc
{
  "name": "alu",
  "components": [/* ... */],
  "wires": [/* ... */],
}
```

### Component

```jsonc
{
  "id": "c17", // author-assigned, unique within the circuit
  "type": "gate.and", // type string, see §4
  "pos": [15, 10], // grid coordinates of the origin
  "rot": "E", // "N" | "E" | "S" | "W" (default "E")
  "name": "", // optional; REQUIRED on autograder-exposed parts and on wiring.pin
  "namePos": "N", // optional label side; "N" | "E" | "S" | "W" (absent = UI default)
  "attrs": {/* per-type, see §4 */},
}
```

Pins have **no connectivity fields** — wires own connectivity (copper-first, §5.1). Unknown
fields on any object in this section are rejected (`deny_unknown_fields`); unknown `attrs`
keys are rejected per-type (a typo'd attr is an error, never silently ignored).

- `namePos` (optional, UI_OVERHAUL §28): which side of the body a part's `name` label is
  drawn on, reusing the compass letters of `rot`. **Purely presentational** — the engine
  ignores it beyond round-tripping it — and omitted when unset, so files written before it
  existed stay byte-identical.

### Wire and endpoints

```jsonc
{
  "a": { "comp": "c17", "pin": "out" }, // pin endpoint
  "b": { "join": { "wire": 0, "segment": 1 } }, // junction endpoint
  "points": [
    [18, 11],
    [30, 11],
    [30, 21],
  ], // drawn polyline, a → b
  "midpoints": [[30, 11]], // optional user-chosen bends (v10)
  "flip": true, // optional corner preference: X "turn early" (v11)
}
```

A wire end may also be **free** — a hanging stop with no electrical connection,
drawn into empty space. The engine leaves it open (it neither drives nor consumes
anything), so a partially drawn wire is harmless until it is later attached:

```jsonc
{ "a": { "comp": "c17", "pin": "out" }, "b": { "free": [30, 21] } }
```

- `midpoints` (optional, v10): the interior points a person planted while
  drawing the wire — absolute grid coordinates, ordered `a` → `b`. They are
  **provenance, not connectivity**: the engine ignores them beyond
  round-tripping, and the editor uses them so a move/rotate re-routes the wire
  *through* these points instead of discarding the user's deliberate bends.
  Omitted when empty, so wires with no user bends stay byte-identical. Each
  should be a vertex of `points`; the editor drops any that a later edit
  removes.

- `flip` (optional, v11): `true` when the wire was drawn with the X "turn early"
  corner preference rather than the default "turn late". **Provenance, not
  connectivity** — the engine ignores it — and the editor re-applies it when it
  re-routes the wire on a move/rotate, so the bend returns on the side the user
  chose. Omitted when `false`, so ordinary wires stay byte-identical.

- **Retired in place: `color`.** A wire's `color` (a per-wire cosmetic stroke)
  and a tunnel port's `attrs.color` are no longer part of the format. The
  loader strips either field from an older file before validation, and saves
  never emit them. This is a read-compatible retirement: the version stays 13,
  old files open, and the colour is discarded. A strict external validator
  using the schema below will reject an old file that still carries the field;
  the app loader is the compatibility boundary. `misc.text` and `io.led` keep
  their own `attrs.color` — those are part properties, not wire colours.

- Every wire has exactly two endpoints. An endpoint may be a pin, a free end, or a junction onto
  another wire's segment. A join–join wire is a valid **bridge** between the two parent wire
  nodes; a wire with any pin/free anchor is equally valid. A junction renders as a dot; a free
  end renders as an X.
- `free` is the hanging end's drawn `[x, y]` coordinate in grid units. It is the only endpoint
  that carries no connectivity — the engine gives it no net.
- `join.wire` is an index into the circuit's `wires` array. A wire may not join itself.
- `join.segment` indexes the target wire's polyline segments: a wire with `k` points has
  `k − 1` segments (0-based); a wire with empty `points` has exactly one implied straight
  segment (`segment` must be `0`).
- `points` is the drawn path in absolute grid coordinates, ordered from endpoint `a` to
  endpoint `b`, attachment points included. Coordinates may be fractional (the format does not
  require integer wire points, and a hand-placed bend or a file from another tool may be
  sub-grid); this editor's own registry pins are whole grid units, so a direct pin lead is
  integral. Canonical
  serialization emits whole values as JSON integers (`[[1, 2]]`, never `[[1.0, 2.0]]`), which
  keeps pre-fractional files byte-identical. Empty `points` means a straight line between the
  computed attachment points (the UI derives pin positions from `pos`/`rot`). **A pin endpoint's
  point is that pin's computed position** — the stored coordinate is the route's hint for
  getting there, and the pin reference is the truth: a symbol's size is a rendering convention
  this format does not fix, so an app whose symbols changed size since the file was written
  re-lays those ends out on load.
- The editor materializes a junction's meeting point as a vertex on the parent polyline (and
  reseats `join.segment`) when a branch is created and when an older file is opened. This is
  geometry-only: no wire is split, no net changes, and no format version bump is needed. The
  editor also rounds non-pin points to whole grid units on open, while the format itself still
  accepts fractional coordinates for hand-authored/legacy files.
- Fan-out = multiple wires sharing one source pin. Buses have no width of their own — width
  is a property of the driving pin (§5.2).
- Wires/junctions are scoped to their circuit; cross-hierarchy connection happens only
  through subcircuit pins.
- Nets are **derived** at load (union-find) and never stored (§5.1).

## 3. Subcircuits

A `subcircuit` component has `attrs.circuit` naming the target circuit. Its pins are the
target circuit's **named** `wiring.pin` components, referenced by name from wire endpoints —
never by position or coordinates (§5.2, App. A). The instantiation hierarchy must be acyclic
and at most 64 levels deep (§11).

When the hierarchy is flattened for simulation, `wiring.pin` components inside inlined
subcircuits dissolve (they are pure connectivity bridges); at the root they stay primitive —
they are the design's external I/O. The **simulation root** is the circuit named `"main"` if
present, else the first circuit in `circuits`.

## 4. Component registry (type strings, pins, attrs)

Type strings are pinned by `docs/tasks/README.md` §4. There is **no per-instance
delay attribute**: timing is unit-wide, from the published delay table (§6).

| Type                                      | Pins                                                               | Attrs (defaults)                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gate.not`, `gate.buffer`                 | `in`, `out`                                                        | `bitsize` (1)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `gate.and` `or` `xor` `nand` `nor` `xnor` | `in0`..`in{inputs-1}`, `out`                                       | `bitsize` (1), `inputs` (2; 2..=32), `negate` (absent — input bubbles, see below)                                                                                                                                                                                                                                                                                                                                                   |
| `wiring.controlled-buffer` ⚠️¹            | `in`, `en`, `out`                                                  | `bitsize` (1)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `wiring.pin`                              | `pin`                                                              | `bitsize` (1), `isOutput` (false), `radix` ("unsigned" \| "signed" \| "hex" \| "bin" \| "dec") — display-only                                                                                                                                                                                                                                                                                                                      |
| `wiring.transistor`                       | `in`, `gate`, `out`                                                | `bitsize` (1) — a pass gate: the `in` value while `gate` is 1, `Z` while it is 0, `X` while it is unknown (a floating `gate` matches no enable bit, so the switch is open and the output is `Z`; the `in` pin is what a floating-read halt names when the gate *is* driven `1`)                                                                                                                                                                                                                                                                                  |
| `wiring.power` / `wiring.ground`          | `out`                                                              | _none_ — a fixed 1-bit `1` / `0` source (UI_OVERHAUL §71); the same behaviour kind as `wiring.constant`, so a stray attr is an unknown-attr error                                                                                                                                                                                                                                                                                  |
| `wiring.constant`                         | `out`                                                              | `bitsize` (1), `value` ("0") — hex string, must fit `bitsize`; `radix` ("hex" \| "bin" \| "dec") — display-only                                                                                                                                                                                                                                                                                                                    |
| `wiring.clock`                            | `out`                                                              | —                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `wiring.reset`                            | `out`                                                              | —                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `wiring.resistor`                         | `a`, `b` (both `InOut`, same width)                                | `bitsize` (1) — a two-terminal passive pull: a floating side is pulled to the other side's driven value; it never fights an active driver, so two driven sides leave the resistor driving nothing                                                                                                                                                                                                                  |
| `wiring.splitter`                         | `bus` + one per `splits` key                                       | `busBits` (required): the width of the `bus` pin. `splits` (required): object mapping pin name → array of bus bit indices (index 0 of each array = that pin's LSB). Every mapped bit must be `< busBits`, and a bus bit may be **left unmapped** (a splitter can tap a subset of a bus); the same bit mapped to two pins is an error. It is plumbing in **both** directions, as in CircuitSim CE's `Splitter.valueChanged`: a bus change drives every slice from the value received on the bus (what *other* parts drive there), and a slice change drives the bus with the bits the splitter has assembled plus that slice's bits. Conflict is never decided inside the part — the net merge reports it                                                                                                                                                                                                                                            |
| `wiring.tunnel`                           | `local`, `net` (both `InOut`, same width)                          | `label` (absent/empty = ungrouped), `bitsize` (1). A zero-delay two-pin short; `local` is user copper, `net` is generated group wiring. All ports with one non-empty upper-cased label form a tunnel group; a free-ended or too-sparse group is not converted by migration. |
| `wiring.probe`                            | `in`                                                               | `bitsize` (1), `radix` ("unsigned" \| "signed" \| "hex" \| "bin" \| "dec") — display-only                                                                                                                                                                                                                                                                                                                                          |
| `debug.breakpoint`                        | `in`, `en`                                                         | `bitsize` (1), `value` ("0") — hex string, must fit `bitsize`; `radix` ("hex" \| "bin" \| "dec") — display-only. The run **pauses** when `in` becomes `value` while `en` is a driven `1` (§9)                                                                                                                                                                                                                                  |
| `plexers.mux`                             | `in0`..`in{2^sel−1}`, `sel`, `out`                                 | `bitsize` (1), `selectBits` (1; 1..=8)                                                                                                                                                                                                                                                                                                                                                                                             |
| `plexers.demux`                           | `in`, `sel`, `out0`..`out{2^sel−1}`                                | `bitsize` (1), `selectBits` (1)                                                                                                                                                                                                                                                                                                                                                                                                    |
| `plexers.decoder`                         | `in`, `out0`..`out{2^in−1}`                                        | `inputBits` (2; 1..=8)                                                                                                                                                                                                                                                                                                                                                                                                             |
| `plexers.priority-decoder`                | `in0`..`in{N−1}`, `en_in`, `out` (⌈log₂N⌉ bits), `valid`, `en_out` | `inputBits` (4; 2..=8). Highest-numbered asserted input line → its binary index on `out`; `valid` high iff any input is asserted. `en_in`/`en_out` are CircuitSim CE's enable chain: a stage that is enabled but asserts nothing raises `en_out` for the next stage, and the stage that finds something asserts `valid` and drops `en_out`. A driven `0` on `en_in` disables the stage; an **unconnected** `en_in` is enabled (§9) |
| `arith.adder`                             | `a`, `b`, `cin`, `out`, `cout`                                     | `bitsize` (1)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `arith.subtractor`                        | `a`, `b`, `bin`, `out`, `bout`                                     | `bitsize` (1)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `arith.multiplier`                        | `a`, `b`, `out` (out = 2×bitsize)                                  | `bitsize` (1)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `arith.divider`                           | `a`, `b`, `quot`, `rem`                                            | `bitsize` (1)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `arith.comparator`                        | `a`, `b`, `lt`, `eq`, `gt`                                         | `bitsize` (1), `signed` (`true` = 2's complement, `false` = unsigned) |
| `arith.negator`                           | `in`, `out`                                                        | `bitsize` (1)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `arith.shifter`                           | `in`, `amt`, `out`                                                 | `bitsize` (1), `shift` ("ll" \| "lr" \| "ar" \| "rl" \| "rr")                                                                                                                                                                                                                                                                                                                                                                      |
| `arith.bit-extender`                      | `in`, `out`                                                        | `inBits` (8), `outBits` (16; > inBits), `mode` ("zero" \| "one" \| "sign")                                                                                                                                                                                                                                                                                                                                                                  |
| `mem.register`                            | `d`, `clk`, `en`, `rst`, `q`                                       | `bitsize` (1), `radix` ("unsigned" \| "signed" \| "hex" \| "bin" \| "dec") — display-only; `showClk`, `showRst` (false) — display-only                                                                                                                                                                                                                                                                                             |
| `mem.ram`                                 | `addr`, `din`, `dout`, `we`, `clk`, `rst`                          | `bitsize` (1), `depth` (256; power of two, ≤ 2²⁰), `addrBits` (unset — the derived width `ceil(log2 depth)`, 1..=32), `autoload` (null — path, see §7), `contents` (null — RLE-hex, see §7), `showClk`, `showRst` (false) — display-only                                                                                                                                                                                           |
| `mem.rom`                                 | `addr`, `out`                                                      | same as `mem.ram`                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `subcircuit`                              | from target circuit's named pins                                   | `circuit` (required)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `io.button`                               | `out`                                                              | — (a button is 1 bit: `out` is 0 or 1; `wiring.reset` is the same part)                                                                                                                                                                                                                                                                                                                                                            |
| `io.led`                                  | `in`                                                               | _none_ — a fixed 1-bit indicator (`bitsize` is rejected): `color` ("" = theme accent, else `#rrggbb`) and `intensity` (80; 0..=100 glow strength) — inert headless                                                                                                                                                                                                                                                                |
| `io.hexdisplay`                           | `in`                                                               | `bitsize` (4) — inert headless                                                                                                                                                                                                                                                                                                                                                                                                    |
| `misc.text`                               | — (no pins)                                                        | `text` ("") — free-form annotation; `color` ("" = theme text, else `#rrggbb`); `font` ("sans" \| "serif" \| "mono")                                                                                                                                                                                                                                                                                                                |

⚠️¹ `wiring.controlled-buffer` is required by BACKEND.md B4 ("controlled buffer (tri-state)")
and §4.1's tri-state semantics but is absent from the pinned registry list in
`docs/tasks/README.md` §4 — flagged to the human; the name is this document's assignment.
The editor offers it as the Gates palette's **BUFFER** tile (`en` on the bottom edge);
the plain `gate.buffer` still loads in existing files but is no longer placeable
(UI_OVERHAUL §43).

**`negate`, the input bubble.** A gate may invert individual inputs: `"negate": [0, 2]`
says inputs 0 and 2 are inverted *before* the gate function runs, so `gate.and` with
`negate: [0]` is `AND(NOT a, b)`. The list is sorted, has no duplicates, and every index is
`< inputs`; absent or `[]` means none. This is not decoration — it is different logic, and a
gate with *all* its inputs bubbled is its own dual (De Morgan). CircuitSim CE spells the
same thing as a `Negate i` property and widens the part by one grid unit when any input is
bubbled, so a converted schematic keeps its bubbles and still reads the way it did
(`UI_OVERHAUL §24` removed them once; every pipelined course design's hazard and forwarding
logic uses them).

**Deviations from the DESIGN.md §5.2 sketch** (sketch is illustrative, this table is
normative): gate inputs are named `in0`, `in1`, … (not `a`, `b`).

## 5. Load-time validation

Loading collects **all** errors; it never panics and never partially loads (§5.2).
`LoadError.comp_id` is the component's index in the named circuit's `components` array
(document order); `wire_idx` is the wire's index in `wires`.

Checks, in order:

1. `format` / `version` values.
2. Circuit names unique.
3. Per circuit: component ids unique; component names unique; `wiring.pin` components named;
   type known; attrs valid (types, ranges, known keys, splitter `busBits` and
   mappings — no bit mapped twice, no bit outside the bus; unmapped bits are
   allowed — `value` fits
   `bitsize`, `contents` parses as RLE-hex within the depth limit).
4. Per wire: endpoint comp refs resolve; pin names resolve (including subcircuit pins against
   the target circuit's named pins); joins resolve (wire exists, not self, segment in range).
   Join–join bridges and pin/free-anchored wires are both valid; a wire carrying `name` is
   rejected — v13 retired wire names in favour of `wiring.tunnel` ports.
5. Subcircuit hierarchy acyclic; nesting depth ≤ 64.

Checked at netlist build (still a load-time error; implemented in BACKEND.md task B3 because
subcircuit port widths only exist after flattening): bitsize agreement per derived net,
floating nets, driver counts.

## 6. Canonical serialization (§5.1)

Machine-written files use exactly one byte layout:

- 2-space indent; object keys sorted (recursively); array order preserved (`components`,
  `wires`, `points`, …); every field always emitted (defaults are explicit, e.g. `"name":
""`, `"points": []`); single trailing newline. Optional presentation/provenance fields
  (`namePos`, `midpoints`, `flip`, tunnel `label`) are omitted when unset so files stay
  byte-identical.

Saving twice is byte-identical; parsing and re-saving is byte-identical. This is what makes
student circuits diff-friendly in git.

## 7. Memory contents: `rle-hex-v1` (App. A)

Used by `attrs.contents` and by `.hex` autoload files (assemblers already emit this):

```text
image := "" | token ( ws+ token )*
token := value | count "-" value
count := [1-9][0-9]*           (decimal; 0 is not a valid count)
value := [0-9a-fA-F]{1,16}     (hex; at most one machine word)
```

A bare `value` is one word; `count-value` is `count` consecutive copies. Canonical encoding
collapses runs of length ≥ 2 and zero-pads values to the memory's hex width. Decoders must
bound expansion (`max_words`) — a hostile `999999999-ffff` must not OOM the process (§11).
A `contents` image longer than the memory's `depth` is a **load error** (F3), and a word
that does not fit the memory's `bitsize` is a **load error** in `contents` and a clean
configuration error in `--load`/autoload files (F1) — never a panic, never silent zeroing.
Autoload paths resolve relative to the circuit file, sandboxed to its directory tree (§11),
and address memories by hierarchical name (see §9 "Named access" and docs/autograder.md
§7–8; F12).

## 8. Implementation limits (§11)

`bitsize` ≤ 32 (the course word size; derived pin widths may exceed it — a 32-bit
multiplier's `out` is 64 bits); gate `inputs` ≤ 32; `selectBits`/`inputBits` ≤ 8;
memory `depth` ≤ 2²⁰;
split pins ≤ 64; splitter bus bits ≤ 32; hierarchy depth ≤ 64; post-flatten instance cap
~1M (enforced in B3). These bound corrupt files, not students — no real course circuit comes
close.

## 9. Simulation semantics (ratified engine decisions)

The file format is semantics-neutral; this section records the normative simulation
semantics the engine implements for circuits written in it (references: DESIGN.md §4;
details in `crates/core/src/{behavior,delay}.rs` module docs and docs/autograder.md).

**Values and state initialization.**

- A `wiring.tunnel` is a **zero-delay two-pin short**: its `local` and `net` pins are
  one electrical node. `local` is where the student wires the circuit; `net` is
  reserved for generated group infrastructure. All ports in one circuit definition
  with the same non-empty upper-cased `label` are one tunnel group, linked by real
  generated wires. A group can connect several local copper regions into one net; one
  net can also contain more than one group. Wire `name` is retired in v13.
- Four-state logic per DESIGN.md §4.1. **RAM powers on `X`**: a word that no
  `contents`/autoload image defines, and that no write has touched, reads `X`. Real RAM
  has no defined power-on contents, so a program that reads storage it never initialized
  must see that rather than a zero — assuming zero is not a decision a simulator should
  make on the student's behalf. Anything an image or a write _does_ define is defined,
  explicitly including a zero (`2-2a 00` and a written 0 are zeros, not unknowns).
  Grading stays deterministic: `X` is as reproducible as `0`, and what is now visible is
  the value a student needs to see. **Registers still power on at 0** — a legacy
  compatibility choice under review (docs/bugs.md carries the question for the Head TA).
- A register latches `d` on a rising edge while `en` is asserted and holds otherwise, and an
  asserted `rst` clears it — **level-sensitively (asynchronously)**, and **winning over a
  simultaneous enable**. That is exactly CircuitSim CE's `Register.valueChanged`: while `rst`
  is an exact `1` the register drives `0` immediately — output *and* stored value — not only
  at the next rising edge. It is what lets a design use `rst` as a pipeline flush: a buffer is
  cleared *within* the cycle, before the next buffer can latch the instruction in flight. A
  RAM's `rst` is the same: it clears every word the moment it asserts (CE `RAM.java`'s
  `PORT_CLEAR`). A reset can also be expressed by the session (`sim_reset`, which re-applies
  memory autoload), so the pin is optional (below).
- The **clock and reset pins are optional in a schematic, never in the model** (§4:
  `showClk`/`showRst` are display-only). What a part does with one it never wires is a
  *binding* question, not a value:
  - `clk` floats → the part follows the **circuit's clock**, i.e. it ticks on the same rising
    edge the `wiring.clock` component rides. That is the circuit's own model (one oscillator
    toggling every clocked part), so nothing is assumed about a value;
  - `rst` floats → **`X`** (v6). It is consumed like any other input, and the register or RAM
    holds `X`: nobody said what this reset is, and the engine will not invent a deasserted
    one. Whoever wants a deasserted reset says so — a `wiring.reset` button (what the editor
    places), or a constant 0 (what the transpiler writes for a converted design, and what the
    v5 → v6 migration adds for a file that relied on the old default).

  Through v5 the second case read `Z` as deasserted instead, which quietly made an *engine*
  rule load-bearing for the converter. The migration is what keeps an old file behaving as it
  did: the semantics changed, so the version did.
- Combinational feedback (feedback loop nets) is **seeded to 0 at power-on** —
  deterministic (§4.5: nothing is ever resolved randomly). Splitters are excepted: they
  carry values but never originate them. This is load-bearing rather than a convenience: the
  engine is *delay-aware*, so a loop it has to evaluate from `Z` settles at `X` — a fixed
  point of every combinational function here — and every consumer of that loop inherits the
  `X`. A definite seeded start is what gives feedback logic somewhere deterministic to begin
  (CircuitSim CE, being zero-delay, settles such a loop at a definite value by coalescing the
  floating read instead; that is the same model difference the floating-consume table below
  describes). Removing the seed was tried on 2026-10-24 and reverted: 154 rows that had been
  passing came back all-`X`.
- A **symmetric settle** — two or more parts on one feedback cycle committing at the *same*
  timestamp — is broken deterministically, by propagation before commit: within one
  timestamp a commit of a part that lies **on** a combinational cycle (the SCC analysis of
  DESIGN.md §4.5) is applied after every other event at that instant, so the value a
  same-instant commit produces reaches its sinks first, the recipient re-evaluates from it and
  its already-scheduled commit is rescheduled one `t_pd` later. The part the queue commits
  first (component/document order) therefore wins, which is what CircuitSim CE's link order
  (`Simulator.step`) does. Nothing is random or a tolerance (§4.5). A part merely
  *downstream* of a loop is not included, so a combinational DAG's event trace is unchanged;
  a genuine (odd-parity) oscillator still keeps changing and trips the event cap below.
- RAM `depth` must be a power of two (validation), and its `addr` pin is
  `ceil(log2 depth)` wide by default; `addrBits` overrides that (`mem.rom` too), so the
  address width belongs to the design rather than to the word count. Fewer bits than the
  depth needs address a **window** of the memory — the rest is loaded but unreachable;
  more bits leave the extra addresses on the past-end path below. A write with `X` in the
  address is dropped (target unknown). The **editor** does not express a window: picking an
  address width there sets `depth = 2^addrBits` (a memory's size _is_ its address space, so
  there is no word-count field), and an embedded image longer than the new size is trimmed
  to fit. The format keeps both attributes independent for hand-authored and autograder
  files that need the extra storage.
- The defensive past-end path (reads `Z`, writes drop) covers the `depth = 1` corner, an
  over-wide `addrBits`, and the lenient post-validation path. An **unknown** address also
  leaves the memory *inert* — it drives all-`Z`, as CE's `ROM`/`RAM` do (`valueChanged`
  pushes an all-`Z` word) — rather than `X`: an `X` beats a definite value in the net merge,
  so on a shared microcode bus one addressed-off ROM would poison every stage's control
  word, where CE's `Z` lets the active stage own the bus.
- Divide by zero yields quotient and remainder `X`. A mux with an `X` select outputs the
  data value when all data inputs are equal, else `X`.
- A **breakpoint** (`debug.breakpoint`) is the one halt that is not a fault. It fires when its
  `in` value **becomes** `value` while `en` is a driven **`1`** — anything else disarms the
  watch, including a driven `0`, an `X`, and a floating `Z` such as an **unconnected** `en`
  (this is deliberately stricter than CircuitSim CE's `BreakpointPeer`, whose
  "anything but a driven `0`" rule armed a bare, unwired breakpoint: here a breakpoint must be
  explicitly enabled, so placing one and leaving `en` unwired never fires). Two things follow
  from "becomes": it never fires
  during the power-on settle (a net that simply _comes up_ at the watched value was not a
  change, so a breakpoint on a line that idles low does not stop cycle 0), and holding the
  watched value is not a hit, so stepping past a breakpoint that has fired means stepping
  forward rather than re-hitting it. The pause is **not sticky** — the next step/run continues
  from exactly there, which is what makes it a debugger's breakpoint rather than a dead end
  (`sim_halted`'s `reason: "breakpoint"`; docs/ipc.md §3). It also _observes_: it consumes
  nothing, so it may watch an undriven net without halting on the floating value. **A graded run
  ignores breakpoints** — they are a debug aid a submitter left in their schematic, and the old
  tool never let one end a graded run (`GradeConfig::pause_on_breakpoints` is false by default;
  `csim run --pause-on-breakpoints` reproduces a pause by hand, and the report names the part
  when it does fire — docs/autograder.md §6).

**The floating-consume table (contract v1.4).** A pin that consumes a floating (`Z`) value
reads it as **`X`** — unknown — and the simulation carries on. The engine never *assumes* a
value: `Z` describes the net (no driver), `X` describes what a consumer learns from it
(nothing), and where the value is used the `X` propagates until something observes it, at
which point the verdict says so (an `X` never equals a literal, §4.1). A read of an unknown
can *pause* a run — `pause_on_unknown`, the editor's "ask me before carrying on", a pause and
not a fault — but it is off by default, because a graded run should see the `X` rather than
stop at it.

This is deliberately **harsher than CircuitSim CE**, which has no `X`: its parts each pick a
value for a floating pin (its gates coalesce `Z` to `0`; a *register's* enable reads it as
`1`, while a **controlled buffer's** reads it as *disabled*, because CE's
`ControlledBuffer.valueChanged` tests `== State.ONE`; a register stores `Z`; a mux passes it
on). Reproducing that is the *converter's* job, not the engine's — it writes CE's meanings in
as explicit drivers for the pins CE defines (`clk` → 0, `rst` → 0, a register `en` → 1, a
controlled buffer `en` → 0) and leaves the rest to `X`, so a converted design cannot silently
depend on a value nobody wrote down. Where CE *propagates* the unknown instead of reading it
as a value — an adder with an invalid input emits all-`Z`, a comparator drives `Z` on its
three outputs, a mux with an invalid select emits `Z` — the tie is deliberately *not* written:
pinning a `0` there would activate a part CE leaves inert. Every other consuming pin follows its own rule (below):
a mux consumes only the input its `sel` picks, a disabled buffer consumes nothing, a register
consumes `d` only on its enabled edge.

**`compat`: a diagnostic that reads a floating pin the way CE does.** Because the
production engine reads `Z` as `X`, a disagreement with the course's grader can come from
either a converter that failed to drive a net or from the engine's stricter `Z` semantics.
To tell them apart, `csim run --compat` (and `GradeConfig::compat`; the corpus harness sets
it with `CSIM_COMPAT=1`) makes the engine read a *consumed* floating pin as CE's
`valueChanged` does — the same rules the converter's `_ce_coalesce_pin` writes as drivers,
applied at run time instead: a controlled-buffer `en` reads `0`, any other `en` reads `1`, a
register/RAM `clk`/`rst` and a RAM `we` read `0`, a gate input reads `0`, and a priority
decoder's line reads `0` (CE's `PriorityEncoder.valueChanged` scans for `== State.ONE` and
skips everything else, so a `Z` line is "not asserted" — and when nothing asserts, the
`highest == -1` branch is a *definite* index `Z`, `valid` 0, `en_out` 1, which is why a
floating line must be substituted rather than left to `all_z_outputs`). Where CE
*propagates* the `Z` rather than reading it (a comparator with an invalid input), the part
drives `Z`. This is a **debug switch, off by default** — the graded engine still never
invents a value — and it is deliberately approximate in two places, both documented and
pinned by tests: a gate is exact only when *every* input bit is `Z` (CE's `isX`), so a
bit-wise mix coalesces the whole pin to `0`; and the register edge path reads a floating
`d`/`din` as `X` where CE stores `Z`. Use it to bin a disagreement, not to grade.

Measured on the 357-submission corpus, `--compat` now **strictly dominates** production
(349 vs 342 agreements, 15 vs 8 disagreements): every row production passes, compat also
passes, and 7 more (`374615381`, `400529372`, `409149875`, `409962158`, `410196872`,
`410291406`, `410843919`) pass only under compat. The one remaining `x-cascade`-vs-`wrong-value`
split is in `docs/bugs.md`.

| Component                       | Consumes                                                                                                                                                                                                     |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| gates (incl. not/buffer)        | every input                                                                                                                                                                                                  |
| controlled buffer               | `in` only while `en` is a **driven `1`** (CE's `== State.ONE`); an `en` holding `Z` is *disabled* — it consumes nothing and the part drives nothing — and an `X` `en` means "might be on", so `in` is consumed conservatively |                                                                                                                                                                        |
| mux                             | `sel` always; the selected data input (all of them if `sel` is `X`)                                                                                                                                          |
| demux / decoder                 | all inputs                                                                                                                                                                                                   |
| priority decoder                | its input lines, and only while `en_in` is enabled; `en_in` **never** consumes, so an unconnected enable means _enabled_ rather than a floating-read halt (`en_in` driven `0` disables, `X` is conservative) |
| transistor / pass gate          | `in` only while `gate` is a **driven `1`**; `gate` itself is consumed conservatively (`Z` is an open switch, `X` is "might conduct")                                                                        |
| arithmetic                      | all inputs                                                                                                                                                                                                   |
| register                        | `en` always; `d` only when `en ≠ 0` and `rst ≠ 1`; an exact `1` `rst` also resets **level-sensitively**, not only at the edge (§4) — the pin is optional                                                                                          |
| RAM                             | `addr` continuously (async read); `we` and `rst` at the edge; `din` at the edge when `we ≠ 0`; an exact `1` `rst` also clears every word **level-sensitively** (§4), so a memory that drives only `we`/`clk` keeps working                      |
| ROM                             | `addr` continuously                                                                                                                                                                                          |
| pin / probe / LED / hex display | **nothing** — they _observe_; an idle bus displaying as `Z` is legal                                                                                                                                         |
| breakpoint                      | **nothing** — it _observes_ too, and `en` gating the watch does not make it consume                                                                                                                          |
| splitter                        | **nothing** — it is plumbing; `Z`/`X` flow through to the eventual consumer                                                                                                                                  |
| resistor                        | **nothing** — it is passive; each side copies the other's non-`Z` drive, and a floating side is pulled rather than consumed                                                                                  |
| tunnel                          | **nothing** — its two pins are a zero-delay short                                                                                                                                                            |

**A memory's `din` and `dout` are one-directional, and `dout` is driven continuously.** A
memory therefore *cannot* stand in for a bidirectional port: wiring `din` and `dout` to the
same net makes the memory fight whatever writes there (a short, §9), and the write enable is
active-high — the old tool's combined load/store RAM, whose single `Data` port switches
direction and whose `Load` pin means _storing while LOW_, has to be converted into a split
port plus an inverter, not a straight pin rename (the transpiler does exactly that and says
so).

**A splitter never fights.** It is plumbing, and each side is driven by the splitter **only
when nothing else drives it** — the same rule for the bus and for the fanouts, and it covers
both idioms: _splitting_ (the bus is driven by someone else, the split feeds a sink) and
_assembling_ (a split is driven, the bus is the assembled word). CircuitSim CE works the same
way: a `Splitter` pushes a fanout only when **it** changes that value, and pushes the bus with
its own last bus value plus the changed fanout's bits — never the net's current resolution.
Driving a side that already has a writer is what turned a converted benchmark CPU's
instruction-register bus into `X`: a splitter's `bus` was a mux's `select`, its split was
wired to a microcode control bit, and both writers disagreed.

**A resistor is passive, not a wire.** A side is driven by the resistor only when that
destination side is otherwise floating; it then copies the other side's value. A side with a
real driver is left alone, so a pull resistor never fights an active source or poisons a shared
supply rail. With both sides driven, the resistor drives nothing. There is no weak/strong
modelling: the part is for pull-up/pull-down, not analog loading or deliberate shorts.

**A `Z` that is still in flight is not a floating read.** A `Z` view on a net that has a
driver pin means "this value has not arrived yet (or the driver is idle)": a combinational
part waits for it, a memory's **asynchronous read** (`addr`) waits for it the same way, and
a register/RAM samples only at its edge. Only a net with **no driver pin at all** — an
input nobody connected — is a real floating read, and that is what the cycle-close sweep
reports. Without this rule a deep combinational path halts a design at power-on, while it is
merely settling (converted old-format designs hit it first, and with wire propagation
off — see `docs/delay-table.md` — only component delays are in play).

Two refinements keep that wait from over-reaching, and both are conformance-critical:

* **Only a pin the part actually reads may stall it.** The wait asks the part's own consume
  table (the table just above). A `Z` on a pin a part never reads — a mux's *unselected*
  input, a controlled buffer's data while disabled — is not its problem, and a **gated bus**
  is exactly this shape. Waiting on *any* input instead pinned the mux's output at `Z`
  forever, and a register sampling that `Z` read `X` for the rest of the run; every converted
  old-format design that gates a bus on its write-back path hit it.
* **An *idle* driven net is final, not in flight.** A `Z` whose net's drivers have all
  committed what they drive (every one enabled off — a tri-state bus driving nothing) will
  never be replaced by a value, so there is nothing to wait for: the part evaluates and its
  consume table reads the `Z` like any other. Only a driver with a change still queued on its
  propagation delay, or one that has produced no output at all yet, is "in flight".

Preloading a memory (`--load`, `autoload`) is a **write**, so it never fails on an unsettled
address either; the read output refreshes on the ordinary path once the address arrives.

When a control input is `X` (mux select, buffer enable, register enable, RAM
write-enable), behaviors consume _conservatively_ — any input that could affect the output.
The engine enforces register/RAM edge rules immediately and combinational rules via a
per-consumer cycle-close sweep (a pin that consumes still seeing a never-driven `Z` view
halts; driven-then-idle tri-state buses and in-flight arrivals in overclocked designs never
halt — F6).

**Delay-model semantics** (details: docs/delay-table.md).

- The grading clock was a run parameter (`--clock-half-period-ns`, default 1000 ns; **retired** — the clock is derived, `docs/derived-clock.md`;
  docs/delay-table.md). The delay engine runs a **boot settle** (power-on events to
  quiescence, no clock edges) before cycle accounting, and closes the in-progress final
  cycle at run end so its settle counts toward `t_obs` (F7).
- Wire delay is **per-path** per sink (F14; junctions attach at segment midpoints;
  Manhattan fallback for empty `points` — all in docs/delay-table.md).
- **A component's pins that share a net arrive together.** Per-path transport is per *pin*, so
  two pins of one component on the same net can be a path-delay apart in that component's
  views; the engine closes that gap when an event handler reads another of its own pins
  (`arrive_together`). CE has no gap to begin with — it pushes a net's new value to every port
  on the net, and a handler reads another port's *last received* value. CE's `Register` is
  exactly this: it detects the edge on `CLK` (`PORT_CLK` = 2) and reads
  `getLastReceived(ENABLE) != ZERO` (`PORT_ENABLE` = 1) right there, so a register whose enable
  shares a net with its clock **is enabled at the edge**. Sampling our own not-yet-updated
  enable view left such a register disabled forever — a converted PC clocked that way froze at
  power-on. Pins on *other* nets are untouched, so per-path behaviour elsewhere is unchanged.
- Inertial gates: an input change reschedules the pending commit; if the recomputed
  outputs equal the already-scheduled ones, the commit keeps its original time (no defer).
- Setup/hold boundaries: a change `d` is a **setup** violation iff
  `edge − t_setup < d ≤ edge`; a **hold** violation iff `edge ≤ d < edge + t_hold`.
  Violations are warnings; the latch still happens, deterministically. RAM tracks `din`,
  `addr`, and `we`.
- Engine caps (§11 backstops): event storms halt at 1M events/cycle (`Oscillation`,
  also the boot-settle quiescence cap). These bound corrupt/pathological inputs, not
  students.

**Named access.** Autograder/watch-visible components (`mem.ram/rom`, `mem.register`,
`wiring.probe` with a `name`) are addressed by hierarchical name: the plain name at root,
`instance/.../name` when nested (docs/autograder.md §7). Their wire-facing `comp_id`s are
document-order indices within the defining circuit (contract v1.2).

**Reporting pointers.** Exit-code taxonomy, assertion grammar, JSON test-spec, snapshot
schema, and the `est_time`/`errors` report fields: docs/autograder.md.

## 10. JSON Schema

Structural schema (Draft 2020-12). Per-type `attrs` constraints are normative in §4's table;
the schema constrains common shapes only.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://circuitsim-plus-plus/schema/csx-v13.json",
  "title": "CircuitSim++ .csx v13",
  "type": "object",
  "additionalProperties": false,
  "required": ["format", "version", "name", "settings", "circuits"],
  "properties": {
    "format": { "const": "circuitsim-plus-plus" },
    "version": { "const": 13 },
    "name": { "type": "string" },
    "notice": { "type": "string" },
    "signature": {
      "type": "object",
      "additionalProperties": false,
      "required": ["algo", "digest"],
      "properties": {
        "algo": { "const": "sha256" },
        "digest": { "type": "string", "pattern": "^[0-9a-f]{0,64}$" }
      }
    },
    "settings": {
      "type": "object",
      "additionalProperties": false,
      "required": ["clockHz", "delayTable"],
      "properties": {
        "clockHz": { "type": "integer", "minimum": 0 },
        "delayTable": { "type": "string" }
      }
    },
    "circuits": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["name"],
        "properties": {
          "name": { "type": "string" },
          "components": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "required": ["id", "type", "pos"],
              "properties": {
                "id": { "type": "string" },
                "type": { "type": "string" },
                "pos": {
                  "type": "array",
                  "prefixItems": [{ "type": "integer" }, { "type": "integer" }],
                  "minItems": 2,
                  "maxItems": 2
                },
                "rot": { "enum": ["N", "E", "S", "W"], "default": "E" },
                "name": { "type": "string", "default": "" },
                "namePos": { "enum": ["N", "E", "S", "W"] },
                "attrs": { "type": "object", "default": {} }
              }
            }
          },
          "wires": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "required": ["a", "b"],
              "properties": {
                "a": { "$ref": "#/$defs/endpoint" },
                "b": { "$ref": "#/$defs/endpoint" },
                "points": {
                  "type": "array",
                  "default": [],
                  "items": {
                    "type": "array",
                    "prefixItems": [{ "type": "number" }, { "type": "number" }],
                    "minItems": 2,
                    "maxItems": 2
                  }
                },
                "midpoints": {
                  "type": "array",
                  "default": [],
                  "items": {
                    "type": "array",
                    "prefixItems": [{ "type": "number" }, { "type": "number" }],
                    "minItems": 2,
                    "maxItems": 2
                  }
                },
                "flip": { "type": "boolean", "default": false }
              }
            }
          }
        }
      }
    }
  },
  "$defs": {
    "endpoint": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["comp", "pin"],
          "properties": {
            "comp": { "type": "string" },
            "pin": { "type": "string" }
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["join"],
          "properties": {
            "join": {
              "type": "object",
              "additionalProperties": false,
              "required": ["wire", "segment"],
              "properties": {
                "wire": { "type": "integer", "minimum": 0 },
                "segment": { "type": "integer", "minimum": 0 }
              }
            }
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["free"],
          "properties": {
            "free": {
              "type": "array",
              "minItems": 2,
              "maxItems": 2,
              "items": { "type": "number" }
            }
          }
        }
      ]
    }
  }
}
```
