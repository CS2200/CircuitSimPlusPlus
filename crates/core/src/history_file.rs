//! Production history-file container (container v1 / payload v1).
//!
//! One `.csx` file is an append-only frame sequence:
//!
//! ```text
//! magic "CSXH" | container version | feature flags | reserved
//! frame HEAD
//! frame HISTORY 0        (base document + first states)
//! frame HISTORY n        (append-only state/event blocks)
//! frame KEYFRAME ...
//! frame SNAPSHOT         (the current document; open reads this)
//! frame INDEX            (block table, keyframe table, file metadata)
//! frame FOOTER           (state count, head, snapshot/index refs, hash chain)
//! trailer "CSXFTLR1"     (footer offset/length/CRC; backwards scan on recovery)
//! ```
//!
//! Saves append only new frames. The footer is rewritten *by appending a new
//! footer*, never by rewriting history. A torn tail is ignored by scanning back
//! to the previous valid footer. Compaction is the only full rewrite, and the
//! caller is expected to write a `.csx.backup` first.
//!
//! Container and payload versions are independent:
//! - **container** changes mean the framing/index/footer changed;
//! - **payload** changes mean the document/patch/event schema changed.
//!   Every reader carries a forward converter chain (currently v1).

use std::io::{Cursor, Read, Seek, SeekFrom, Write};
use std::path::Path;

use serde_json::{Map, Value as Json};
use sha2::{Digest as _, Sha256};

use crate::format::{Document, FORMAT_NAME, FORMAT_VERSION};
use crate::history::{
    decode_document_payload, decode_history_block, diff_document, encode_document_payload,
    encode_history_block, reconstruct, EventKind, HistoryBlock, HistoryError, HistoryEvent,
    HistoryJournal, HistoryKeyframe, HistoryState, EVENT_SCHEMA_VERSION, MAX_STATES,
    PAYLOAD_VERSION,
};

/// Container magic shared with the original one-blob prototype.
pub const FILE_MAGIC: &[u8; 4] = b"CSXH";
/// Fixed preamble length: magic + container version + feature flags + reserved.
pub const PREAMBLE_LEN: usize = 8;
/// The only container version this build writes.
pub const CONTAINER_VERSION: u8 = 1;
/// Feature bits understood by container v1.
pub const KNOWN_FEATURES: u8 = 0;
/// Largest file this reader will touch (student-controlled input).
pub const MAX_FILE_BYTES: usize = 1 << 30;
/// Largest uncompressed frame payload.
pub const MAX_FRAME_UNCOMPRESSED: usize = 256 << 20;
/// Largest accepted number of history blocks/keyframes.
pub const MAX_BLOCKS: usize = 1_000_000;
/// Default states per append block.
pub const DEFAULT_BLOCK_STATES: usize = 512;
/// Compress frame payloads at least this large.
const COMPRESS_MIN_BYTES: usize = 1024;

const FRAME_HEADER_LEN: usize = 16;
const TRAILER_LEN: usize = 32;
const TRAILER_MAGIC: &[u8; 8] = b"CSXFTLR1";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FrameKind {
    Head,
    Snapshot,
    History,
    Keyframe,
    Index,
    Footer,
    /// An optional frame this build does not understand (type >= 128).
    Optional(u8),
}

impl FrameKind {
    fn code(self) -> u8 {
        match self {
            FrameKind::Head => 1,
            FrameKind::Snapshot => 2,
            FrameKind::History => 3,
            FrameKind::Keyframe => 4,
            FrameKind::Index => 5,
            FrameKind::Footer => 6,
            FrameKind::Optional(code) => code,
        }
    }

    fn from_byte(byte: u8) -> Option<Self> {
        Some(match byte {
            1 => FrameKind::Head,
            2 => FrameKind::Snapshot,
            3 => FrameKind::History,
            4 => FrameKind::Keyframe,
            5 => FrameKind::Index,
            6 => FrameKind::Footer,
            0x80..=0xff => FrameKind::Optional(byte),
            _ => return None,
        })
    }

    fn is_optional(self) -> bool {
        matches!(self, FrameKind::Optional(_))
    }
}

const FLAG_COMPRESSED: u8 = 1;
const ZSTD_LEVEL: i32 = 12;
const ZERO_HASH: [u8; 32] = [0u8; 32];

/// Immutable identity/top-of-file data.
#[derive(Debug, Clone, PartialEq)]
pub struct FileHeader {
    /// Identity independent of the filename (survives rename/move/copy).
    pub doc_uuid: [u8; 16],
    pub created_at_ms: u64,
    pub payload_version: u8,
    pub feature_flags: u8,
    /// What created the file, for diagnostics. Never trusted as policy.
    pub created_by: String,
}

/// One frame's location (offsets are absolute file offsets).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct FrameRef {
    pub offset: u64,
    pub len: u64,
    pub crc: u32,
}

/// One append-only history block.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlockRef {
    pub frame: FrameRef,
    pub first_state: u64,
    pub state_count: u64,
    pub event_count: u64,
}

/// One stored keyframe.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyframeRef {
    pub state: u64,
    pub frame: FrameRef,
}

/// The lazily-loaded block/keyframe metadata.
#[derive(Debug, Clone, Default)]
pub struct FileIndex {
    pub blocks: Vec<BlockRef>,
    pub keyframes: Vec<KeyframeRef>,
    pub metadata: Option<Map<String, Json>>,
}

/// Keyframe policy for the container (same knobs as [`crate::history::RecorderOptions`]).
#[derive(Debug, Clone, Copy)]
pub struct FileOptions {
    pub block_states: usize,
    pub keyframe_every: usize,
    pub keyframe_gap_ms: u64,
    pub keyframe_max_states: usize,
    pub keyframe_min_states: usize,
}

impl Default for FileOptions {
    fn default() -> Self {
        Self {
            block_states: DEFAULT_BLOCK_STATES,
            keyframe_every: 0,
            keyframe_gap_ms: 0,
            keyframe_max_states: 0,
            keyframe_min_states: 0,
        }
    }
}

/// Result of `verify`.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct VerifyReport {
    pub ok: bool,
    pub container_version: u8,
    pub payload_version: u8,
    pub states: u64,
    pub events: u64,
    pub blocks: usize,
    pub keyframes: usize,
    pub bytes: u64,
    pub recovered_from_truncation: bool,
    pub errors: Vec<String>,
}

impl VerifyReport {
    fn new() -> Self {
        Self {
            ok: false,
            container_version: CONTAINER_VERSION,
            payload_version: PAYLOAD_VERSION,
            states: 0,
            events: 0,
            blocks: 0,
            keyframes: 0,
            bytes: 0,
            recovered_from_truncation: false,
            errors: Vec::new(),
        }
    }
}

/// An open history file. Opening reads the header, footer, index and current
/// snapshot only; history blocks are decoded on first use.
#[derive(Debug, Clone)]
pub struct HistoryFile {
    pub header: FileHeader,
    document: Document,
    /// The document stored in the current snapshot frame (it can lag the head
    /// after autosaves).
    snapshot_document: Document,
    /// The root document (state 0). Loaded from the first history block on
    /// open; kept on a new file until that block is written.
    base: Option<Document>,
    state_count: usize,
    head: usize,
    index: FileIndex,
    /// The snapshot frame (reused by autosaves that do not refresh it).
    snapshot_ref: FrameRef,
    /// The state the snapshot document represents.
    snapshot_state: usize,
    options: FileOptions,
    valid_len: u64,
    chain_head: [u8; 32],
    pending_states: Vec<HistoryState>,
    pending_events: Vec<HistoryEvent>,
    pending_keyframes: Vec<HistoryKeyframe>,
    last_keyframe_at: u64,
    last_keyframe_depth: usize,
    journal_cache: Option<HistoryJournal>,
    /// The file image this handle was opened from (empty for a new file).
    source: Vec<u8>,
    /// True when open ignored a torn tail (the caller should record a
    /// `recovery` event before saving again).
    pub recovered: bool,
}

impl HistoryFile {
    /// Start a brand-new file for `document` at state 0. Nothing is written
    /// until [`Self::save_to_path`]/[`Self::create_bytes`].
    pub fn new_document(document: Document, options: FileOptions) -> Self {
        let now = unix_ms_now();
        let header = FileHeader {
            doc_uuid: new_uuid(now),
            created_at_ms: now,
            payload_version: PAYLOAD_VERSION,
            feature_flags: KNOWN_FEATURES,
            created_by: format!("circuitsim-plus-plus {}", env!("CARGO_PKG_VERSION")),
        };
        Self {
            header,
            document: document.clone(),
            snapshot_document: document.clone(),
            base: Some(document),
            state_count: 1,
            head: 0,
            index: FileIndex::default(),
            snapshot_ref: FrameRef::default(),
            snapshot_state: 0,
            options,
            valid_len: 0,
            chain_head: ZERO_HASH,
            pending_states: vec![HistoryState {
                id: 0,
                at_ms: now,
                label: "initial".into(),
                parent: None,
                patch: None,
            }],
            pending_events: Vec::new(),
            pending_keyframes: Vec::new(),
            last_keyframe_at: now,
            last_keyframe_depth: 0,
            journal_cache: None,
            source: Vec::new(),
            recovered: false,
        }
    }

    /// Alias for [`Self::new_document`] with default options.
    pub fn create(document: Document) -> Self {
        Self::new_document(document, FileOptions::default())
    }

