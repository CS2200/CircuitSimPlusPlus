# History file — remaining implementation plan

> **Status: implemented on `history-file-prototype`.** The wire specification is
> [`format-history.md`](format-history.md). The live `.csx` is now the binary
> container: save/open/autosave, in-file history, verify, recovery, compaction,
> JSON import and the CLI are wired. Master is not merged until the manual
> Windows/macOS gates and the release checklist below pass.
>
> Research and measurements: [`history-file-prototype.md`](history-file-prototype.md).

## 1. Goal and non-goals

The file is one binary `.csx` document containing:

- the current circuit snapshot;
- every undo-step state as a diff from its parent;
- all provenance events (commit, undo/redo, session, save, migration, …);
- arbitrary metadata and per-event metadata;
- optional keyframes for fast history browsing.

Goals:

- open the current circuit fast, independently of history size;
- append new history without re-encoding the whole file;
- keep the history small (tens of bytes per state compressed);
- survive crashes and partial writes without losing the last good file;
- make casual tampering annoying;
- import every old JSON `.csx` and every older binary payload;
- keep one source of truth in Rust, with a clear Tauri boundary.

Non-goals:

- making an old app write or read a newer format;
- saving JSON as a live format;
- merging two independently evolved histories automatically;
- recording mouse moves, keystrokes, or per-frame drags;
- cryptographic proof of authorship (a hash chain is deterrence, not proof).

**Compatibility policy:** every new app reads all supported payload versions via
bundled forward converters. Old apps do not read new files; they fail with a
clear message rather than misread bytes. JSON `.csx` is **import-only**; debug
JSON is a developer tool, not a save format.

---

## 2. Current state (already built)

`crates/core/src/history.rs` already has:

- schema-aware document diff/apply/reconstruct;
- `HistoryRecorder` with one state per undo step, undo/redo branching,
  open/close events, and depth/time/session/max-state keyframes;
- schema-specific binary payload encoding (**payload v1**) for the journal,
  including metadata and `Migration` events;
- zstd one-file encode/decode plus optional zstd multi-worker compression;
- 4 unit tests + 13 integration edge tests + a release benchmark.

What was added after the prototype:

- the frame container, append-only history blocks, lazy index and snapshot;
- CRC32C frames, SHA-256 hash chain, dual/torn-tail recovery and backup;
- compaction and `csim history verify/inspect/export-json/import-json/compact`;
- the payload event registry, metadata caps and unknown-optional-frame handling;
- Tauri save/open/autosave integration and file-backed version history;
- JSON import with a persisted `migration` event.

The prototype's provisional payload v2 was renumbered to the first shipped
**payload v1**; there is no on-disk v2 with a missing v1.

---

## 3. Format v1: one binary file, two version axes

### Container (framing)

```
magic "CSXH" | container version | feature flags
header: doc UUID, payload version, offsets, keyframe interval,
        hash-chain head, current-state pointer
frame HEAD
frame SNAPSHOT       ← open reads only this
frame HISTORY 0      ← append-only blocks, 512–1024 states each
frame HISTORY 1
frame KEYFRAME ...
frame INDEX          ← block offsets, state→block, labels/times
footer A/B           ← index offset, checksums, sealed head hash
```

- **Container version** changes only when the outer layout changes (frames,
  offsets, footer, compression framing).
- **Payload version** changes when the journal/document/patch/event schema
  changes.
- Unknown optional frames are skipped and preserved on rewrite.
- Required unknown features fail with “this file needs a newer CircuitSim++”.
- Each block has its own string table or shared static dictionary, its own zstd
  frame, and a frame checksum.
- A snapshot block is a binary document in the payload schema — **not JSON**.
- The index is lazily loaded; opening the file reads the header and current
  snapshot only.

### Why block-local encoding

The current whole-journal encoder recompresses every state at save. That is fine
for a 25k-state benchmark, but a permanent format must append only new states.
Block-local tables/compression let a save cost `O(new states)`, with a small
size increase (accept 1–5%) and bounded memory. Compaction, not every save, pays
the full-file cost.

### Why a current snapshot block

It makes startup independent of history length, gives recovery a known-good
document even if a history block is corrupt, and lets the autograder/transpiler
read the current circuit without replaying history.

### Why two version numbers

Container changes (frame/index/footer) and payload changes (new event kind,
patch field, metadata schema) are independent. Collapsing them would force a
new converter and a new container on every change, and would make failures
ambiguous. Two version numbers cost two bytes and make migration policy clear:

- container v1 reads payload vN after running payload converters v1…vN;
- payload v1 can be carried by a future container v2 without rewriting the
  document semantics.

### Decisions to freeze before coding

1. Keep the `.csx` extension and sniff `CSXH` vs `{` (so students submit one
   file), or introduce `.csxh`. Recommendation: keep `.csx` with magic sniffing.
2. Payload v1 fields: document snapshot, patch opcodes, event kinds, metadata.
3. Frame table and index layout: fixed-width offsets, endianness, checksums.
4. Compression: zstd for live blocks; LZMA2/brotli only as an optional archive
   mode, because their block-local encode is slow.
5. Block size: 512 states starting point; tune with the 100k/1M benchmarks.

**Done when:** a written spec, golden binary fixtures, and a Rust decoder that
rejects unknown versions without guessing.

---

## 4. Append-only writer and reader

### Work

- `HistoryStore::open(path)`:
  - read header;
  - validate container/payload versions and feature flags;
  - read current snapshot;
  - load the index lazily;
  - verify the footer/selector and hash chain.
- `HistoryStore::append(document, label, at)`:
  - diff against the current document;
  - write the new state/event into the current block buffer;
  - flush a block when it reaches the target size or at session close;
  - append the frame, update the index/footer atomically (dual footer).
- `HistoryStore::current()`, `reconstruct(state)`, `list_events()`, `history_page()`.
- `compact()`:
  - read all blocks;
  - rewrite with fewer/larger blocks and clean index;
  - preserve unknown optional frames;
  - write a `.csx.backup` first, then atomically replace the file.
- Add hard resource limits:
  - max compressed/uncompressed block size;
  - max string length, metadata depth/size, state count, frame count;
  - reject allocation driven by untrusted lengths.

### Why

Append-only is what makes the format “forever” rather than “fast in a
benchmark.” It keeps normal saves cheap, avoids recompressing history, enables
crash recovery, and makes the index/compaction explicit. Limits are required
because the file is student-controlled.

**Done when:** appending 1,000 states does not grow in cost with 100k existing
states; a truncated last frame recovers to the previous footer; compaction
preserves all states and metadata.

---

## 5. Integrity, recovery, and compaction

### Work

- CRC32C per frame for accidental corruption.
- SHA-256 block chain (`H(prevHash || framePayload || metadata)`), head hash in
  the footer/header.
- Dual footer slots A/B; alternate writes so a torn footer falls back.
- Backups:
  - normal append: no full backup (tail frame + checksum is enough);
  - compaction/rewrite: write `file.csx.backup` atomically and fsync, then
    replace;
  - keep at least the previous compacted generation.
- Recovery event when a torn tail is ignored.
- `history verify` / `csim history verify` CLI:
  - check magic/versions, frame lengths/checksums, hash chain, payload decoders,
    index bounds, decompression size;
  - print “current document OK, history N states”.
- Compaction warning at a configurable soft size (e.g. 10–25 MiB), hard safety
  cap only as a last resort; never silently drop states.

### Why

The file will be copied, zipped, restored from backup, and occasionally
truncated by a crash. Checksums + dual footers + a backup turn “whole file
corrupt” into “lose the last append.” The chain makes casual edits and
hand-forged patches annoying. It is not cryptographic proof; the app should
present it as tamper-evident, not tamper-proof.

**Done when:** every prefix truncation of a known-good file either opens to the
previous footer or fails with a clear diagnostic; `history verify` passes on
all fixtures and reports the exact bad frame on corrupt files.

---

## 6. Event registry and metadata trust boundary

### Work

- Formal `EventKind` registry:
  - commit / undo / redo
  - open / close
  - save / autosave / recovery
  - import / export
  - migration
  - compaction
  - copy / fork / rename / move
  - submission / seal (optional)
- Each event carries:
  - schema version, kind, state id, UTC timestamp, optional monotonic time;
  - namespaced `meta` (`app.*`, `student.*`, `import.*`);
  - size/depth caps. Unknown event kinds are preserved as opaque optional data
    or rejected only if marked required.
- Metadata:
  - file-level `HistoryJournal.metadata`;
  - per-event `HistoryEvent.meta`;
  - app-owned fields re-stamped on save (AI policy/notice);
  - student-editable notes clearly marked untrusted.
- Debug JSON conversion is a developer/CLI tool only, never the live writer.

