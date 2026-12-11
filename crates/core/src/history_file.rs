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
use std::path::{Path, PathBuf};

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
/// Container v1 feature bits.
pub const FEATURE_ZSTD_DICT: u8 = 1;
/// Feature bits understood by container v1.
pub const KNOWN_FEATURES: u8 = FEATURE_ZSTD_DICT;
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

const FRAME_HEADER_LEN: usize = 20;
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
    /// Shared zstd dictionary for later compressed frames.
    Dict,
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
            FrameKind::Dict => 7,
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
            7 => FrameKind::Dict,
            0x80..=0xff => FrameKind::Optional(byte),
            _ => return None,
        })
    }

    fn is_optional(self) -> bool {
        matches!(self, FrameKind::Optional(_))
    }
}

const FLAG_COMPRESSED: u8 = 1;
const FLAG_DICTIONARY: u8 = 2;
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
    /// Chain seed of this generation (the previous file's chain head after a
    /// compaction; zero for a brand-new file).
    pub chain_seed: [u8; 32],
    /// Compaction generation, starting at 1.
    pub generation: u64,
}

/// One frame's location (offsets are absolute file offsets).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct FrameRef {
    pub offset: u64,
    pub len: u64,
    pub crc: u32,
}

/// Identity of the on-disk file an image was opened from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DiskState {
    len: u64,
    modified: Option<std::time::SystemTime>,
}

