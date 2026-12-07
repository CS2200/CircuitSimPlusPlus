# History-in-one-file — prototype and profiling

> **Status: research prototype, not wired into the app.** The production file
> format and IPC are unchanged. This document records the experiment behind
> `frontend/src/model/historyFile.ts`, `historyScenarios.ts`, and the
> `profile:history` suite.

## TL;DR

A base snapshot plus compact state-to-state patches, zstd-compressed into one
file, is practical:

- **24,498 undo states** on an 800-component / 663-wire project: **1.30 MiB**
  compressed, **56 B/state**, about **9.6×** the current `.csx`.
- A typical 4,105-state project: **180 KiB**, **45 B/state**, about **7×** the
  current document.
- A 1,644-state small project: **67 KiB**, **42 B/state**, about **2.2×** the
  current document.
- Full snapshots for the long run would be **2.70 GiB raw** (~385 MiB gzipped);
  the patch journal is roughly **296× smaller compressed**.
- Diffing a commit costs **0.04–0.11 ms** on small projects and **3.1 ms** at
  800 components / 663 wires. That is fine **once per undo step**, not once per
  pointer-move frame.
- Opening the file can be a few milliseconds if the current document lives in
  its own block; parsing the whole 18.6 MiB timeline is only needed when the
  history view opens.

**Recommendation:** build this as a new container/format version, append-only,
with the current document block plus zstd-compressed history blocks; commit at
undo-step boundaries (already what the editor coalesces), not at every
`exec`/mouse move. Use keyframes every ~250 states. 1.3 MiB for 25k states is
small enough that infinite history is not a storage problem.

---

## What was built

| file                                        | role                                                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------- |
| `frontend/src/model/historyFile.ts`         | schema-aware document diff/patch, journal, replay, keyframes                  |
| `frontend/src/model/historyScenarios.ts`    | deterministic “confused student” generator driving the real `CircuitDocument` |
| `frontend/src/model/historyFile.test.ts`    | unit tests for patches, branches, undo/redo, reconstruction                   |
| `frontend/src/model/historyProfile.test.ts` | size/performance profiling suite                                              |
| `frontend/scripts/history-profile.mjs`      | runner that enables the suite                                                 |

Run:

```sh
npm run profile:history                 # two standard scenarios
HISTORY_PROFILE=full npm run profile:history
```

The normal unit suite skips the profiler.

### The patch format

Each state is stored as a patch against its parent, not a full document:

```
journal = {
  format: "csx-history",
  version: 1,
  base: <document>,
  states: [{ id, at, label, parent, patch }],
  events: [{ at, kind: "commit"|"undo"|"redo", label, state }],
  head: <state id>,
  keyframes?: [{ state, document }],
}
```

The patch is schema-aware:

- circuits, components and wires are diffed as arrays;
- an unchanged run is stored as a count (`["=", n]`);
- a changed run stores only changed fields (`["~", [{ pos: [...] }]]`);
- inserts/deletes are counts or the new items (`["+", [...]]`, `["-", n]`);
- components match by `id`, wires by their two endpoints, so a moved part or a
  rerouted wire does not rewrite every sibling;
- undo/redo are **event records** that move the head; they never duplicate
  document content.

This is intentionally not RFC 6902 JSON Patch. Generic JSON Patch is noisy for
arrays: a single inserted wire shifts every later path. The schema-aware array
diff keeps unchanged runs implicit and makes a drag a `pos` field plus a few
`points` fields.

---

## Measurements

This machine is an Arch Linux laptop in the same hardware class as the target
Windows machines. Node 22, zstd 1.5.7, zstd level 12 for file sizes below.
Timings are single-run and include profiler bookkeeping; treat them as
orders of magnitude, not exact benchmarks.

### Realistic scenarios

