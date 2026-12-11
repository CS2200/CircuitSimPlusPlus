# History-in-one-file — prototype and profiling

> **Status: historical research measurements; the container shipped.** This
> document records the experiment behind the binary history container and the
> `profile:history` suite. The live format is specified in
> [`format-history.md`](format-history.md) and shipped in 0.6.0; the remaining
> rollout plan is [`history-file-plan.md`](history-file-plan.md).

## TL;DR

A base snapshot plus compact state-to-state patches, zstd-compressed into one
file, is practical:

- **24,498 undo states** on an 800-component / 663-wire project: **1.29 MiB**
  compressed, **55 B/state**, about **9.6×** the current `.csx`.
- A typical 4,105-state project: **178.5 KiB**, **45 B/state**, about **7×** the
  current document.
- A 1,644-state small project: **65.7 KiB**, **41 B/state**, about **2.2×** the
  current document.
- Full snapshots for the long run would be **2.70 GiB raw** (~385 MiB gzipped);
  the patch journal is roughly **296× smaller compressed**.
- Diffing a commit costs **0.04–0.11 ms** on small projects and **3.1 ms** at
  800 components / 663 wires. That is fine **once per undo step**, not once per
  pointer-move frame.
- Opening the file can be a few milliseconds if the current document lives in
  its own block; parsing the whole 17.9 MiB timeline is only needed when the
  history view opens.

**Recommendation:** build this as a new container/format version, append-only,
with a **schema-specific binary journal** and the current document block;
compress blocks with zstd. Commit at undo-step boundaries (already what the
editor coalesces), not at every `exec`/mouse move. Use **session-aware
keyframes**: keyframe when work resumes after a ~20 minute gap or after at most
500 undo steps. 0.9–1.3 MiB for 25k states is small enough that infinite history
is not a storage problem.

A schema-specific binary format **is** worth it. It drops the raw journal from
19.48 MB to **4.02 MB** and, after zstd-12, from 1.30 MiB to **0.93 MiB**; with
LZMA2 it reaches **0.77 MiB**. Generic MessagePack/CBOR do not: they save little
after compression because they still carry generic shape and keys. zstd remains
the best interactive codec; LZMA2/brotli are the smaller background/archive
options.

---

## What was built

| file                                        | role                                                                                                  |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `frontend/src/model/historyFile.ts`         | schema-aware document diff/patch, journal, replay, keyframes                                          |
| `frontend/src/model/historyBinary.ts`       | prototype schema-specific binary codec (fixed fields, varints, string table)                          |
| `frontend/src/model/historyBinary.test.ts`  | round-trip tests for patches, events and keyframes                                                    |
| `crates/core/src/history.rs`                | Rust implementation of the saving path: diff/apply/reconstruct, binary codec, zstd one-file container |
| `crates/core/examples/history_bench.rs`     | Rust release benchmark for the saving path                                                            |
| `frontend/src/model/historyScenarios.ts`    | deterministic “confused student” generator driving the real `CircuitDocument`                         |
| `frontend/src/model/historyFile.test.ts`    | unit tests for patches, branches, undo/redo, reconstruction                                           |
| `frontend/src/model/historyProfile.test.ts` | size/performance profiling suite                                                                      |
| `frontend/scripts/history-profile.mjs`      | runner that enables the suite                                                                         |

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

### Rust production port

The hard part has moved into `crates/core/src/history.rs`:

- `diff_document` / `apply_document_patch` and `reconstruct`;
- `HistoryRecorder` with one state per commit, undo/redo branching, session
  events, and depth/time/session/max-state keyframe policy;
- schema-specific `encode_binary` / `decode_binary` (same field layout, varints,
  numeric component ids and shared string table);
- `encode_file` / `decode_file` (magic + version + raw length + zstd);
- zstd compression at level 12, with a `zstdmt` multi-worker encoder and
  brotli/LZMA2 left as future modes;
- four unit tests for diff/apply, array insertion/deletion, recorder/keyframes,
  and binary/file round-trip including events and keyframes;
- thirteen integration edge tests covering empty archives, every event kind,
  migration metadata, Unicode/control strings, non-canonical and duplicate ids,
  reordered arrays, duplicate wire endpoints, join/free endpoints, fractional
  geometry, deep attrs with i64/u64 bounds, LCS fallback on 1,200 components,
  keyframe boundaries, branch redo, and every truncation/corrupt-header case.

A release-mode example builds an 800-component / 663-wire document and records
24,001 states (`cargo run --release -p csim-core --example history_bench`):