    /// Parse and open a complete file image.
    pub fn open(bytes: &[u8]) -> Result<Self, HistoryError> {
        if bytes.len() > MAX_FILE_BYTES {
            return Err(HistoryError::Format("history file is too large".into()));
        }
        if bytes.len() < PREAMBLE_LEN || &bytes[..4] != FILE_MAGIC {
            return Err(HistoryError::Format(
                "not a CircuitSim++ history container".into(),
            ));
        }
        let container = bytes[4];
        if container > CONTAINER_VERSION {
            return Err(HistoryError::Format(format!(
                "this file needs a newer CircuitSim++ (container v{container}, this build reads v{CONTAINER_VERSION})"
            )));
        }
        if container == 0 {
            return Err(HistoryError::Format("invalid container version 0".into()));
        }
        let features = bytes[5];
        if features & !KNOWN_FEATURES != 0 {
            return Err(HistoryError::Format(format!(
                "this file needs a newer CircuitSim++ (unknown feature flags 0x{features:02x})"
            )));
        }

        let head_frame = read_frame_at(bytes, PREAMBLE_LEN as u64)?;
        if head_frame.kind != FrameKind::Head {
            return Err(HistoryError::Format("missing history HEAD frame".into()));
        }
        let header = decode_header(&head_frame.payload)?;
        if header.payload_version > PAYLOAD_VERSION {
            return Err(HistoryError::Format(format!(
                "this file needs a newer CircuitSim++ (payload v{}, this build reads v{PAYLOAD_VERSION})",
                header.payload_version
            )));
        }

        let found = find_footer(bytes);
        let Some((footer, valid_len)) = found else {
            return Err(HistoryError::Format(
                "history file has no valid footer; the file may be truncated or corrupt".into(),
            ));
        };
        if footer.container_version != container || footer.payload_version != header.payload_version
        {
            return Err(HistoryError::Format(
                "footer versions do not match the HEAD frame".into(),
            ));
        }
        if footer.feature_flags & !KNOWN_FEATURES != 0 {
            return Err(HistoryError::Format(
                "footer requires unknown feature flags".into(),
            ));
        }
        let index_frame = read_frame_at(bytes, footer.index.offset)?;
        if index_frame.kind != FrameKind::Index {
            return Err(HistoryError::Format(
                "footer does not point at INDEX".into(),
            ));
        }
        if index_frame.payload_len != footer.index.len || index_frame.crc != footer.index.crc {
            return Err(HistoryError::Format(
                "footer INDEX reference does not match the frame".into(),
            ));
        }
        let index = decode_index(&index_frame.payload)?;
        let snapshot_frame = read_frame_at(bytes, footer.snapshot.offset)?;
        if snapshot_frame.kind != FrameKind::Snapshot {
            return Err(HistoryError::Format(
                "footer does not point at SNAPSHOT".into(),
            ));
        }
        if snapshot_frame.payload_len != footer.snapshot.len
            || snapshot_frame.crc != footer.snapshot.crc
        {
            return Err(HistoryError::Format(
                "footer SNAPSHOT reference does not match the frame".into(),
            ));
        }
        if snapshot_frame.payload_version > PAYLOAD_VERSION {
            return Err(HistoryError::Format(format!(
                "unsupported snapshot payload version {}",
                snapshot_frame.payload_version
            )));
        }
        let document = decode_document_payload(&snapshot_frame.payload)?;
        if footer.state_count == 0 || footer.head >= footer.state_count {
            return Err(HistoryError::Format(
                "history footer has an invalid head/count".into(),
            ));
        }
        if footer.snapshot_state > footer.head {
            return Err(HistoryError::Format(
                "history footer snapshot is newer than the head".into(),
            ));
        }
        if footer.state_count > MAX_STATES as u64 || index.blocks.len() > MAX_BLOCKS {
            return Err(HistoryError::Format(
                "history has too many states/blocks".into(),
            ));
        }
        let mut source = bytes.to_vec();
        source.truncate(valid_len as usize);
        let created_at_ms = header.created_at_ms;
        let snapshot_document = document.clone();
        let mut file = Self {
            header,
            document,
            snapshot_document,
            base: None,
            state_count: footer.state_count as usize,
            head: footer.head as usize,
            index,
            snapshot_ref: footer.snapshot,
            snapshot_state: footer.snapshot_state as usize,
            options: FileOptions::default(),
            valid_len,
            chain_head: footer.hash,
            pending_states: Vec::new(),
            pending_events: Vec::new(),
            pending_keyframes: Vec::new(),
            last_keyframe_at: created_at_ms,
            last_keyframe_depth: 0,
            journal_cache: None,
            source,
            recovered: valid_len < bytes.len() as u64,
        };
        if file.snapshot_state != file.head {
            let journal = file.load_journal()?;
            file.document = reconstruct(&journal, file.head)?;
            file.journal_cache = Some(journal);
        }
        Ok(file)
    }

    /// Open a file from disk.
    pub fn open_path(path: &Path) -> Result<Self, HistoryError> {
        let bytes = std::fs::read(path)?;
        Self::open(&bytes)
    }

    /// The current snapshot document.
    pub fn document(&self) -> &Document {
        &self.document
    }

    /// Number of states (state 0 included).
    pub fn state_count(&self) -> usize {
        self.state_count
    }

    /// The current head state id.
    pub fn head(&self) -> usize {
        self.head
    }

    pub fn uuid_hex(&self) -> String {
        hex(&self.header.doc_uuid)
    }

    pub fn metadata(&self) -> Option<&Map<String, Json>> {
        self.index.metadata.as_ref()
    }

    /// Replace file-level metadata. Written on the next save.
    pub fn set_metadata(&mut self, metadata: Option<Map<String, Json>>) {
        self.index.metadata = metadata;
        self.journal_cache = None;
    }

    /// Record `document` as a new undo-step state. Returns `None` when nothing
    /// changed (so a no-op save adds no noise).
    pub fn commit(
        &mut self,
        document: &Document,
        label: impl Into<String>,
        at_ms: u64,
    ) -> Result<Option<usize>, HistoryError> {
        if &self.document == document {
            return Ok(None);
        }
        if self.state_count >= MAX_STATES {
            return Err(HistoryError::Format("history state cap reached".into()));
        }
        let patch = diff_document(&self.document, document)
            .ok_or_else(|| HistoryError::Format("changed document produced no patch".into()))?;
        let id = self.state_count;
        let label = label.into();
        let parent = self.head;
        self.pending_states.push(HistoryState {
            id,
            at_ms,
            label: label.clone(),
            parent: Some(parent),
            patch: Some(patch),
        });
        self.pending_events.push(HistoryEvent {
            schema: EVENT_SCHEMA_VERSION,
            at_ms,
            kind: EventKind::Commit,
            label,
            state: id,
            meta: None,
        });
        self.document = document.clone();
        self.head = id;
        self.state_count += 1;
        self.journal_cache = None;
        self.maybe_keyframe(document, id, at_ms);
        Ok(Some(id))
    }

    /// Record an arbitrary provenance event at the current head.
    pub fn record_event(
        &mut self,
        kind: EventKind,
        label: impl Into<String>,
        at_ms: u64,
        meta: Option<Map<String, Json>>,
    ) {
        self.pending_events.push(HistoryEvent {
            schema: EVENT_SCHEMA_VERSION,
            at_ms,
            kind,
            label: label.into(),
            state: self.head,
            meta,
        });
        self.journal_cache = None;
    }

    /// Record a save/autosave event. Cheap: it does not create a state.
    pub fn record_save(&mut self, autosave: bool, at_ms: u64) {
        let kind = if autosave {
            EventKind::Autosave
        } else {
            EventKind::Save
        };
        self.record_event(kind, kind.name(), at_ms, None);
    }

    /// Append a `recovery` event after a torn tail was ignored.
    pub fn record_recovery(&mut self, at_ms: u64, detail: impl Into<String>) {
        let mut meta = Map::new();
        meta.insert("detail".into(), Json::String(detail.into()));
        self.record_event(
            EventKind::Recovery,
            "recovered torn tail",
            at_ms,
            Some(meta),
        );
    }

    fn maybe_keyframe(&mut self, document: &Document, id: usize, at_ms: u64) {
        let depth = self.state_count; // id is the depth on a linear history
        let by_depth =
            self.options.keyframe_every > 0 && depth.is_multiple_of(self.options.keyframe_every);
        let by_gap = self.options.keyframe_gap_ms > 0
            && at_ms.saturating_sub(self.last_keyframe_at) >= self.options.keyframe_gap_ms
            && depth.saturating_sub(self.last_keyframe_depth) >= self.options.keyframe_min_states;
        let by_max = self.options.keyframe_max_states > 0
            && depth.saturating_sub(self.last_keyframe_depth) >= self.options.keyframe_max_states;
        if by_depth || by_gap || by_max {
            self.pending_keyframes.push(HistoryKeyframe {
                state: id,
                document: document.clone(),
            });
            self.last_keyframe_at = at_ms;
            self.last_keyframe_depth = depth;
        }
    }

    /// Load and cache the full journal by decoding every history block.
    pub fn journal(&mut self) -> Result<&HistoryJournal, HistoryError> {
        if self.journal_cache.is_none() {
            self.journal_cache = Some(self.load_journal()?);
        }
        Ok(self.journal_cache.as_ref().expect("just cached"))
    }

    fn load_journal(&self) -> Result<HistoryJournal, HistoryError> {
        // Pending data belongs to a not-yet-written file or an unsaved tail;
        // include it so callers see the live journal.
        let mut base: Option<Document> = None;
        let mut states: Vec<HistoryState> = Vec::new();
        let mut events: Vec<HistoryEvent> = Vec::new();
        for block_ref in &self.index.blocks {
            let bytes = self.read_block_frame(block_ref.frame)?;
            let block = decode_history_block(&bytes)?;
            if block.first_state != states.len() {
                return Err(HistoryError::Format(format!(
                    "history block starts at {} but {} states are loaded",
                    block.first_state,
                    states.len()
                )));
            }
            if base.is_none() {
                if let Some(document) = block.base {
                    base = Some(document);
                }
            }
            states.extend(block.states);
            events.extend(block.events);
        }
        for state in &self.pending_states {
            if state.id != states.len() {
                return Err(HistoryError::Format(
                    "pending history state is not sequential".into(),
                ));
            }
            states.push(state.clone());
        }
        events.extend(self.pending_events.iter().cloned());
        let mut keyframes: Vec<HistoryKeyframe> = Vec::new();
        for keyframe_ref in &self.index.keyframes {
            let bytes = self.read_block_frame(keyframe_ref.frame)?;
            keyframes.push(HistoryKeyframe {
                state: keyframe_ref.state as usize,
                document: decode_document_payload(&bytes)?,
            });
        }
        keyframes.extend(self.pending_keyframes.iter().cloned());
        // The current snapshot is a free keyframe for the state it represents.
        if !keyframes.iter().any(|k| k.state == self.snapshot_state) {
            keyframes.push(HistoryKeyframe {
                state: self.snapshot_state,
                document: self.snapshot_document.clone(),
            });
        }
        keyframes.sort_by_key(|k| k.state);
        keyframes.dedup_by_key(|k| k.state);
        let Some(base) = base.or_else(|| self.base.clone()).or_else(|| {
            if self.head == 0 {
                Some(self.document.clone())
            } else {
                None
            }
        }) else {
            return Err(HistoryError::Format(
                "history has no base document (missing first block)".into(),
            ));
        };
        if states.len() != self.state_count {
            return Err(HistoryError::Format(format!(
                "history footer says {} states but blocks hold {}",
                self.state_count,
                states.len()
            )));
        }
        Ok(HistoryJournal {
            base,
            states,
            events,
            head: self.head,
            keyframes: Some(keyframes),
            metadata: self.index.metadata.clone(),
        })
    }