| scenario       |  steps | undo states | final `.csx` | timeline JSON |     zstd file | B/state | diff/commit | full snapshots (raw → gzip est.) |
| -------------- | -----: | ----------: | -----------: | ------------: | ------------: | ------: | ----------: | -------------------------------: |
| steady-student |  2,000 |       1,644 |     29.8 KiB |       566 KiB |  **66.8 KiB** |      42 |     0.08 ms |               21.5 MiB → 337 KiB |
| undo-heavy     |  5,000 |       4,105 |     25.7 KiB |      1.56 MiB | **180.1 KiB** |      45 |     0.11 ms |              80.9 MiB → 1.61 MiB |
| long-project   | 30,000 |      24,498 |    138.3 KiB |      18.6 MiB |  **1.30 MiB** |      56 |     3.19 ms |               2.70 GiB → 385 MiB |

The “full snapshots” column is the alternative where every undo state is stored
as a complete document. It is estimated by sampling states and scaling; it is
not the file we propose.

The long run used 250-state keyframes. Without keyframes the same state set
compressed to about **1.02 MiB** zstd, but reconstructing old states would
replay thousands of patches. In the small controlled comparison the no-keyframe
file was 34.9 KiB and reconstructing 110 sampled states took 40 ms; at 100-state
keyframes it was 38.9 KiB and 6.4 ms. For the long run, the generated
250-keyframe file reconstructed 102 sampled states in **91 ms**.

### Keyframe trade-off

Keyframes cost little compressed space — roughly 10–30% in these runs — and turn
history browsing from “replay the whole file” into “replay at most 250
patches”. Use **250** for an interactive version-history view; 1,000 is
acceptable if storage matters more.

### Opening and encoding

- Whole-journal encode: 5–120 ms depending on size.
- Whole-journal JSON parse: 5 ms (2k states) to **234 ms** (25k states, 18.6 MiB
  JSON).
- A separate current-document block is **2.6–4.9 KiB compressed** for the small
  scenarios and opens in **2.5–3.3 ms**. For the long scenario the current
  document is 138 KiB raw; its block is **19.5 KiB compressed** and opens in
  **6.6 ms**.
- This is why the production format should not parse the whole timeline at
  startup. The history view can lazily decode history blocks.

### Compression

Long run, same 18.6 MiB JSON: **zstd 1.30 MiB**, **brotli 1.29 MiB**,
**gzip 2.64 MiB**. Brotli is slightly smaller but slower to encode; zstd is the
better interactive default and is easy to call from Rust. A per-block zstd
stream (append-friendly) was **1.42 MiB**, close to the whole-file number.

---

## Proposed production format

A single append-only container is better than a giant JSON object. Sketch:

```
┌──────────────────────────────────────────────────────────────┐
│ magic "CSXH" | version | flags | header length              │
│ header: head state, current-block offset, last-index offset, │
│         keyframe interval, hash-chain head                   │
├──────────────────────────────────────────────────────────────┤
│ current document snapshot (zstd)   ← open reads only this    │
├──────────────────────────────────────────────────────────────┤
│ history block 0 (zstd: 64–256 state patches + events)        │
│ history block 1 (zstd)                                        │
│ keyframe blocks (zstd full snapshots, every ~250 states)     │
│ ...                                                           │
├──────────────────────────────────────────────────────────────┤
│ index block (zstd): block offsets, state→block, labels/times  │
│ footer: index offset/len, checksum                            │
└──────────────────────────────────────────────────────────────┘
```

- **Append** a new history block per undo-step burst; update a small footer
  pointer with an atomic write. No whole-file rewrite per edit.
- **Open** reads the header and current snapshot; history loads on demand.
- **Crash safety:** frame length + checksum; a torn tail is ignored, and the
  previous current/history block remains readable.
- **Keyframes** every ~250 states make timeline scrubbing cheap.
- **Current snapshot** may be rebuilt from history if the file is truncated; it
  is a cache, not the only copy of the document.
- A normal `.csx` remains a valid single JSON document for older tools; the
  container is the new editor format (a format-version bump or a new extension
  with `.csx` magic detection). A sidecar file was rejected because it is not
  one file and can be lost/forged independently.

### What the engine/autograder need

The engine's `Document` uses `deny_unknown_fields`, so a history field cannot
be slipped into v13 `.csx`. A new format version (or a container whose extracted
snapshot is validated as today) is required. The autograder/transpiler need to
accept the container, extract the current document, and pass the history to
provenance checks. This is a real format change, not a frontend-only feature.

### Undo/redo integration

