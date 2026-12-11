# Binary history format (container v1 / payload v1)

> **Status: implemented on `history-file-prototype`.** This document is the
> normative wire specification for the live `.csx` history container. The JSON
> `.csx` format is **import-only**; it is never written by the app.

The file keeps the `.csx` extension. Readers sniff the first four bytes:

- `CSXH` → binary history container (this document);
- anything else → legacy JSON `.csx`, imported by the current JSON migration
  chain and then saved as a container.

All integers in container structures are little-endian. Payload structures use
the varint/zigzag encoding described in §4. A `.csx` file is student-controlled
input: every offset, length, count and depth is checked before use.

---

## 1. Two version axes

| Axis      | Field                   | Changes when                                 |
| --------- | ----------------------- | -------------------------------------------- |
| Container | `container_version = 1` | framing, frame table, index, footer, trailer |
| Payload   | `payload_version = 1`   | document/patch/event/metadata schema         |

A reader may understand container v1 with payload vN by running the bundled
payload converter chain `v1 → … → vN`. A new container must not force a payload
conversion, and a new payload must not change the outer frame layout. Unknown
**required** versions/features fail with “this file needs a newer
CircuitSim++”; unknown **optional** frame types (codes `0x80..=0xff`) are
skipped and preserved across compaction.

Current limits (`crates/core/src/history.rs`, `history_file.rs`):

| Limit                       | Value     |
| --------------------------- | --------- |
| File size                   | 1 GiB     |
| Uncompressed frame          | 256 MiB   |
| String                      | 1 MiB     |
| Metadata/attrs JSON         | 4 MiB     |
| JSON nesting depth          | 64        |
| JSON items per array/object | 1,000,000 |
| States / events / keyframes | 1,000,000 |
| Blocks                      | 1,000,000 |

---

## 2. File layout

```text
preamble (8 bytes)
frame HEAD
frame HISTORY 0        base document + first states
frame HISTORY n        append-only state/event blocks
frame KEYFRAME ...     optional replay snapshots
frame SNAPSHOT         current (or most recent explicit-save) document
frame INDEX            block table, keyframe table, file metadata
frame FOOTER           state count, head, snapshot/index refs, hash chain
trailer (32 bytes)     footer offset/length/CRC; scanned backwards on recovery
```

### Preamble (8 bytes)

| Offset | Size | Field                        |
| ------ | ---- | ---------------------------- |
| 0      | 4    | magic `43 53 58 48` (`CSXH`) |
| 4      | 1    | container version (`1`)      |
| 5      | 1    | feature flags (`0` in v1)    |
| 6      | 2    | reserved (`0`, `0`)          |

### Frame (16-byte header + payload)

| Offset | Size | Field                                         |
| ------ | ---- | --------------------------------------------- |
| 0      | 1    | frame type                                    |
| 1      | 1    | flags: bit 0 = zstd-compressed payload        |
| 2      | 1    | payload version (0 for container frames)      |
| 3      | 1    | reserved                                      |
| 4      | 8    | stored payload length                         |
| 12     | 4    | CRC32C (Castagnoli) of the **stored** payload |
| 16     | _n_  | payload                                       |

Frame types:

| Code | Type     | Payload version | Purpose                                 |
| ---- | -------- | --------------- | --------------------------------------- |
| 1    | HEAD     | 0               | identity + payload/feature declarations |
| 2    | SNAPSHOT | payload         | one standalone document                 |
| 3    | HISTORY  | payload         | sequential states + events              |
| 4    | KEYFRAME | payload         | one standalone document for a state     |
| 5    | INDEX    | 0               | block/keyframe tables + file metadata   |
| 6    | FOOTER   | 0               | authoritative pointers + hash chain     |
| 128+ | optional | _unknown_       | skipped; preserved by compaction        |

Payloads of at least 1 KiB are zstd-compressed (level 12). Decompression is
streamed with a hard output cap; a zstd “bomb” is rejected, not allocated.

### Trailer (32 bytes)