    /// Reconstruct a state (uses the current snapshot for the head).
    pub fn reconstruct(&mut self, state: usize) -> Result<Document, HistoryError> {
        if state == self.snapshot_state {
            return Ok(self.snapshot_document.clone());
        }
        let journal = self.journal()?.clone();
        reconstruct(&journal, state)
    }

    /// Every event in the file (loads history blocks).
    pub fn events(&mut self) -> Result<Vec<HistoryEvent>, HistoryError> {
        Ok(self.journal()?.events.clone())
    }

    /// Build the bytes for a brand-new file from the live state. Used by first
    /// save and by compaction.
    pub fn create_bytes(&mut self) -> Result<Vec<u8>, HistoryError> {
        let bytes = self.rewrite_bytes()?;
        self.source = bytes.clone();
        Ok(bytes)
    }

    /// Write a brand-new file atomically.
    pub fn save_new_to_path(&mut self, path: &Path) -> Result<(), HistoryError> {
        let bytes = self.create_bytes()?;
        crate::format::write_atomic_bytes(path, &bytes)?;
        Ok(())
    }

    /// Save to `path`: create the file on first save, append only afterwards.
    pub fn save_to_path(
        &mut self,
        path: &Path,
        autosave: bool,
        at_ms: u64,
    ) -> Result<(), HistoryError> {
        self.record_save(autosave, at_ms);
        if self.valid_len == 0 {
            self.save_new_to_path(path)
        } else {
            let appended = self.flush_with_snapshot(!autosave)?;
            if let Some(bytes) = appended {
                append_bytes_to_path(path, self.valid_len, &bytes)?;
            }
            Ok(())
        }
    }

    /// Validate and persist pending states/events/keyframes by appending frames.
    /// Returns `None` when there is nothing to write.
    pub fn flush(&mut self) -> Result<Option<Vec<u8>>, HistoryError> {
        self.flush_with_snapshot(true)
    }

    /// Like [`Self::flush`], but an autosave may reuse the previous snapshot so
    /// the file does not grow by one full document per keystroke burst.
    pub fn flush_with_snapshot(
        &mut self,
        include_snapshot: bool,
    ) -> Result<Option<Vec<u8>>, HistoryError> {
        if self.pending_states.is_empty()
            && self.pending_events.is_empty()
            && self.pending_keyframes.is_empty()
        {
            return Ok(None);
        }
        if self.valid_len == 0 {
            return Err(HistoryError::Format(
                "flush needs an existing container; use create_bytes for a new file".into(),
            ));
        }
        let base = self.valid_len;
        let mut out = Vec::new();
        let mut chain = self.chain_head;
        let mut new_blocks: Vec<BlockRef> = Vec::new();
        let mut new_keyframes: Vec<KeyframeRef> = Vec::new();

        // States, in block-sized runs. Events ride with the last state block.
        let block_size = self.options.block_states.max(1);
        let mut cursor = 0;
        while cursor < self.pending_states.len() {
            let end = (cursor + block_size).min(self.pending_states.len());
            let events = if end == self.pending_states.len() {
                std::mem::take(&mut self.pending_events)
            } else {
                Vec::new()
            };
            let block = HistoryBlock {
                first_state: self.pending_states[cursor].id,
                base: None,
                states: self.pending_states[cursor..end].to_vec(),
                events: events.clone(),
            };
            let payload = encode_history_block(&block)?;
            let frame = write_frame(&mut out, base, FrameKind::History, &payload, true)?;
            chain = chain_frame(chain, &out[frame_relative(frame, base)]);
            new_blocks.push(BlockRef {
                frame,
                first_state: block.first_state as u64,
                state_count: block.states.len() as u64,
                event_count: events.len() as u64,
            });
            cursor = end;
        }
        if !self.pending_events.is_empty() {
            let block = HistoryBlock {
                first_state: self.state_count,
                base: None,
                states: Vec::new(),
                events: std::mem::take(&mut self.pending_events),
            };
            let payload = encode_history_block(&block)?;
            let frame = write_frame(&mut out, base, FrameKind::History, &payload, true)?;
            chain = chain_frame(chain, &out[frame_relative(frame, base)]);
            new_blocks.push(BlockRef {
                frame,
                first_state: block.first_state as u64,
                state_count: 0,
                event_count: block.events.len() as u64,
            });
        }

        for keyframe in std::mem::take(&mut self.pending_keyframes) {
            let payload = encode_document_payload(&keyframe.document)?;
            let frame = write_frame(&mut out, base, FrameKind::Keyframe, &payload, true)?;
            chain = chain_frame(chain, &out[frame_relative(frame, base)]);
            new_keyframes.push(KeyframeRef {
                state: keyframe.state as u64,
                frame,
            });
        }

        // Snapshot (when refreshed) + index + footer are the newest frames.
        // Refresh a lagging snapshot periodically so a file that only ever sees
        // autosaves still opens without replaying an unbounded number of blocks.
        let refresh_snapshot = include_snapshot
            || self.snapshot_ref.offset == 0
            || self.head.saturating_sub(self.snapshot_state) >= 256;
        let snapshot_frame = if refresh_snapshot {
            let snapshot_payload = encode_document_payload(&self.document)?;
            let frame = write_frame(&mut out, base, FrameKind::Snapshot, &snapshot_payload, true)?;
            chain = chain_frame(chain, &out[frame_relative(frame, base)]);
            self.snapshot_ref = frame;
            self.snapshot_state = self.head;
            self.snapshot_document = self.document.clone();
            frame
        } else {
            self.snapshot_ref
        };

        self.index.blocks.extend(new_blocks);
        self.index.keyframes.extend(new_keyframes);
        let index_payload = encode_index(&self.index)?;
        let index_frame = write_frame(&mut out, base, FrameKind::Index, &index_payload, true)?;
        chain = chain_frame(chain, &out[frame_relative(index_frame, base)]);

        let footer_payload = encode_footer(
            self.state_count as u64,
            self.head as u64,
            snapshot_frame,
            self.snapshot_state as u64,
            index_frame,
            chain,
        )?;
        let footer_frame = write_frame(&mut out, base, FrameKind::Footer, &footer_payload, false)?;
        let footer_end = base + out.len() as u64;
        write_trailer(&mut out, footer_frame, footer_end);
        // The footer's own hash is stored inside its payload; verify the frame
        // chain commit is the stored hash.
        let footer = decode_footer(&footer_payload)?;
        self.chain_head = footer.hash;
        self.valid_len = base + out.len() as u64;
        self.journal_cache = None;
        self.pending_states.clear();
        Ok(Some(out))
    }

    /// Verify the full container, including every frame checksum, the hash
    /// chain, the index, and every payload decoder.
    pub fn verify(&mut self) -> VerifyReport {
        let mut report = VerifyReport::new();
        report.states = self.state_count as u64;
        report.blocks = self.index.blocks.len();
        report.keyframes = self.index.keyframes.len();
        report.recovered_from_truncation = self.recovered;
        report.payload_version = self.header.payload_version;
        report.bytes = self.valid_len;
        if self.recovered {
            report
                .errors
                .push("torn tail ignored; file was recovered to its previous footer".into());
        }
        if !self.source.is_empty() {
            match find_footer(&self.source) {
                Some((footer, valid_len)) => {
                    if valid_len != self.valid_len {
                        report
                            .errors
                            .push("footer length does not match the open file length".into());
                    }
                    if let Err(error) = verify_chain(&self.source, &footer, valid_len) {
                        report.errors.push(error.to_string());
                    }
                }
                None => report.errors.push("no valid footer found".into()),
            }
        }
        match self.load_journal() {
            Ok(journal) => {
                report.events = journal.events.len() as u64;
                if journal.states.len() != self.state_count {
                    report
                        .errors
                        .push("state count does not match the block table".into());
                }
                for (index, state) in journal.states.iter().enumerate() {
                    if state.id != index {
                        report
                            .errors
                            .push(format!("state {index} has id {}", state.id));
                        break;
                    }
                }
                if journal.head >= journal.states.len() {
                    report.errors.push("head points outside the history".into());
                }
                for block in &self.index.blocks {
                    if block.first_state + block.state_count > self.state_count as u64 {
                        report
                            .errors
                            .push("block range exceeds the state count".into());
                    }
                }
                for keyframe in &self.index.keyframes {
                    if keyframe.state >= self.state_count as u64 {
                        report
                            .errors
                            .push("keyframe points outside the history".into());
                    }
                }
            }
            Err(error) => report.errors.push(error.to_string()),
        }
        report.ok = report.errors.is_empty();
        report
    }