fn disk_state(path: &Path) -> std::io::Result<Option<DiskState>> {
    match std::fs::metadata(path) {
        Ok(metadata) => Ok(Some(DiskState {
            len: metadata.len(),
            modified: metadata.modified().ok(),
        })),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Advisory whole-file lock, held for read/modify/write and compaction.
///
/// The lock lives in a sibling `.csx.lock` file so an atomic rename of the
/// `.csx` itself does not change the lock inode underneath another writer.
struct FileLock {
    file: std::fs::File,
}

impl FileLock {
    fn acquire(path: &Path) -> std::io::Result<Self> {
        use fs2::FileExt as _;
        let name = path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "circuit.csx".into());
        let lock_path = path.with_file_name(format!(".{name}.lock"));
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock_path)?;
        file.lock_exclusive()?;
        Ok(Self { file })
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

/// One append-only history block.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlockRef {
    pub frame: FrameRef,
    pub first_state: u64,
    pub state_count: u64,
    pub event_count: u64,
    /// SHA-256 of the complete HISTORY frame (header + payload).
    pub hash: [u8; 32],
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
    /// Offset of the previous INDEX frame in the delta chain (0 = oldest).
    pub prev: u64,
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

/// Unknown per-block extension objects, keyed by source block index. Compaction
/// carries these forward; `HistoryBlock` has no extension slot of its own.
type BlockExts = Vec<(usize, Map<String, Json>)>;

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
    /// Root of the ordered block hashes (selective integrity check).
    history_root: [u8; 32],
    /// Optional provenance identity stamped on new events.
    actor: Option<String>,
    session_id: Option<u64>,
    /// Offset of the newest INDEX frame (0 before the first write).
    last_index_offset: u64,
    /// Counts covered by the newest index, so an append writes only the delta.
    last_index_block_count: usize,
    last_index_keyframe_count: usize,
    pending_states: Vec<HistoryState>,
    pending_events: Vec<HistoryEvent>,
    pending_keyframes: Vec<HistoryKeyframe>,
    last_keyframe_at: u64,
    last_keyframe_depth: usize,
    journal_cache: Option<HistoryJournal>,
    /// The file image this handle was opened from (empty for a new file).
    source: Vec<u8>,
    /// True when open ignored a torn tail or rebuilt a missing footer.
    pub recovered: bool,
    /// A recovery event was already queued this session.
    recovery_recorded: bool,
    /// Shared zstd dictionary (stored in a DICT frame after HEAD).
    dict: Option<Vec<u8>>,
    /// Key used to seal the next footer (not persisted).
    seal_key: Option<Vec<u8>>,
    /// Seal carried by the current footer, if any.
    pub seal: Option<[u8; 32]>,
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
            chain_seed: ZERO_HASH,
            generation: 1,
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
            history_root: ZERO_HASH,
            actor: None,
            session_id: None,
            last_index_offset: 0,
            last_index_block_count: 0,
            last_index_keyframe_count: 0,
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
            recovery_recorded: false,
            dict: None,
            seal_key: None,
            seal: None,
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
        let (dict, _) = read_dictionary(bytes)?;
        if header.payload_version > PAYLOAD_VERSION {
            return Err(HistoryError::Format(format!(
                "this file needs a newer CircuitSim++ (payload v{}, this build reads v{PAYLOAD_VERSION})",
                header.payload_version
            )));
        }

        let (recovered_data, footer_missing) = if let Some((footer, valid_len)) = find_footer(bytes)
        {
            if footer.container_version != container
                || footer.payload_version != header.payload_version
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
            let index_frame = read_frame_at_with_dict(bytes, footer.index.offset, dict.as_deref())?;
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
            let index = load_index_chain(bytes, footer.index, dict.as_deref())?;
            if block_root(&index.blocks) != footer.history_root {
                return Err(HistoryError::Format(
                    "index block root does not match the footer".into(),
                ));
            }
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
            (
                RecoveredData {
                    index,
                    snapshot: footer.snapshot,
                    snapshot_state: footer.snapshot_state as usize,
                    state_count: footer.state_count as usize,
                    head: footer.head as usize,
                    chain_head: footer.hash,
                    history_root: footer.history_root,
                    seal: (footer.seal_algo == 1).then_some(footer.seal),
                    last_index_offset: footer.index.offset,
                    valid_len,
                    recovered: valid_len < bytes.len() as u64,
                    head_document: None,
                },
                false,
            )
        } else {
            (
                recover_without_footer(bytes, &header, dict.as_deref())?,
                true,
            )
        };
        let snapshot_frame =
            read_frame_at_with_dict(bytes, recovered_data.snapshot.offset, dict.as_deref())?;
        if snapshot_frame.kind != FrameKind::Snapshot {
            return Err(HistoryError::Format(
                "footer does not point at SNAPSHOT".into(),
            ));
        }
        if snapshot_frame.payload_len != recovered_data.snapshot.len
            || snapshot_frame.crc != recovered_data.snapshot.crc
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
        let snapshot_bytes = decode_document_payload(&snapshot_frame.payload)?;
        let RecoveredData {
            index,
            snapshot: recovered_snapshot_ref,
            snapshot_state: recovered_snapshot_state,
            state_count,
            head,
            chain_head,
            history_root,
            seal,
            last_index_offset,
            valid_len,
            recovered,
            head_document,
        } = recovered_data;
        if footer_missing && head_document.is_none() {
            return Err(HistoryError::Format(
                "recovered history head cannot be reconstructed; repair from the snapshot".into(),
            ));
        }
        // A footerless recovery has no state id for the SNAPSHOT, so use the
        // document reconstructed from the journal. The synthetic snapshot has
        // no frame yet; a zero ref makes the next flush write a fresh one
        // instead of reusing a frame that represents a different state.
        let (document, snapshot_document, snapshot_state, snapshot_ref) =
            if let Some(head_document) = head_document {
                (
                    head_document.clone(),
                    head_document,
                    head,
                    FrameRef::default(),
                )
            } else {
                (
                    snapshot_bytes.clone(),
                    snapshot_bytes,
                    recovered_snapshot_state,
                    recovered_snapshot_ref,
                )
            };
        let last_index_block_count = index.blocks.len();
        let last_index_keyframe_count = index.keyframes.len();
        let mut source = bytes.to_vec();
        source.truncate(valid_len as usize);
        let created_at_ms = header.created_at_ms;
        let mut file = Self {
            header,
            document,
            snapshot_document,
            base: None,
            state_count,
            head,
            index,
            snapshot_ref,
            snapshot_state,
            options: FileOptions::default(),
            valid_len,
            chain_head,
            history_root,
            actor: None,
            session_id: None,
            last_index_offset,
            last_index_block_count,
            last_index_keyframe_count,
            pending_states: Vec::new(),
            pending_events: Vec::new(),
            pending_keyframes: Vec::new(),
            last_keyframe_at: created_at_ms,
            last_keyframe_depth: 0,
            journal_cache: None,
            source,
            recovered,
            recovery_recorded: false,
            dict,
            seal_key: None,
            seal,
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
        let bytes = read_file_limited(path, MAX_FILE_BYTES)?;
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

    /// Set the provenance actor/session stamped on new events.
    pub fn set_context(&mut self, actor: Option<&str>, session_id: Option<u64>) {
        self.actor = actor.map(str::to_string);
        self.session_id = session_id;
    }

    fn stamp_meta(&self, meta: Option<Map<String, Json>>) -> Option<Map<String, Json>> {
        if self.actor.is_none() && self.session_id.is_none() {
            return meta;
        }
        let mut out = meta.unwrap_or_default();
        if let Some(actor) = &self.actor {
            out.insert(
                crate::history::meta_keys::ACTOR.to_string(),
                Json::String(actor.clone()),
            );
        }
        if let Some(session) = self.session_id {
            out.insert(
                crate::history::meta_keys::SESSION.to_string(),
                Json::from(session),
            );
        }
        Some(out)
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
            meta: self.stamp_meta(None),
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
            meta: self.stamp_meta(meta),
        });
        self.journal_cache = None;
    }

    fn compute_seal(&self, chain: [u8; 32], history_root: [u8; 32]) -> Option<[u8; 32]> {
        self.seal_key.as_ref().map(|key| {
            let mut message = Vec::with_capacity(64);
            message.extend_from_slice(&chain);
            message.extend_from_slice(&history_root);
            hmac_sha256(key, &message)
        })
    }

    /// Seal the next save with HMAC-SHA256 over the footer chain head and block
    /// root. A later unsealed save invalidates the seal, as it should.
    pub fn set_seal_key(&mut self, key: Option<Vec<u8>>) {
        self.seal_key = key;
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
        self.load_journal_with_exts().map(|(journal, _)| journal)
    }

    /// Load the journal plus the on-disk extension objects for each source
    /// block. `HistoryJournal` has no per-block extension slot, so compaction
    /// uses this side channel to carry unknown `ext` keys forward instead of
    /// dropping them (docs/format-history.md §4.4).
    fn load_journal_with_exts(&self) -> Result<(HistoryJournal, BlockExts), HistoryError> {
        // Pending data belongs to a not-yet-written file or an unsaved tail;
        // include it so callers see the live journal.
        let mut base: Option<Document> = None;
        let mut states: Vec<HistoryState> = Vec::new();
        let mut events: Vec<HistoryEvent> = Vec::new();
        let mut block_exts: Vec<(usize, Map<String, Json>)> = Vec::new();
        for block_ref in &self.index.blocks {
            let bytes = self.read_block_frame(block_ref.frame, Some(block_ref.hash))?;
            let HistoryBlock {
                first_state,
                base: block_base,
                states: block_states,
                events: block_events,
                ext,
            } = decode_history_block(&bytes)?;
            if first_state != states.len() {
                return Err(HistoryError::Format(format!(
                    "history block starts at {first_state} but {} states are loaded",
                    states.len()
                )));
            }
            if base.is_none() {
                base = block_base;
            }
            if let Some(ext) = ext {
                block_exts.push((first_state, ext));
            }
            states.extend(block_states);
            events.extend(block_events);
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
            let bytes = self.read_block_frame(keyframe_ref.frame, None)?;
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
        Ok((
            HistoryJournal {
                base,
                states,
                events,
                head: self.head,
                keyframes: Some(keyframes),
                metadata: self.index.metadata.clone(),
            },
            block_exts,
        ))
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
                ext: None,
            };
            let payload = encode_history_block(&block)?;
            let frame = write_frame_ctx(
                &mut out,
                base,
                FrameKind::History,
                &payload,
                true,
                self.dict.as_deref(),
            )?;
            chain = chain_frame(chain, &out[frame_relative(frame, base)]);
            new_blocks.push(BlockRef {
                frame,
                first_state: block.first_state as u64,
                state_count: block.states.len() as u64,
                event_count: events.len() as u64,
                hash: frame_hash(&out[frame_relative(frame, base)]),
            });
            cursor = end;
        }
        if !self.pending_events.is_empty() {
            let block = HistoryBlock {
                first_state: self.state_count,
                base: None,
                states: Vec::new(),
                events: std::mem::take(&mut self.pending_events),
                ext: None,
            };
            let payload = encode_history_block(&block)?;
            let frame = write_frame_ctx(
                &mut out,
                base,
                FrameKind::History,
                &payload,
                true,
                self.dict.as_deref(),
            )?;
            chain = chain_frame(chain, &out[frame_relative(frame, base)]);
            new_blocks.push(BlockRef {
                frame,
                first_state: block.first_state as u64,
                state_count: 0,
                event_count: block.events.len() as u64,
                hash: frame_hash(&out[frame_relative(frame, base)]),
            });
        }

        for keyframe in std::mem::take(&mut self.pending_keyframes) {
            let payload = encode_document_payload(&keyframe.document)?;
            let frame = write_frame_ctx(
                &mut out,
                base,
                FrameKind::Keyframe,
                &payload,
                true,
                self.dict.as_deref(),
            )?;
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
            let frame = write_frame_ctx(
                &mut out,
                base,
                FrameKind::Snapshot,
                &snapshot_payload,
                true,
                self.dict.as_deref(),
            )?;
            chain = chain_frame(chain, &out[frame_relative(frame, base)]);
            self.snapshot_ref = frame;
            self.snapshot_state = self.head;
            self.snapshot_document = self.document.clone();
            frame
        } else {
            self.snapshot_ref
        };

        let block_start = self.index.blocks.len();
        let keyframe_start = self.index.keyframes.len();
        self.index.blocks.extend(new_blocks);
        self.index.keyframes.extend(new_keyframes);
        self.history_root = block_root(&self.index.blocks);
        // The index is a delta chain: this frame carries only the new blocks
        // and keyframes, plus the previous index offset.
        let index_payload = if self.last_index_offset == 0 {
            encode_index(&self.index)?
        } else {
            encode_index_parts(
                self.last_index_offset,
                &self.index.blocks[block_start..],
                &self.index.keyframes[keyframe_start..],
                &self.index.metadata,
            )?
        };
        let index_frame = write_frame_ctx(
            &mut out,
            base,
            FrameKind::Index,
            &index_payload,
            true,
            self.dict.as_deref(),
        )?;
        self.last_index_offset = index_frame.offset;
        self.last_index_block_count = self.index.blocks.len();
        self.last_index_keyframe_count = self.index.keyframes.len();
        chain = chain_frame(chain, &out[frame_relative(index_frame, base)]);

        let seal = self.compute_seal(chain, self.history_root);
        self.seal = seal;
        let footer_payload = encode_footer(
            self.state_count as u64,
            self.head as u64,
            snapshot_frame,
            self.snapshot_state as u64,
            index_frame,
            self.history_root,
            seal,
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
        self.source.extend_from_slice(&out);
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
                    if let Err(error) = verify_chain(
                        &self.source,
                        &footer,
                        valid_len,
                        self.header.chain_seed,
                        self.dict.as_deref(),
                    ) {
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
        let (journal, mut source_exts) = self.load_journal_with_exts()?;
        if journal.states.len() != self.state_count {
            return Err(HistoryError::Format(
                "cannot rewrite a journal with a mismatched state count".into(),
            ));
        }
        source_exts.sort_by_key(|(first_state, _)| *first_state);
        let mut ext_cursor = 0usize;
        // A repaired generation-1 file has no source bytes yet but must still
        // link its new chain to the salvaged old head.
        let continuation =
            !self.source.is_empty() || self.header.generation > 1 || self.chain_head != ZERO_HASH;
        if continuation {
            self.header.chain_seed = self.chain_head;
            self.header.generation = self.header.generation.saturating_add(1);
        } else {
            self.header.chain_seed = ZERO_HASH;
            self.header.generation = 1;
        }

        // First encode every payload so a dictionary can be trained over them.
        let block_size = self.options.block_states.max(1);
        let mut encoded_blocks: Vec<(HistoryBlock, Vec<u8>)> = Vec::new();
        let mut event_at = 0usize;
        let mut first = true;
        let mut cursor = 0;
        while cursor < journal.states.len() {
            let end = (cursor + block_size).min(journal.states.len());
            let states = journal.states[cursor..end].to_vec();
            let last_state = states.last().map(|s| s.id).unwrap_or(0);
            let first_state = states[0].id;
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
            // Carry forward unknown extensions from every source block whose
            // first state falls inside this new block. Compaction may change
            // block boundaries, so merging at least keeps the keys alive.
            let ext = merge_block_exts(&source_exts, &mut ext_cursor, first_state, last_state);
            let block = HistoryBlock {
                first_state,
                base: if first {
                    Some(journal.base.clone())
                } else {
                    None
                },
                states,
                events,
                ext,
            };
            let payload = encode_history_block(&block)?;
            encoded_blocks.push((block, payload));
            first = false;
            cursor = end;
        }
        if event_at < journal.events.len() {
            let ext = merge_block_exts(
                &source_exts,
                &mut ext_cursor,
                journal.states.len(),
                usize::MAX,
            );
            let block = HistoryBlock {
                first_state: journal.states.len(),
                base: None,
                states: Vec::new(),
                events: journal.events[event_at..].to_vec(),
                ext,
            };
            let payload = encode_history_block(&block)?;
            encoded_blocks.push((block, payload));
        }

        // Compaction preserves every keyframe (docs/format-history.md §6). It
        // only drops entries that point outside the journal and duplicates.
        let mut kept: Vec<HistoryKeyframe> = journal.keyframes.clone().unwrap_or_default();
        kept.retain(|keyframe| keyframe.state < journal.states.len());
        kept.sort_by_key(|k| k.state);
        kept.dedup_by_key(|k| k.state);
        let mut encoded_keyframes: Vec<(usize, Vec<u8>)> = Vec::new();
        for keyframe in kept {
            encoded_keyframes.push((keyframe.state, encode_document_payload(&keyframe.document)?));
        }
        let snapshot_payload = encode_document_payload(&self.document)?;

        let mut samples: Vec<Vec<u8>> = Vec::new();
        for (i, (_, payload)) in encoded_blocks.iter().enumerate() {
            if i % (encoded_blocks.len() / 128 + 1) == 0 {
                samples.push(payload.clone());
            }
        }
        samples.push(snapshot_payload.clone());
        for (_, payload) in &encoded_keyframes {
            samples.push(payload.clone());
        }
        let dict = train_dictionary(&samples)?;
        if dict.is_some() {
            self.header.feature_flags |= FEATURE_ZSTD_DICT;
        } else {
            self.header.feature_flags &= !FEATURE_ZSTD_DICT;
        }

        let mut out = Vec::new();
        out.extend_from_slice(FILE_MAGIC);
        out.push(CONTAINER_VERSION);
        out.push(self.header.feature_flags);
        out.push(0);
        out.push(0);
        let mut chain = self.header.chain_seed;
        let head_payload = encode_header(&self.header)?;
        let head_frame = write_frame(&mut out, 0, FrameKind::Head, &head_payload, false)?;
        chain = chain_frame(chain, &out[frame_relative(head_frame, 0)]);
        if let Some(dict) = &dict {
            let frame = write_frame(&mut out, 0, FrameKind::Dict, dict, false)?;
            chain = chain_frame(chain, &out[frame_relative(frame, 0)]);
        }
        // Preserve optional frames this build does not understand.
        if !self.source.is_empty() {
            let mut offset = PREAMBLE_LEN as u64;
            while let Ok(frame) =
                read_frame_at_with_dict(&self.source, offset, self.dict.as_deref())
            {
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

        let mut blocks: Vec<BlockRef> = Vec::new();
        for (block, payload) in encoded_blocks {
            let frame = write_frame_ctx(
                &mut out,
                0,
                FrameKind::History,
                &payload,
                true,
                dict.as_deref(),
            )?;
            chain = chain_frame(chain, &out[frame_relative(frame, 0)]);
            blocks.push(BlockRef {
                frame,
                first_state: block.first_state as u64,
                state_count: block.states.len() as u64,
                event_count: block.events.len() as u64,
                hash: frame_hash(&out[frame_relative(frame, 0)]),
            });
        }
        let mut keyframes: Vec<KeyframeRef> = Vec::new();
        for (state, payload) in encoded_keyframes {
            let frame = write_frame_ctx(
                &mut out,
                0,
                FrameKind::Keyframe,
                &payload,
                true,
                dict.as_deref(),
            )?;
            chain = chain_frame(chain, &out[frame_relative(frame, 0)]);
            keyframes.push(KeyframeRef {
                state: state as u64,
                frame,
            });
        }
        let snapshot_frame = write_frame_ctx(
            &mut out,
            0,
            FrameKind::Snapshot,
            &snapshot_payload,
            true,
            dict.as_deref(),
        )?;
        chain = chain_frame(chain, &out[frame_relative(snapshot_frame, 0)]);
        self.snapshot_ref = snapshot_frame;
        self.snapshot_state = self.head;
        self.snapshot_document = self.document.clone();
        self.index.blocks = blocks;
        self.index.keyframes = keyframes;
        self.history_root = block_root(&self.index.blocks);
        let index_payload = encode_index(&self.index)?;
        let index_frame = write_frame_ctx(
            &mut out,
            0,
            FrameKind::Index,
            &index_payload,
            true,
            dict.as_deref(),
        )?;
        self.last_index_offset = index_frame.offset;
        self.last_index_block_count = self.index.blocks.len();
        self.last_index_keyframe_count = self.index.keyframes.len();
        chain = chain_frame(chain, &out[frame_relative(index_frame, 0)]);
        let seal = self.compute_seal(chain, self.history_root);
        self.seal = seal;
        let footer_payload = encode_footer(
            self.state_count as u64,
            self.head as u64,
            snapshot_frame,
            self.snapshot_state as u64,
            index_frame,
            self.history_root,
            seal,
            chain,
        )?;
        let footer_frame = write_frame(&mut out, 0, FrameKind::Footer, &footer_payload, false)?;
        let footer_end = out.len() as u64;
        write_trailer(&mut out, footer_frame, footer_end);
        self.chain_head = decode_footer(&footer_payload)?.hash;
        self.valid_len = out.len() as u64;
        self.source = out.clone();
        self.dict = dict;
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
    read_frame_at_with_dict(bytes, offset, None)
}

fn read_frame_at_with_dict(
    bytes: &[u8],
    offset: u64,
    dictionary: Option<&[u8]>,
) -> Result<Frame, HistoryError> {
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
    if flags & !(FLAG_COMPRESSED | FLAG_DICTIONARY) != 0 {
        return Err(HistoryError::Format(format!(
            "frame uses unknown flags 0x{flags:02x}"
        )));
    }
    if flags & FLAG_DICTIONARY != 0 && dictionary.is_none() {
        return Err(HistoryError::Format(
            "frame needs a zstd dictionary that is missing".into(),
        ));
    }
    let payload_version = header[2];
    let mut len_bytes = [0u8; 8];
    len_bytes.copy_from_slice(&header[4..12]);
    let payload_len = u64::from_le_bytes(len_bytes);
    let mut crc_bytes = [0u8; 4];
    crc_bytes.copy_from_slice(&header[12..16]);
    let stored_crc = u32::from_le_bytes(crc_bytes);
    let mut decoded_bytes = [0u8; 4];
    decoded_bytes.copy_from_slice(&header[16..20]);
    let decoded_crc = u32::from_le_bytes(decoded_bytes);
    if payload_len as usize > MAX_FRAME_UNCOMPRESSED {
        return Err(HistoryError::Format("frame payload is too large".into()));
    }
    let payload_end = header_end
        .checked_add(payload_len as usize)
        .ok_or_else(|| HistoryError::Format("frame payload length overflow".into()))?;
    let stored = bytes
        .get(header_end..payload_end)
        .ok_or_else(|| HistoryError::Format("truncated frame payload".into()))?;
    if crc32c(stored) != stored_crc {
        return Err(HistoryError::Format(format!(
            "frame stored checksum mismatch at {offset}"
        )));
    }
    let payload = if flags & FLAG_COMPRESSED != 0 {
        if flags & FLAG_DICTIONARY != 0 {
            decompress_limited_with_dict(
                stored,
                MAX_FRAME_UNCOMPRESSED,
                dictionary.expect("checked above"),
            )?
        } else {
            decompress_limited(stored, MAX_FRAME_UNCOMPRESSED)?
        }
    } else {
        stored.to_vec()
    };
    if crc32c(&payload) != decoded_crc {
        return Err(HistoryError::Format(format!(
            "frame decoded checksum mismatch at {offset}"
        )));
    }
    Ok(Frame {
        kind,
        payload_version,
        payload,
        payload_len,
        crc: stored_crc,
    })
}

fn read_dictionary(bytes: &[u8]) -> Result<(Option<Vec<u8>>, u64), HistoryError> {
    let head = read_frame_at(bytes, PREAMBLE_LEN as u64)?;
    if head.kind != FrameKind::Head {
        return Err(HistoryError::Format("missing history HEAD frame".into()));
    }
    let end = PREAMBLE_LEN as u64 + FRAME_HEADER_LEN as u64 + head.payload_len;
    let next = read_frame_at(bytes, end)?;
    if next.kind == FrameKind::Dict {
        if next.payload.len() > 64 * 1024 {
            return Err(HistoryError::Format("zstd dictionary is too large".into()));
        }
        Ok((
            Some(next.payload),
            end + FRAME_HEADER_LEN as u64 + next.payload_len,
        ))
    } else {
        Ok((None, end))
    }
}

fn write_frame(
    out: &mut Vec<u8>,
    base: u64,
    kind: FrameKind,
    payload: &[u8],
    compress: bool,
) -> Result<FrameRef, HistoryError> {
    write_frame_ctx(out, base, kind, payload, compress, None)
}

fn write_frame_ctx(
    out: &mut Vec<u8>,
    base: u64,
    kind: FrameKind,
    payload: &[u8],
    compress: bool,
    dictionary: Option<&[u8]>,
) -> Result<FrameRef, HistoryError> {
    let (stored, flags) = if compress && payload.len() >= COMPRESS_MIN_BYTES {
        if let Some(dictionary) = dictionary {
            (
                compress_zstd_with_dict(payload, ZSTD_LEVEL, dictionary)?,
                FLAG_COMPRESSED | FLAG_DICTIONARY,
            )
        } else {
            (compress_zstd(payload, ZSTD_LEVEL)?, FLAG_COMPRESSED)
        }
    } else {
        (payload.to_vec(), 0)
    };
    if stored.len() > MAX_FRAME_UNCOMPRESSED {
        return Err(HistoryError::Format("frame payload is too large".into()));
    }
    let offset = base + out.len() as u64;
    let stored_crc = crc32c(&stored);
    let decoded_crc = crc32c(payload);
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
    out.extend_from_slice(&stored_crc.to_le_bytes());
    out.extend_from_slice(&decoded_crc.to_le_bytes());
    out.extend_from_slice(&stored);
    Ok(FrameRef {
        offset,
        len: stored.len() as u64,
        crc: stored_crc,
    })
}

fn chain_frame(previous: [u8; 32], frame_bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(previous);
    hasher.update(frame_bytes);
    hasher.finalize().into()
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut normalized = [0u8; 64];
    if key.len() > 64 {
        let mut hasher = Sha256::new();
        hasher.update(key);
        normalized[..32].copy_from_slice(&hasher.finalize());
    } else {
        normalized[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    let mut ipad = [0u8; 64];
    let mut opad = [0u8; 64];
    for i in 0..64 {
        ipad[i] = normalized[i] ^ 0x36;
        opad[i] = normalized[i] ^ 0x5c;
    }
    inner.update(ipad);
    inner.update(message);
    let inner = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner);
    outer.finalize().into()
}

fn frame_hash(frame_bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(frame_bytes);
    hasher.finalize().into()
}

fn block_root(blocks: &[BlockRef]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for block in blocks {
        hasher.update(block.hash);
    }
    hasher.finalize().into()
}

/// Merge the extension objects of source blocks whose first state lies in
/// `[from, to]` into the new block covering that range. Later keys win on a
/// collision; unknown keys therefore survive compaction even when the block
/// boundaries changed.
fn merge_block_exts(
    source_exts: &[(usize, Map<String, Json>)],
    cursor: &mut usize,
    from: usize,
    to: usize,
) -> Option<Map<String, Json>> {
    let mut merged: Option<Map<String, Json>> = None;
    while *cursor < source_exts.len() && source_exts[*cursor].0 <= to {
        let (first_state, ext) = &source_exts[*cursor];
        if *first_state >= from {
            let target = merged.get_or_insert_with(Map::new);
            for (key, value) in ext {
                target.insert(key.clone(), value.clone());
            }
        }
        *cursor += 1;
    }
    merged
}

fn train_dictionary(samples: &[Vec<u8>]) -> Result<Option<Vec<u8>>, HistoryError> {
    let total: usize = samples.iter().map(Vec::len).sum();
    if samples.len() < 8 || total < 16 * 1024 {
        return Ok(None);
    }
    match zstd::dict::from_samples(samples, 64 * 1024) {
        Ok(dict) if !dict.is_empty() => Ok(Some(dict)),
        _ => Ok(None),
    }
}

fn compress_zstd_with_dict(
    payload: &[u8],
    level: i32,
    dictionary: &[u8],
) -> Result<Vec<u8>, HistoryError> {
    let mut encoder = zstd::stream::Encoder::with_dictionary(Vec::new(), level, dictionary)?;
    encoder.include_checksum(true)?;
    encoder.write_all(payload)?;
    Ok(encoder.finish()?)
}

fn decompress_limited_with_dict(
    bytes: &[u8],
    max: usize,
    dictionary: &[u8],
) -> Result<Vec<u8>, HistoryError> {
    let mut decoder = zstd::stream::read::Decoder::with_dictionary(Cursor::new(bytes), dictionary)?;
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

fn compress_zstd(payload: &[u8], level: i32) -> Result<Vec<u8>, HistoryError> {
    let mut encoder = zstd::stream::Encoder::new(Vec::new(), level)?;
    encoder.include_checksum(true)?;
    encoder.write_all(payload)?;
    Ok(encoder.finish()?)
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

/// Read at most `max + 1` bytes, rejecting an over-cap file before allocating
/// or reading its full contents. The metadata check is only a fast path; the
/// limited reader also handles a file that grows while it is being opened.
fn read_file_limited(path: &Path, max: usize) -> Result<Vec<u8>, HistoryError> {
    let file = std::fs::File::open(path)?;
    let len = file.metadata()?.len();
    if len > max as u64 {
        return Err(HistoryError::Format("history file is too large".into()));
    }
    let mut reader = file.take((max as u64).saturating_add(1));
    let mut bytes = Vec::with_capacity(len.min(64 * 1024) as usize);
    reader.read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(HistoryError::Format("history file is too large".into()));
    }
    Ok(bytes)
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
    /// SHA-256 over the ordered block hashes in the index.
    history_root: [u8; 32],
    /// 0 = unsealed, 1 = HMAC-SHA256.
    seal_algo: u8,
    seal: [u8; 32],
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

#[derive(Debug)]
struct RecoveredData {
    index: FileIndex,
    snapshot: FrameRef,
    snapshot_state: usize,
    state_count: usize,
    head: usize,
    chain_head: [u8; 32],
    history_root: [u8; 32],
    seal: Option<[u8; 32]>,
    last_index_offset: u64,
    valid_len: u64,
    recovered: bool,
    /// The real head document when the footer was missing. The newest
    /// SNAPSHOT may lag the head, and without a footer there is no state id
    /// attached to it, so recovery replays the journal to reconstruct the
    /// latest document instead of trusting the snapshot.
    head_document: Option<Document>,
}

/// Rebuild the block table and authoritative snapshot when the final footer is
/// gone. This is the last-resort path: scan frames until one fails, keep the
/// newest parseable INDEX (for keyframes/metadata), and replay the journal to
/// reconstruct the actual latest head.
fn recover_without_footer(
    bytes: &[u8],
    header: &FileHeader,
    dictionary: Option<&[u8]>,
) -> Result<RecoveredData, HistoryError> {
    let mut offset = PREAMBLE_LEN as u64;
    let mut blocks = Vec::new();
    let mut states: Vec<HistoryState> = Vec::new();
    let mut base: Option<Document> = None;
    let mut snapshot: Option<FrameRef> = None;
    let mut snapshot_document: Option<Document> = None;
    let mut latest_index: Option<FrameRef> = None;
    let mut last_good = PREAMBLE_LEN as u64;
    let mut chain = header.chain_seed;
    while let Ok(frame) = read_frame_at_with_dict(bytes, offset, dictionary) {
        let frame_len = FRAME_HEADER_LEN as u64 + frame.payload_len;
        let end = offset
            .checked_add(frame_len)
            .ok_or_else(|| HistoryError::Format("recovery frame overflow".into()))?;
        match frame.kind {
            FrameKind::History => {
                let block = decode_history_block(&frame.payload)?;
                let first_state = block.first_state;
                if first_state != states.len() {
                    return Err(HistoryError::Format(format!(
                        "recovered history block starts at {first_state} but {} states are loaded",
                        states.len()
                    )));
                }
                if base.is_none() {
                    base = block.base;
                }
                states.extend(block.states);
                blocks.push(BlockRef {
                    frame: FrameRef {
                        offset,
                        len: frame.payload_len,
                        crc: frame.crc,
                    },
                    first_state: first_state as u64,
                    state_count: (states.len() - first_state) as u64,
                    event_count: block.events.len() as u64,
                    hash: frame_hash(&bytes[offset as usize..end as usize]),
                });
                chain = chain_frame(chain, &bytes[offset as usize..end as usize]);
            }
            FrameKind::Snapshot => {
                snapshot = Some(FrameRef {
                    offset,
                    len: frame.payload_len,
                    crc: frame.crc,
                });
                snapshot_document = Some(decode_document_payload(&frame.payload)?);
                chain = chain_frame(chain, &bytes[offset as usize..end as usize]);
            }
            FrameKind::Index => {
                latest_index = Some(FrameRef {
                    offset,
                    len: frame.payload_len,
                    crc: frame.crc,
                });
                chain = chain_frame(chain, &bytes[offset as usize..end as usize]);
            }
            FrameKind::Keyframe | FrameKind::Head | FrameKind::Dict => {
                chain = chain_frame(chain, &bytes[offset as usize..end as usize]);
            }
            FrameKind::Footer => {
                // There is no *valid* footer, but a rejected footer frame may
                // still be readable; hash it and skip its trailer.
                let parsed = decode_footer(&frame.payload)?;
                chain = parsed.hash;
                let after_trailer = end + TRAILER_LEN as u64;
                if after_trailer > bytes.len() as u64 {
                    break;
                }
                last_good = after_trailer;
                offset = after_trailer;
                continue;
            }
            FrameKind::Optional(_) => {
                chain = chain_frame(chain, &bytes[offset as usize..end as usize]);
            }
        }
        last_good = end;
        offset = end;
        if blocks.len() > MAX_BLOCKS {
            return Err(HistoryError::Format("too many history blocks".into()));
        }
    }
    let Some(snapshot) = snapshot else {
        return Err(HistoryError::Format(
            "no footer or snapshot remains; the file cannot be recovered".into(),
        ));
    };
    let state_count = blocks
        .iter()
        .map(|block| block.first_state + block.state_count)
        .max()
        .unwrap_or(0);
    if state_count == 0 {
        return Err(HistoryError::Format(
            "no history states remain; the file cannot be recovered".into(),
        ));
    }
    if state_count > MAX_STATES as u64 {
        return Err(HistoryError::Format(
            "recovered history has too many states".into(),
        ));
    }
    let head = state_count - 1;

    // Keep the newest INDEX when its delta chain is still readable. The block
    // table itself comes from the scan (it is authoritative for torn tails),
    // but its keyframes and file metadata are not recoverable any other way.
    let mut keyframes = Vec::new();
    let mut metadata = None;
    let mut last_index_offset = 0;
    if let Some(index_ref) = latest_index {
        if let Ok(index) = load_index_chain(bytes, index_ref, dictionary) {
            metadata = index.metadata;
            last_index_offset = index_ref.offset;
            keyframes = index.keyframes;
            keyframes.retain(|keyframe| keyframe.state < state_count);
        }
    }

    let history_root = block_root(&blocks);
    let head_document = {
        let base = base.or_else(|| {
            if head == 0 {
                snapshot_document.clone()
            } else {
                None
            }
        });
        base.and_then(|base| {
            let journal = HistoryJournal {
                base,
                states,
                events: Vec::new(),
                head: head as usize,
                keyframes: None,
                metadata: None,
            };
            reconstruct(&journal, head as usize).ok()
        })
    };
    Ok(RecoveredData {
        index: FileIndex {
            prev: 0,
            blocks,
            keyframes,
            metadata,
        },
        snapshot,
        snapshot_state: head as usize,
        state_count: state_count as usize,
        head: head as usize,
        chain_head: chain,
        history_root,
        seal: None,
        last_index_offset,
        valid_len: last_good,
        recovered: true,
        head_document,
    })
}

/// Recompute the SHA-256 frame chain from HEAD to the authoritative footer.
fn verify_chain(
    bytes: &[u8],
    footer: &Footer,
    valid_len: u64,
    chain_seed: [u8; 32],
    dict: Option<&[u8]>,
) -> Result<(), HistoryError> {
    let mut chain = chain_seed;
    let mut offset = PREAMBLE_LEN as u64;
    while offset < valid_len {
        let frame = read_frame_at_with_dict(bytes, offset, dict)?;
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
    w.bytes(&header.chain_seed);
    w.u64(header.generation);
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
    let mut chain_seed = [0u8; 32];
    chain_seed.copy_from_slice(r.bytes(32)?);
    let generation = r.u64()?;
    let created_by = r.str()?;
    Ok(FileHeader {
        doc_uuid,
        created_at_ms,
        payload_version,
        feature_flags,
        created_by,
        chain_seed,
        generation,
    })
}

fn encode_index_parts(
    prev: u64,
    blocks: &[BlockRef],
    keyframes: &[KeyframeRef],
    metadata: &Option<Map<String, Json>>,
) -> Result<Vec<u8>, HistoryError> {
    if blocks.len() > MAX_BLOCKS || keyframes.len() > MAX_BLOCKS {
        return Err(HistoryError::Format("history index is too large".into()));
    }
    let mut w = Buf::new();
    w.u8(1);
    w.u64(prev);
    w.u64(blocks.len() as u64);
    for block in blocks {
        w.u64(block.frame.offset);
        w.u64(block.frame.len);
        w.u32(block.frame.crc);
        w.u64(block.first_state);
        w.u64(block.state_count);
        w.u64(block.event_count);
        w.bytes(&block.hash);
    }
    w.u64(keyframes.len() as u64);
    for keyframe in keyframes {
        w.u64(keyframe.state);
        w.u64(keyframe.frame.offset);
        w.u64(keyframe.frame.len);
        w.u32(keyframe.frame.crc);
    }
    match metadata {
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

fn encode_index(index: &FileIndex) -> Result<Vec<u8>, HistoryError> {
    encode_index_parts(0, &index.blocks, &index.keyframes, &index.metadata)
}

fn load_index_chain(
    bytes: &[u8],
    latest: FrameRef,
    dictionary: Option<&[u8]>,
) -> Result<FileIndex, HistoryError> {
    let mut chunks: Vec<FileIndex> = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    let mut cursor = latest.offset;
    while cursor != 0 {
        if !seen.insert(cursor) {
            return Err(HistoryError::Format("index chain contains a cycle".into()));
        }
        if seen.len() > MAX_BLOCKS {
            return Err(HistoryError::Format("index chain is too long".into()));
        }
        let frame = read_frame_at_with_dict(bytes, cursor, dictionary)?;
        if frame.kind != FrameKind::Index {
            return Err(HistoryError::Format(
                "index chain points at a non-INDEX frame".into(),
            ));
        }
        let index = decode_index(&frame.payload)?;
        let prev = index.prev;
        chunks.push(index);
        if prev == 0 {
            break;
        }
        if prev >= cursor {
            return Err(HistoryError::Format(
                "index chain points forwards instead of backwards".into(),
            ));
        }
        cursor = prev;
    }
    let metadata = chunks.first().and_then(|chunk| chunk.metadata.clone());
    let mut blocks = Vec::new();
    let mut keyframes = Vec::new();
    for chunk in chunks.into_iter().rev() {
        blocks.extend(chunk.blocks);
        keyframes.extend(chunk.keyframes);
        if blocks.len() > MAX_BLOCKS {
            return Err(HistoryError::Format(
                "history index has too many blocks".into(),
            ));
        }
    }
    Ok(FileIndex {
        prev: 0,
        blocks,
        keyframes,
        metadata,
    })
}

fn decode_index(bytes: &[u8]) -> Result<FileIndex, HistoryError> {
    let mut r = CursorBuf::new(bytes);
    if r.u8()? != 1 {
        return Err(HistoryError::Format("unsupported INDEX schema".into()));
    }
    let prev = r.u64()?;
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
            hash: {
                let mut hash = [0u8; 32];
                hash.copy_from_slice(r.bytes(32)?);
                hash
            },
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
        prev,
        blocks,
        keyframes,
        metadata,
    })
}

#[allow(clippy::too_many_arguments)]
fn encode_footer(
    state_count: u64,
    head: u64,
    snapshot: FrameRef,
    snapshot_state: u64,
    index: FrameRef,
    history_root: [u8; 32],
    seal: Option<[u8; 32]>,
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
    w.bytes(&history_root);
    w.u8(u8::from(seal.is_some()));
    w.bytes(&seal.unwrap_or([0u8; 32]));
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
    let mut history_root = [0u8; 32];
    history_root.copy_from_slice(r.bytes(32)?);
    let seal_algo = r.u8()?;
    let mut seal = [0u8; 32];
    seal.copy_from_slice(r.bytes(32)?);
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
        history_root,
        seal_algo,
        seal,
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
    fn read_block_frame(
        &self,
        frame: FrameRef,
        expected_hash: Option<[u8; 32]>,
    ) -> Result<Vec<u8>, HistoryError> {
        if self.source.is_empty() {
            return Err(HistoryError::Format(
                "history blocks are not available in this handle".into(),
            ));
        }
        let start = frame.offset as usize;
        let end = start
            .checked_add(FRAME_HEADER_LEN + frame.len as usize)
            .ok_or_else(|| HistoryError::Format("history frame range overflow".into()))?;
        let raw = self
            .source
            .get(start..end)
            .ok_or_else(|| HistoryError::Format("history frame is truncated".into()))?;
        let parsed = read_frame_at_with_dict(&self.source, frame.offset, self.dict.as_deref())?;
        if parsed.payload_len != frame.len || parsed.crc != frame.crc {
            return Err(HistoryError::Format(
                "history frame reference does not match the file".into(),
            ));
        }
        if let Some(expected) = expected_hash {
            if frame_hash(raw) != expected {
                return Err(HistoryError::Format(
                    "history block hash does not match the index".into(),
                ));
            }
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
    /// The path this image was opened from, when it came from disk.
    path: Option<PathBuf>,
    /// The stat of that path at open/last successful write.
    disk: Option<DiskState>,
}

impl HistoryFileImage {
    pub fn open(bytes: Vec<u8>) -> Result<Self, HistoryError> {
        Ok(Self {
            file: HistoryFile::open(&bytes)?,
            path: None,
            disk: None,
        })
    }

    pub fn open_path(path: &Path) -> Result<Self, HistoryError> {
        let _lock = FileLock::acquire(path)?;
        let disk = disk_state(path)?;
        let bytes = read_file_limited(path, MAX_FILE_BYTES)?;
        let mut image = Self::open(bytes)?;
        image.path = Some(path.to_path_buf());
        image.disk = disk;
        Ok(image)
    }

    pub fn from_document(document: Document, options: FileOptions) -> Self {
        Self {
            file: HistoryFile::new_document(document, options),
            path: None,
            disk: None,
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

    pub fn set_context(&mut self, actor: Option<&str>, session_id: Option<u64>) {
        self.file.set_context(actor, session_id);
    }

    /// Decode only the blocks that overlap `[from, from + count)`.
    pub fn state_page(
        &mut self,
        from: usize,
        count: usize,
    ) -> Result<Vec<HistoryState>, HistoryError> {
        let count = count.min(8192);
        let end = from.saturating_add(count);
        let mut out = Vec::new();
        for block in &self.file.index.blocks {
            let block_start = block.first_state as usize;
            let block_end = block_start.saturating_add(block.state_count as usize);
            if block_end <= from || block_start >= end || block.state_count == 0 {
                continue;
            }
            let bytes = self.file.read_block_frame(block.frame, Some(block.hash))?;
            let decoded = decode_history_block(&bytes)?;
            for state in decoded.states {
                if state.id >= from && state.id < end {
                    out.push(state);
                }
            }
            if out.len() >= count {
                break;
            }
        }
        out.truncate(count);
        Ok(out)
    }

    /// Decode only the blocks that overlap `[from, from + count)` events.
    pub fn event_page(
        &mut self,
        from: usize,
        count: usize,
    ) -> Result<Vec<HistoryEvent>, HistoryError> {
        let count = count.min(8192);
        let end = from.saturating_add(count);
        let mut cursor = 0usize;
        let mut out = Vec::new();
        for block in &self.file.index.blocks {
            let block_events = block.event_count as usize;
            if block_events == 0 {
                continue;
            }
            let block_start = cursor;
            let block_end = cursor + block_events;
            cursor = block_end;
            if block_end <= from || block_start >= end {
                continue;
            }
            let bytes = self.file.read_block_frame(block.frame, Some(block.hash))?;
            let decoded = decode_history_block(&bytes)?;
            for (offset, event) in decoded.events.into_iter().enumerate() {
                let position = block_start + offset;
                if position >= from && position < end {
                    out.push(event);
                }
            }
            if out.len() >= count {
                break;
            }
        }
        out.truncate(count);
        Ok(out)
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
        &self.file.source
    }

    /// Persist the current state to `path`, appending where possible.
    pub fn save_to_path(
        &mut self,
        path: &Path,
        autosave: bool,
        at_ms: u64,
    ) -> Result<(), HistoryError> {
        let _lock = FileLock::acquire(path)?;
        let same_target = self.path.as_deref() == Some(path);
        let actual = disk_state(path)?;
        if same_target && actual != self.disk {
            return Err(HistoryError::Conflict(format!(
                "{} changed on disk since it was opened",
                path.display()
            )));
        }
        if self.file.recovered && !self.file.recovery_recorded {
            self.file.recovery_recorded = true;
            self.file
                .record_recovery(at_ms, "opened after a torn tail or a missing footer");
        }
        self.file.record_save(autosave, at_ms);
        if self.file.source.is_empty() || self.file.valid_len == 0 {
            let bytes = self.file.create_bytes()?;
            crate::format::write_atomic_bytes(path, &bytes)?;
        } else {
            let old_valid = self.file.valid_len;
            let appended = self.file.flush_with_snapshot(!autosave)?;
            if let Some(appended) = appended {
                let on_disk = actual.map(|s| s.len).unwrap_or(0);
                if same_target && on_disk == old_valid {
                    append_bytes_to_path(path, old_valid, &appended)?;
                } else {
                    // A different target, an in-memory image, or a recovered
                    // torn tail: write the complete image.
                    crate::format::write_atomic_bytes(path, &self.file.source)?;
                }
            }
        }
        self.path = Some(path.to_path_buf());
        self.disk = disk_state(path)?;
        Ok(())
    }

    /// Seal the next save. The seal covers the final footer chain/block root.
    pub fn seal_to_path(
        &mut self,
        path: &Path,
        key: &[u8],
        at_ms: u64,
    ) -> Result<(), HistoryError> {
        self.file.set_seal_key(Some(key.to_vec()));
        self.file
            .record_event(EventKind::Seal, "history sealed", at_ms, None);
        self.save_to_path(path, false, at_ms)?;
        self.file.set_seal_key(None);
        Ok(())
    }

    /// Rewrite/compact in memory, then persist with a backup.
    pub fn compact_to_path(&mut self, path: &Path) -> Result<std::path::PathBuf, HistoryError> {
        let _lock = FileLock::acquire(path)?;
        let at_ms = unix_ms_now();
        let actual = disk_state(path)?;
        if self.path.as_deref() == Some(path) && actual != self.disk {
            return Err(HistoryError::Conflict(format!(
                "{} changed on disk since it was opened",
                path.display()
            )));
        }
        let backup = backup_path(path);
        if path.exists() {
            std::fs::copy(path, &backup)?;
            if let Ok(file) = std::fs::File::open(&backup) {
                let _ = file.sync_all();
            }
        }
        let event_mark = self.file.pending_events.len();
        self.file
            .record_event(EventKind::Compaction, "history compacted", at_ms, None);
        let bytes = match self.file.rewrite_bytes() {
            Ok(bytes) => bytes,
            Err(error) => {
                self.file.pending_events.truncate(event_mark);
                return Err(error);
            }
        };
        crate::format::write_atomic_bytes(path, &bytes)?;
        self.path = Some(path.to_path_buf());
        self.disk = disk_state(path)?;
        Ok(backup)
    }

    pub fn verify(&mut self) -> VerifyReport {
        let mut report = VerifyReport::new();
        report.states = self.file.state_count as u64;
        report.blocks = self.file.index.blocks.len();
        report.keyframes = self.file.index.keyframes.len();
        report.bytes = self.file.source.len() as u64;
        report.recovered_from_truncation = self.file.recovered;
        report.payload_version = self.file.header.payload_version;
        match load_journal_from_bytes(&self.file.source, &self.file) {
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
        match find_footer(&self.file.source) {
            Some((footer, valid_len)) => {
                if valid_len != self.file.source.len() as u64 {
                    report
                        .errors
                        .push("trailing bytes after the authoritative footer".into());
                }
                if let Err(error) = verify_chain(
                    &self.file.source,
                    &footer,
                    valid_len,
                    self.file.header.chain_seed,
                    self.file.dict.as_deref(),
                ) {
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
        let frame = read_frame_at_with_dict(bytes, block_ref.frame.offset, file.dict.as_deref())?;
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
        let start = block_ref.frame.offset as usize;
        let end = start + FRAME_HEADER_LEN + block_ref.frame.len as usize;
        if frame_hash(&bytes[start..end]) != block_ref.hash {
            return Err(HistoryError::Format(
                "history block hash does not match the index".into(),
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
        let frame =
            read_frame_at_with_dict(bytes, keyframe_ref.frame.offset, file.dict.as_deref())?;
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
    image.set_context(Some("import"), Some(u64::from(std::process::id())));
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

/// The best available snapshot and identity, without requiring the history
/// blocks to decode. This is the repair path for a damaged journal.
pub struct Salvaged {
    pub document: Document,
    pub header: FileHeader,
    pub chain_head: [u8; 32],
}

pub fn salvage_snapshot(bytes: &[u8]) -> Result<Salvaged, HistoryError> {
    if bytes.len() < PREAMBLE_LEN || &bytes[..4] != FILE_MAGIC {
        return Err(HistoryError::Format(
            "not a CircuitSim++ history container".into(),
        ));
    }
    let head_frame = read_frame_at(bytes, PREAMBLE_LEN as u64)?;
    if head_frame.kind != FrameKind::Head {
        return Err(HistoryError::Format("missing history HEAD frame".into()));
    }
    let header = decode_header(&head_frame.payload)?;
    let (dict, _) = read_dictionary(bytes)?;
    let (snapshot, chain_head) = if let Some((footer, _)) = find_footer(bytes) {
        (footer.snapshot, footer.hash)
    } else {
        let recovered = recover_without_footer(bytes, &header, dict.as_deref())?;
        (recovered.snapshot, recovered.chain_head)
    };
    let frame = read_frame_at_with_dict(bytes, snapshot.offset, dict.as_deref())?;
    if frame.kind != FrameKind::Snapshot {
        return Err(HistoryError::Format("snapshot frame is damaged".into()));
    }
    Ok(Salvaged {
        document: decode_document_payload(&frame.payload)?,
        header,
        chain_head,
    })
}

/// Check the HMAC seal of the authoritative footer with `key`.
pub fn verify_seal(bytes: &[u8], key: &[u8]) -> Result<bool, HistoryError> {
    let Some((footer, _)) = find_footer(bytes) else {
        return Err(HistoryError::Format("no valid footer found".into()));
    };
    if footer.seal_algo != 1 {
        return Ok(false);
    }
    let mut message = Vec::with_capacity(64);
    message.extend_from_slice(&footer.prev_chain);
    message.extend_from_slice(&footer.history_root);
    Ok(hmac_sha256(key, &message) == footer.seal)
}

/// Build a fresh history whose state 0 is the last good snapshot. This is an
/// explicit repair: it drops states newer than the snapshot, keeps the document
/// UUID, links the new chain to the old head, and records a recovery event.
pub fn repair_from_snapshot(bytes: &[u8], at_ms: u64) -> Result<HistoryFileImage, HistoryError> {
    let salvaged = salvage_snapshot(bytes)?;
    let mut image = HistoryFileImage::from_document(salvaged.document, FileOptions::default());
    image.file.header.doc_uuid = salvaged.header.doc_uuid;
    image.file.header.created_at_ms = salvaged.header.created_at_ms;
    image.file.header.generation = salvaged.header.generation;
    image.file.chain_head = salvaged.chain_head;
    image.set_context(Some("repair"), Some(u64::from(std::process::id())));
    let mut meta = Map::new();
    meta.insert(
        "app.repair".into(),
        Json::String("rebuilt from the last good snapshot".into()),
    );
    image.record_event(
        EventKind::Recovery,
        "history repaired from snapshot",
        at_ms,
        Some(meta),
    );
    Ok(image)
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

/// The document format version a container's snapshot claims.
///
/// Payload v1 does not persist the document-level `format`/`version` fields
/// (see `history::read_document`); the container's payload/format version is
/// authoritative and decoded documents are stamped with the current
/// [`FORMAT_NAME`]/[`FORMAT_VERSION`]. This helper returns [`FORMAT_VERSION`]
/// for a current-format document and otherwise the document's own `version`
/// (useful for an in-memory document produced by a future adapter).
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

    /// Build a valid one-footer container whose SNAPSHOT represents
    /// `snapshot_state` while the footer head is `head`. It carries file
    /// metadata and one stored keyframe so recovery can be checked for both.
    fn file_with_lagging_snapshot(
        documents: &[Document],
        snapshot_state: usize,
        head: usize,
    ) -> Vec<u8> {
        let now = 1;
        let header = FileHeader {
            doc_uuid: new_uuid(now),
            created_at_ms: now,
            payload_version: PAYLOAD_VERSION,
            feature_flags: KNOWN_FEATURES,
            created_by: "test".into(),
            chain_seed: ZERO_HASH,
            generation: 1,
        };
        let mut out = Vec::new();
        out.extend_from_slice(FILE_MAGIC);
        out.push(CONTAINER_VERSION);
        out.push(header.feature_flags);
        out.push(0);
        out.push(0);
        let mut chain = header.chain_seed;
        let head_payload = encode_header(&header).unwrap();
        let head_frame = write_frame(&mut out, 0, FrameKind::Head, &head_payload, false).unwrap();
        chain = chain_frame(chain, &out[frame_relative(head_frame, 0)]);

        let mut blocks = Vec::new();
        let mut previous: Option<&Document> = None;
        for (index, document) in documents.iter().enumerate() {
            let patch = previous.and_then(|before| diff_document(before, document));
            let state = HistoryState {
                id: index,
                at_ms: now + index as u64,
                label: format!("state {index}"),
                parent: index.checked_sub(1),
                patch,
            };
            let block = HistoryBlock {
                first_state: index,
                base: (index == 0).then(|| documents[0].clone()),
                states: vec![state],
                events: vec![],
                ext: None,
            };
            let payload = encode_history_block(&block).unwrap();
            let frame =
                write_frame_ctx(&mut out, 0, FrameKind::History, &payload, true, None).unwrap();
            let range = frame_relative(frame, 0);
            chain = chain_frame(chain, &out[range.clone()]);
            blocks.push(BlockRef {
                frame,
                first_state: index as u64,
                state_count: 1,
                event_count: 0,
                hash: frame_hash(&out[range]),
            });
            previous = Some(document);
        }

        let snapshot_payload = encode_document_payload(&documents[snapshot_state]).unwrap();
        let snapshot_frame = write_frame_ctx(
            &mut out,
            0,
            FrameKind::Snapshot,
            &snapshot_payload,
            true,
            None,
        )
        .unwrap();
        chain = chain_frame(chain, &out[frame_relative(snapshot_frame, 0)]);

        let mut keyframes = Vec::new();
        if let Some(keyframe_document) = documents.get(2) {
            let payload = encode_document_payload(keyframe_document).unwrap();
            let frame =
                write_frame_ctx(&mut out, 0, FrameKind::Keyframe, &payload, true, None).unwrap();
            chain = chain_frame(chain, &out[frame_relative(frame, 0)]);
            keyframes.push(KeyframeRef { state: 2, frame });
        }

        let mut metadata = Map::new();
        metadata.insert("ai.notice".into(), json!("kept across recovery"));
        let index = FileIndex {
            prev: 0,
            blocks,
            keyframes,
            metadata: Some(metadata),
        };
        let index_payload = encode_index(&index).unwrap();
        let index_frame =
            write_frame_ctx(&mut out, 0, FrameKind::Index, &index_payload, true, None).unwrap();
        chain = chain_frame(chain, &out[frame_relative(index_frame, 0)]);
        let history_root = block_root(&index.blocks);
        let footer_payload = encode_footer(
            documents.len() as u64,
            head as u64,
            snapshot_frame,
            snapshot_state as u64,
            index_frame,
            history_root,
            None,
            chain,
        )
        .unwrap();
        let footer_frame =
            write_frame(&mut out, 0, FrameKind::Footer, &footer_payload, false).unwrap();
        let end = out.len() as u64;
        write_trailer(&mut out, footer_frame, end);
        out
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
        assert_eq!(&after.events[..before.events.len()], &before.events[..]);
        assert_eq!(after.events.last().unwrap().kind, EventKind::Compaction);
        assert_eq!(after.head, before.head);
        assert_eq!(compacted.file.header.generation, 2);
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
    fn footerless_recovery_reconstructs_a_lagging_head_and_then_heals() {
        let tmp = std::env::temp_dir().join(format!(
            "csim-history-footerless-lag-{}.csx",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&tmp);
        // A save sequence where autosaves advance the head while the snapshot
        // stays at state 0. The helper writes the same history as one file with
        // a single footer so removing that footer exercises footerless
        // recovery instead of merely rolling back to an older footer.
        let mut documents = vec![doc("v0")];
        for i in 0..4 {
            let mut next = documents.last().unwrap().clone();
            next.circuits[0]
                .components
                .push(comp(&format!("c{i}"), i, 0));
            documents.push(next);
        }
        let current = documents.last().unwrap().clone();
        let bytes = file_with_lagging_snapshot(&documents, 0, 4);
        let (footer, _) = find_footer(&bytes).unwrap();
        assert_eq!(footer.state_count, 5);
        assert_eq!(footer.head, 4);
        assert_eq!(footer.snapshot_state, 0);
        assert!(footer.snapshot_state < footer.head);
        // Cut the footer and its trailer; the newest INDEX stays readable.
        std::fs::write(&tmp, &bytes[..footer.frame_offset as usize]).unwrap();

        let mut recovered = HistoryFileImage::open_path(&tmp).unwrap();
        assert!(recovered.file.recovered);
        assert_eq!(recovered.state_count(), 5);
        assert_eq!(recovered.head(), 4);
        assert_eq!(
            recovered.document(),
            &current,
            "recovery used the lagging snapshot instead of the journal head"
        );
        assert_eq!(
            recovered
                .metadata()
                .and_then(|m| m.get("ai.notice"))
                .and_then(Json::as_str),
            Some("kept across recovery"),
            "recovery dropped the newest INDEX metadata"
        );
        assert!(
            recovered
                .file
                .index
                .keyframes
                .iter()
                .any(|keyframe| keyframe.state == 2),
            "recovery dropped the newest INDEX keyframes"
        );

        recovered.save_to_path(&tmp, false, 10).unwrap();
        let mut healed = HistoryFileImage::open_path(&tmp).unwrap();
        assert!(healed.verify().ok, "{:?}", healed.verify().errors);
        assert_eq!(healed.head(), 4);
        assert_eq!(healed.document(), &current);

        healed.save_to_path(&tmp, false, 11).unwrap();
        let mut again = HistoryFileImage::open_path(&tmp).unwrap();
        assert!(again.verify().ok, "{:?}", again.verify().errors);
        assert_eq!(again.head(), 4);
        assert_eq!(again.document(), &current);
        let _ = std::fs::remove_file(&tmp);
        let _ = std::fs::remove_file(tmp.with_file_name(format!(
            ".{}.lock",
            tmp.file_name().unwrap().to_string_lossy()
        )));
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
            ext: None,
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
    use crate::history::{HistoryBlock, HistoryState};

    /// Build a minimal valid container with one history block carrying `ext`.
    fn file_with_history_ext(document: Document, ext: Map<String, Json>) -> Vec<u8> {
        let now = 1;
        let header = FileHeader {
            doc_uuid: new_uuid(now),
            created_at_ms: now,
            payload_version: PAYLOAD_VERSION,
            feature_flags: KNOWN_FEATURES,
            created_by: "test".into(),
            chain_seed: ZERO_HASH,
            generation: 1,
        };
        let mut out = Vec::new();
        out.extend_from_slice(FILE_MAGIC);
        out.push(CONTAINER_VERSION);
        out.push(header.feature_flags);
        out.push(0);
        out.push(0);
        let mut chain = header.chain_seed;
        let head_payload = encode_header(&header).unwrap();
        let head_frame = write_frame(&mut out, 0, FrameKind::Head, &head_payload, false).unwrap();
        chain = chain_frame(chain, &out[frame_relative(head_frame, 0)]);

        let state = HistoryState {
            id: 0,
            at_ms: now,
            label: "initial".into(),
            parent: None,
            patch: None,
        };
        let block = HistoryBlock {
            first_state: 0,
            base: Some(document.clone()),
            states: vec![state],
            events: vec![],
            ext: Some(ext),
        };
        let payload = encode_history_block(&block).unwrap();
        let history_frame =
            write_frame_ctx(&mut out, 0, FrameKind::History, &payload, true, None).unwrap();
        let history_range = frame_relative(history_frame, 0);
        chain = chain_frame(chain, &out[history_range.clone()]);
        let block_ref = BlockRef {
            frame: history_frame,
            first_state: 0,
            state_count: 1,
            event_count: 0,
            hash: frame_hash(&out[history_range]),
        };

        let snapshot_payload = encode_document_payload(&document).unwrap();
        let snapshot_frame = write_frame_ctx(
            &mut out,
            0,
            FrameKind::Snapshot,
            &snapshot_payload,
            true,
            None,
        )
        .unwrap();
        chain = chain_frame(chain, &out[frame_relative(snapshot_frame, 0)]);

        let index = FileIndex {
            prev: 0,
            blocks: vec![block_ref],
            keyframes: vec![],
            metadata: None,
        };
        let index_payload = encode_index(&index).unwrap();
        let index_frame =
            write_frame_ctx(&mut out, 0, FrameKind::Index, &index_payload, true, None).unwrap();
        chain = chain_frame(chain, &out[frame_relative(index_frame, 0)]);

        let history_root = block_root(&index.blocks);
        let footer_payload = encode_footer(
            1,
            0,
            snapshot_frame,
            0,
            index_frame,
            history_root,
            None,
            chain,
        )
        .unwrap();
        let footer_frame =
            write_frame(&mut out, 0, FrameKind::Footer, &footer_payload, false).unwrap();
        let end = out.len() as u64;
        write_trailer(&mut out, footer_frame, end);
        out
    }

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
            footer.history_root,
            None,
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
    fn unknown_block_ext_survives_compaction() {
        let mut ext = Map::new();
        ext.insert(
            "future.tool".into(),
            serde_json::json!({"keep": true, "n": 7}),
        );
        let bytes = file_with_history_ext(test_doc("ext"), ext.clone());
        let mut image = HistoryFileImage::open(bytes).unwrap();
        let (_, before) = image.file.load_journal_with_exts().unwrap();
        assert_eq!(before, vec![(0, ext.clone())]);

        let compacted = image.file.rewrite_bytes().unwrap();
        let mut reopened = HistoryFileImage::open(compacted).unwrap();
        assert!(reopened.verify().ok, "{:?}", reopened.verify().errors);
        let (journal, after) = reopened.file.load_journal_with_exts().unwrap();
        assert_eq!(journal.states.len(), 1);
        assert_eq!(after, vec![(0, ext)]);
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
    fn an_external_change_is_a_conflict_not_a_silent_overwrite() {
        let tmp =
            std::env::temp_dir().join(format!("csim-history-conflict-{}.csx", std::process::id()));
        let _ = std::fs::remove_file(&tmp);
        let mut image = test_image("conflict");
        image.save_to_path(&tmp, false, 1).unwrap();
        let mut opened = HistoryFileImage::open_path(&tmp).unwrap();
        let mut changed = test_doc("conflict");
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
        opened.commit(&changed, "edit", 2).unwrap();
        // Another program appends a byte after we opened it.
        let mut bytes = std::fs::read(&tmp).unwrap();
        bytes.push(0);
        std::fs::write(&tmp, &bytes).unwrap();
        let error = opened.save_to_path(&tmp, false, 3).unwrap_err();
        assert!(matches!(error, HistoryError::Conflict(_)), "{error}");
        assert_eq!(std::fs::read(&tmp).unwrap().len(), bytes.len());
        let _ = std::fs::remove_file(&tmp);
        let _ = std::fs::remove_file(tmp.with_file_name(format!(
            ".{}.lock",
            tmp.file_name().unwrap().to_string_lossy()
        )));
    }

    #[test]
    fn a_missing_footer_is_rebuilt_from_frames() {
        let tmp = std::env::temp_dir().join(format!(
            "csim-history-footerless-{}.csx",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&tmp);
        let mut image = test_image("recover");
        let mut changed = test_doc("recover");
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
        image.commit(&changed, "edit", 2).unwrap();
        let bytes = image.file.create_bytes().unwrap();
        let (footer, _) = find_footer(&bytes).unwrap();
        // Drop the footer and trailer entirely.
        std::fs::write(&tmp, &bytes[..footer.frame_offset as usize]).unwrap();
        let mut recovered = HistoryFileImage::open_path(&tmp).unwrap();
        assert!(recovered.file.recovered);
        assert_eq!(recovered.document(), &changed);
        assert_eq!(recovered.state_count(), 2);
        recovered.save_to_path(&tmp, false, 3).unwrap();
        let mut healed = HistoryFileImage::open_path(&tmp).unwrap();
        assert!(healed.verify().ok, "{:?}", healed.verify().errors);
        assert!(healed
            .journal()
            .unwrap()
            .events
            .iter()
            .any(|e| e.kind == EventKind::Recovery));
        let _ = std::fs::remove_file(&tmp);
        let _ = std::fs::remove_file(tmp.with_file_name(format!(
            ".{}.lock",
            tmp.file_name().unwrap().to_string_lossy()
        )));
    }

    #[test]
    fn repairing_a_generation_one_file_links_to_the_salvaged_head() {
        let mut image = test_image("repair-link");
        let mut changed = test_doc("repair-link");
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
        image.commit(&changed, "edit", 2).unwrap();
        let bytes = image.file.create_bytes().unwrap();
        let (footer, _) = find_footer(&bytes).unwrap();
        assert_eq!(footer.head, 1);
        let salvaged_head = footer.hash;

        let mut repaired = repair_from_snapshot(&bytes, 3).unwrap();
        let repaired_bytes = repaired.file.create_bytes().unwrap();
        let mut reopened = HistoryFileImage::open(repaired_bytes).unwrap();
        assert!(reopened.verify().ok, "{:?}", reopened.verify().errors);
        assert_eq!(
            reopened.file.header.generation, 2,
            "repair must start a new generation"
        );
        assert_eq!(
            reopened.file.header.chain_seed, salvaged_head,
            "repair must link the new chain to the old head"
        );
        assert_eq!(reopened.head(), 0);
        assert_eq!(reopened.document(), &changed);
    }

    #[test]
    fn a_failed_compaction_records_no_compaction_event() {
        let tmp = std::env::temp_dir().join(format!(
            "csim-history-compact-conflict-{}.csx",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&tmp);
        let mut image = test_image("compact-conflict");
        image.save_to_path(&tmp, false, 1).unwrap();
        let original = std::fs::read(&tmp).unwrap();
        let mut changed = original.clone();
        changed.push(0);
        std::fs::write(&tmp, &changed).unwrap();

        let error = image.compact_to_path(&tmp).unwrap_err();
        assert!(matches!(error, HistoryError::Conflict(_)), "{error}");
        assert!(
            !image
                .file
                .pending_events
                .iter()
                .any(|event| event.kind == EventKind::Compaction),
            "failed compaction queued a spurious event"
        );

        // Restore the file and let this handle observe it again, then save.
        std::fs::write(&tmp, &original).unwrap();
        image.disk = disk_state(&tmp).unwrap();
        image.save_to_path(&tmp, false, 3).unwrap();
        let mut reopened = HistoryFileImage::open_path(&tmp).unwrap();
        let events = reopened.journal().unwrap().events;
        assert!(
            !events
                .iter()
                .any(|event| event.kind == EventKind::Compaction),
            "spurious compaction event survived the next save: {events:?}"
        );
        let _ = std::fs::remove_file(&tmp);
        let _ = std::fs::remove_file(tmp.with_file_name(format!(
            ".{}.lock",
            tmp.file_name().unwrap().to_string_lossy()
        )));
    }

    #[test]
    fn an_over_cap_file_is_rejected_before_it_is_read() {
        let tmp =
            std::env::temp_dir().join(format!("csim-history-oversize-{}.csx", std::process::id()));
        let _ = std::fs::remove_file(&tmp);
        let file = std::fs::File::create(&tmp).unwrap();
        file.set_len(MAX_FILE_BYTES as u64 + 1).unwrap();
        drop(file);

        let error = HistoryFileImage::open_path(&tmp).unwrap_err();
        assert!(error.to_string().contains("too large"), "{error}");
        let error = HistoryFile::open_path(&tmp).unwrap_err();
        assert!(error.to_string().contains("too large"), "{error}");

        let _ = std::fs::remove_file(&tmp);
        let _ = std::fs::remove_file(tmp.with_file_name(format!(
            ".{}.lock",
            tmp.file_name().unwrap().to_string_lossy()
        )));
    }

    #[test]
    fn state_and_event_pages_decode_only_the_requested_range() {
        let mut image = test_image("pages");
        image.set_context(Some("editor"), Some(42));
        let mut current = test_doc("pages");
        for i in 0..12 {
            current.circuits[0]
                .components
                .push(crate::format::Component {
                    id: format!("c{i}"),
                    type_: "gate.and".into(),
                    pos: [i, 0],
                    rot: crate::format::Rotation::E,
                    name: String::new(),
                    name_pos: None,
                    attrs: Map::new(),
                });
            let changed = current.clone();
            image
                .commit(&changed, format!("step {i}"), i as u64 + 1)
                .unwrap();
        }
        let bytes = image.file.create_bytes().unwrap();
        let mut opened = HistoryFileImage::open(bytes).unwrap();
        let states = opened.state_page(4, 3).unwrap();
        assert_eq!(
            states.iter().map(|s| s.id).collect::<Vec<_>>(),
            vec![4, 5, 6]
        );
        let events = opened.event_page(2, 2).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].label, "step 2");
        assert!(events[0]
            .meta
            .as_ref()
            .and_then(|m| m.get(crate::history::meta_keys::SESSION))
            .is_some());
        assert_eq!(
            events[0]
                .meta
                .as_ref()
                .and_then(|m| m.get(crate::history::meta_keys::ACTOR))
                .and_then(Json::as_str),
            Some("editor")
        );
    }

    #[test]
    fn a_damaged_history_block_can_be_repaired_from_its_snapshot() {
        let tmp =
            std::env::temp_dir().join(format!("csim-history-repair-{}.csx", std::process::id()));
        let _ = std::fs::remove_file(&tmp);
        let mut image = test_image("repair");
        image.save_to_path(&tmp, false, 1).unwrap();
        let mut changed = test_doc("repair");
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
        image.commit(&changed, "edit", 2).unwrap();
        image.save_to_path(&tmp, true, 2).unwrap();
        let mut bytes = std::fs::read(&tmp).unwrap();
        let (footer, _) = find_footer(&bytes).unwrap();
        let index_frame = read_frame_at(&bytes, footer.index.offset).unwrap();
        let (dict, _) = read_dictionary(&bytes).unwrap();
        let index = load_index_chain(&bytes, footer.index, dict.as_deref()).unwrap();
        assert!(index.blocks.len() >= 2);
        let last = index.blocks.last().unwrap().frame;
        let at = last.offset as usize + FRAME_HEADER_LEN + 1;
        bytes[at] ^= 0xff;
        std::fs::write(&tmp, &bytes).unwrap();
        assert!(HistoryFileImage::open_path(&tmp).is_err());
        let mut repaired = repair_from_snapshot(&bytes, 3).unwrap();
        assert!(repaired.document() == &test_doc("repair"));
        assert!(repaired
            .journal()
            .unwrap()
            .events
            .iter()
            .any(|e| e.kind == EventKind::Recovery));
        assert!(repaired.file.create_bytes().is_ok());
        let _ = std::fs::remove_file(&tmp);
        let _ = std::fs::remove_file(tmp.with_file_name(format!(
            ".{}.lock",
            tmp.file_name().unwrap().to_string_lossy()
        )));
        let _ = index_frame;
    }

    #[test]
    fn a_larger_journal_gets_a_shared_zstd_dictionary() {
        let mut image = test_image("dict");
        let mut current = test_doc("dict");
        image.set_context(Some("editor"), Some(7));
        for i in 0..5000 {
            current.circuits[0]
                .components
                .push(crate::format::Component {
                    id: format!("c{i}"),
                    type_: if i % 2 == 0 { "gate.and" } else { "gate.or" }.into(),
                    pos: [i % 80, i / 80],
                    rot: crate::format::Rotation::E,
                    name: format!("part{i}"),
                    name_pos: None,
                    attrs: Map::new(),
                });
            let changed = current.clone();
            image
                .commit(&changed, format!("place part {i}"), i as u64 + 1)
                .unwrap();
        }
        let bytes = image.file.create_bytes().unwrap();
        assert!(image.file.header.feature_flags & FEATURE_ZSTD_DICT != 0);
        let (dict, _) = read_dictionary(&bytes).unwrap();
        assert!(dict.is_some(), "expected a trained dictionary");
        let mut opened = HistoryFileImage::open(bytes).unwrap();
        assert!(opened.file.dict.is_some());
        assert!(opened.verify().ok, "{:?}", opened.verify().errors);
    }

    #[test]
    fn an_optional_hmac_seal_can_be_checked_and_is_invalidated_by_a_later_save() {
        let tmp =
            std::env::temp_dir().join(format!("csim-history-seal-{}.csx", std::process::id()));
        let _ = std::fs::remove_file(&tmp);
        let mut image = test_image("seal");
        image.save_to_path(&tmp, false, 1).unwrap();
        image.seal_to_path(&tmp, b"classroom-key", 2).unwrap();
        let bytes = std::fs::read(&tmp).unwrap();
        assert!(verify_seal(&bytes, b"classroom-key").unwrap());
        assert!(!verify_seal(&bytes, b"wrong-key").unwrap());
        let mut reopened = HistoryFileImage::open_path(&tmp).unwrap();
        assert!(reopened.file.seal.is_some());
        let mut next = test_doc("seal");
        next.circuits[0].components.push(crate::format::Component {
            id: "c1".into(),
            type_: "gate.and".into(),
            pos: [1, 2],
            rot: crate::format::Rotation::E,
            name: String::new(),
            name_pos: None,
            attrs: Map::new(),
        });
        reopened.commit(&next, "edit", 3).unwrap();
        reopened.save_to_path(&tmp, false, 3).unwrap();
        let bytes = std::fs::read(&tmp).unwrap();
        assert!(!verify_seal(&bytes, b"classroom-key").unwrap());
        let _ = std::fs::remove_file(&tmp);
        let _ = std::fs::remove_file(tmp.with_file_name(format!(
            ".{}.lock",
            tmp.file_name().unwrap().to_string_lossy()
        )));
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