```text
states=24001 · record ≈20.9 s · diff=0.69 ms/state
json=17.01 MiB · raw=3.63 MiB · file=0.561 MiB
json_enc=29 ms · json_parse=105 ms
binary_enc=70 ms · binary_dec=39 ms
file_enc=167 ms · file_enc(4 zstd workers)=168 ms · file_dec=45 ms
```

This is a synthetic document (no attrs/strings), so its file size is not directly
comparable to the realistic 0.93 MiB above. Timings are from an idle machine;
ratios are more stable than absolute numbers.

- Rust **binary decode 39 ms vs JSON parse 105 ms** — about **2.7× faster**;
  versus the JS harness (~133–150 ms binary decode) Rust is **3.4–3.8× faster**.
- The first Rust encoder was ~397 ms because it built the string table through
  `serde_json::to_value` (serializing the whole journal into a `Value` tree).
  Manual typed traversal cut encoding to **~70 ms** — about **5.6× faster** — with
  no format change and no size bloat.
- Binary encode is now about **1.8×** decode, and the full zstd file encode is
  ~167 ms. That is comfortably background-save territory; the per-state diff
  (0.69 ms) is still the larger save-side cost.
- zstd `multithread` (4 workers) made no material difference at this payload
  size (167 vs 168 ms), so it stays optional.

A 100,000-state run on the same 800-component / 663-wire document
(`cargo run --release -p csim-core --example history_bench -- 100000`):

```text
json=70.65 MiB · raw=15.25 MiB · file=2.421 MiB
diff=0.92 ms/state
json_parse=1387 ms
binary_enc=746 ms · binary_dec=328 ms
file_enc=1447 ms · file_dec=500 ms
```

That is a synthetic no-attrs document; a realistic 100k-state history at the
measured ~56 B/state would be roughly 5.6 MiB. The file grows linearly and stays
small, while encode/decode remain background-save/load costs. Binary decode is
still ~4× faster than JSON parse at this size.

Why not SIMD? The encoder is a branchy byte/varint/string stream, not a
vector-friendly array pass. The expensive part was constructing a full JSON
`Value` tree to discover strings; replacing it with a direct schema traversal
was the 5× win. SIMD would not touch the remaining hash-table/string work.
Parallel state encoding is possible (states are independent once the string
table is built), but encode is already background-sized and would add
thread/merge complexity for little gain. We did not need the 1–5% bloat trade:
the faster encoder is also the smaller one.

Production still needs Tauri command wiring and the append/compaction file
writer around this module; the recorder and keyframe policy are now in Rust.

### Metadata and the event log

The Rust journal has two extension points:

- `HistoryJournal.metadata: Option<Map<String, Json>>` — arbitrary file-level
  metadata (the standing AI notice, normalized provenance, import notes). It is
  stored outside the document, so it never affects `.csx` semantics.
- `HistoryEvent.meta: Option<Map<String, Json>>` plus `EventKind::Migration` —
  arbitrary per-event details. The old-JSON-to-binary conversion is recorded as
  a `Migration` event (`"v13 JSON -> history binary v2"` with source/target
  metadata) even if the viewer does not display it.

`HistoryRecorder::record_event` can add future provenance events (open/close,
import/export, staff annotations, migration) at the current head. The binary
schema version is bumped to **2** for these fields; the file container version
remains 1. Other options (format conversion, compaction) should be events too,
not silent mutations.

JSON is **not** a production export. Keep a debug-only JSON conversion (the
existing `serde_json` path/tests are useful for inspecting a journal); the live
file is binary.

The renderer still carries the TypeScript harness for profiling and for the
scenario generator; production saving must call the Rust module. The codec is
not yet exposed as a Tauri command or wired into Save, deliberately.

`zstd-sys` builds bundled C, so the static musl CLI needs `musl-gcc`
(`musl-tools` on Ubuntu) and `CC_x86_64_unknown_linux_musl=musl-gcc`; the musl
and release workflows install/configure it.

---

## Measurements

This machine is an Arch Linux laptop in the same hardware class as the target
Windows machines. Node 22, zstd 1.5.7, zstd level 12 for file sizes below.
Timings are single-run and include profiler bookkeeping; treat them as
orders of magnitude, not exact benchmarks.

### Realistic scenarios