    /// Rewrite the whole file from the live journal (compaction). The caller
    /// must write a backup first.
    pub fn rewrite_bytes(&mut self) -> Result<Vec<u8>, HistoryError> {
        let journal = self.load_journal()?;
        if journal.states.len() != self.state_count {
            return Err(HistoryError::Format(
                "cannot rewrite a journal with a mismatched state count".into(),
            ));
        }
        let mut out = Vec::new();
        out.extend_from_slice(FILE_MAGIC);
        out.push(CONTAINER_VERSION);
        out.push(self.header.feature_flags);
        out.push(0);
        out.push(0);
        let mut chain = ZERO_HASH;
        let head_payload = encode_header(&self.header)?;
        let head_frame = write_frame(&mut out, 0, FrameKind::Head, &head_payload, false)?;
        chain = chain_frame(chain, &out[frame_relative(head_frame, 0)]);
        // Preserve optional frames this build does not understand.
        if !self.source.is_empty() {
            let mut offset = PREAMBLE_LEN as u64;
            while let Ok(frame) = read_frame_at(&self.source, offset) {
                let frame_len = FRAME_HEADER_LEN as u64 + frame.payload_len;
                if frame.kind.is_optional() {
                    let start = offset as usize;
                    let end = start + frame_len as usize;
                    let raw = &self.source[start..end];
                    out.extend_from_slice(raw);
                    chain = chain_frame(chain, raw);
                }
                offset += frame_len;
                if frame.kind == FrameKind::Footer {
                    break;
                }
            }
        }

        let block_size = self.options.block_states.max(1);
        let mut blocks: Vec<BlockRef> = Vec::new();
        let mut keyframes: Vec<KeyframeRef> = Vec::new();
        let mut event_at = 0usize;
        let mut first = true;
        let mut cursor = 0;
        while cursor < journal.states.len() {
            let end = (cursor + block_size).min(journal.states.len());
            let states = journal.states[cursor..end].to_vec();
            let last_state = states.last().map(|s| s.id).unwrap_or(0);
            // Give this block every event whose state is at or before its last
            // state and after the previous block's last state.
            let previous_last = cursor.checked_sub(1).map(|i| journal.states[i].id);
            let events: Vec<HistoryEvent> = journal.events[event_at..]
                .iter()
                .take_while(|e| match previous_last {
                    Some(previous) => e.state > previous && e.state <= last_state,
                    None => e.state <= last_state,
                })
                .cloned()
                .collect();
            event_at += events.len();
            let block = HistoryBlock {
                first_state: states[0].id,
                base: if first {
                    Some(journal.base.clone())
                } else {
                    None
                },
                states,
                events: events.clone(),
            };
            let payload = encode_history_block(&block)?;
            let frame = write_frame(&mut out, 0, FrameKind::History, &payload, true)?;
            chain = chain_frame(chain, &out[frame_relative(frame, 0)]);
            blocks.push(BlockRef {
                frame,
                first_state: block.first_state as u64,
                state_count: block.states.len() as u64,
                event_count: events.len() as u64,
            });
            first = false;
            cursor = end;
        }
        if event_at < journal.events.len() {
            let block = HistoryBlock {
                first_state: journal.states.len(),
                base: None,
                states: Vec::new(),
                events: journal.events[event_at..].to_vec(),
            };
            let payload = encode_history_block(&block)?;
            let frame = write_frame(&mut out, 0, FrameKind::History, &payload, true)?;
            chain = chain_frame(chain, &out[frame_relative(frame, 0)]);
            blocks.push(BlockRef {
                frame,
                first_state: block.first_state as u64,
                state_count: 0,
                event_count: block.events.len() as u64,
            });
        }
        let stored_keyframes = journal.keyframes.clone().unwrap_or_default();
        for keyframe in stored_keyframes {
            if keyframe.state >= journal.states.len() {
                continue;
            }
            let payload = encode_document_payload(&keyframe.document)?;
            let frame = write_frame(&mut out, 0, FrameKind::Keyframe, &payload, true)?;
            chain = chain_frame(chain, &out[frame_relative(frame, 0)]);
            keyframes.push(KeyframeRef {
                state: keyframe.state as u64,
                frame,
            });
        }
        let snapshot_payload = encode_document_payload(&self.document)?;
        let snapshot_frame =
            write_frame(&mut out, 0, FrameKind::Snapshot, &snapshot_payload, true)?;
        chain = chain_frame(chain, &out[frame_relative(snapshot_frame, 0)]);
        self.snapshot_ref = snapshot_frame;
        self.snapshot_state = self.head;
        self.snapshot_document = self.document.clone();
        self.index.blocks = blocks;
        self.index.keyframes = keyframes;
        let index_payload = encode_index(&self.index)?;
        let index_frame = write_frame(&mut out, 0, FrameKind::Index, &index_payload, true)?;
        chain = chain_frame(chain, &out[frame_relative(index_frame, 0)]);
        let footer_payload = encode_footer(
            self.state_count as u64,
            self.head as u64,
            snapshot_frame,
            self.snapshot_state as u64,
            index_frame,
            chain,
        )?;
        let footer_frame = write_frame(&mut out, 0, FrameKind::Footer, &footer_payload, false)?;
        let footer_end = out.len() as u64;
        write_trailer(&mut out, footer_frame, footer_end);
        self.chain_head = decode_footer(&footer_payload)?.hash;
        self.valid_len = out.len() as u64;
        self.source = out.clone();
        self.recovered = false;
        self.pending_states.clear();
        self.pending_events.clear();
        self.pending_keyframes.clear();
        self.journal_cache = None;
        Ok(out)
    }

    /// Rewrite the file on disk, writing `path.backup` first. Returns the
    /// backup path. The backup is fsynced before the new file replaces `path`.
    pub fn compact_to_path(&mut self, path: &Path) -> Result<std::path::PathBuf, HistoryError> {
        let backup = backup_path(path);
        if path.exists() {
            std::fs::copy(path, &backup)?;
            if let Ok(file) = std::fs::File::open(&backup) {
                let _ = file.sync_all();
            }
        }
        let bytes = self.rewrite_bytes()?;
        crate::format::write_atomic_bytes(path, &bytes)?;
        Ok(backup)
    }

    /// True when the file is at/above the soft compaction threshold.
    pub fn needs_compaction(&self, soft_limit_bytes: u64) -> bool {
        self.valid_len >= soft_limit_bytes
    }
}

// -----------------------------------------------------------------------------
// Frame I/O
// -----------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Frame {
    kind: FrameKind,
    payload_version: u8,
    payload: Vec<u8>,
    payload_len: u64,
    crc: u32,
}

fn frame_relative(frame: FrameRef, base: u64) -> std::ops::Range<usize> {
    let start = frame.offset.saturating_sub(base) as usize;
    start..(start + frame.len as usize + FRAME_HEADER_LEN)
}

fn read_frame_at(bytes: &[u8], offset: u64) -> Result<Frame, HistoryError> {
    let start = usize::try_from(offset)
        .map_err(|_| HistoryError::Format("frame offset does not fit memory".into()))?;
    let header_end = start
        .checked_add(FRAME_HEADER_LEN)
        .ok_or_else(|| HistoryError::Format("frame offset overflow".into()))?;
    let header = bytes
        .get(start..header_end)
        .ok_or_else(|| HistoryError::Format("truncated frame header".into()))?;
    let kind_byte = header[0];
    let kind = FrameKind::from_byte(kind_byte)
        .ok_or_else(|| HistoryError::Format(format!("unknown required frame type {kind_byte}")))?;
    let flags = header[1];
    if flags & !FLAG_COMPRESSED != 0 {
        return Err(HistoryError::Format(format!(
            "frame uses unknown flags 0x{flags:02x}"
        )));
    }
    let payload_version = header[2];
    let mut len_bytes = [0u8; 8];
    len_bytes.copy_from_slice(&header[4..12]);
    let payload_len = u64::from_le_bytes(len_bytes);
    let mut crc_bytes = [0u8; 4];
    crc_bytes.copy_from_slice(&header[12..16]);
    let crc = u32::from_le_bytes(crc_bytes);
    if payload_len as usize > MAX_FRAME_UNCOMPRESSED {
        return Err(HistoryError::Format("frame payload is too large".into()));
    }
    let payload_end = header_end
        .checked_add(payload_len as usize)
        .ok_or_else(|| HistoryError::Format("frame payload length overflow".into()))?;
    let stored = bytes
        .get(header_end..payload_end)
        .ok_or_else(|| HistoryError::Format("truncated frame payload".into()))?;
    let actual_crc = crc32c(stored);
    if actual_crc != crc {
        return Err(HistoryError::Format(format!(
            "frame checksum mismatch at {offset}"
        )));
    }
    let payload = if flags & FLAG_COMPRESSED != 0 {
        decompress_limited(stored, MAX_FRAME_UNCOMPRESSED)?
    } else {
        stored.to_vec()
    };
    Ok(Frame {
        kind,
        payload_version,
        payload,
        payload_len,
        crc,
    })
}

fn write_frame(
    out: &mut Vec<u8>,
    base: u64,
    kind: FrameKind,
    payload: &[u8],
    compress: bool,
) -> Result<FrameRef, HistoryError> {
    let (stored, flags) = if compress && payload.len() >= COMPRESS_MIN_BYTES {
        (zstd::bulk::compress(payload, ZSTD_LEVEL)?, FLAG_COMPRESSED)
    } else {
        (payload.to_vec(), 0)
    };
    if stored.len() > MAX_FRAME_UNCOMPRESSED {
        return Err(HistoryError::Format("frame payload is too large".into()));
    }
    let offset = base + out.len() as u64;
    let crc = crc32c(&stored);
    out.push(kind.code());
    out.push(flags);
    out.push(
        if matches!(
            kind,
            FrameKind::History | FrameKind::Snapshot | FrameKind::Keyframe
        ) {
            PAYLOAD_VERSION
        } else {
            0
        },
    );
    out.push(0);
    out.extend_from_slice(&(stored.len() as u64).to_le_bytes());
    out.extend_from_slice(&crc.to_le_bytes());
    out.extend_from_slice(&stored);
    Ok(FrameRef {
        offset,
        len: stored.len() as u64,
        crc,
    })
}

fn chain_frame(previous: [u8; 32], frame_bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(previous);
    hasher.update(frame_bytes);
    hasher.finalize().into()
}

fn decompress_limited(bytes: &[u8], max: usize) -> Result<Vec<u8>, HistoryError> {
    let mut decoder = zstd::stream::read::Decoder::new(Cursor::new(bytes))?;
    let mut out = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let n = decoder.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > max {
            return Err(HistoryError::Format(
                "decompressed frame is too large".into(),
            ));
        }
        out.extend_from_slice(&chunk[..n]);
    }
    Ok(out)
}

fn append_bytes_to_path(path: &Path, valid_len: u64, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)?;
    let len = file.metadata()?.len();
    if len < valid_len {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "history file shrank while it was open",
        ));
    }
    if len > valid_len {
        file.set_len(valid_len)?;
    }
    file.seek(SeekFrom::Start(valid_len))?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn backup_path(path: &Path) -> std::path::PathBuf {
    let mut name = path
        .file_name()
        .map(|s| s.to_os_string())
        .unwrap_or_else(|| "circuit.csx".into());
    name.push(".backup");
    path.with_file_name(name)
}

// -----------------------------------------------------------------------------
// Footer discovery / recovery
// -----------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Footer {
    container_version: u8,
    payload_version: u8,
    feature_flags: u8,
    state_count: u64,
    head: u64,
    snapshot: FrameRef,
    snapshot_state: u64,
    index: FrameRef,
    prev_chain: [u8; 32],
    hash: [u8; 32],
    /// Absolute offset of the FOOTER frame this record came from.
    frame_offset: u64,
}

fn find_footer(bytes: &[u8]) -> Option<(Footer, u64)> {
    if bytes.len() < PREAMBLE_LEN + TRAILER_LEN {
        return None;
    }
    let mut positions: Vec<usize> = Vec::new();
    let last = bytes.len() - TRAILER_LEN;
    if bytes[last..last + 8] == TRAILER_MAGIC[..] {
        positions.push(last);
    }
    // A partial append can hide the newest trailer; scan backwards for the
    // previous valid one. Normal opens take the fast path above.
    if positions.is_empty() {
        let mut i = last;
        while i > PREAMBLE_LEN {
            i -= 1;
            if bytes.get(i..i + 8) == Some(&TRAILER_MAGIC[..]) {
                positions.push(i);
                if positions.len() >= 8 {
                    break;
                }
            }
        }
    }
    for trailer_pos in positions {
        if let Some(found) = parse_trailer(bytes, trailer_pos) {
            return Some(found);
        }
    }
    None
}