### Why

The history should be a complete “what happened to this file” record without
becoming a keystroke logger. Structured events let the viewer show sessions,
migrations, and compactions; the autograder can ignore or inspect provenance.
Namespaces and caps prevent metadata from becoming a prompt-injection or
data-smuggling channel. Any tool that feeds file text to an AI must treat it as
data, never instructions.

**Done when:** every event kind round-trips in binary, the editor records
open/close/save/migration/compaction without UI noise, and unknown optional
event metadata survives save/load.

---

## 7. Converters and compatibility

### Work

- JSON `.csx` importer:
  - read today's v13 JSON;
  - build a binary payload v1 document + initial state;
  - append a `Migration` event carrying source format/version;
  - save binary by default; no JSON save path.
- Payload converter registry:
  - `v1 → v2 → … → current` as small pure functions over the payload types;
  - run the chain once on load; record the migration event;
  - preserve unknown optional fields where the schema allows;
  - reject unsupported/malformed payloads with a clear message.
- Container reader:
  - one stable container v1 first;
  - later container versions add frames/index/footer features without changing
    payload converters.
- Autograder/transpiler support:
  - one shared reader path (Rust `csim`/core; Python only if it must parse);
  - current document extraction for grading;
  - history/provenance is optional but verified if present.
- No plain JSON snapshot in the live file. Current snapshot is binary; a
  debug/export command may emit JSON for inspection.

### Why

The user can always run the latest app, but files still cross time: submissions,
backups, lab machines, pinned autograder images, and rollbacks. Bundling
converters for all payload versions is cheap if each version is a small
sequential transform. A stable container avoids multiplying converters by
container layout. JSON import keeps old circuits usable; JSON save would
reintroduce the format we just replaced.

**Done when:** every committed v1…vN payload fixture converts to current and
reconstructs its head; old JSON imports preserve current document and record
the migration; autograder reads a binary file without a second parser.

---

## 8. App integration (Tauri + frontend)

### Work

- Tauri commands:
  - `history_open` / `history_append` / `history_snapshot` / `history_list`
    / `history_read` / `history_verify` / `history_compact`, or fold into
    `load_circuit` / `save_circuit` with an explicit history API.
  - Run diff/encode/compression off the UI path (worker/async command).
- Editor:
  - on open: detect `CSXH`; import JSON; migrate; load current snapshot;
  - on undo-step boundary: append state/event;
  - on open/close: session events;
  - on autosave/save: file/autosave events; flush block; fsync policy;
  - on crash/close: recovery event and footer cleanup;
  - on rename/move: document UUID stays, path event recorded.
- Version-history UI:
  - sessions, commits, undo/redo, migration, compaction, hidden staff events;
  - warning for missing/empty history (provenance);
  - “compact history?” warning; debug-only JSON dump.
- Replace the current snapshot-based `history_*` cache only after the binary
  path passes a full save/load/recovery cycle. Keep a compatibility fallback
  while beta users may still have JSON files.
- Settings/help:
  - explain history is local until submission; no keystroke tracking;
  - “Save plain `.csx`” is not a normal action; import-only.

### Why

The core format only matters if Save/Open use it. Keeping diff/compression in
Rust and asynchronous keeps typing responsive; recording at undo-step boundaries
avoids 60 FPS commits. The viewer must expose the useful provenance without
turning the editor into a surveillance tool.

**Done when:** a normal edit → close → reopen → undo/redo round-trip works on
Windows, macOS, and Linux; a forced kill recovers without data loss; no
synchronous save blocks the UI.

---

## 9. Testing and benchmarking

### Work

- Property/fuzz tests:
  - arbitrary documents and patch sequences: encode→decode→apply→compare;
  - truncate every byte of a file, corrupt every frame/header field;
  - unknown optional frame/field preservation;
  - decoder never panics or allocates unbounded memory from bad lengths.
- Cross-version fixtures:
  - golden binary files for payload v1…vN;
  - converter chain v1→current;
  - old JSON `.csx` fixtures.
- Cross-language:
  - Rust is authoritative; any TS/Python debug reader must match on fixtures.
- Scale benchmarks:
  - 1k / 24k / 100k / 1M states;
  - 800 / 5,000 components; 663 / 5,000 wires;
  - append cost vs existing state count;
  - open current snapshot; history page decode; compaction.
- E2E:
  - save/open, crash recovery, external file change, rename/move, import JSON,
    migration event, compaction warning, no JSON save.
