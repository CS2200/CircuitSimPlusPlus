# Autograder Interface — `csim` CLI (normative)

**Status:** Implemented by `crates/cli` + `crates/core/src/autograde.rs` (BACKEND.md tasks
B9/B10; contract v1.2). Where this file and `DESIGN.md` §8 disagree, `DESIGN.md` wins (route
corrections through the human). This document is the normative realization of the §8 contract:
exit codes, the assertion language, the JSON test-spec, the snapshot format, named-component
addressing, and memory preloading + sandboxing.

## 1. Subcommands

```bash
csim run submission.csx [--load name=file]... [--cycles N] [--timeout 60s] [--rss-cap-mb M]
    [--assert "..."]... [--spec spec.json] [--baseline-est-time N]
    [--expect-halt] [--pause-on-breakpoints] [--pause-on-unknown] [--compat] [--stop when:name[:n]] [--paths K]
    [--trace-hash] [--allow-outside-autoload] [--json report.json]
csim validate file.csx
csim timing file.csx [--paths K] [--cycles N] [--json out.json]
csim snapshot file.csx --out state.json [--cycles N]
csim resume state.json [--cycles N] [--json out.json]
csim nets file.csx [--pin id.pin] [--comp id] [--label name] [--cycles N] [--compat]
```

- `run` — the grading flow: load → preload memories → run under limits → assertions →
  JSON report + exit code. The delay-aware engine (DTA) is the only engine.
- `validate` — full load check: parse, document validation, **and netlist build** (a
  bitsize-mismatch net fails validation too, F8). Prints
  `{ "ok": bool, "errors": [LoadError], "named": [string] }` — `named` is the
  autograder-visible component list (`NamedComponent.name`), so a caller can resolve
  register/probe names without a second launch; exit 0 or 6.
  Every CLI path uses the **strict** loader. The editor's lenient loader
  (`load_document_for_editor`, which repairs self-joins and drops invalid
  components/wires) is deliberately not used for grading: a broken submission must be
  reported, never silently repaired.
- `timing` — **observed (DTA) timing** (F9): runs the grading engine for `--cycles` cycles
  (default **1000**; 0 disables) and reports `dta.{cycles, t_obs, est_time, top_paths}`. The
  informational structural bound (`--sta`, `t_sta`, `sta_paths`, `sta_note`) is **gone** —
  retired with the derived clock (`docs/derived-clock.md`).
- `snapshot`/`resume` — savestates, §5.
- `nets` — a **conversion-debugging aid**, not part of grading: dump the engine's own view
  of the nets — id, width, resolved value, and the pins it merged as drivers and sinks.
  `--pin id.pin` narrows to one net, `--comp id` dumps one component's class/pins/views, and
  `--label name` finds the net a `wiring.tunnel` label sits on (how a bus is identified); `--compat`
  applies the CE floating-`Z` rules.

## 2. Exit codes (§8.2)

| code | meaning                                                                                                                                 |
| ---: | --------------------------------------------------------------------------------------------------------------------------------------- |
|    0 | all assertions passed                                                                                                                   |
|    1 | assertion failure (also: contention or other abnormal halts without their own code)                                                     |
|    2 | cycle limit: the budget was consumed while `expect_halt` was set                                                                        |
|    3 | timeout / RSS guard tripped (`halt_reason` `"timeout"` / `"resource-limit"`)                                                            |
|    4 | oscillation halt                                                                                                                        |
|    5 | floating-read halt                                                                                                                      |
|    6 | malformed file (parse/validation/netlist/preload errors)                                                                                |
|   64 | CLI usage error (bad flags, unreadable spec, unknown assertion target/memory/poke pin — a _configuration_ error, not a grading outcome) |

Precedence: **6 → engine halt (4/5/1) → 3 → 2 → 1 → 0**. A run that consumes its cycle budget
_without_ halting is the course's normal model (run N cycles, check state); exit 2 is reserved
for specs that explicitly declare `expect_halt` (the design was supposed to stop on its own).

## 3. The JSON report (§8.2)

Every simulation-derived field is bit-identical across runs and machines (§4.6);
`wall_time_ms` and `peak_rss_bytes` are telemetry and vary by machine.