fn parse_trailer(bytes: &[u8], trailer_pos: usize) -> Option<(Footer, u64)> {
    let trailer = bytes.get(trailer_pos..trailer_pos + TRAILER_LEN)?;
    if &trailer[..8] != TRAILER_MAGIC {
        return None;
    }
    let offset = u64::from_le_bytes(trailer[8..16].try_into().ok()?);
    let len = u64::from_le_bytes(trailer[16..24].try_into().ok()?);
    let crc = u32::from_le_bytes(trailer[24..28].try_into().ok()?);
    if offset as usize >= trailer_pos {
        return None;
    }
    let frame = read_frame_at(bytes, offset).ok()?;
    if frame.kind != FrameKind::Footer || frame.payload_len != len || frame.crc != crc {
        return None;
    }
    let frame_end = offset as usize + FRAME_HEADER_LEN + len as usize;
    if frame_end != trailer_pos {
        return None;
    }
    let mut footer = decode_footer(&frame.payload).ok()?;
    footer.frame_offset = offset;
    Some((footer, (trailer_pos + TRAILER_LEN) as u64))
}

/// Recompute the SHA-256 frame chain from HEAD to the authoritative footer.
fn verify_chain(bytes: &[u8], footer: &Footer, valid_len: u64) -> Result<(), HistoryError> {
    let mut chain = ZERO_HASH;
    let mut offset = PREAMBLE_LEN as u64;
    while offset < valid_len {
        let frame = read_frame_at(bytes, offset)?;
        let frame_len = FRAME_HEADER_LEN as u64 + frame.payload_len;
        let end = offset
            .checked_add(frame_len)
            .ok_or_else(|| HistoryError::Format("frame chain offset overflow".into()))?;
        if end > valid_len {
            return Err(HistoryError::Format(
                "frame extends past the valid file".into(),
            ));
        }
        if frame.kind == FrameKind::Footer {
            let parsed = decode_footer(&frame.payload)?;
            let expected = if offset == footer.frame_offset {
                footer.prev_chain
            } else {
                parsed.prev_chain
            };
            if chain != expected {
                return Err(HistoryError::Format(
                    "footer hash chain does not match".into(),
                ));
            }
            if offset == footer.frame_offset {
                return Ok(());
            }
            // An older footer's own hash seeds the frames appended after it.
            chain = parsed.hash;
            let after_trailer = end + TRAILER_LEN as u64;
            let trailer = bytes
                .get(end as usize..after_trailer as usize)
                .ok_or_else(|| HistoryError::Format("missing trailer after footer".into()))?;
            if trailer.get(..8) != Some(&TRAILER_MAGIC[..]) {
                return Err(HistoryError::Format("bad trailer after footer".into()));
            }
            offset = after_trailer;
            continue;
        }
        let raw = bytes
            .get(offset as usize..end as usize)
            .ok_or_else(|| HistoryError::Format("truncated frame in chain".into()))?;
        chain = chain_frame(chain, raw);
        offset = end;
    }
    Err(HistoryError::Format(
        "footer is not part of the frame chain".into(),
    ))
}

// -----------------------------------------------------------------------------
// HEADER / INDEX / FOOTER payloads
// -----------------------------------------------------------------------------

fn encode_header(header: &FileHeader) -> Result<Vec<u8>, HistoryError> {
    let mut w = Buf::new();
    w.u8(1); // header schema
    w.bytes(&header.doc_uuid);
    w.u64(header.created_at_ms);
    w.u8(header.payload_version);
    w.u8(header.feature_flags);
    w.str(&header.created_by)?;
    Ok(w.finish())
}

fn decode_header(bytes: &[u8]) -> Result<FileHeader, HistoryError> {
    let mut r = CursorBuf::new(bytes);
    if r.u8()? != 1 {
        return Err(HistoryError::Format("unsupported HEAD schema".into()));
    }
    let mut doc_uuid = [0u8; 16];
    doc_uuid.copy_from_slice(r.bytes(16)?);
    let created_at_ms = r.u64()?;
    let payload_version = r.u8()?;
    let feature_flags = r.u8()?;
    let created_by = r.str()?;
    Ok(FileHeader {
        doc_uuid,
        created_at_ms,
        payload_version,
        feature_flags,
        created_by,
    })
}

fn encode_index(index: &FileIndex) -> Result<Vec<u8>, HistoryError> {
    if index.blocks.len() > MAX_BLOCKS || index.keyframes.len() > MAX_BLOCKS {
        return Err(HistoryError::Format("history index is too large".into()));
    }
    let mut w = Buf::new();
    w.u8(1);
    w.u64(index.blocks.len() as u64);
    for block in &index.blocks {
        w.u64(block.frame.offset);
        w.u64(block.frame.len);
        w.u32(block.frame.crc);
        w.u64(block.first_state);
        w.u64(block.state_count);
        w.u64(block.event_count);
    }
    w.u64(index.keyframes.len() as u64);
    for keyframe in &index.keyframes {
        w.u64(keyframe.state);
        w.u64(keyframe.frame.offset);
        w.u64(keyframe.frame.len);
        w.u32(keyframe.frame.crc);
    }
    match &index.metadata {
        Some(metadata) => {
            w.u8(1);
            let text = serde_json::to_vec(metadata)?;
            if text.len() > crate::history::MAX_JSON_BYTES {
                return Err(HistoryError::Format("file metadata is too large".into()));
            }
            w.u64(text.len() as u64);
            w.bytes(&text);
        }
        None => w.u8(0),
    }
    Ok(w.finish())
}

fn decode_index(bytes: &[u8]) -> Result<FileIndex, HistoryError> {
    let mut r = CursorBuf::new(bytes);
    if r.u8()? != 1 {
        return Err(HistoryError::Format("unsupported INDEX schema".into()));
    }
    let block_count = limit_count(r.u64()?, MAX_BLOCKS, "blocks")?;
    let mut blocks = Vec::with_capacity(block_count.min(4096));
    for _ in 0..block_count {
        blocks.push(BlockRef {
            frame: FrameRef {
                offset: r.u64()?,
                len: r.u64()?,
                crc: r.u32()?,
            },
            first_state: r.u64()?,
            state_count: r.u64()?,
            event_count: r.u64()?,
        });
    }
    let keyframe_count = limit_count(r.u64()?, MAX_BLOCKS, "keyframes")?;
    let mut keyframes = Vec::with_capacity(keyframe_count.min(4096));
    for _ in 0..keyframe_count {
        keyframes.push(KeyframeRef {
            state: r.u64()?,
            frame: FrameRef {
                offset: r.u64()?,
                len: r.u64()?,
                crc: r.u32()?,
            },
        });
    }
    let metadata = if r.u8()? == 0 {
        None
    } else {
        let len = r.len()? as usize;
        if len > crate::history::MAX_JSON_BYTES {
            return Err(HistoryError::Format("file metadata is too large".into()));
        }
        let value: Json = serde_json::from_slice(r.bytes(len)?)?;
        Some(match value {
            Json::Object(map) => map,
            _ => {
                return Err(HistoryError::Format(
                    "file metadata is not an object".into(),
                ))
            }
        })
    };
    if !r.at_end() {
        return Err(HistoryError::Format("trailing bytes after INDEX".into()));
    }
    Ok(FileIndex {
        blocks,
        keyframes,
        metadata,
    })
}

fn encode_footer(
    state_count: u64,
    head: u64,
    snapshot: FrameRef,
    snapshot_state: u64,
    index: FrameRef,
    prev_chain: [u8; 32],
) -> Result<Vec<u8>, HistoryError> {
    let mut w = Buf::new();
    w.u8(1);
    w.u8(CONTAINER_VERSION);
    w.u8(PAYLOAD_VERSION);
    w.u8(KNOWN_FEATURES);
    w.u64(state_count);
    w.u64(head);
    w.u64(snapshot.offset);
    w.u64(snapshot.len);
    w.u32(snapshot.crc);
    w.u64(snapshot_state);
    w.u64(index.offset);
    w.u64(index.len);
    w.u32(index.crc);
    w.bytes(&prev_chain);
    let without_hash = w.finish();
    let hash = footer_hash(prev_chain, &without_hash);
    let mut out = without_hash;
    out.extend_from_slice(&hash);
    Ok(out)
}

fn decode_footer(bytes: &[u8]) -> Result<Footer, HistoryError> {
    let mut r = CursorBuf::new(bytes);
    if r.u8()? != 1 {
        return Err(HistoryError::Format("unsupported FOOTER schema".into()));
    }
    let container_version = r.u8()?;
    let payload_version = r.u8()?;
    let feature_flags = r.u8()?;
    let state_count = r.u64()?;
    let head = r.u64()?;
    let snapshot_offset = r.u64()?;
    let snapshot_len = r.u64()?;
    let snapshot_crc = r.u32()?;
    let snapshot_state = r.u64()?;
    let index_offset = r.u64()?;
    let index_len = r.u64()?;
    let index_crc = r.u32()?;
    let mut prev_chain = [0u8; 32];
    prev_chain.copy_from_slice(r.bytes(32)?);
    let without_hash_len = r.pos;
    let mut hash = [0u8; 32];
    hash.copy_from_slice(r.bytes(32)?);
    if !r.at_end() {
        return Err(HistoryError::Format("trailing bytes after FOOTER".into()));
    }
    let expected = footer_hash(prev_chain, &bytes[..without_hash_len]);
    if hash != expected {
        return Err(HistoryError::Format("footer hash mismatch".into()));
    }
    Ok(Footer {
        container_version,
        payload_version,
        feature_flags,
        state_count,
        head,
        snapshot: FrameRef {
            offset: snapshot_offset,
            len: snapshot_len,
            crc: snapshot_crc,
        },
        snapshot_state,
        index: FrameRef {
            offset: index_offset,
            len: index_len,
            crc: index_crc,
        },
        prev_chain,
        hash,
        frame_offset: 0,
    })
}

fn footer_hash(prev_chain: [u8; 32], payload_without_hash: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(prev_chain);
    hasher.update(payload_without_hash);
    hasher.finalize().into()
}