| scenario       |  steps | undo states | final `.csx` | timeline JSON |     zstd file | B/state | diff/commit | full snapshots (raw → gzip est.) |
| -------------- | -----: | ----------: | -----------: | ------------: | ------------: | ------: | ----------: | -------------------------------: |
| steady-student |  2,000 |       1,644 |     29.8 KiB |       548 KiB |  **65.7 KiB** |      41 |     0.06 ms |               21.5 MiB → 337 KiB |
| undo-heavy     |  5,000 |       4,105 |     25.7 KiB |      1.52 MiB | **178.5 KiB** |      45 |     0.09 ms |              80.9 MiB → 1.61 MiB |
| long-project   | 30,000 |      24,498 |    138.3 KiB |      17.9 MiB |  **1.29 MiB** |      55 |     3.10 ms |               2.70 GiB → 385 MiB |

The custom binary encoder on the same scenarios:

| scenario       | JSON + zstd | binary raw | binary + zstd |
| -------------- | ----------: | ---------: | ------------: |
| steady-student |    65.7 KiB |  120.5 KiB |  **51.5 KiB** |
| undo-heavy     |   178.5 KiB |  356.3 KiB | **138.9 KiB** |
| long-project   |    1.29 MiB |   3.89 MiB | **948.9 KiB** |

The “full snapshots” column is the alternative where every undo state is stored
as a complete document. It is estimated by sampling states and scaling; it is
not the file we propose.

The long run used depth-250 keyframes. Without keyframes the same state set
compressed to about **1.02 MiB** zstd, but reconstructing old states would
replay thousands of patches. In the small controlled comparison the no-keyframe
file was 34.9 KiB and reconstructing 110 sampled states took 40 ms; at depth-100
keyframes it was 38.9 KiB and 6.4 ms.

### Session-aware keyframes

Fixed “every N states” keyframes are easy but not memorable. A better rule is:
**keyframe when the student comes back after a real break**, with a hard
upper bound so a single marathon session still has bounded replay cost.

Measured against the dumped long journal (24,498 states; rebuild of 60 sampled
states; zstd-12):

| policy                          | keyframes |          zstd | reconstruct 60 states |
| ------------------------------- | --------: | ------------: | --------------------: |
| depth every 100                 |       217 |     1,409 KiB |                 18 ms |
| depth every 250                 |        87 |     1,328 KiB |                 35 ms |
| depth every 500                 |        44 |     1,271 KiB |                 81 ms |
| **gap 20 min + max 500 states** |    **55** | **1,288 KiB** |             **62 ms** |
| gap 10 min + max 500            |        97 |     1,332 KiB |                 40 ms |
| gap 20 min + max 250            |        89 |     1,329 KiB |                 38 ms |
| gap 20 min + max 1,000          |        50 |     1,277 KiB |                 72 ms |
| gap 10 min + max 250, min 50    |       110 |     1,347 KiB |                 46 ms |

Use the **20-minute-resume + 500-state-cap** policy: it creates far fewer
keyframes than “every 100”, costs essentially the same compressed size, and
lines the snapshots up with the way people remember work (“that session before
lunch”). A shorter 10-minute gap gives quicker timeline scrubbing for a little
more metadata.

Record `open`/`close` session events as well. They are tiny, make the timeline
readable, and let the file show “opened here / closed there” without storing any
mouse or keystroke activity.

### JSON vs binary and other compressors

The journal was encoded four ways and compressed with the available codecs.
Sizes are whole-file; the external-codec timings include process startup.

| encoding          |         raw |      zstd -12 |         xz -6 |  brotli -q 11 |      7z LZMA2 |       7z PPMd |
| ----------------- | ----------: | ------------: | ------------: | ------------: | ------------: | ------------: |
| JSON              |    19.48 MB |     1.301 MiB |     1.002 MiB |     0.950 MiB |     0.963 MiB |     0.981 MiB |
| MessagePack       |    12.57 MB |     1.212 MiB |     0.897 MiB |     0.956 MiB |     0.893 MiB | **0.878 MiB** |
| CBOR              |    12.96 MB |     1.237 MiB |     0.905 MiB |     0.985 MiB |     0.915 MiB |     0.880 MiB |
| **custom binary** | **4.02 MB** | **0.930 MiB** | **0.781 MiB** | **0.773 MiB** | **0.774 MiB** |     0.795 MiB |

The custom format is deliberately schema-specific, not a generic serializer:

- fixed field order for document / circuit / component / wire / patch; no keys;
- bitmasks for optional fields;
- varints for ids, counts, coordinates and deltas (zigzag for signed);
- numeric component ids (`c123` → integer) instead of strings;
- a shared string table for types, names, labels and attr keys;
- a tag for integer vs fractional coordinates.