| field                            | meaning                                                                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cycles`                         | rising edges executed                                                                                                                               |
| `halt_reason`                    | `"completed" \| "cycle-limit" \| "oscillation" \| "floating-read" \| "contention" \| "breakpoint" \| "error" \| "timeout" \| "resource-limit" \| "malformed-file" \| "stop"` — `"breakpoint"` only with `pause_on_breakpoints`, since a graded run ignores them by default (§1) |
| `halt_details`                   | `comp <id> pin "<pin>": <message>` when attributable (root-sheet document-order id; see `docs/ipc.md` §3's `sim_halted`), else a plain message      |
| `t_obs`                          | the derived period, ns: the max rise-to-rise interval (`docs/derived-clock.md` §3)                                                                                                              |
| `est_time`                       | `cycles × t_obs`, saturating                                                                                                                        |
| `speedup_vs_baseline`            | `baseline_est_time / est_time`; `null` without a baseline or when `est_time == 0`                                                                   |
| `assertions`                     | per-assertion `{ assertion, passed, actual, expected }`                                                                                             |
| `top_paths`                      | observed critical paths: `[{ circuit, comps: [comp_id], delay_ns }]`; a path crossing circuit boundaries is split into consecutive per-circuit runs |
| `delay_table`                    | table provenance, e.g. `"mips-r2000-2um-v1 (DRAFT)"`                                                                                                 |
| `trace_hash`                     | A word-wise FNV-style hash over the applied event stream (the §4.6 determinism tripwire). **`null` unless `--trace-hash`/`GradeConfig::trace_hash` is set**: it costs ~12% of a run and nothing checks it during grading, so a graded run omits it (the golden suite always computes it). With the flag on: time/seq/ids and each value's raw width + mask limbs are folded one 64-bit word at a time, never as rendered hex or byte-by-byte — see `Value::fold_words`. The digest is an engine-internal fingerprint (re-blessed whenever an intentional engine change moves it), not a cross-version contract; use it to audit determinism (run twice, compare the field). |
| `clock_glitches`                 | clocked parts whose `clk` pin was driven **more than once inside one instant**, `[{cycle, component}]`. Omitted when empty. A *diagnostic* for this engine's one structural difference from CircuitSim CE, which coalesces a round; the engine takes one edge per instant from the level the instant entered with (`docs/derived-clock.md` §11/§12) |
| `net_width_mismatches`           | nets where a driver committed a value whose width is not the net's, `[{cycle, net, component, value_width, net_width}]`. Omitted when empty. The value is **fitted** to the pin (CE resizes: `new WireValue(value, bitSize)`) and reported — it used to `panic!` the merge and yield `no run report` (`docs/bugs-archive.md`) |
| `rubric_full_credit`             | `est_time < rubric_full_credit_below` when a threshold was given, else `null`                                                                       |
| `errors`                         | the load/validation `[LoadError]` list when `halt_reason` is `"malformed-file"`; empty otherwise (F10: one malformed-file JSON shape everywhere)    |
| `peak_rss_bytes`, `wall_time_ms` | telemetry                                                                                                                                           |

## 4. Assertion language

```text
assertion := probe-expr | mem-expr
probe-expr := "probe(" "'" name "'" ")" cmp literal     # named probe OR register value
mem-expr   := "mem(" "'" name "'" ")" "[" literal "]" cmp literal
cmp        := "==" | "!=" | "<" | "<=" | ">" | ">="
literal    := "0x" hex+ | "0X" hex+ | "0b" bin+ | "0B" bin+ | dec+
name       := any characters except "'"
```

Whitespace is insignificant between tokens. A compared value containing `X`/`Z` bits never
equals a literal — the assertion fails and the masks are shown (§4.1: X is not a number).
Unknown names, wrong kinds (`probe()` on a memory, `mem()` on a probe), and malformed syntax
are **configuration errors** (exit 64), not grading outcomes.

## 5. Test-spec file (§8.3, JSON)

`--spec file.json` replaces long flag lists; CLI flags override spec fields. Unknown fields
are rejected. Relative load paths resolve against the **spec file's directory** (§11).

```jsonc
{
  "cycles": 500000, // → run limit
  "timeout_ms": 60000,
  "rss_cap_bytes": 268435456,
  "baseline_est_time": 100000,
  "expect_halt": false, // with "stop", means "one of them must hold"
  // Pause controls. Both default off: a graded run carries on past an unknown read (the X
  // shows up in the assertion results) and ignores `debug.breakpoint`s (§8.1).
  "pause_on_unknown": false, // pause when a component reads a value the model called X
  "pause_on_breakpoints": false, // pause at `debug.breakpoint`s
  // §8.4 stop conditions: run until one holds instead of for a fixed count. `cycles` then
  // *is* the cycle count to completion, and the report's `stop` names which held and when.
  "stop": [
    { "when": "stable", "name": "PC-IF", "cycles": 100 }, // PC unchanged for 100 boundaries
    { "when": "changes", "name": "PC-IF", "count": 10000 }, // …or it ran 10000 instructions
    { "when": "reaches", "name": "isHalt", "value": "1" }, // the pin becomes 1
  ],
  "top_paths": 10,
  "rubric_full_credit_below": 90000, // §8.3 rubric hook
  "loads": [{ "memory": "imem", "file": "program.hex" }],
  "pokes": [{ "target": "reset_pin", "value": "0x1", "at": 0 }], // value: §4 literal syntax; at: ns
  "assertions": ["probe('result') == 0x2A"],
}
```

The same conditions from the command line, repeatable — `--stop WHEN:NAME[:ARG]`:

```sh
csim run submission.csx --cycles 50000 --stop stable:PC-IF:100 \
  --assert "probe('c24/c29/$v0') == 0x100"