fn write_trailer(out: &mut Vec<u8>, footer: FrameRef, _footer_end: u64) {
    out.extend_from_slice(TRAILER_MAGIC);
    out.extend_from_slice(&footer.offset.to_le_bytes());
    out.extend_from_slice(&footer.len.to_le_bytes());
    out.extend_from_slice(&footer.crc.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
}

impl HistoryFile {
    fn read_block_frame(&self, frame: FrameRef) -> Result<Vec<u8>, HistoryError> {
        if self.source.is_empty() {
            return Err(HistoryError::Format(
                "history blocks are not available in this handle".into(),
            ));
        }
        let parsed = read_frame_at(&self.source, frame.offset)?;
        if parsed.payload_len != frame.len || parsed.crc != frame.crc {
            return Err(HistoryError::Format(
                "history frame reference does not match the file".into(),
            ));
        }
        Ok(parsed.payload)
    }
}

// -----------------------------------------------------------------------------
// In-memory file image
// -----------------------------------------------------------------------------

/// An entirely in-memory history file. This is the main editing handle: it
/// keeps the file bytes so history blocks can be decoded lazily and saves can
/// append without re-encoding.
#[derive(Debug, Clone)]
pub struct HistoryFileImage {
    pub file: HistoryFile,
    bytes: Vec<u8>,
}

impl HistoryFileImage {
    pub fn open(bytes: Vec<u8>) -> Result<Self, HistoryError> {
        let file = HistoryFile::open(&bytes)?;
        let bytes = file.source.clone();
        Ok(Self { file, bytes })
    }

    pub fn open_path(path: &Path) -> Result<Self, HistoryError> {
        Self::open(std::fs::read(path)?)
    }

    pub fn from_document(document: Document, options: FileOptions) -> Self {
        Self {
            file: HistoryFile::new_document(document, options),
            bytes: Vec::new(),
        }
    }

    pub fn document(&self) -> &Document {
        self.file.document()
    }

    pub fn state_count(&self) -> usize {
        self.file.state_count()
    }

    pub fn head(&self) -> usize {
        self.file.head()
    }

    pub fn commit(
        &mut self,
        document: &Document,
        label: impl Into<String>,
        at_ms: u64,
    ) -> Result<Option<usize>, HistoryError> {
        self.file.commit(document, label, at_ms)
    }

    pub fn record_event(
        &mut self,
        kind: EventKind,
        label: impl Into<String>,
        at_ms: u64,
        meta: Option<Map<String, Json>>,
    ) {
        self.file.record_event(kind, label, at_ms, meta);
    }

    pub fn metadata(&self) -> Option<&Map<String, Json>> {
        self.file.metadata()
    }

    pub fn set_metadata(&mut self, metadata: Option<Map<String, Json>>) {
        self.file.set_metadata(metadata);
    }

    pub fn journal(&mut self) -> Result<HistoryJournal, HistoryError> {
        Ok(self.file.journal()?.clone())
    }

    pub fn reconstruct(&mut self, state: usize) -> Result<Document, HistoryError> {
        if state == self.file.snapshot_state {
            return Ok(self.file.snapshot_document.clone());
        }
        let journal = self.journal()?;
        reconstruct(&journal, state)
    }

    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Persist the current state to `path`, appending where possible.
    pub fn save_to_path(
        &mut self,
        path: &Path,
        autosave: bool,
        at_ms: u64,
    ) -> Result<(), HistoryError> {
        self.file.record_save(autosave, at_ms);
        if self.bytes.is_empty() || self.file.valid_len == 0 {
            let bytes = self.file.create_bytes()?;
            crate::format::write_atomic_bytes(path, &bytes)?;
            self.bytes = bytes;
            self.file.source = self.bytes.clone();
            return Ok(());
        }
        let old_valid = self.file.valid_len;
        let appended = self.file.flush_with_snapshot(!autosave)?;
        if let Some(appended) = appended {
            self.bytes.extend_from_slice(&appended[..]);
            self.file.source = self.bytes.clone();
            let on_disk = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
            if on_disk == old_valid {
                append_bytes_to_path(path, old_valid, &appended)?;
            } else {
                // Opened from memory, or the file was moved/edited: rewrite the
                // complete image rather than appending to the wrong base.
                crate::format::write_atomic_bytes(path, &self.bytes)?;
            }
        }
        Ok(())
    }

    /// Rewrite/compact in memory, then persist with a backup.
    pub fn compact_to_path(&mut self, path: &Path) -> Result<std::path::PathBuf, HistoryError> {
        let backup = backup_path(path);
        if path.exists() {
            std::fs::copy(path, &backup)?;
        }
        let bytes = self.file.rewrite_bytes()?;
        crate::format::write_atomic_bytes(path, &bytes)?;
        self.bytes = bytes;
        self.file.source = self.bytes.clone();
        Ok(backup)
    }

    pub fn verify(&mut self) -> VerifyReport {
        let mut report = VerifyReport::new();
        report.states = self.file.state_count as u64;
        report.blocks = self.file.index.blocks.len();
        report.keyframes = self.file.index.keyframes.len();
        report.bytes = self.bytes.len() as u64;
        report.recovered_from_truncation = self.file.recovered;
        report.payload_version = self.file.header.payload_version;
        match load_journal_from_bytes(&self.bytes, &self.file) {
            Ok(journal) => {
                report.events = journal.events.len() as u64;
                if journal.states.len() != self.file.state_count {
                    report
                        .errors
                        .push("state count does not match the block table".into());
                }
                for (index, state) in journal.states.iter().enumerate() {
                    if state.id != index {
                        report
                            .errors
                            .push(format!("state {index} has id {}", state.id));
                        break;
                    }
                }
                if journal.head >= journal.states.len() {
                    report.errors.push("head points outside the history".into());
                }
                if journal.states.first().is_some_and(|s| s.patch.is_some()) {
                    report.errors.push("state 0 must not carry a patch".into());
                }
                for block in &self.file.index.blocks {
                    if block.first_state + block.state_count > self.file.state_count as u64 {
                        report
                            .errors
                            .push("block range exceeds the state count".into());
                    }
                }
            }
            Err(error) => report.errors.push(error.to_string()),
        }
        if self.file.recovered {
            report
                .errors
                .push("torn tail ignored; recovered to the previous footer".into());
        }
        match find_footer(&self.bytes) {
            Some((footer, valid_len)) => {
                if valid_len != self.bytes.len() as u64 {
                    report
                        .errors
                        .push("trailing bytes after the authoritative footer".into());
                }
                if let Err(error) = verify_chain(&self.bytes, &footer, valid_len) {
                    report.errors.push(error.to_string());
                }
            }
            None => report.errors.push("no valid footer found".into()),
        }
        report.ok = report.errors.is_empty();
        report
    }
}

fn load_journal_from_bytes(
    bytes: &[u8],
    file: &HistoryFile,
) -> Result<HistoryJournal, HistoryError> {
    let mut base: Option<Document> = None;
    let mut states = Vec::new();
    let mut events = Vec::new();
    for block_ref in &file.index.blocks {
        let frame = read_frame_at(bytes, block_ref.frame.offset)?;
        if frame.kind != FrameKind::History {
            return Err(HistoryError::Format(
                "index points at a non-history frame".into(),
            ));
        }
        if frame.payload_len != block_ref.frame.len || frame.crc != block_ref.frame.crc {
            return Err(HistoryError::Format(
                "index block reference does not match frame".into(),
            ));
        }
        let block = decode_history_block(&frame.payload)?;
        if block.first_state != states.len() {
            return Err(HistoryError::Format(
                "history blocks are not sequential".into(),
            ));
        }
        if base.is_none() {
            if let Some(document) = block.base {
                base = Some(document);
            }
        }
        states.extend(block.states);
        events.extend(block.events);
    }
    let mut keyframes = Vec::new();
    for keyframe_ref in &file.index.keyframes {
        let frame = read_frame_at(bytes, keyframe_ref.frame.offset)?;
        if frame.kind != FrameKind::Keyframe {
            return Err(HistoryError::Format(
                "index points at a non-keyframe frame".into(),
            ));
        }
        keyframes.push(HistoryKeyframe {
            state: keyframe_ref.state as usize,
            document: decode_document_payload(&frame.payload)?,
        });
    }
    if !keyframes.iter().any(|k| k.state == file.snapshot_state) {
        keyframes.push(HistoryKeyframe {
            state: file.snapshot_state,
            document: file.snapshot_document.clone(),
        });
    }
    let Some(base) = base else {
        return Err(HistoryError::Format("history has no base document".into()));
    };
    Ok(HistoryJournal {
        base,
        states,
        events,
        head: file.head,
        keyframes: Some(keyframes),
        metadata: file.index.metadata.clone(),
    })
}

// -----------------------------------------------------------------------------
// JSON import
// -----------------------------------------------------------------------------

/// Import today's JSON `.csx` (or any older JSON version) into a fresh container
/// and record a `Migration` event. JSON is never written back.
pub fn from_json_bytes(
    json: &[u8],
    options: FileOptions,
    at_ms: u64,
) -> Result<HistoryFileImage, HistoryError> {
    let document = crate::format::load_document(json).map_err(|errors| {
        HistoryError::Format(
            errors
                .iter()
                .map(|e| e.message.as_str())
                .collect::<Vec<_>>()
                .join("; "),
        )
    })?;
    let version = serde_json::from_slice::<Json>(json)
        .ok()
        .and_then(|v| v.get("version").and_then(Json::as_u64))
        .unwrap_or(0);
    let mut image = HistoryFileImage::from_document(document, options);
    let mut meta = Map::new();
    meta.insert("source".into(), Json::String("json".into()));
    meta.insert("sourceVersion".into(), Json::from(version));
    image.record_event(
        EventKind::Migration,
        "JSON .csx imported",
        at_ms,
        Some(meta),
    );
    image.file.pending_states[0].at_ms = at_ms;
    image.file.last_keyframe_at = at_ms;
    Ok(image)
}

/// Only the current document from a container (fast path used by the engine).
pub fn open_document(bytes: &[u8]) -> Result<Document, HistoryError> {
    Ok(HistoryFile::open(bytes)?.document)
}

/// Sniff: does this look like the binary history container?
pub fn is_history_container(bytes: &[u8]) -> bool {
    bytes.len() >= PREAMBLE_LEN && &bytes[..4] == FILE_MAGIC && bytes[4] >= 1
}

// -----------------------------------------------------------------------------
// Small binary helpers
// -----------------------------------------------------------------------------

struct Buf {
    bytes: Vec<u8>,
}

impl Buf {
    fn new() -> Self {
        Self { bytes: Vec::new() }
    }
    fn u8(&mut self, value: u8) {
        self.bytes.push(value);
    }
    fn u32(&mut self, value: u32) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }
    fn u64(&mut self, value: u64) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }
    fn bytes(&mut self, value: &[u8]) {
        self.bytes.extend_from_slice(value);
    }
    fn str(&mut self, value: &str) -> Result<(), HistoryError> {
        if value.len() > crate::history::MAX_STRING_BYTES {
            return Err(HistoryError::Format("string is too large".into()));
        }
        self.u64(value.len() as u64);
        self.bytes(value.as_bytes());
        Ok(())
    }
    fn finish(self) -> Vec<u8> {
        self.bytes
    }
}