- Capture at **undo-step boundaries**. The editor already coalesces a drag into
  one command via `coalesceKey`; the history recorder should receive the final
  state of that command, not every `exec`.
- If the history recorder runs on every `exec`, expose `coalesceKey` and merge
  the new patch into the previous state, exactly as `UndoHistory` merges
  `SnapshotCmd`s.
- Record `undo`/`redo` as events that move the head. Keep abandoned redo states
  in the file for audit (they stay reconstructible) even though the editor’s
  redo stack follows normal branch semantics.
- Do the diff and compression off the interaction path (worker or Rust
  backend). 3 ms/commit is acceptable for one commit per gesture; it is not
  acceptable for 60 commits/second during a drag.

---

## Cheating / provenance

The journal is the provenance record: timestamps, labels, undo/redo events and
the full set of states. A file with no history, one giant paste, or an
implausible burst is a **flag for a conversation**, not proof. The current file
signature has no secret key, so a determined student can forge or strip it.
Options:

- chain state hashes (`H(prevHash || patch || metadata)`) and store a rolling
  head in the footer; this detects accidental corruption and casual edits;
- compare the first/last timestamps and event count against the submission
  window;
- show staff a timeline/diff view with labeled actions;
- disclose that history is local until submission and is used as an editing aid.

Do not present it as tamper-proof. It is a deterrent-grade provenance record,
matching DESIGN.md §10’s “no keystroke/mouse tracking; nothing leaves the
machine until submission” stance.

---

## Risks / open questions

- **Format compatibility.** v13 `.csx` rejects unknown fields; a container is a
  new format. Decide `.csx` v14 vs a new extension before implementing.
- **Startup cost.** Parse the current block, not the whole history. The prototype
  proves the size is fine; the container is what keeps open fast.
- **Memory.** The prototype’s recorder keeps one state document per commit for
  diffing. The production recorder should keep only the current document (plus
  the editor’s existing undo stack) and reconstruct ancestors on demand.
- **Undo-stack alignment.** A command that changes nothing has no patch. The
  real recorder must either skip it on both sides (document and journal) or the
  document layer must stop creating no-op commands; otherwise an undo could pop
  a real journal state for a no-op command.
- **Windows performance.** Expect roughly 1.5–2× this laptop for JS diffing.
  Prefer Rust for production; the algorithm is already pure JSON.
- **File corruption/tail loss.** Append-only frames + checksums are required;
  atomic whole-file rewrites would erase history if interrupted.
- **Git noise.** A history file is not hand-mergeable. `.csx` is already a
  generated format; students should not merge it. The binary container is not
  text-diff-friendly, but the current file is not either.
- **Quota / pathological histories.** At 56 B/state, 100k states ≈ 5.6 MiB,
  1M states ≈ 56 MiB. A hard safety cap (or compaction warning) is cheap; no
  normal student will reach it.

## Research notes

- Patch-based undo/redo for large JSON state: `mutativejs/travels` (RFC 6902
  patches, persistence) — the same shape as this prototype, but it stores all
  patches in memory and does not solve the single-file container.
- `jsondiffpatch` — array diffs with LCS; validates the need for array-aware
  patches, but RFC 6902 paths are noisier for the wire array’s index identity.
- zstd/brotli measurements above. zstd is the practical choice for streaming
  append blocks and Rust/Tauri; brotli is slightly smaller but slower.
- DESIGN.md §10 already chose a coarse provenance journal that doubles as
  undo-history data; this prototype is a concrete storage format for that
  decision.

## Next steps

1. Decide the container extension/version and update the engine, transpiler and
   autograder to read it.
2. Move the diff/patch code to Rust (or a worker) and append blocks from the
   backend on undo-step boundaries.
3. Add the current-document block and lazy history index; benchmark open with a
   real 100k-state file.
4. Wire the version-history UI to the timeline/events and add a staff provenance
   view.
5. Only then remove the local history/recovery cache; keep a compatibility
   fallback for old `.csx` files.

## Reproduction

```sh
cd frontend
npm run profile:history
HISTORY_PROFILE=full npm run profile:history
```

The profiler writes a demo container to the system temp directory and verifies
sampled states reconstruct to the exact document.