```

`WHEN` is `stable` (then `CYCLES`), `changes` (then a `COUNT`), `reaches` or `is` (then a
`VALUE` in §4's literal syntax). `NAME` may be a unique `/`-suffix of a name rather than the
full path, since a design names its own registers while an assertion is written from outside.
`stable` and `changes` are the two halves of CS 2200's CPU rule: PC unchanged for 100
boundaries is `MAX_CYCLES_PER_INSTR`, PC changed 10,000 times is `MAX_INSTR_COUNT`.

## 6. Snapshot files (`csim snapshot` / `csim resume`)

Self-contained JSON — the circuit travels with the state:

```jsonc
{
  "format": "csim-snapshot",
  "version": 3,
  "cycles_run": 500,
  "circuit": {/* the full .csx document */},
  "state": {/* delay-engine snapshot format version 7 */},
}
```

`resume` re-validates the embedded circuit **fully** (parse shape, document validation,
netlist build, delay-table resolution) before restoring — a hand-corrupted snapshot is a
clean exit-6 error, never a panic (§11, F2). Engine-state blobs are versioned by the engine
(`state.version`); a mismatched version or shape is a clean error. Snapshots are
same-build artifacts: restoring across engine-semantics changes is rejected by the
version/shape checks.

## 7. Named-component addressing (§8.2)

Any `mem.ram`/`mem.rom`/`mem.register`/`wiring.probe` with a `name` is addressable. Names
are unique per circuit; nested instances are addressed by **hierarchical name** — the plain
name at root level, `instance/.../name` when nested (F12; instance _ids_ from the document
guarantee uniqueness):

```bash
csim run cpu.csx --load imem=prog.hex            # root-level imem
csim run soc.csx --load u1/imem=prog.hex         # imem inside subcircuit instance u1
--assert "probe('u2/alu/result') == 0x2A"        # nested probe
```

## 8. Memory preloading: `--load` vs `autoload`, and the sandbox (§11)

- **`attrs.autoload`** (in the `.csx`): the image is loaded at startup **and on every
  reset** (DESIGN §5.2, G6). Paths resolve relative to the **circuit file's directory** and
  must stay inside its directory tree — a submission can't read the grader's filesystem.
  `--allow-outside-autoload` relaxes this. Autoloads are discovered by hierarchical name
  (§7), so memories inside subcircuit instances autoload correctly.
  A memory that is not preloaded **powers on `X`**, not 0 (docs/format-v2.md §9): real RAM
  has no defined power-on contents, so an assertion over a word nobody initialized now
  _fails_ rather than passing on a zero, and a trace over one carries `X`. Preload a memory
  (or have the circuit write it) when a task expects defined contents — which is also the
  check that catches a submission that reads storage it never set up.

- **`--load name=file`** (CLI): a one-shot preload for the grading run, addressed by
  hierarchical name; an explicit `--load` **overrides** the same memory's `autoload` attr.
  `--load` paths are TA-controlled and resolve against the current directory (not sandboxed).

Image files are `rle-hex-v1` (docs/format-v2.md §7), bounded by the memory's depth. A word
wider than the memory's bitsize, an image longer than the depth, and an oversized poke value
are **clean errors** (exit 64 configuration / exit 6 malformed), never panics (§11, F1/F3/F5).
A memory whose `depth` attr is omitted uses the documented default (256, docs/format-v2.md
§4).