struct CursorBuf<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> CursorBuf<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }
    fn u8(&mut self) -> Result<u8, HistoryError> {
        let value = *self
            .bytes
            .get(self.pos)
            .ok_or_else(|| HistoryError::Format("unexpected end of container".into()))?;
        self.pos += 1;
        Ok(value)
    }
    fn u32(&mut self) -> Result<u32, HistoryError> {
        let bytes = self.bytes(4)?;
        Ok(u32::from_le_bytes(bytes.try_into().expect("4 bytes")))
    }
    fn u64(&mut self) -> Result<u64, HistoryError> {
        let bytes = self.bytes(8)?;
        Ok(u64::from_le_bytes(bytes.try_into().expect("8 bytes")))
    }
    fn len(&mut self) -> Result<u64, HistoryError> {
        self.u64()
    }
    fn bytes(&mut self, n: usize) -> Result<&'a [u8], HistoryError> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or_else(|| HistoryError::Format("container length overflow".into()))?;
        let bytes = self
            .bytes
            .get(self.pos..end)
            .ok_or_else(|| HistoryError::Format("unexpected end of container".into()))?;
        self.pos = end;
        Ok(bytes)
    }
    fn str(&mut self) -> Result<String, HistoryError> {
        let n = usize::try_from(self.u64()?)
            .map_err(|_| HistoryError::Format("string length does not fit usize".into()))?;
        if n > crate::history::MAX_STRING_BYTES {
            return Err(HistoryError::Format("string is too large".into()));
        }
        let bytes = self.bytes(n)?;
        String::from_utf8(bytes.to_vec())
            .map_err(|_| HistoryError::Format("container string is not UTF-8".into()))
    }
    fn at_end(&self) -> bool {
        self.pos == self.bytes.len()
    }
}

fn limit_count(value: u64, max: usize, what: &str) -> Result<usize, HistoryError> {
    let value = usize::try_from(value)
        .map_err(|_| HistoryError::Format(format!("{what} count does not fit usize")))?;
    if value > max {
        return Err(HistoryError::Format(format!("too many {what}: {value}")));
    }
    Ok(value)
}

// -----------------------------------------------------------------------------
// CRC32C (Castagnoli) + identity / clock helpers
// -----------------------------------------------------------------------------

const CRC32C_TABLE: [u32; 256] = crc32c_table();

const fn crc32c_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut crc = i as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0x82F6_3B78
            } else {
                crc >> 1
            };
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
}

pub fn crc32c(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in bytes {
        crc = CRC32C_TABLE[((crc as u8) ^ byte) as usize] ^ (crc >> 8);
    }
    !crc
}

fn unix_ms_now() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