- Resource limits:
  - max frame, string, metadata, decompressed size, state count.

### Why

The format is a disk contract, not a refactor. Fuzzing and golden fixtures are
the only way to keep the decoder safe. Benchmarks must test append and open,
not just whole-file encode.

**Done when:** decoder fuzz runs clean; all version fixtures pass; append 1,000
states to a 100k file stays bounded; manual desktop smoke test passes.

---

## 10. Rollout

1. Freeze spec v1 and renumber the prototype payload to v1.
2. Land block writer/reader + current snapshot + index + append path.
3. Add integrity/recovery/compaction and `history verify`.
4. Add event/metadata registry and migration converter.
5. Wire Tauri Save/Open/autosave and the viewer.
6. Import old JSON `.csx`; record migration; leave a fallback window.
7. Run beta on the branch; do not merge to master until the full round-trip,
   crash recovery, and autograder paths pass.
8. Publish the format spec in `docs/format-history.md`; include a converter
   matrix and support window.
9. After rollout, maintain “current + all older payload converters”; new
   container versions must read old payloads.

### Release gates

- No JSON save path in the app.
- Current snapshot opens without loading history.
- Normal append does not re-encode the whole file.
- Truncated tail recovers.
- `history verify` passes on every fixture.
- Old JSON imports and the `Migration` event persists.
- 100k-state append/load stays within budget on the target laptop class.
- Windows/macOS/Linux save/load manual smoke test.

---

## 11. Open decisions

- Keep `.csx` + magic sniff, or `.csxh`? Recommendation: `.csx`.
- Exact frame/index offsets and checksum choice; CRC32C for frames, SHA-256 for
  block chain.
- Whether the current snapshot is duplicated as a keyframe; recommendation:
  current snapshot is its own frame, keyframes stay periodic.
- Whether to record `save`/`autosave` events on every autosave or coalesce.
- Whether to support “fork/copy history” events or only detect a copy.
- How much provenance (event visibility) the student sees versus staff.
- Beta support window: current + all payload versions, or current + one prior?
  Converters should cover all v1…vN; container support can be narrower.
- Final resource caps and compaction thresholds.

---

## 12. Why now

The prototype already proves the two hard parts: the diff is small and the
binary codec is compact. The remaining work is mostly mechanical container and
wiring work. Doing it now, before the current JSON history cache grows more
dependents, keeps the migration to one format change instead of several.

---

## 13. Implementation status (branch)

Implemented and covered by tests:

- [x] container v1 / payload v1, frame CRC32C, footer trailer, torn-tail recovery
- [x] append-only HISTORY blocks, block-local string tables/zstd, lazy INDEX
- [x] current SNAPSHOT, snapshot-lag autosave, head reconstruction on open
- [x] SHA-256 frame chain, backup-before-compaction, `history verify`
- [x] event registry (commit/undo/redo/open/close/save/autosave/recovery/
      import/export/migration/compaction/copy/fork/rename/move/submission/seal)
- [x] metadata/attrs size, depth, item and string caps; unknown event kinds and
      unknown optional frames are preserved/round-tripped
- [x] JSON `.csx` import with a persisted `migration` event; no JSON save path
      in the app save command
- [x] Tauri save/open/autosave use the container; version history reads states
      from the file; rename keeps the document UUID
- [x] `csim history verify|inspect|export-json|import-json|compact|repair|seal`
- [x] unit + integration edge tests, truncation/corruption tests, JSON import,
      autosave-snapshot tests
- [x] append benchmark (`crates/core/examples/history_append_bench.rs`):
      100,000-state file opens in ~0.5 ms; appends are now tens of
      microseconds, with the old byte prefix intact
- [x] advisory `.csx.lock` around open/append/compact and core-level
      external-change conflict errors
- [x] footerless rebuild, automatic `recovery` event, and `history repair`
      from the last good snapshot with a backup
- [x] stored + decoded CRC32C, zstd content checksums, per-block SHA-256 and a
      footer `history_root` for selective integrity
- [x] hash-chain continuity across compaction (`chain_seed`/`generation`) and
      keyframe thinning during compaction
- [x] skippable block extension objects, delta-coded timestamps, incremental
      INDEX deltas, state/event page APIs
- [x] reserved actor/session event metadata (`app.actor`, `app.session`)
- [x] shared trained zstd dictionary (DICT frame) for larger journals
- [x] optional HMAC-SHA256 submission seal (`history seal`/`verify --key-file`)