It is **79% smaller raw** than JSON (4.02 vs 19.48 MB). After zstd-12 it is
**0.93 MiB vs 1.30 MiB** (28% smaller); with LZMA2/brotli it is **~0.77 MiB**
(40% smaller). The codec round-trips the full 24.5k-state journal (patches,
deltas, fractional wire points, events and keyframes) in the unit tests.

Encoding/decoding the binary in JavaScript took **290–365 ms / 133–150 ms** for
the long journal; JSON parse was ~245 ms. The binary stream is smaller and
cheaper to parse, though production should move this codec to Rust.

MessagePack/CBOR are not the win: they shrink the raw stream but still carry
generic keys/shape, so after compression they only beat JSON by 3–7%. A
schema-specific format is the only one that moved the compressed size
materially.

Codec conclusion:

- **custom binary + zstd** is the best interactive default: ~0.93 MiB, fast
  encode, ~13 ms decompress.
- **custom binary + LZMA2** is the best size/CPU compromise if encoding happens
  in the background: ~0.77 MiB, ~0.5 s encode, ~36 ms decode.
- **brotli 11** is essentially tied for smallest but much slower to encode.
- **PPMd** is no longer the winner once the binary format removes redundancy;
  JSON/msgpack PPMd wins disappear.
- gzip/bzip2/lz4 remain worse for this data.

For append-only blocks, larger blocks matter. At 128-state chunks: JSON+zstd
1.423 MiB, JSON+xz-6 1.219 MiB, msgpack+xz-6 1.171 MiB. At 1,024-state chunks:
JSON+zstd 1.301 MiB, msgpack+zstd 1.264 MiB, JSON+xz-6 1.065 MiB, msgpack+xz-6
**1.013 MiB**. The custom binary should use the same 512–1,024-state blocks (or
flush at session close); per-block sizes will be remeasured once the container
is real.

### Protobuf / FlatBuffers / Cap'n Proto?

These are not a win over the hand-written schema codec:

- Protobuf is the closest analogue, but it still writes field tags for every
  message, has no shared string table, and requires a `.proto` + codegen step.
  A schema-specific codec already does the useful part (fixed field order,
  bitmasks, varints) and gets the extra string table/numeric-id/coordinate
  savings. Protobuf would land between generic MessagePack and the custom
  format, with more build complexity.
- FlatBuffers/Cap'n Proto optimize random access/zero-copy reads, which we do
  not need (we open the current block and replay history in order). They usually
  trade larger files for that access pattern.
- The custom binary is essentially a small, purpose-built protobuf: we keep the
  schema version and round-trip tests, but avoid a code generator and keep the
  shared dictionary and coordinate tags. That is the best
  size/complexity point here.

### Opening and encoding

- Whole-journal zstd encode: 5–120 ms depending on size.
- JS harness: **290–365 ms binary encode / 133–150 ms binary decode** for the
  24.5k-state journal; JSON parse was **245 ms**.
- Rust release: **70 ms binary encode / 39 ms binary decode**; JSON parse
  **105 ms**; zstd file encode/decode **167 / 45 ms** on the synthetic benchmark.
- Whole-journal JSON parse: 5 ms (2k states) to **245 ms** (25k states, 17.9 MiB
  JSON).
- A separate current-document block is **2.6–4.9 KiB compressed** for the small
  scenarios and opens in **2.5–3.3 ms**. For the long scenario the current
  document is 138 KiB raw; its block is **19.5 KiB compressed** and opens in
  **5.6 ms**.
- This is why the production format should not parse the whole timeline at
  startup. The history view can lazily decode history blocks.

### Compression

Long run, same 17.9 MiB JSON: **zstd 1.29 MiB**, **brotli 1.28 MiB**,
**gzip 2.54 MiB**. Brotli is slightly smaller but slower to encode; zstd is the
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
│ current document (custom binary, zstd) ← open reads only this│
├──────────────────────────────────────────────────────────────┤
│ history block 0 (custom binary + zstd: 512–1024 states)      │
│ history block 1 (custom binary + zstd)                        │
│ keyframe blocks (custom binary + zstd at session breaks/caps) │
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
- **Keyframes** at session resumes (≥20 min gap) plus a 500-state safety cap
  make timeline scrubbing cheap and the file match how students remember work.
- **Payloads are custom binary**, not JSON; the container header carries the
  binary schema version. Keep a debug-only JSON dump for inspection; do not ship
  it as a production export.
- **Current snapshot** may be rebuilt from history if the file is truncated; it
  is a cache, not the only copy of the document.