fn new_uuid(now: u64) -> [u8; 16] {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut hasher = Sha256::new();
    hasher.update(now.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(n.to_le_bytes());
    let digest = hasher.finalize();
    let mut uuid = [0u8; 16];
    uuid.copy_from_slice(&digest[..16]);
    // RFC 4122-ish version/variant bits, purely for readability in hex dumps.
    uuid[6] = (uuid[6] & 0x0f) | 0x40;
    uuid[8] = (uuid[8] & 0x3f) | 0x80;
    uuid
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Convenience for the app: the journal of a freshly imported JSON file.
pub fn import_json_to_bytes(
    json: &[u8],
    options: FileOptions,
    at_ms: u64,
) -> Result<Vec<u8>, HistoryError> {
    let mut image = from_json_bytes(json, options, at_ms)?;
    image.file.create_bytes()
}

/// A stable description of the document a container holds (useful for logs).
pub fn format_name() -> &'static str {
    FORMAT_NAME
}

/// The current document format version a container's snapshot claims.
pub fn document_format_version(document: &Document) -> u32 {
    if document.format == FORMAT_NAME {
        FORMAT_VERSION
    } else {
        document.version
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::format::{Circuit, Component, Rotation, Settings, Signature};
    use serde_json::json;

    pub(super) fn doc(name: &str) -> Document {
        Document {
            format: FORMAT_NAME.to_string(),
            version: FORMAT_VERSION,
            name: name.into(),
            notice: "notice".into(),
            signature: Signature::default(),
            settings: Settings {
                clock_hz: 1,
                delay_table: "mips-r2000-2um-v1".into(),
            },
            circuits: vec![Circuit {
                name: "main".into(),
                components: vec![],
                wires: vec![],
            }],
        }
    }

    fn comp(id: &str, x: i32, y: i32) -> Component {
        Component {
            id: id.into(),
            type_: "gate.and".into(),
            pos: [x, y],
            rot: Rotation::E,
            name: String::new(),
            name_pos: None,
            attrs: Map::new(),
        }
    }

    pub(super) fn image(name: &str) -> HistoryFileImage {
        HistoryFileImage::from_document(doc(name), FileOptions::default())
    }

    #[test]
    fn create_open_snapshot_and_append_round_trip() {
        let mut file = image("v0");
        let mut v1 = doc("v1");
        v1.circuits[0].components.push(comp("c1", 1, 2));
        assert_eq!(file.commit(&v1, "place c1", 10).unwrap(), Some(1));
        let bytes = file.file.create_bytes().unwrap();
        assert!(is_history_container(&bytes));
        assert_eq!(open_document(&bytes).unwrap(), v1);

        let mut opened = HistoryFileImage::open(bytes).unwrap();
        assert_eq!(opened.state_count(), 2);
        assert_eq!(opened.head(), 1);
        assert_eq!(opened.document(), &v1);

        let mut v2 = v1.clone();
        v2.circuits[0].components.push(comp("c2", 5, 6));
        assert_eq!(opened.commit(&v2, "place c2", 20).unwrap(), Some(2));
        let journal = opened.journal().unwrap();
        assert_eq!(journal.states.len(), 3);
        let got = opened.reconstruct(1).unwrap();
        eprintln!(
            "snapshot_state={} head={} keyframes={:?} got_components={} want_components={}",
            opened.file.snapshot_state,
            opened.file.head,
            journal
                .keyframes
                .as_ref()
                .map(|k| k.iter().map(|f| f.state).collect::<Vec<_>>()),
            got.circuits[0].components.len(),
            v1.circuits[0].components.len()
        );
        assert!(opened.reconstruct(1).unwrap() == v1, "state 1 mismatch");
        assert!(opened.reconstruct(2).unwrap() == v2, "state 2 mismatch");
        assert_eq!(journal.events.len(), 2);
        opened
            .save_to_path(
                &std::env::temp_dir().join("csim-history-roundtrip.csx"),
                false,
                21,
            )
            .unwrap();
        assert!(opened.verify().ok, "verify: {:?}", opened.verify().errors);
    }

    #[test]
    fn appending_does_not_reencode_old_blocks() {
        let mut file = image("grow");
        let mut current = doc("current");
        for i in 0..40 {
            current.circuits[0]
                .components
                .push(comp(&format!("c{i}"), i, 0));
            file.commit(&current, format!("step {i}"), i as u64)
                .unwrap();
        }
        let bytes = file.file.create_bytes().unwrap();
        let mut opened = HistoryFileImage::open(bytes).unwrap();
        // Append more states; existing block bytes must remain a prefix.
        let old = opened.bytes().to_vec();
        for i in 40..60 {
            current.circuits[0]
                .components
                .push(comp(&format!("c{i}"), i, 0));
            opened
                .commit(&current, format!("step {i}"), i as u64)
                .unwrap();
        }
        opened
            .save_to_path(
                &std::env::temp_dir().join("csim-history-append.csx"),
                false,
                100,
            )
            .unwrap();
        // save_to_path appends; source starts with the old image.
        assert!(opened.bytes().starts_with(&old));
        assert_eq!(opened.state_count(), 61);
    }

    #[test]
    fn truncated_tail_recovers_to_previous_footer() {
        let tmp =
            std::env::temp_dir().join(format!("csim-history-truncate-{}.csx", std::process::id()));
        let mut file = image("v0");
        let mut v1 = doc("v1");
        v1.circuits[0].components.push(comp("c1", 1, 2));
        file.commit(&v1, "one", 1).unwrap();
        file.save_to_path(&tmp, false, 1).unwrap();
        let mut v2 = v1.clone();
        v2.circuits[0].components.push(comp("c2", 3, 4));
        file.commit(&v2, "two", 2).unwrap();
        file.save_to_path(&tmp, false, 2).unwrap();
        let full = std::fs::read(&tmp).unwrap();
        assert_eq!(HistoryFileImage::open_path(&tmp).unwrap().state_count(), 3);

        // Chop the last append's trailer in half: the previous footer must win.
        let cut = full.len() - 10;
        std::fs::write(&tmp, &full[..cut]).unwrap();
        let recovered = HistoryFileImage::open_path(&tmp).unwrap();
        assert!(recovered.file.recovered);
        assert_eq!(recovered.state_count(), 2);
        assert_eq!(recovered.document(), &v1);
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn corrupt_frame_is_rejected() {
        let mut file = image("v0");
        let mut v1 = doc("v1");
        v1.circuits[0].components.push(comp("c1", 1, 2));
        file.commit(&v1, "one", 1).unwrap();
        let mut bytes = file.file.create_bytes().unwrap();
        // The snapshot frame sits after block 0; flip a payload byte there.
        let snapshot = find_footer(&bytes).unwrap().0.snapshot;
        let at = snapshot.offset as usize + FRAME_HEADER_LEN + 3;
        bytes[at] ^= 0xff;
        assert!(HistoryFile::open(&bytes).is_err());
    }

    #[test]
    fn compaction_preserves_states_events_and_metadata() {
        let mut file = image("v0");
        let mut current = doc("current");
        for i in 0..5 {
            current.circuits[0]
                .components
                .push(comp(&format!("c{i}"), i, i));
            file.commit(&current, format!("step {i}"), i as u64)
                .unwrap();
        }
        let mut meta = Map::new();
        meta.insert("ai.notice".into(), json!("tutor, not ghostwriter"));
        file.set_metadata(Some(meta));
        file.record_event(EventKind::Save, "saved", 9, None);
        let backup =
            std::env::temp_dir().join(format!("csim-history-compact-{}.csx", std::process::id()));
        file.save_to_path(&backup, false, 9).unwrap();
        let before = file.journal().unwrap();
        let backup_path = file.compact_to_path(&backup).unwrap();
        assert!(backup_path.exists());
        let mut compacted = HistoryFileImage::open_path(&backup).unwrap();
        let after = compacted.journal().unwrap();
        assert_eq!(after.states, before.states);
        assert_eq!(after.events, before.events);
        assert_eq!(after.head, before.head);
        assert_eq!(after.metadata, before.metadata);
        assert!(compacted.verify().ok);
        let _ = std::fs::remove_file(&backup);
        let _ = std::fs::remove_file(&backup_path);
    }

    #[test]
    fn unknown_event_kinds_and_deep_metadata_survive() {
        let mut file = image("v0");
        file.record_event(
            EventKind::Other(200),
            "hidden staff event",
            5,
            Some(
                json!({"deep": [1, {"x": true}]})
                    .as_object()
                    .unwrap()
                    .clone(),
            ),
        );
        let bytes = file.file.create_bytes().unwrap();
        let mut opened = HistoryFileImage::open(bytes).unwrap();
        let events = opened.journal().unwrap().events;
        assert!(events.iter().any(|e| e.kind == EventKind::Other(200)));
        assert!(events.iter().any(|e| e.label == "hidden staff event"));
    }

    #[test]
    fn many_states_split_into_blocks_and_reconstruct() {
        let mut file = image("v0");
        let mut current = doc("current");
        for i in 0..1100 {
            current.circuits[0]
                .components
                .push(comp(&format!("c{i}"), i, 0));
            current.circuits[0].components[0].pos = [i, 1];
            file.commit(&current, format!("step {i}"), i as u64)
                .unwrap();
        }
        let bytes = file.file.create_bytes().unwrap();
        let mut opened = HistoryFileImage::open(bytes).unwrap();
        assert!(
            opened.file.index.blocks.len() >= 2,
            "blocks: {}",
            opened.file.index.blocks.len()
        );
        assert!(
            opened.reconstruct(1100).unwrap() == current,
            "head reconstruct mismatch"
        );
        assert!(opened.verify().ok);
    }

    #[test]
    fn autosave_reuses_the_snapshot_and_reopen_reconstructs_the_head() {
        let tmp =
            std::env::temp_dir().join(format!("csim-history-autosave-{}.csx", std::process::id()));
        let mut image = image("v0");
        let mut current = doc("v0");
        image.save_to_path(&tmp, false, 1).unwrap();
        let snapshot_state = image.file.snapshot_state;
        for i in 0..5 {
            current.circuits[0]
                .components
                .push(comp(&format!("c{i}"), i, 0));
            image
                .commit(&current, format!("step {i}"), i as u64 + 2)
                .unwrap();
            image.save_to_path(&tmp, true, i as u64 + 2).unwrap();
        }
        assert_eq!(
            image.file.snapshot_state, snapshot_state,
            "autosave must not rewrite the snapshot every time"
        );
        let mut reopened = HistoryFileImage::open_path(&tmp).unwrap();
        assert_eq!(reopened.head(), 5);
        assert!(
            reopened.document() == &current,
            "reopen must reconstruct the head"
        );
        assert!(reopened.reconstruct(5).unwrap() == current);
        assert!(reopened.verify().ok, "{:?}", reopened.verify().errors);
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn json_import_records_a_migration_event() {
        let text = serde_json::to_vec(&doc("imported")).unwrap();
        let mut image = from_json_bytes(&text, FileOptions::default(), 7).unwrap();
        let journal = image.journal().unwrap();
        assert!(journal
            .events
            .iter()
            .any(|e| e.kind == EventKind::Migration && e.meta.is_some()));
        assert_eq!(journal.base.name, "imported");
        let bytes = image.file.create_bytes().unwrap();
        assert!(HistoryFile::open(&bytes).is_ok());
    }
}

#[cfg(test)]
mod block_tests {
    use super::*;
    use crate::history::{HistoryBlock, HistoryState};

    #[test]
    fn raw_block_round_trips() {
        let base = crate::format::Document {
            format: FORMAT_NAME.into(),
            version: FORMAT_VERSION,
            name: "b".into(),
            notice: "n".into(),
            signature: crate::format::Signature::default(),
            settings: crate::format::Settings {
                clock_hz: 1,
                delay_table: "t".into(),
            },
            circuits: vec![crate::format::Circuit {
                name: "main".into(),
                components: vec![],
                wires: vec![],
            }],
        };
        let mut changed = base.clone();
        changed.circuits[0]
            .components
            .push(crate::format::Component {
                id: "c1".into(),
                type_: "gate.and".into(),
                pos: [1, 2],
                rot: crate::format::Rotation::E,
                name: String::new(),
                name_pos: None,
                attrs: Map::new(),
            });
        let patch = diff_document(&base, &changed).unwrap();
        let states = vec![
            HistoryState {
                id: 0,
                at_ms: 0,
                label: "initial".into(),
                parent: None,
                patch: None,
            },
            HistoryState {
                id: 1,
                at_ms: 10,
                label: "edit".into(),
                parent: Some(0),
                patch: Some(patch),
            },
        ];
        let block = HistoryBlock {
            first_state: 0,
            base: Some(base),
            states: states.clone(),
            events: vec![],
        };
        let bytes = encode_history_block(&block).unwrap();
        let back = decode_history_block(&bytes).unwrap();
        assert_eq!(back.states, states);
    }
}

#[cfg(test)]
mod container_edge_tests {
    use super::tests::{doc as test_doc, image as test_image};
    use super::*;

    #[test]
    fn every_prefix_of_a_valid_file_opens_or_fails_cleanly() {
        let mut image = test_image("edge");
        let mut current = test_doc("edge");
        current.circuits[0]
            .components
            .push(crate::format::Component {
                id: "c1".into(),
                type_: "gate.and".into(),
                pos: [1, 2],
                rot: crate::format::Rotation::E,
                name: String::new(),
                name_pos: None,
                attrs: Map::new(),
            });
        image.commit(&current, "one", 1).unwrap();
        let bytes = image.file.create_bytes().unwrap();
        for cut in 0..bytes.len() {
            if let Ok(file) = HistoryFile::open(&bytes[..cut]) {
                assert!(file.state_count > 0);
                assert!(file.head < file.state_count);
            }
        }
        assert!(HistoryFile::open(&bytes).is_ok());
    }

    #[test]
    fn unknown_optional_frames_are_preserved_by_compaction() {
        let image = test_image("optional");
        let bytes = {
            let mut image = image;
            image.file.create_bytes().unwrap()
        };
        let (footer, _valid_len) = find_footer(&bytes).unwrap();
        let footer_offset = footer.frame_offset as usize;
        let mut out = bytes[..footer_offset].to_vec();
        let mut chain = footer.prev_chain;
        let optional = write_frame(
            &mut out,
            0,
            FrameKind::Optional(0x90),
            b"future feature payload",
            false,
        )
        .unwrap();
        chain = chain_frame(chain, &out[frame_relative(optional, 0)]);
        let payload = encode_footer(
            footer.state_count,
            footer.head,
            footer.snapshot,
            footer.snapshot_state,
            footer.index,
            chain,
        )
        .unwrap();
        let footer_frame = write_frame(&mut out, 0, FrameKind::Footer, &payload, false).unwrap();
        let end = out.len() as u64;
        write_trailer(&mut out, footer_frame, end);
        assert!(HistoryFile::open(&out).is_ok());
        let mut reopened = HistoryFileImage::open(out).unwrap();
        assert!(reopened.verify().ok, "{:?}", reopened.verify().errors);
        let compacted = reopened.file.rewrite_bytes().unwrap();
        let mut offset = PREAMBLE_LEN as u64;
        let mut found = false;
        while let Ok(frame) = read_frame_at(&compacted, offset) {
            let len = FRAME_HEADER_LEN as u64 + frame.payload_len;
            if frame.kind == FrameKind::Optional(0x90) {
                assert_eq!(frame.payload, b"future feature payload");
                found = true;
            }
            offset += len;
            if frame.kind == FrameKind::Footer {
                break;
            }
        }
        assert!(found, "compaction dropped the unknown optional frame");
    }

    #[test]
    fn deterministic_byte_corruption_never_panics() {
        let mut image = test_image("fuzz");
        let mut current = test_doc("fuzz");
        current.circuits[0]
            .components
            .push(crate::format::Component {
                id: "c1".into(),
                type_: "gate.and".into(),
                pos: [1, 2],
                rot: crate::format::Rotation::E,
                name: String::new(),
                name_pos: None,
                attrs: Map::new(),
            });
        image.commit(&current, "one", 1).unwrap();
        let bytes = image.file.create_bytes().unwrap();
        let mut seed = 0x9E37_79B9_7F4A_7C15u64;
        for _ in 0..400 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let mut probe = bytes.clone();
            let edits = 1 + (seed as usize % 4);
            for k in 0..edits {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                let at = (seed as usize + k) % probe.len();
                probe[at] ^= (seed >> 13) as u8 | 1;
            }
            if let Ok(mut file) = HistoryFile::open(&probe) {
                let _ = file.verify();
            }
        }
    }

    #[test]
    fn event_codes_round_trip_and_unknown_codes_survive() {
        for code in 0u8..=17 {
            assert_eq!(EventKind::from_code(code).code(), code);
        }
        assert_eq!(EventKind::from_code(200), EventKind::Other(200));
        assert_eq!(EventKind::Other(200).code(), 200);
    }

    #[test]
    fn oversized_metadata_is_rejected_before_it_can_bloat_a_file() {
        let mut image = test_image("meta");
        let mut metadata = Map::new();
        metadata.insert(
            "huge".into(),
            Json::String("x".repeat(crate::history::MAX_JSON_BYTES + 1)),
        );
        image.set_metadata(Some(metadata));
        assert!(image.file.create_bytes().is_err());
    }

    #[test]
    fn forged_state_count_is_rejected_without_allocating() {
        // A block payload with a valid header but a huge state count must fail
        // cleanly rather than allocating a million entries.
        let mut bytes = vec![
            PAYLOAD_VERSION,
            0, // empty string table
            0, // first_state
            0, // no base
        ];
        // state_count varint = MAX_STATES + 10
        let mut n = (MAX_STATES as u64) + 10;
        while n >= 0x80 {
            bytes.push((n as u8 & 0x7f) | 0x80);
            n >>= 7;
        }
        bytes.push(n as u8);
        assert!(decode_history_block(&bytes).is_err());
    }
}