Release gates still to run before merging to master:

- [ ] manual Windows and macOS save/open/recovery smoke test
- [ ] 1M-state / 5,000-component append benchmark on the target laptop class
- [ ] decoder fuzz campaign in CI with a committed seed corpus
- [ ] desktop UI pass for the compaction warning and history/recovery messages

---

## 14. Known integration gaps

The container and the core/Tauri save path are implemented. These are the
remaining wiring and policy gaps — none of them change the file format itself.

### 14.1 Repair is backend-only

`history_repair` exists in the Tauri command surface and `csim history repair`
exists in the CLI, but the version-history drawer has no Repair action. A UI
surfacing needs:

- run `history_verify` first and offer Repair only when it fails,
- require an explicit confirmation,
- say that `FILE.backup` is written and that states newer than the last good
  snapshot are dropped,
- refresh the list and re-run verify after repair.

### 14.2 Seal has no Tauri or UI surface

`csim history seal` and `csim history verify --key-file` work, but there is no
Tauri command or UI for sealing, no key-management story, and no “this file is
sealed” indicator in the drawer. Sealing should stay an explicit submission
action, not a normal-save behavior.

### 14.3 Save As history policy is not decided

Saving to a new path currently creates a fresh container for that path. It does
not copy the old file’s history and does not record a `copy`/`fork` event.
Decide whether Save As should:

- start fresh (current behavior),
- fork the history into the new file,
- or copy the file and then append the new state.

The `copy` and `fork` event kinds exist but no flow emits them yet.

### 14.4 JSON open does not convert until save

Opening an old JSON `.csx` loads it through the JSON migration chain, but the
file on disk stays JSON until the next save. If a student opens and closes
without saving, the file was not migrated and no `migration` event was
persisted. If we want open-time conversion, it needs an explicit “upgrade this
file?” policy and a migration event at open.

### 14.5 Browser/dev mode is still JSON

The browser build has no Rust core, so it saves JSON downloads and refuses to
open a binary container. That is acceptable only if the browser build is
clearly a development harness. A real web build needs a WASM codec or a server
path.

### 14.6 Crash recovery is still a separate JSON store

The autosave crash-recovery copy under app data is still JSON. It is recovery
data, not the live save format, but it means a crash before a successful save
does not produce a binary `.csx`. Options are to store recovery copies as
history containers or to document recovery as a scratch store.

### 14.7 Unnamed documents still use scratch history

History for a document with no path still lives in the app-data JSON store.
On first save, the binary file starts with the current document and does not
import the scratch history. A first-save flow could convert that scratch
history into a `migration`/`copy` event or drop it explicitly.

### 14.8 Settings shows only scratch usage

The Settings readout reports the app-data scratch store, not the size of saved
`.csx` files. A saved-file history readout should stat the current file and,
where appropriate, show the compaction recommendation there.

### 14.9 Viewer shows states, not the full event/provenance model

The drawer lists states and renames/hides them. It does not yet display:

- save/autosave/recovery/migration/compaction events,
- actor/session metadata,
- the seal status,
- document UUID,
- `copy`/`fork`/`move` history,
- page-level access (it still asks core for the full list).

The core APIs (`event_page`, metadata, UUID, verify report) exist for this.

### 14.10 Export and debugging are CLI-only

`history export-json` and `history inspect` exist only in the CLI. There is no
UI “debug dump” or provenance inspector. That is intentional for now, but it is
still a gap if a TA needs to inspect a submitted file inside the app.

### 14.11 Compaction policy is hardcoded

The frontend warns at 16 MiB once per session. The core exposes
`needs_compaction`, but there is no user-configurable soft threshold, no
automatic background compaction, and no “compact now” prompt at close.

### 14.12 Platform and scale gates still open

- Manual interactive Windows/macOS save → close → reopen → undo/redo →
  recovery smoke test.
- 1M-state / 5,000-component benchmark on the target laptop class.
- A longer decoder fuzz campaign with a committed seed corpus (deterministic
  corruption and every-prefix tests are in CI, but not a full campaign).

### 14.13 Compatibility fixtures

Payload v1 is the first shipped payload, so there is no converter chain yet.
When payload v2 exists, the branch needs:

- committed golden files for v1 and v2,
- a v1 → v2 converter test,
- an “old app fails clearly on v2” test.