| Offset | Size | Field                        |
| ------ | ---- | ---------------------------- |
| 0      | 8    | magic `CSXFTLR1`             |
| 8      | 8    | absolute FOOTER frame offset |
| 16     | 8    | FOOTER stored payload length |
| 24     | 4    | FOOTER payload CRC32C        |
| 28     | 4    | reserved                     |

Opening reads the last 32 bytes. If it is not a valid trailer (a torn append),
the reader scans backwards for the previous valid `CSXFTLR1` and opens to that
footer. Normal opens never scan the whole file.

---

## 3. HEAD payload

| Field           | Encoding                 |
| --------------- | ------------------------ |
| schema          | u8 = 1                   |
| document UUID   | 16 bytes                 |
| created at      | u64 Unix milliseconds    |
| payload version | u8                       |
| feature flags   | u8                       |
| created by      | u64 length + UTF-8 bytes |

The document UUID is independent of the filename, so rename/move keeps history
identity and copy/fork can be recorded as an event.

---

## 4. Payload encodings

### 4.1 Primitives

- `u8`: one byte.
- `u64` varint: 7 bits per byte, low group first, high bit = continue.
- `i64` zigzag: `(v << 1) ^ (v >> 63)` as a varint (handles `i64::MIN`).
- `f64`: 8 bytes little-endian IEEE-754.
- string: varint byte length + UTF-8 bytes.
- optional string: `0` = absent, `1` + string index = present.

### 4.2 String tables

Every document/snapshot/block payload begins with its payload version and its
own string table:

```text
varint count
count × string
```

Strings are sorted by descending frequency, then lexicographically. Canonical
component ids (`c` + decimal with no leading zero) are encoded numerically and
are **not** in the table; `c01`, `custom`, and `""` remain strings.

### 4.3 Document payload (SNAPSHOT / KEYFRAME)

```text
u8 payload_version
string table
document:
  name, notice, signature.algo, signature.digest      (table refs)
  settings.clock_hz                                    (varint)
  settings.delay_table                                 (table ref)
  varint circuit_count
  circuit:
    name                                               (table ref)
    varint component_count
    component:
      id (numeric/non-canonical tag), type, pos.x, pos.y,
      rotation, name, name_pos, attrs JSON
    varint wire_count
    wire:
      endpoint a, endpoint b, points, flags,
      optional legacy name (v12 only), optional midpoints, flip
```

`wire.name` is a **v12-legacy** field: old payloads may contain it so their
history can still be decoded, but v13 writers never emit it (labels live on
`wiring.tunnel` ports instead).

`rotation`: `0=N, 1=E, 2=S, 3=W`. Coordinates use an integer fast path
(`tag 0` + zigzag) or `tag 1` + f64. Endpoints: `0=pin`,
`1=join(wire,segment)`, `2=free(x,y)`. JSON attrs reuse the bounded
`HistoryError` JSON codec in §4.6.

### 4.4 HISTORY block payload

```text
u8 payload_version
string table
varint first_state
u8 base_present   [1 + document]
varint state_count
state ×:
  i64 zigzag at_ms delta (first: absolute from 0)
  label                                             (table ref)
  u8 has_parent [varint parent]
  u8 has_patch  [document patch]
varint event_count
event ×:
  varint schema
  i64 zigzag at_ms delta (first: absolute from 0)
  u8 event_kind
  label                                             (table ref)
  varint state
  u8 has_meta [JSON object]
u8 has_ext [JSON object]        skippable block extensions
```

The block extension object is the forward-compatible extension point for this
record: unknown keys are preserved by compaction. Event metadata is the
equivalent for individual events; file metadata lives in INDEX.