- **Backup before compaction.** Normal appends are crash-safe (frame checksum +
  ignored torn tail). Before a compaction/rewrite, write `file.csx.backup`
  atomically and fsync it, then replace the original; keep the previous good
  generation. This is cheap because compaction is rare.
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
- Record file/session `open` and `close` events. They cost only a few bytes each
  and make the timeline legible (“worked 6:12–6:48 pm”); the keyframe policy can
  use the same gaps.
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

- chain state/block hashes (`H(prevHash || patch || metadata)`) and store a
  rolling head in the footer; this detects accidental corruption and casual
  edits. A 128-state-block SHA-256 chain measured **16–36 blocks / 0.5–1.1 KiB**
  and 4–11 ms on the small scenarios, and **195 blocks / 6.1 KiB** (127 ms) on
  the long run — negligible. Hash only block boundaries to keep the file small;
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
- **Binary schema maintenance.** The custom codec is compact but less forgiving
  than JSON: every schema/field change needs a format-version bump, and the
  decoder must reject unknown versions rather than misread bytes. Keep a JSON
  exporter/debug mode and add fuzz/golden round-trip tests before shipping.
- **Startup cost.** Parse the current block, not the whole history. The prototype
  proves the size is fine; the container is what keeps open fast.
- **Memory.** The TypeScript research recorder keeps one state document per
  commit. The Rust recorder keeps only the current document plus keyframe
  snapshots and reconstructs ancestors on demand.
- **Undo-stack alignment.** A command that changes nothing has no patch. The
  real recorder must either skip it on both sides (document and journal) or the
  document layer must stop creating no-op commands; otherwise an undo could pop
  a real journal state for a no-op command.
- **Windows performance.** Expect roughly 1.5–2× this laptop if the format work
  remains in JS. Prefer the Rust implementation; the data is plain values and
  the codec is already portable.
- **File corruption/tail loss.** Append-only frames + checksums are required;
  atomic whole-file rewrites would erase history if interrupted.
- **Git noise.** A history file is not hand-mergeable. `.csx` is already a
  generated format; students should not merge it. The binary container is not
  text-diff-friendly, but the current file is not either.
- **Quota / pathological histories.** At 56 B/state, 100k states ≈ 5.6 MiB,
  1M states ≈ 56 MiB. A hard safety cap (or compaction warning) is cheap; no
  normal student will reach it. Surface a “this history is very large; compact?”
  warning rather than silently dropping audit data.
- **No-op commands.** The profiler saw ~8 no-op commands in a 1,200-action run.
  The journal now skips a patch if the document is identical, but the editor’s
  undo stack must skip the same commands (or the document layer must stop
  creating them), or undo can pop a real journal state for a no-op command.

## Research notes

- Patch-based undo/redo for large JSON state: `mutativejs/travels` (RFC 6902
  patches, persistence) — the same shape as this prototype, but it stores all
  patches in memory and does not solve the single-file container.
- `jsondiffpatch` — array diffs with LCS; validates the need for array-aware
  patches, but RFC 6902 paths are noisier for the wire array’s index identity.
- Generic serializers (MessagePack/CBOR) barely improve compressed size over
  JSON; a schema-specific binary is the meaningful win (79% raw, ~28% zstd,
  ~40% LZMA2/brotli).
- zstd/brotli/xz/7z measurements above. zstd is the practical interactive
  choice; LZMA2 is the background/archive option.
- DESIGN.md §10 already chose a coarse provenance journal that doubles as
  undo-history data; this prototype is a concrete storage format for that
  decision.

## Next steps

1. Decide the container extension/version and update the engine, transpiler and
   autograder to read it.
2. Move the schema-specific binary codec and diff/patch code to Rust, and append
   512–1,024-state blocks from the backend on undo-step boundaries. Use zstd for
   the interactive path; LZMA2 is an optional background/archive mode.
3. Add the current-document block and lazy history index; benchmark open with a
   real 100k-state file.
4. Adopt the session-resume + 500-state-cap keyframe policy and record
   `open`/`close` events.
5. Wire the version-history UI to the timeline/events and add a staff provenance
   view.
6. Add the block-hash chain and compaction warning; write a `.csx.backup` before
   compaction.
7. Only then remove the local history/recovery cache; keep a compatibility
   fallback for old `.csx` files.

## Reproduction

```sh
cd frontend
npm run profile:history
HISTORY_PROFILE=full npm run profile:history
```

The profiler writes a demo container to the system temp directory and verifies
sampled states reconstruct to the exact document.