State ids are implicit and sequential from `first_state`. State 0 has no patch;
its document is the `base` in block 0. `at_ms` (and an event's `at`) is
**delta-coded from the previous record, starting at 0** — in both the block
frames and the legacy whole-journal payload; a reader accumulates it.

### 4.5 Patch encoding

A document patch is a mask + changed fields:

- name, notice, settings, signature, circuits;
- circuit patch: name, components op list, wires op list;
- component patch: type, pos, rot, name, name_pos, attrs;
- wire patch: a, b, points, name, midpoints, flip.

Array operations:

| Code | Op     | Payload                         |
| ---- | ------ | ------------------------------- |
| 0    | Equal  | varint count                    |
| 1    | Delete | varint count                    |
| 2    | Add    | varint count + full items       |
| 3    | Modify | varint count + optional patches |

Diffing is schema-aware and uses an element-key LCS for components (`id`) and
wires (`serialized a+b`), with a quadratic-work cap (`1,000,000`) after which it
falls back to delete/insert runs.

### 4.6 JSON codec (attrs, metadata, event meta)

Tags: `0=null, 1=false, 2=true, 3=i64, 4=u64, 5=f64, 6=string, 7=array,
8=object`. Arrays/objects carry a varint member count. Encoding and decoding
enforce depth, item, string and total-byte caps. Non-finite floats are rejected.

### 4.7 Event registry

Codes are fixed for payload v1 and never reused. Unknown codes decode as
`Other(code)` and round-trip unchanged.

| Code | Kind      | Code | Kind       |
| ---- | --------- | ---- | ---------- |
| 0    | commit    | 9    | import     |
| 1    | undo      | 10   | export     |
| 2    | redo      | 11   | compaction |
| 3    | open      | 12   | copy       |
| 4    | close     | 13   | fork       |
| 5    | migration | 14   | rename     |
| 6    | save      | 15   | move       |
| 7    | autosave  | 16   | submission |
| 8    | recovery  | 17   | seal       |

New events carry `schema = 1`. Event metadata is a JSON object and follows §4.6.

---

## 5. SNAPSHOT, INDEX, FOOTER

### 5.1 Snapshot

A SNAPSHOT payload is a §4.3 document. The snapshot may **lag** the history
head: an autosave appends the new state but reuses the previous snapshot so the
file does not grow by a full document on every flush. Explicit saves refresh it.
On open, if `snapshot_state != head`, the journal is decoded and the head is
reconstructed from the snapshot plus patches.

### 5.2 INDEX payload

```text
u8 schema = 1
u64 prev_index_offset        (0 = oldest index)
u64 block_count; block ×:
  u64 frame offset, u64 stored length, u32 CRC,
  u64 first_state, u64 state_count, u64 event_count,
  32-byte SHA-256 of the complete HISTORY frame
u64 keyframe_count; keyframe ×:
  u64 state, u64 frame offset, u64 stored length, u32 CRC
u8 has_metadata [u64 JSON byte length + JSON object]
```

INDEX frames form a backwards-linked chain. A normal append writes only the
new block/keyframe rows and points `prev_index_offset` at the previous index;
opening walks the chain backwards and concatenates the rows. Compaction writes
one complete index with `prev_index_offset = 0`. The metadata is read from the
newest index.

### 5.3 FOOTER payload

```text
u8 schema = 1
u8 container_version
u8 payload_version
u8 feature_flags
u64 state_count
u64 head
u64 snapshot_offset, u64 snapshot_len, u32 snapshot_crc
u64 snapshot_state
u64 index_offset,    u64 index_len,    u32 index_crc
[32] history_root
u8   seal_algo        (0 = none, 1 = HMAC-SHA256)
[32] seal
[32] prev_chain
[32] footer_hash
```

`history_root = SHA-256(concat(block hashes in order))`. It lets an opener
check that the index’s block table is consistent without reading every block.
Each block hash is checked again when that block is decoded.

`footer_hash = SHA-256(prev_chain || footer_bytes_before_hash)`.
`prev_chain` is the SHA-256 frame chain over every frame since the previous
footer; frames appended after an older footer are chained from that footer's
`footer_hash`. Verification replays this chain. When `seal_algo = 1`,
`seal = HMAC-SHA256(key, prev_chain || history_root)`. The seal is optional and
only as strong as the secrecy of the key; any later unsealed save invalidates
it. Neither the chain nor the seal is proof of authorship.

---

## 6. Save, append, recovery, compaction

### Locking and external changes

Open, append and compaction take an advisory lock on a sibling `.csx.lock`
file. An image remembers the length and mtime of the file it opened; if either
changes before a save, the save fails with a conflict instead of overwriting
another writer’s work. Saving to a different path is an explicit Save-As and
writes a complete new image.

### Normal save

1. Diff the current head document against the new document.
2. Append one HISTORY block containing the new state(s) and events. A no-op
   save only records an event (or nothing, depending on the caller).
3. Append KEYFRAME frames when the policy fires (every N steps, after a resume
   gap, or at the max-gap cap).
4. Explicit save: append a SNAPSHOT. Autosave: reuse the previous SNAPSHOT.
5. Append an INDEX and a FOOTER + trailer.

Steps 2–5 are one append; existing frames are never rewritten. Appending N new
states costs `O(N + blocks + document)`, not `O(entire history)`.

### Open

1. Check preamble, container version, feature flags.
2. Read HEAD.
3. Read the last valid trailer/footer (scan backwards only on torn tails).
4. Read INDEX and SNAPSHOT.
5. If the snapshot is current, history is not decoded; if it lags, decode the
   needed blocks to reconstruct the head.

### Recovery

A torn tail loses only the last append. `open` returns the previous footer and
marks the handle `recovered`; the app records a `recovery` event automatically
on the next save. If the final footer is missing entirely, the reader scans
frames from HEAD, rebuilds the block table, keeps the newest snapshot, and uses
the last state as the head. If history blocks are damaged but a snapshot is
intact, `csim history repair FILE` rewrites the file from that snapshot after
keeping `FILE.backup`; it records a `recovery` event and links the new chain to
the old head.

### Compaction

`compact` decodes the whole journal and writes a fresh file, preserving all
states, events, keyframes, metadata, and unknown optional frames. It writes
`<file>.csx.backup`, fsyncs it, then atomically replaces the file. Compaction is
explicit; the app warns at the soft threshold and never silently drops states.

---

## 7. Compatibility policy

- JSON `.csx` is **import-only**. Import creates a container and records a
  `migration` event with the source version in metadata.
- A current app reads all supported payload versions through bundled converters.
- Retired fields stay readable for the life of their payload version: writers
  stop emitting them, readers consume and discard them. Removing the read path
  requires a payload-version bump (and either a converter or a clear rejection).
- Older apps fail clearly on a newer container/payload; they never guess.
- Debug JSON export exists for inspection (`csim history export-json`) and is
  never a save format.
- The autograder/transpiler reads the current document through the same Rust
  `format::load_document` path used by the engine.

### 7.1 Retired wire colour (payload v1)

The wire record's mask bit `1` and the wire-patch mask bit `8` used to carry a
cosmetic colour string. They are retired:

- writers never set either bit, so new frames contain no colour;
- readers still **consume** the legacy string/value when the bit is set, so
  history frames written before the retirement decode correctly;
- the value is discarded, never re-emitted.

The payload version stays `1` because this is a read-compatible retirement, not
a layout change. Do not reuse either bit for another field without bumping the
payload version; older readers would misalign the rest of the record.

---

## 8. CLI

```bash
csim history verify FILE.csx        # checksums, chain, payloads (JSON report)
csim history verify FILE.csx --key-file KEY  # also check an HMAC seal
csim history inspect FILE.csx       # UUID, states, head, provenance events
csim history export-json FILE.csx   # debug/export only
csim history import-json OLD.csx NEW.csx
csim history compact FILE.csx       # writes FILE.csx.backup first
csim history repair FILE.csx        # rebuilds from last snapshot + backup
csim history seal FILE.csx --key-file KEY    # HMAC seal (optional)
```

A valid file exits 0; a malformed/corrupt file exits 6 (`MALFORMED_FILE`).
